"""Opt-in HTTP, video and game orders for the existing subscription."""
from collections import defaultdict
from typing import Literal
import json
import statistics
import sys
import time

import yaml
from fastapi import HTTPException

from device_metrics import Digest, Strict
from subscriptions import PROFILE_LIMIT
import router_metrics as rm
import emergency
import scene_priority as sp

from extensions import BusinessKind, SCENES

GROUP = SCENES["home"]["group"]
MEASURE = SCENES["home"]["preferred"]
FRESH = 900
HORIZON = 3600
LIMIT = 5

# Keep the publisher, monitors, rollback history and due dates on the original
# document. Only the delivery view contains the short-lived derived ordering.
SCHEMA = """
CREATE TABLE IF NOT EXISTS home_priority(
 sid TEXT PRIMARY KEY, rid TEXT UNIQUE NOT NULL, network TEXT NOT NULL, test TEXT NOT NULL,
 checked INTEGER, expires INTEGER, body TEXT, report TEXT);
CREATE TABLE IF NOT EXISTS home_editions(
 sid TEXT, digest TEXT, created INTEGER, mapping BLOB NOT NULL, PRIMARY KEY(sid,digest));
CREATE TRIGGER IF NOT EXISTS reset_home_body AFTER UPDATE OF profile,paused ON subscriptions
 BEGIN UPDATE home_priority SET checked=NULL,expires=NULL,body=NULL,report=NULL WHERE sid=NEW.id; END;
CREATE TRIGGER IF NOT EXISTS drop_home_source AFTER DELETE ON router_agents
 BEGIN DELETE FROM home_priority WHERE rid=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS revoke_home_source AFTER UPDATE OF revoked ON router_agents WHEN NEW.revoked IS NOT NULL
 BEGIN DELETE FROM home_priority WHERE rid=NEW.id; END;
CREATE TRIGGER IF NOT EXISTS clear_home_editions AFTER DELETE ON bindings
 BEGIN DELETE FROM home_editions WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS reset_home_editions AFTER UPDATE OF pid ON bindings WHEN NEW.pid!=OLD.pid
 BEGIN DELETE FROM home_editions WHERE sid=OLD.sid; END;
""" + sp.SCHEMA

VIEW = """
BEGIN IMMEDIATE;
DROP VIEW IF EXISTS served_subscriptions;
CREATE VIEW served_subscriptions AS
 SELECT s.id,s.token,s.paused, COALESCE(
   (SELECT d.body FROM scene_delivery d WHERE d.sid=h.sid AND
    d.expires>=CAST(strftime('%s','now') AS INTEGER) ORDER BY d.expires LIMIT 1),
   CASE WHEN h.expires>=CAST(strftime('%s','now') AS INTEGER) THEN h.body END,
   (SELECT f.baseline FROM flat_scenes f WHERE f.sid=h.sid),
   s.profile) AS profile
 FROM subscriptions s LEFT JOIN home_priority h ON h.sid=s.id;
COMMIT;
"""


def install_view(db):
    previous = db.execute("SELECT sql FROM sqlite_master WHERE type='view' AND name='served_subscriptions'").fetchone()
    if not previous or "flat_scenes" not in previous[0]:
        db.executescript(VIEW)


class Change(Strict):
    enabled: bool
    revision: Digest
    confirm: bool
    kind: BusinessKind | None = None
    verified: bool = False
    layout: Literal["flat", "nested"] | None = None


def target(config):
    """Only a direct url-test group with a known probe target is eligible."""
    groups = config.get("proxy-groups", [])
    choices = [g for g in groups if g.get("name") == GROUP]
    if (len(choices) != 1 or choices[0].get("type") != "url-test" or len(groups) >= 256
            or config.get("proxy-providers")):
        return
    names = [p["name"] for p in config["proxies"]]
    if MEASURE in names or GROUP in names or any(g.get("name") == MEASURE for g in groups):
        return
    g = choices[0]
    if (not g.get("url") or g.get("lazy", True) is not False or not g.get("proxies")
            or set(g) - {"name", "type", "url", "interval", "timeout", "expected-status", "lazy", "tolerance", "proxies"}
            or not set(g["proxies"]).issubset(names) or any(p.get("dialer-proxy") for p in config["proxies"])):
        return
    return g


