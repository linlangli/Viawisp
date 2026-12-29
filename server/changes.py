"""Admin-only management tasks. No URL, credential or subscription body in a plan."""
import hashlib
import hmac
import json
import secrets
import admissions
import time
from threading import Lock
from typing import Literal
from fastapi import HTTPException
from pydantic import Field, StrictBool
from build_diagnostics import failure_result
from control import Model, Id, Profile, Source, Edit, Publication, Binding, Rollback, one, enqueue, basic_groups

SCHEMA = admissions.SCHEMA + """
CREATE TABLE IF NOT EXISTS task_receipts(
 id TEXT PRIMARY KEY,created INTEGER,action TEXT,job TEXT,undo BLOB);
"""


class Change(Model):
    action: Literal["policy.apply", "source.add", "source.detach", "source.import", "source.remove", "profile.create", "profile.patch",
                    "profile.remove", "monitor.patch", "subscription.create", "subscription.edit",
                    "subscription.refresh", "subscription.bind", "subscription.unbind",
                    "subscription.remove", "subscription.rollback", "undo"]
    id: Id
    values: dict = Field(default_factory=dict)


class Approval(Model):
    change: Change
    ticket: str = Field(pattern=r"^[0-9]{10}\.[a-f0-9]{32}\.[a-f0-9]{64}$")
    confirm: StrictBool


class PrivateInput(Model):
    url: str = Field(max_length=8192)


def check(ok, reason="invalid_change"):
    if not ok:
        raise HTTPException(409, reason)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def projection(db):
    # Include ciphertext fingerprints so a URL replacement under the same ID invalidates approval.
    return {
        "profiles": {i: json.loads(s) for i, s in db.execute("SELECT id,spec FROM profiles")},
        "sources": {i: [n, hashlib.sha256(s).hexdigest()] for i, n, s in db.execute("SELECT * FROM sources")},
        "subscriptions": {r["id"]: dict(r) for r in db.execute(
            "SELECT id,name,paused,pid FROM subscriptions LEFT JOIN bindings ON sid=id")},
    }


def publication(db, sid):
    row = db.execute("SELECT profile FROM subscriptions WHERE id=?", (sid,)).fetchone()
    return hashlib.sha256(row[0].encode()).hexdigest() if row else None


def visible(spec):
    # Named providers and checks can contain URLs. Never return those values here.
    result = {k: v for k, v in spec.items() if k in (
        "id", "name", "sources", "interval_hours", "ranking", "minimum_purity", "allowed_countries",
        "ai_monitor", "auto_monitor", "auto_monitor_ms", "min_retained_percent", "exclude_keywords", "google_access", "google_dns", "routing", "route_templates", "quota_label")}
    result["groups"] = [{k: g[k] for k in ("name", "type", "source", "strategy") if k in g}
                        for g in spec.get("groups") or []]
    return result


def patch_routes(spec, old, fields):
    # Edit only named entries; null removes a single override or named template.
    for key in ("routing", "route_templates"):
        if key not in fields:
            continue
        patch = fields[key]
        check(isinstance(patch, dict) and patch)
        current = dict(old.get(key) or {})
        if key == "route_templates":
            updates = [(current, patch)]
        else:
            check(patch.keys() <= {"exact", "suffix", "dns"})
            updates = []
            for section, entries in patch.items():
                check(isinstance(entries, dict) and entries)
                current[section] = dict(current.get(section, {}))
                updates.append((current[section], entries))
        for dest, entries in updates:
            for domain, value in entries.items():
                if value is None:
                    check(domain in dest, "missing_route")
                    del dest[domain]
                else:
                    dest[domain] = value
        if key == "routing":
            current = {kind: entries for kind, entries in current.items() if entries}
        spec[key] = current or None


