"""One worker per database. No network operations inside SQLite transactions."""
import fcntl
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import uuid

import yaml
import router_metrics
import home_priority
import admissions
from build_diagnostics import BuildFailure, diagnostic, engine_failure, engine_report, failure_result
from fastapi import HTTPException

from control import enqueue, one, settings
from subscriptions import PROFILE_LIMIT, timestamp

ROOT = Path(__file__).resolve().parent.parent


@lru_cache(maxsize=1)
def extension_catalog():
    data = subprocess.check_output(["ruby", str(ROOT / "bin/viawisp.rb"), "capability", "catalog"],
                                   cwd=ROOT, timeout=10, stderr=subprocess.DEVNULL)
    return json.loads(data)


def capability_catalog():
    return [{k: v for k, v in entry.items() if k != "adapter"}
            for entry in extension_catalog()["capabilities"] if "server" in entry["origins"]]


def source_caches(sources, state):
    for source in sources:
        digest = hashlib.sha256(source["url"].encode()).hexdigest()
        yield "source:" + digest, state / "cache" / (digest + ".json")


def engine(spec, sources, validate_only=False, store=None, job=None, pending=None):
    with TemporaryDirectory(prefix="pilot-build-") as work:
        state = Path(work)
        policy = dict(spec, validate_only=validate_only)
        if pending is not None and job["kind"] == "source_add":
            policy["admission_index"] = len(sources)
        caches = [("proxycheck", state / "cache/proxycheck.json"), *source_caches(sources, state)]
        if store:
            with store.transaction(False) as db:
                if job and any(g["source"] == "auto" or g.get("strategy") for g in spec.get("groups") or []):
                    from measurements import availability
                    policy["availability"] = availability(store, db, spec["id"])
                for key, path in caches:
                    record = db.execute("SELECT value FROM control_meta WHERE name=?", (key,)).fetchone()
                    if record:
                        path.parent.mkdir(exist_ok=True)
                        path.write_bytes(store.cipher.decrypt(record[0]))
        files = {"subscriptions": sources, "proxy-domains": spec["proxy_domains"]}
        if "overrides" in spec:
            files["domain-overrides"] = spec["overrides"]
        if "groups" in spec:
            files["policies"] = spec["groups"]
        for name, value in files.items():
            (state / (name + ".json")).write_text(json.dumps(value))
        command = ["ruby", str(ROOT / "bin/viawisp.rb"), "engine", "--state-dir", work,
                   "--home", work, "--core", os.getenv("MIHOMO_CORE", "/usr/local/bin/mihomo")]
        env = {k: os.environ[k] for k in ("PATH", "LANG", "PROXYCHECK_API_KEY", "SSL_CERT_FILE") if k in os.environ}
        env.update(HOME=work, LANG="C.UTF-8", RUBYOPT="-EUTF-8:UTF-8")
        proc = subprocess.Popen(command, cwd=work, env=env, stdin=subprocess.PIPE,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            proc.communicate(json.dumps(policy).encode(),
                             timeout=20 if validate_only or "monitor_node" in policy else 900)
        except BaseException:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            raise
        sample = state / "measurements.json"
        if pending is not None and sample.is_file():
            pending["sample"] = json.loads(sample.read_text())
        elif job and sample.is_file():
            from measurements import record
            try:
                with store.transaction() as db:
                    active = one(db, "SELECT state FROM jobs WHERE id=?", job["id"])[0] == "running"
                    if active and (spec, sources) == inputs(store, db, job):
                        record(store, db, job, json.loads(sample.read_text()))
            except Exception:
                print("Could not save probe measurements", file=sys.stderr)
        if proc.returncode:
            raise BuildFailure(engine_failure(state, len(sources)), engine_report(state, len(sources)))
        if "monitor_node" in policy:
            return json.loads((state / "probe.json").read_text())["ok"]
        if validate_only:
            return
        body = (state / "result.yaml").read_text()
        summary = json.loads((state / "summary.json").read_text())
        if pending is not None:
            pending["caches"] = {key: store.cipher.encrypt(path.read_bytes()) for key, path in caches if path.is_file()}
        elif store:
            with store.transaction() as db:
                for key, path in caches:
                    if path.is_file():
                        db.execute("INSERT OR REPLACE INTO control_meta VALUES(?,?)",
                                   (key, store.cipher.encrypt(path.read_bytes())))
        return body, summary


def ai_group(spec):
    if not spec.get("groups"):
        return "Ai"
    groups = [g for g in spec["groups"] if g["source"] == "ai" and g["type"] == "fallback"]
    group = next((g for g in groups if "ai" in g.get("roles", [])), None)
    if not group and len(groups) == 1:
        group = groups[0]
    if not group or group.get("include"):
        raise ValueError("ambiguous_ai_group")
    return group["name"]


def auto_group(spec):
    name = spec["auto_monitor"]
    if not spec.get("groups") and name == "自动切换":
        return name
    for group in spec.get("groups") or []:
        if (group["name"] == name and group["source"] in ("auto", "all")
                and group["type"] == "fallback" and not group.get("include")):
            return name
    raise ValueError("invalid_auto_group")


def probe_group(spec, body, kind):
    config = yaml.safe_load(body)
    name = ai_group(spec) if kind == "ai" else auto_group(spec)
    group = next(g for g in config["proxy-groups"] if g["name"] == name)
    members = group["proxies"]
    if members == ["REJECT"]:
        return False
    proxies = config["proxies"]
    if not any(p["name"] == members[0] for p in proxies):
        raise ValueError("missing_node")
    # Include dialer dependencies, but send only one ChatGPT probe.
    return engine(dict(proxy_domains=[], monitor_node=members[0], monitor_proxies=proxies,
                       monitor_kind=kind, monitor_limit=spec.get("auto_monitor_ms", 1500)), [])


def monitor_once(store, probe=None, kind="ai"):
    table, enabled = {
        "ai": ("ai_checks", "json_extract(p.spec,'$.ai_monitor')=1"),
        "auto": ("auto_checks", "json_extract(p.spec,'$.auto_monitor') IS NOT NULL")
    }[kind]
    # Called by the single worker when idle. Never hold a transaction while probing.
    now = int(time.time())
    with store.transaction(False) as db:
        row = db.execute(f"""SELECT b.sid,b.pid,p.spec,s.profile,s.updated_at,
                            coalesce(c.checked,0) checked, coalesce(c.failures,0) failures,
                            c.triggered,c.job
                            FROM bindings b JOIN subscriptions s ON s.id=b.sid
                            JOIN profiles p ON p.id=b.pid LEFT JOIN {table} c ON c.sid=b.sid
                            WHERE s.paused=0 AND {enabled}
                            AND coalesce(c.checked,0)<=?
                            ORDER BY coalesce(c.checked,0),b.sid LIMIT 1""", (now - 120,)).fetchone()
    if not row:
        return
    try:
        spec = json.loads(row["spec"])
        ok = probe(spec, row["profile"]) if probe else probe_group(spec, row["profile"], kind)
        status = "ok" if ok else "failed"
    except Exception:
        # A broken probe or malformed publication is not evidence of a failed node.
        status = "error"
    sid, pid = row["sid"], row["pid"]
    with store.transaction() as db:
        live = db.execute(f"""SELECT p.spec,s.profile,s.updated_at,coalesce(c.checked,0) checked
                             FROM bindings b JOIN subscriptions s ON s.id=b.sid
                             JOIN profiles p ON p.id=b.pid LEFT JOIN {table} c ON c.sid=b.sid
                             WHERE b.sid=? AND b.pid=? AND s.paused=0""", (sid, pid)).fetchone()
        if not live or any(live[k] != row[k] for k in live.keys()):
            return
        triggered, job = row["triggered"], row["job"]
        failures = row["failures"] + 1 if status == "failed" else 0
        if failures >= 3 and (triggered is None or now - triggered >= 1800):
            pending = db.execute("SELECT 1 FROM jobs WHERE sid=? AND state IN ('queued','running')", (sid,))
            if not pending.fetchone():
                job = enqueue(db, "refresh", pid, sid)["job"]
                triggered = now
                failures = 0
        db.execute(f"INSERT OR REPLACE INTO {table} VALUES(?,?,?,?,?,?)",
                   (sid, now, status, failures, triggered, job))


def validate(spec, *, check_groups=False):
    try:
        if spec.get("ai_monitor"):
            ai_group(spec)
        if spec.get("auto_monitor"):
            auto_group(spec)
        if check_groups:
            if not os.access(os.getenv("MIHOMO_CORE", "/usr/local/bin/mihomo"), os.X_OK):
                raise HTTPException(409, "validation_core_required")
            spec = dict(spec, validate_template=True)
        engine(spec, [], True)
    except (ValueError, subprocess.TimeoutExpired):
        raise HTTPException(422, "invalid_policy") from None


def schedule(store):
    now = int(time.time())
    with store.transaction() as db:
        router_metrics.prune(db, now)
        admissions.resume_scheduled(db, enqueue)
        for row in db.execute("SELECT id,spec FROM profiles WHERE due<=?", (now,)).fetchall():
            hours = json.loads(row["spec"])["interval_hours"]
            if not hours:
                continue
            for link in db.execute("SELECT sid FROM bindings JOIN subscriptions ON id=sid WHERE pid=? AND paused=0",
                                   (row["id"],)).fetchall():
                pending = admissions.active(db, link["sid"])
                if pending:
                    db.execute("UPDATE source_admissions SET scheduled=1 WHERE job=?", (pending["id"],))
                    continue
                enqueue(db, "refresh", row["id"], link["sid"])
            db.execute("UPDATE profiles SET due=? WHERE id=?", (now + hours * 3600, row["id"]))
    # Reuse the existing minute tick. No source fetches, jobs or network I/O.
    home_priority.synchronize(store)


def inputs(store, db, job):
    spec = json.loads(one(db, "SELECT spec FROM profiles WHERE id=?", job["pid"])[0])
    if job["kind"] in ("source_add", "source_detach"):
        spec = admissions.candidate(db, job, spec)
    sources = []
    for source_id in spec["sources"]:
        row = one(db, "SELECT name,secret FROM sources WHERE id=?", source_id)
        sources.append({"name": row["name"], "url": store.cipher.decrypt(row["secret"]).decode()})
    if job["sid"]:
        one(db, """SELECT sid FROM bindings JOIN subscriptions ON sid=id
                   WHERE sid=? AND pid=? AND paused=0""", job["sid"], job["pid"])
    return spec, sources


def finish(db, job, state, result):
    db.execute("UPDATE jobs SET state=?,result=? WHERE id=? AND state='running'",
               (state, json.dumps(result), job["id"]))


def run_once(store, build=None):
    with store.transaction() as db:
        job = db.execute("SELECT * FROM jobs WHERE state='queued' ORDER BY rowid LIMIT 1").fetchone()
        if not job:
            return False
        db.execute("UPDATE jobs SET state='running' WHERE id=?", (job["id"],))
    error = "build_failed"
    stage = "inputs_failed"
    pending = {} if job["kind"] in ("source_add", "source_detach") else None
    summary = {}
    try:
        with store.transaction(False) as db:
            db.execute("BEGIN")
            spec, sources = inputs(store, db, job)
        stage = "build_failed" if build else "engine_failed"
        body, summary = build(spec, sources) if build else engine(spec, sources, store=store, job=job, pending=pending)
        stage = "output_failed"
        if job["kind"] == "source_add":
            admissions.check_contribution(sources, summary)
        if job["kind"] == "source_detach":
            rows = summary.get("sources", [])
            if ([r["name"] for r in rows] != [s["name"] for s in sources] or
                    not any(r["state"] == "online" and r.get("passed", 0) > 0 for r in rows)):
                raise BuildFailure(diagnostic("no_usable_nodes"), rows)
        if "sources" in summary and not any(s["state"] == "online" for s in summary["sources"]):
            error = "all_sources_offline"
            raise ValueError()
        if not body.strip():
            raise BuildFailure(diagnostic("profile_empty"))
        if len(body.encode()) > PROFILE_LIMIT:
            raise BuildFailure(diagnostic("profile_too_large"))
        if summary["passed"] < 1:
            raise BuildFailure(diagnostic("no_usable_nodes"))
        with store.transaction() as db:
            if one(db, "SELECT state FROM jobs WHERE id=?", job["id"])[0] != "running":
                return True
            error = "inputs_changed"
            if (spec, sources) != inputs(store, db, job):
                raise ValueError()
            sid = job["sid"]
            if job["kind"] == "create":
                error = "creation_conflict"
                sid = uuid.uuid4().hex
                db.execute("INSERT INTO subscriptions(id,name,token,profile,updated_at) VALUES(?,?,?,?,?)",
                           (sid, job["name"], secrets.token_urlsafe(32), body, timestamp()))
                db.execute("INSERT INTO bindings(sid,pid,summary) VALUES(?,?,?)",
                           (sid, job["pid"], json.dumps(summary)))
            elif job["kind"] in ("refresh", "source_add", "source_detach"):
                if db.execute("SELECT 1 FROM ai_checks WHERE sid=? AND job=?", (sid, job["id"])).fetchone():
                    error = "no_ai_replacement"
                    if not summary.get("ai"):
                        raise ValueError()
                    if spec.get("strategies"):
                        target = ai_group(spec)
                        groups = yaml.safe_load(body)["proxy-groups"]
                        if not any(g["name"] == target and g["proxies"] and g["proxies"] != ["REJECT"] for g in groups):
                            raise ValueError()
                if db.execute("SELECT 1 FROM auto_checks WHERE sid=? AND job=?", (sid, job["id"])).fetchone():
                    error = "no_auto_replacement"
                    target = auto_group(spec)
                    groups = yaml.safe_load(body)["proxy-groups"]
                    if not any(g["name"] == target and g["proxies"] and g["proxies"] != ["REJECT"] for g in groups):
                        raise ValueError()
                error = "node_count_guard"
                old = one(db, "SELECT profile FROM subscriptions WHERE id=?", sid)[0]
                count = len(yaml.safe_load(old).get("proxies", []))
                if summary["passed"] * 100 < count * spec["min_retained_percent"]:
                    raise ValueError()
                error = "publish_failed"
                if pending is not None:
                    admissions.activate(db, job, spec)
                    if "sample" in pending:
                        from measurements import record
                        record(store, db, dict(job, pid=spec["id"]), pending["sample"])
                    db.executemany("INSERT OR REPLACE INTO control_meta VALUES(?,?)", pending.get("caches", {}).items())
                previous = one(db, "SELECT summary FROM bindings WHERE sid=?", sid)[0]
                history = {r["name"]: r for r in json.loads(previous or "{}").get("sources", [])}
                for row in summary.get("sources", []):
                    prior = history.get(row["name"], {})
                    if row["state"] == "missing":
                        row["missing_runs"] = 1 + (prior.get("missing_runs", 1) if prior.get("state") == "missing" else 0)
                store.replace(db, sid, body, json.dumps(summary))
            if sid:
                admissions.published(store, db, job, sid, spec, body, summary)
            finish(db, job, "done", dict(summary, subscription=sid))
    except Exception as exc:
        if isinstance(exc, BuildFailure):
            info = exc.diagnostic
        else:
            info = diagnostic("engine_timeout" if isinstance(exc, subprocess.TimeoutExpired) else stage)
        with store.transaction() as db:
            rows = getattr(exc, "sources", None) or summary.get("sources")
            finish(db, job, "failed", failure_result(dict(error=error, diagnostic=info, source_report=rows)))
    return True


if __name__ == "__main__":
    os.umask(0o077)
    store = settings()
    if sys.argv[1:] == ["scheduler"]:
        while True:
            schedule(store)
            time.sleep(60)
    elif sys.argv[1:] == ["schedule"]:
        schedule(store)
    else:
        with (store.directory / "worker.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with store.transaction() as db:
                db.execute("UPDATE jobs SET state='failed',result=? WHERE state='running'",
                           (json.dumps({"error": "interrupted"}),))
            next_check = 0
            while True:
                if not run_once(store):
                    if time.monotonic() >= next_check:
                        for kind in ("ai", "auto"):
                            try:
                                monitor_once(store, kind=kind)
                            except Exception:
                                print(f"{kind} monitor unavailable", file=sys.stderr)
                        next_check = time.monotonic() + 10
                    time.sleep(2)