def render(base, config, group, top, orders=None, *, flat=False, costs=None, until=0, reserves=None):
    # Replace only this YAML section. Do not round-trip credentials, DNS or
    # routing rules through different YAML implementations.
    groups = list(config["proxy-groups"])
    if top:
        fallback = {k: group[k] for k in ("name", "url", "interval", "timeout", "expected-status") if k in group}
        members = [config["proxies"][s["index"]-1]["name"] for s in top]
        fallback.update(type="fallback", lazy=True, proxies=members + [MEASURE])
        # Keep the sampler's index and the public order across expiry/refresh.
        index = groups.index(group)
        groups[index:index+1] = [dict(group, name=MEASURE, hidden=True), fallback]
    if orders:
        # A service may exclude some of the five shared HTTP winners. Keep
        # the other eligible measurements usable until their own deadline.
        backup = [s for s in reserves if s["latest_at"] + FRESH >= until] if flat and top and reserves else top
        sp.apply_groups(groups, group, config["proxies"], orders, backup, flat=flat, costs=costs, until=until)
    if len(groups) > 256:
        raise ValueError("too_many_groups")
    keys = [k for k, _ in yaml.compose(base, Loader=yaml.SafeLoader).value]
    i, = [i for i, k in enumerate(keys) if k.value == "proxy-groups"]
    start = keys[i].start_mark.index
    end = keys[i+1].start_mark.index if i+1 < len(keys) else len(base)
    # No LAN identifiers, private endpoints, device labels or raw samples in downloads.
    info = "# Viawisp home HTTP (ms) " + " ".join(
        f"#{s['index']} median={s['median_ms']} p95={s['p95_ms']} jitter={s['jitter_ms']} ok={s['success']}/{s['attempts']}"
        for s in top) + "\n"
    if not top:
        info = ""
    doc = base[:start] + info + yaml.safe_dump({"proxy-groups": groups}, sort_keys=False,
                                                allow_unicode=True, width=4096) + base[end:]
    if len(doc.encode()) > PROFILE_LIMIT or yaml.safe_load(doc) != {**config, "proxy-groups": groups}:
        raise ValueError("invalid_render")
    return doc


def base_groups(base, selected, *, config=None, top=None, costs=None, until=0, reserves=None):
    """Keep the layout stable without keeping an expired scene ranking."""
    config = config or yaml.safe_load(base)
    probe = target(config)
    supported = sp.selectors(config) if probe else {}
    orders = {k: [] for k in selected if k in supported}
    if not orders and not top:
        return None
    return render(base, config, probe, top or [], orders, flat=True, costs=costs, until=until, reserves=reserves)


def refresh_baseline(store, db, sid, body):
    # The publisher can replace the base between two schedule ticks.
    if not db.execute("SELECT 1 FROM flat_scenes WHERE sid=?", (sid,)).fetchone():
        return
    try:
        baseline = base_groups(body, sp.choices(db, sid))
        if baseline:
            delivered = emergency.edition(db, sid, baseline)
            encoded = store.cipher.encrypt(json.dumps(dict(rm.mapping(delivered), base_digest=rm.digest(body))).encode())
            db.execute("INSERT OR REPLACE INTO home_editions VALUES(?,?,?,?)",
                       (sid, rm.digest(delivered), int(time.time()), encoded))
            db.execute("UPDATE flat_scenes SET baseline=? WHERE sid=?", (baseline, sid))
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, yaml.YAMLError, HTTPException):
        # The profile trigger already invalidated the previous edition.
        return


def evidence(store, db, rid, sid, latest, base, active, dest):
    """Resolve a pinned pre-upgrade map only from the exact signed-in subscription."""
    fingerprint = latest["digest"]
    if fingerprint == rm.digest(base):
        return dest
    if active and fingerprint == rm.digest(active):
        return rm.mapping(active)
    current = db.execute("SELECT profile FROM delivered_subscriptions WHERE id=?", (sid,)).fetchone()
    if current and fingerprint == rm.digest(current[0]):
        return rm.mapping(current[0])
    pin = db.execute("SELECT mapping FROM router_maps WHERE rid=? AND digest=?", (rid, fingerprint)).fetchone()
    if not pin:
        return None
    data = json.loads(store.cipher.decrypt(pin[0]))
    if "identities" in data:
        return data
    for row in db.execute("SELECT body FROM versions WHERE sid=? ORDER BY version DESC LIMIT 20", (sid,)):
        archived = store.cipher.decrypt(row[0]).decode()
        if rm.digest(archived) == fingerprint:
            return rm.mapping(archived)
    return None