def prepare(store, db, change, imports, now, *, preview_only=False):
    from worker import validate
    action, target, fields = change.action, change.id, change.values
    state = projection(db)
    subs, profiles, sources = (state[k] for k in ("subscriptions", "profiles", "sources"))
    view = dict(action=action, id=target, affected=[], before=None, after=None, reversible=False)
    sid = None
    undo = None
    if action == "undo":
        check(not fields)
        receipt = one(db, "SELECT undo,job,created FROM task_receipts WHERE id=?", target)
        check(receipt["undo"] and now - receipt["created"] < 86400, "undo_unavailable")
        saved = json.loads(store.cipher.decrypt(receipt["undo"]))
        check(saved["guard"] == digest(state), "configuration_changed")
        job = receipt["job"]
        if job:
            check(one(db, "SELECT state FROM jobs WHERE id=?", job)[0] in ("done", "failed", "cancelled"),
                  "job_pending")
        sid = saved.get("sid")
        if saved.get("clone"):
            view["rebind"] = True
        view.update(affected=saved["affected"], restores=saved["action"], refresh=bool(sid), target=saved["id"])
        if "profile" in saved:
            current = profiles.get(saved.get("clone", saved["id"]))
            view.update(before=current and visible(current), after=saved["profile"] and visible(saved["profile"]))
        elif "source" in saved:
            current = sources.get(saved["id"])
            view.update(before=current and current[0], after=saved["source"] and saved["source"][0])
        else:
            view.update(before=subs[saved["id"]], after=saved["edit"])

        def perform(api):
            if "source" in saved:
                src = saved["source"]
                if src:
                    db.execute("INSERT OR REPLACE INTO sources VALUES(?,?,?)",
                               (saved["id"], src[0], bytes.fromhex(src[1])))
                else:
                    api["remove"](saved["id"])
            elif "profile" in saved:
                pid = saved["id"]
                if saved.get("clone"):
                    api["bind"](sid, Binding(profile=pid))
                    api["remove_profile"](saved["clone"])
                elif saved["profile"]:
                    db.execute("INSERT OR REPLACE INTO profiles VALUES(?,?,?)",
                               (pid, json.dumps(saved["profile"]), saved["due"]))
                    for kind in ("ai", "auto"):
                        db.execute(f"DELETE FROM {kind}_checks WHERE sid IN (SELECT sid FROM bindings WHERE pid=?)", (pid,))
                else:
                    api["remove_profile"](pid)
                if saved.get("added_source"):
                    api["remove"](saved["added_source"])
            elif "edit" in saved:
                api["edit"](saved["id"], Edit(**saved["edit"]))
            db.execute("UPDATE task_receipts SET undo=NULL WHERE id=?", (target,))
            return enqueue(db, "refresh", saved["id"], sid) if sid else {}
    elif action in ("source.import", "source.remove"):
        previous = sources.get(target)
        using = [p for p, spec in profiles.items() if target in spec["sources"]]
        view.update(before=previous and previous[0], profiles=using,
                    affected=[i for i, row in subs.items() if row["pid"] in using])
        old = db.execute("SELECT name,secret FROM sources WHERE id=?", (target,)).fetchone()
        undo = dict(source=[old[0], old[1].hex()] if old else None)
        if action == "source.import":
            check(fields.keys() == {"name", "handle"} and isinstance(fields["handle"], str))
            item = imports.get(fields["handle"])
            check(item and now < item[0], "private_input_expired")
            src = Source(id=target, name=fields["name"], url=store.cipher.decrypt(item[1]).decode())
            check(not any(i != target and row[0] == src.name for i, row in sources.items()), "name_conflict")
            view.update(after=src.name, replaces=bool(previous))
            def perform(api):
                api["source"](target, src)
                return {}
        else:
            check(not fields and previous and not using, "missing_or_in_use")
            def perform(api):
                return api["remove"](target)
    elif action.startswith(("profile.", "monitor.", "policy.")) or action in ("source.add", "source.detach"):
        create = action == "profile.create"
        if action in ("policy.apply", "profile.patch", "monitor.patch", "source.add", "source.detach"):
            sid = target
            check(sid in subs and subs[sid]["pid"], "binding_required")
            pid = subs[sid]["pid"]
            check(not subs[sid]["paused"], "paused")
        else:
            pid = target
        old = profiles.get(pid)
        check((old is None) == create, "profile_conflict")
        owners = [i for i, row in subs.items() if row["pid"] == pid]
        due = None if create else one(db, "SELECT due FROM profiles WHERE id=?", pid)[0]
        undo = dict(profile=old, due=due, id=pid, sid=sid)
        view.update(before=old and visible(old), affected=[sid] if sid else owners, shared_with=[i for i in owners if i != sid])
        if action == "profile.remove":
            check(not owners and not fields, "in_use")
            def perform(api):
                return api["remove_profile"](pid)
        else:
            check(fields and "id" not in fields)
            if action == "monitor.patch":
                check(fields.keys() <= {"ai_monitor", "auto_monitor", "auto_monitor_ms"})
            # One approval covers staging, testing, activation and publication.
            addition = None
            if action == "policy.apply":
                from presets import compile_groups
                from worker import extension_catalog
                fields, view["compilation"] = compile_groups(old, fields, extension_catalog())
            if action in ("source.add", "source.detach"):
                source_id = fields.get("source_id")
                check(isinstance(source_id, str))
                members = list(old["sources"])
                if action == "source.detach":
                    check(fields.keys() == {"source_id"} and source_id in members, "unknown_source")
                    check(len(members) > 1, "last_source")
                    members.remove(source_id)
                    view["preflight"] = True
                else:
                    check(source_id not in members, "already_attached")
                    if "handle" in fields:
                        check(fields.keys() == {"source_id", "name", "handle"} and isinstance(fields["handle"], str))
                        check(source_id not in sources, "source_conflict")
                        item = imports.get(fields["handle"])
                        check(item and now < item[0], "private_input_expired")
                        addition = Source(id=source_id, name=fields["name"], url=store.cipher.decrypt(item[1]).decode())
                        check(not any(row[0] == addition.name for row in sources.values()), "name_conflict")
                        check(not any(store.cipher.decrypt(row[0]).decode() == addition.url
                                      for row in db.execute("SELECT secret FROM sources")), "duplicate_source")
                        undo["added_source"] = source_id
                    else:
                        check(fields.keys() == {"source_id"} and source_id in sources, "unknown_source")
                    members.append(source_id)
                    view["preflight"] = True
                view.update(source_id=source_id, source_name=addition.name if addition else sources[source_id][0],
                            importing=bool(addition))
                fields = dict(sources=members)
            spec = {**(old or {}), **fields, "id": pid}
            if action == "profile.patch":
                patch_routes(spec, old, fields)
            if old and isinstance(fields.get("quota_label"), dict):
                spec["quota_label"] = {**old.get("quota_label", {}), **fields["quota_label"]}
            if old and isinstance(fields.get("ranking"), dict):
                spec["ranking"] = {**old.get("ranking", {}), **fields["ranking"]}
                if isinstance(fields["ranking"].get("weights"), dict):
                    spec["ranking"]["weights"] = {**old["ranking"]["weights"], **fields["ranking"]["weights"]}
            if create and fields.get("groups") is None and not spec.get("auto_monitor"):
                spec["groups"] = [g.model_dump() for g in basic_groups()]
            unchanged = Profile.model_validate(spec).model_dump(exclude_none=True) == old
            check(not unchanged or preview_only, "unchanged")
            if len(owners) > 1 and not unchanged:
                clone = "fork-" + digest([pid, sid, spec])[:24]
                check(clone not in profiles, "profile_conflict")
                spec["id"] = undo["clone"] = clone
            profile = Profile.model_validate(spec)
            spec = profile.model_dump(exclude_none=True)
            check(all(i in sources or (addition and i == addition.id) for i in spec["sources"]), "unknown_source")
            if action == "policy.apply":
                validate(spec, check_groups=True)
                def describe(group):
                    return {k: group[k] for k in ("type", "source", "include", "domains", "roles") if k in group}
                previous = {g["name"]: describe(g) for g in old["groups"]}
                view["compilation"]["changes"] = [
                    dict(name=g["name"], before=previous.get(g["name"]), after=describe(g))
                    for g in spec["groups"] if previous.get(g["name"]) != describe(g)]
            else:
                validate(spec)
            changed = [k for k in sorted(set(old or {}) | set(spec)) if (old or {}).get(k) != spec.get(k)]
            view.update(after=visible(spec), changed=changed, clone=undo.get("clone"), refresh=bool(sid) and not unchanged,
                        groups=[g["name"] for g in spec.get("groups", [])])
            def perform(api):
                if addition:
                    api["source"](addition.id, addition)
                if action in ("source.add", "source.detach"):
                    queued = enqueue(db, action.replace(".", "_"), pid, sid)
                    admissions.stage(db, queued["job"], sid, pid, source_id, profile.id)
                    return queued
                next_due = due if old and old["interval_hours"] == profile.interval_hours else now + profile.interval_hours * 3600
                db.execute("""INSERT INTO profiles VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
                              spec=excluded.spec,due=excluded.due""", (profile.id, json.dumps(spec), next_due))
                if action == "policy.apply":
                    saved = one(db, "SELECT spec FROM profiles WHERE id=?", profile.id)
                    check(saved and json.loads(saved[0]) == spec, "unverified")
                if sid:
                    if "clone" in undo:
                        api["bind"](sid, Binding(profile=profile.id))
                    for kind in ("ai", "auto"):
                        if any(k.startswith(kind + "_monitor") for k in changed):
                            db.execute(f"DELETE FROM {kind}_checks WHERE sid=?", (sid,))
                    return enqueue(db, "refresh", profile.id, sid)
                return {}
    else:
        kind = action.split(".")[1]
        if kind == "create":
            data = Publication(profile=target, **fields) if fields.keys() == {"name"} else None
            check(data and target in profiles and not any(s["name"] == data.name for s in subs.values()))
            view.update(after=data.model_dump())
            def perform(api):
                return api["create"](data, None)
        else:
            sid = target
            row = subs.get(sid)
            check(row, "subscription_missing")
            view.update(before=row, affected=[sid])
            if kind == "edit":
                edit = Edit(**fields)
                patch = edit.model_dump(exclude_none=True)
                check(patch and {**row, **patch} != row)
                check(not any(i != sid and s["name"] == edit.name for i, s in subs.items()), "name_conflict")
                undo = dict(edit={k: row[k] if k == "name" else bool(row[k]) for k in patch})
                view.update(after={**row, **patch})
                def perform(api):
                    return api["edit"](sid, edit)
            elif kind == "bind":
                binding = Binding(**fields)
                check(binding.profile in profiles and binding.profile != row["pid"])
                view.update(after=binding.model_dump())
                def perform(api):
                    return api["bind"](sid, binding)
            elif kind == "rollback":
                data = Rollback(**fields)
                one(db, "SELECT version FROM versions WHERE sid=? AND version=?", sid, data.version)
                check(row["pid"] and not row["paused"])
                view.update(after=data.model_dump(), clears_home_priority=True)
                def perform(api):
                    return api["rollback"](sid, data)
            else:
                check(not fields)
                if kind == "refresh":
                    check(row["pid"] and not row["paused"], "binding_required")
                if kind == "unbind":
                    check(row["pid"], "binding_required")
                def perform(api):
                    if kind == "refresh":
                        return api["refresh"](sid, None)
                    return api["unbind" if kind == "unbind" else "remove_subscription"](sid)
    if sid:
        check(not db.execute("SELECT 1 FROM jobs WHERE sid=? AND state IN ('queued','running')", (sid,)).fetchone(),
              "job_pending")
    if sid and (view.get("clone") or view.get("rebind") or action in (
            "subscription.remove", "subscription.bind", "subscription.unbind")):
        view["clears_device_history"] = True
        view["router_enrollments_removed"] = [row[0] for row in db.execute(
            "SELECT id FROM router_agents WHERE sid=? ORDER BY id", (sid,))]
    view["affected_names"] = [subs[i]["name"] for i in view["affected"]]
    view["reversible"] = undo is not None
    guard = digest([state, publication(db, sid), view, change.model_dump()])
    return view, guard, perform, undo


def verify(db, change, view, after, result):
    """Require a postcondition before the outer transaction may commit."""
    action, target = change.action, change.id
    subs, profiles, sources = (after[k] for k in ("subscriptions", "profiles", "sources"))
    if action == "source.import":
        valid = sources[target][0] == view["after"]
    elif action == "source.remove":
        valid = target not in sources
    elif action == "profile.remove":
        valid = target not in profiles
    elif action in ("source.add", "source.detach"):
        pid = view["before"]["id"]
        staged = one(db, "SELECT source,target_pid FROM source_admissions WHERE job=?", result["job"])
        valid = (staged["source"] == view["source_id"] and staged["source"] in sources
                 and staged["target_pid"] == view["after"]["id"] and subs[target]["pid"] == pid
                 and visible(profiles[pid]) == view["before"])
    elif action in ("policy.apply", "profile.create", "profile.patch", "monitor.patch"):
        pid = view["after"]["id"]
        valid = visible(profiles[pid]) == view["after"] and (
            action == "profile.create" or subs[target]["pid"] == pid)
    elif action == "subscription.edit":
        valid = subs[target] == view["after"]
    elif action == "subscription.remove":
        valid = target not in subs
    elif action == "subscription.bind":
        valid = subs[target]["pid"] == change.values["profile"]
    elif action == "subscription.unbind":
        valid = subs[target]["pid"] is None
    elif action == "subscription.rollback":
        valid = result["restored"] == change.values["version"]
    elif action == "undo":
        valid = one(db, "SELECT undo FROM task_receipts WHERE id=?", target)[0] is None
    else:
        valid = bool(result.get("job"))
    check(valid, "unverified")
    if result.get("job"):
        check(one(db, "SELECT state FROM jobs WHERE id=?", result["job"])[0] in ("running","queued"), "unverified")