def ranking(history, source, dest, group_index, now):
    # An index never crosses a version boundary. Both sides must map to a
    # unique static connection and the same probe URL and expected HTTP status.
    test = dest["tests"][group_index]["test"]
    groups = [i+1 for i, item in enumerate(source["tests"]) if item and item["test"] == test
              and item["name"] in (GROUP, MEASURE)]
    if len(groups) != 1:
        return None, 0
    eligible_names = set(dest["groups"][group_index])
    pos = {i:j for i,j in sp.identities(source, dest).items() if dest["nodes"][j-1] in eligible_names}
    samples = defaultdict(dict)
    windows = 0
    for w in history:
        if w["incomplete"] or w["snapshots"] < 20 or w["finished"]-w["started"] < 300:
            continue
        windows += 1
        for p in w["points"]:
            if p["group"] != groups[0] or p["ms"] is None or not now-HORIZON <= p["at"] <= now:
                continue
            idx = pos.get(p["node"])
            if idx:
                samples[idx].setdefault(p["at"], p["ms"])
    rows = []
    for index, values in samples.items():
        s = rm.stats(index, values, now)
        if not s["eligible"] or s["success"] * 5 < s["attempts"] * 4:
            continue
        ordered = [ms for _, ms in sorted(values.items()) if ms]
        jitter = round(statistics.mean(abs(a-b) for a,b in zip(ordered, ordered[1:])), 1)
        rows.append(dict(index=index, jitter_ms=jitter, **{k:s[k] for k in
                         ("median_ms", "p95_ms", "attempts", "success", "latest_at")}))
    rows.sort(key=lambda s: (-s["success"]/s["attempts"], s["p95_ms"], s["median_ms"], s["jitter_ms"], s["index"]))
    return rows, windows


def context(db, rid):
    row = db.execute("""SELECT a.sid,a.revoked,s.paused,s.profile,h.rid,h.network,h.test,h.body,h.expires,h.checked,
                        h.report,m.version,b.pid,f.sid IS NOT NULL AS flat,f.baseline,
                        (SELECT rowid FROM measurements WHERE pid=b.pid ORDER BY measured DESC,rowid DESC LIMIT 1) tariff,
                        (SELECT max(finished) FROM router_windows WHERE rid=a.id) AS last
                        FROM router_agents a JOIN subscriptions s ON s.id=a.sid JOIN bindings b ON b.sid=a.sid
                        LEFT JOIN home_priority h ON h.sid=a.sid LEFT JOIN router_maps m ON m.rid=a.id
                        LEFT JOIN flat_scenes f ON f.sid=h.sid
                        WHERE a.id=?""", (rid,)).fetchone()
    if not row:
        raise HTTPException(404, "not_found")
    return row


def preview(store, db, rid, row, now, snapshot):
    sid = row["sid"]
    enabled = row["rid"] == rid
    active = enabled and bool(row["body"]) and row["expires"] >= now
    out = dict(router_id=rid, subscription_id=sid, enabled=enabled, serving=active,
               source_version=row["version"], measured_at=row["last"], valid_until=row["expires"] if active else None,
               eligible=0, windows=0, top=[], published=json.loads(row["report"]) if active else [])
    if row["revoked"] is not None or row["paused"]:
        return dict(out, reason="inactive"), None
    if row["rid"] and not enabled:
        return dict(out, reason="another_router"), None
    if not row["last"] or not 0 <= now-row["last"] <= FRESH:
        return dict(out, reason="stale"), None
    latest = rm.unpack(store, db.execute("SELECT payload FROM router_windows WHERE rid=? AND finished=?",
                                         (rid, row["last"])).fetchone())
    network = latest["network"]
    if network == "unknown" or enabled and network != row["network"]:
        return dict(out, reason="network_changed"), None
    if latest["incomplete"]:
        return dict(out, reason="partial"), None
    base = row["profile"]
    dest = rm.mapping(base)
    config = yaml.safe_load(base)
    group = target(config)
    if not group:
        return dict(out, reason="unsupported_group"), None
    index = config["proxy-groups"].index(group)
    test = dest["tests"][index]["test"]
    if enabled and row["test"] != test:
        return dict(out, reason="test_changed"), None
    source = evidence(store, db, rid, sid, latest, base, row["body"], dest)
    if not source:
        return dict(out, reason="unverified_map"), None
    history = []
    for rec in rm.windows(db, rid, now-HORIZON, now+1):
        w = rm.unpack(store, rec)
        if any(w[k] != latest[k] for k in ("network", "digest", "runtime")):
            break
        history.append(w)
    rows, out["windows"] = ranking(history, source, dest, index, now)
    if rows is None:
        return dict(out, reason="test_changed"), None
    snapshot.update(config=config, history=history, source=source, dest=dest, home_rows=rows)
    if not rows:
        return dict(out, reason="insufficient"), None
    top = rows[:LIMIT]
    out.update(reason="ready", top=top, eligible=len(rows))
    body = render(base, config, group, top)
    material = dict(network=network, test=test, body=body, source=source, fingerprint=latest["digest"],
                    expires=min(s["latest_at"] for s in top)+FRESH)
    return out, material