def install(app, base, private, store, api):
    key = secrets.token_bytes(32)
    imports = {}
    lock = Lock()

    def prune():
        for handle, (expires, _) in list(imports.items()):
            if expires <= time.time():
                del imports[handle]

    @app.post(base + "/tasks/import", dependencies=private)
    def stage(data: PrivateInput):
        try:
            Source(id="stage", name="stage", url=data.url)
        except ValueError:
            raise HTTPException(422, "invalid_source") from None
        handle, expiry = secrets.token_hex(16), int(time.time()) + 600
        with lock:
            prune()
            check(len(imports) < 64, "too_many_imports")
            imports[handle] = (expiry, store.cipher.encrypt(data.url.encode()))
        return dict(handle=handle, expires=expiry)

    def sign(guard, expiry, nonce):
        message = f"{expiry}.{nonce}.{guard}".encode()
        return f"{expiry}.{nonce}." + hmac.digest(key, message, "sha256").hex()

    def build(db, change, now, *, preview_only=False):
        try:
            with lock:
                prune()
                available = imports.copy()
            return prepare(store, db, change, available, now, preview_only=preview_only)
        except (ValueError, TypeError):
            raise HTTPException(422, "invalid_change") from None

    @app.post(base + "/policies/compile", dependencies=private)
    def compile_template(change: Change):
        check(change.action == "policy.apply")
        with store.transaction(False) as db:
            db.execute("BEGIN")
            view, _, _, _ = build(db, change, int(time.time()), preview_only=True)
        return dict(preview=view)

    @app.post(base + "/tasks/plan", dependencies=private)
    def plan(change: Change):
        now = int(time.time())
        with store.transaction(False) as db:
            db.execute("BEGIN")
            view, guard, _, _ = build(db, change, now)
        expires = now + 300
        if change.action in ("source.import", "source.add") and "handle" in change.values:
            with lock:
                item = imports.get(change.values["handle"])
                check(item and item[0] > time.time(), "private_input_expired")
                expires = min(expires, item[0])
        return dict(preview=view, ticket=sign(guard, expires, secrets.token_hex(16)), expires=expires)

    @app.post(base + "/tasks/execute", dependencies=private)
    def execute(data: Approval):
        check(data.confirm, "confirmation_required")
        expiry, nonce, _ = data.ticket.split(".")
        with store.atomic() as db:
            now = int(time.time())
            check(int(expiry) > now, "plan_expired")
            check(not db.execute("SELECT 1 FROM task_receipts WHERE id=?", (nonce,)).fetchone(), "already_executed")
            view, guard, perform, inverse = build(db, data.change, now)
            check(hmac.compare_digest(data.ticket, sign(guard, expiry, nonce)), "plan_changed")
            check(int(expiry) > time.time(), "plan_expired")
            result = perform(api)
            after = projection(db)
            verify(db, data.change, view, after, result)
            if inverse is not None:
                record = dict(action=data.change.action, id=data.change.id, affected=view["affected"], guard=digest(after))
                record.update(inverse)
                if data.change.action in ("source.add", "source.detach"):
                    record["guard"] = None  # Enabled only by successful publication.
                inverse = store.cipher.encrypt(json.dumps(record).encode())
            job = result.get("job")
            db.execute("DELETE FROM task_receipts WHERE created<=?", (now - 86400,))
            db.execute("INSERT INTO task_receipts VALUES(?,?,?,?,?)", (nonce, now, data.change.action, job, inverse))
        if data.change.action in ("source.import", "source.add") and "handle" in data.change.values:
            with lock:
                imports.pop(data.change.values["handle"], None)
        return receipt(nonce)

    @app.get(base + "/tasks/receipts", dependencies=private)
    def recent_receipts():
        # Never return the inverse, configuration or private import handle.
        with store.transaction(False) as db:
            return [dict(row) for row in db.execute("""
                SELECT r.id AS receipt,r.action,r.created,r.job,
                       CASE WHEN r.job IS NULL THEN 'done' ELSE COALESCE(j.state,'unknown') END AS state
                FROM task_receipts r LEFT JOIN jobs j ON j.id=r.job
                WHERE r.created>? ORDER BY r.created DESC,r.rowid DESC LIMIT 50""", (int(time.time())-86400,))]

    @app.get(base + "/tasks/receipts/{identifier}", dependencies=private)
    def receipt(identifier: Id):
        with store.transaction(False) as db:
            db.execute("BEGIN")
            r = one(db, "SELECT * FROM task_receipts WHERE id=?", identifier)
            result = dict(receipt=identifier, action=r["action"], state="done",
                          can_undo=bool(r["undo"]) and r["created"] + 86400 > time.time())
            if result["can_undo"]:
                saved = json.loads(store.cipher.decrypt(r["undo"]))
                if r["action"] == "subscription.edit":
                    result["subscription"] = saved["id"]
                result["can_undo"] = saved["guard"] == digest(projection(db))
            if r["job"]:
                job = one(db, "SELECT sid,state,result FROM jobs WHERE id=?", r["job"])
                detail = json.loads(job["result"] or "{}")
                result.update(job=r["job"], state=job["state"])
                if job["state"] in ("queued", "running"):
                    result["can_undo"] = False
                if job["state"] == "done":
                    sid = detail.get("subscription")
                    result.update(subscription=sid, passed=detail.get("passed"))
                    isolated = detail.get("isolated")
                    if type(isolated) is int and isolated > 0:
                        result["isolated"] = isolated
                    if not sid or not publication(db, sid):
                        result["state"] = "unverified"
                elif job["state"] == "failed":
                    result.update(failure_result(detail))
                if r["action"] == "source.add":
                    admissions.receipt(db, result, job)
            return result