def update_selection(change, result, selected, reports, scopes):
    """A game calibration is consent for one measured scope, never all games."""
    updated = selected.copy()
    if not change:
        return updated
    conflict = HTTPException(409, "priority_plan_changed")
    kind = change.kind
    if change.layout:
        if (not change.enabled or kind or change.verified or not selected
                or change.layout == result.get("layout")
                or change.layout == "flat" and not all(reports[k]["supported"] for k in selected)):
            raise conflict
        return updated
    if change.verified and not (kind == "ps5" and change.enabled):
        raise conflict
    if not kind:
        if change.enabled == result["enabled"] or change.enabled and not result["top"]:
            raise conflict
    elif kind not in reports:
        raise conflict
    elif change.enabled:
        if not reports[kind]["supported"] or change.verified and not scopes[kind]:
            raise conflict
        if kind in selected and (not change.verified or reports[kind]["calibrated"]):
            raise conflict
        updated[kind] = scopes[kind] if change.verified else None
    elif kind in selected:
        del updated[kind]
    else:
        raise conflict
    return updated


def evaluate(store, rid, change=None, *, scheduled=False, preview_only=False):
    # CPU-heavy YAML work and decryptions take place outside the writer lock.
    now = int(time.time())
    with store.transaction(False) as db:
        db.execute("BEGIN")
        row = context(db, rid)
        sid = row["sid"]
        if scheduled and row["rid"] != rid:
            return
        selected = sp.choices(db, sid) if row["rid"] == rid else {}
        snapshot = {}
        try:
            result, material = preview(store, db, rid, row, now, snapshot)
        except (ValueError, KeyError, TypeError, IndexError, yaml.YAMLError, HTTPException):
            result = dict(router_id=rid, subscription_id=sid, enabled=row["rid"] == rid,
                          serving=False, reason="unsupported_group", eligible=0, windows=0, top=[], published=[])
            material = None
            snapshot.clear()
        reports, scopes, costs = {}, {}, {}
        if result["enabled"]:
            reports, scopes, costs = sp.inspect(store, db, sid, now, selected=selected, **(snapshot or
                dict(config=None, history=[], source=None, dest=None)))
            result["business"] = reports
            result["layout"] = "flat" if row["flat"] else "nested"
    revision = rm.digest(json.dumps([rid, sid, row["rid"], row["test"], row["network"],
                                     rm.digest(row["profile"]), row["pid"], row["tariff"], result, selected, scopes], sort_keys=True))
    if change is None and not scheduled:
        return dict(result, revision=revision)
    conflict = HTTPException(409, "priority_plan_changed")
    if change and (not change.confirm or change.revision != revision):
        raise conflict
    updated = update_selection(change, result, selected, reports, scopes)
    if preview_only:
        return result
    flat = bool(updated) and (change.layout == "flat" if change and change.layout else bool(row["flat"]))
    remove = change and not change.kind and not change.enabled
    # Keep the previous HTTP order only during warm-up of a new download.
    keep = result["reason"] == "insufficient" and result["windows"] < 3 and result["serving"]
    home = (dict(expires=material["expires"], top=result["top"]) if material else
            dict(expires=row["expires"], top=result["published"]) if keep else None)
    variants, maps = [], []
    if not remove:
        reserves = snapshot.get("home_rows") if flat else None
        baseline = row["baseline"] if flat else None
        home_body = material["body"] if material else row["body"] if keep else None
        if flat:
            try:
                config = snapshot.get("config")
                if baseline is None or selected != updated:
                    baseline = base_groups(row["profile"], updated, config=config)
                if home:
                    home_body = base_groups(row["profile"], updated, config=config,
                                            top=home["top"], costs=costs, until=home["expires"], reserves=reserves)
            except (ValueError, TypeError, KeyError, IndexError, AttributeError, yaml.YAMLError):
                if change and change.enabled:
                    raise conflict
                baseline = None
        elif keep and row["flat"]:
            config = snapshot["config"]
            home_body = render(row["profile"], config, target(config), home["top"])
        if snapshot and updated:
            config = snapshot["config"]
            try:
                for until, top, orders in sp.editions(updated, reports, scopes, home, now):
                    doc = render(row["profile"], config, target(config), top, orders,
                                 flat=flat, costs=costs, until=until, reserves=reserves)
                    variants.append((sid, until, doc, json.dumps(orders)))
            except (ValueError, yaml.YAMLError):
                if change and change.enabled:
                    raise conflict
                variants.clear()
        documents = [v[2] for v in variants] + [home_body, baseline]
        with store.transaction(False) as db:
            deliveries = [emergency.edition(db, sid, body) for body in dict.fromkeys(filter(None, documents))]
        for body in filter(None, deliveries):
            encrypted = store.cipher.encrypt(json.dumps(dict(rm.mapping(body), base_digest=rm.digest(row["profile"]))).encode())
            maps.append((sid, rm.digest(body), now, encrypted))
    with store.transaction() as db:
        if tuple(context(db, rid)) != tuple(row) or sp.choices(db, sid) != selected:
            raise conflict
        if remove:
            db.execute("DELETE FROM home_priority WHERE sid=? AND rid=?", (sid, rid))
            # The deletion trigger also revokes the associated service choices.
        elif material and material["expires"] >= int(time.time()):
            if not result["enabled"]:
                db.execute("INSERT INTO home_priority(sid,rid,network,test) VALUES(?,?,?,?)",
                           (sid, rid, material["network"], material["test"]))
            rm.save_map(store, db, rid, material["fingerprint"], row["version"], material["source"])
            db.execute("UPDATE home_priority SET checked=?,expires=?,body=?,report=? WHERE sid=?",
                       (row["last"], material["expires"], home_body, json.dumps(result["top"]), sid))
        elif not material and (scheduled or change.kind or change.layout):
            if keep:
                db.execute("UPDATE home_priority SET checked=?,body=? WHERE sid=?", (row["last"],home_body,sid))
            else:
                db.execute("UPDATE home_priority SET checked=?,expires=NULL,body=NULL,report=NULL WHERE sid=?",
                           (row["last"], sid))
        else:
            raise conflict
        if not remove:
            if flat:
                db.execute("INSERT OR REPLACE INTO flat_scenes VALUES(?,?)", (sid, baseline))
            elif row["flat"]:
                db.execute("DELETE FROM flat_scenes WHERE sid=?", (sid,))
            if updated != selected:
                db.execute("DELETE FROM scene_choices WHERE sid=?", (sid,))
                db.executemany("INSERT INTO scene_choices VALUES(?,?,?)",
                               [(sid, k, scope) for k,scope in updated.items()])
            db.execute("DELETE FROM scene_delivery WHERE sid=?", (sid,))
            db.executemany("INSERT INTO scene_delivery VALUES(?,?,?,?)", variants)
            db.executemany("INSERT OR REPLACE INTO home_editions VALUES(?,?,?,?)", maps)
            db.execute("""DELETE FROM home_editions WHERE sid=? AND digest NOT IN
                       (SELECT digest FROM home_editions WHERE sid=? ORDER BY created DESC,rowid DESC LIMIT 32)""",
                       (sid,sid))
    if change:
        return evaluate(store, rid)


def synchronize(store):
    with store.transaction(False) as db:
        sources = db.execute("""SELECT h.rid FROM home_priority h JOIN subscriptions s ON h.sid=s.id
                         WHERE s.paused=0 AND (h.checked IS NOT
                         (SELECT max(finished) FROM router_windows WHERE rid=h.rid)
                         OR h.expires<? OR EXISTS (SELECT 1 FROM scene_delivery d
                         WHERE d.sid=h.sid AND d.expires<?))""", (int(time.time()),int(time.time()))).fetchall()
    for item in sources:
        try:
            evaluate(store, item[0], scheduled=True)
        except HTTPException:
            # An enrollment or a publication changed during evaluation.
            continue
        except Exception:
            # The delivery view still expires independently. Never interrupt
            # the scheduler for unrelated subscriptions or log private data.
            print("Home priority evaluation unavailable", file=sys.stderr)
