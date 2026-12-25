"""Write-only router telemetry. Subscription ordering requires separate admin consent."""
import hashlib
import hmac
import json
import math
import re
import statistics
import time
from collections import defaultdict
from typing import Annotated, Literal

import yaml
import emergency
import router_diagnostics as diagnostics
import router_scenes
import scene_priority
import video_network
from extensions import BUSINESS, BusinessKind
from fastapi import HTTPException
from pydantic import Field, StringConstraints

from device_metrics import Digest, Millis, Strict
from measurements import node_id

RETENTION = 7 * 86400
SCHEMA = """
CREATE TABLE IF NOT EXISTS router_agents(
 id TEXT PRIMARY KEY, sid TEXT NOT NULL, token_hash TEXT UNIQUE, created INTEGER, revoked INTEGER);
CREATE TABLE IF NOT EXISTS router_sync(
 rid TEXT PRIMARY KEY, seen INTEGER NOT NULL, observed TEXT NOT NULL, base TEXT, last_match INTEGER);
CREATE TRIGGER IF NOT EXISTS router_sync_cleanup AFTER DELETE ON router_agents
 BEGIN DELETE FROM router_sync WHERE rid=OLD.id; END;
CREATE TABLE IF NOT EXISTS router_windows(
 rid TEXT, finished INTEGER, payload BLOB, PRIMARY KEY(rid,finished));
CREATE TABLE IF NOT EXISTS router_collection(
 rid TEXT PRIMARY KEY, generation INTEGER DEFAULT 0, mode TEXT DEFAULT 'standard',
 seconds INTEGER DEFAULT 300, report_choices INTEGER DEFAULT 0, seen INTEGER, health TEXT);
CREATE TRIGGER IF NOT EXISTS router_collection_cleanup AFTER DELETE ON router_agents
 BEGIN DELETE FROM router_collection WHERE rid=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS router_collection_revoke AFTER UPDATE OF revoked ON router_agents
 WHEN NEW.revoked IS NOT NULL BEGIN DELETE FROM router_collection WHERE rid=NEW.id; END;
CREATE TABLE IF NOT EXISTS download_probes(rid TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS download_cleanup AFTER DELETE ON router_collection
 BEGIN DELETE FROM download_probes WHERE rid=OLD.rid; END;
CREATE TABLE IF NOT EXISTS video_probes(rid TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS video_cleanup AFTER DELETE ON router_collection
 BEGIN DELETE FROM video_probes WHERE rid=OLD.rid; END;
CREATE INDEX IF NOT EXISTS router_expiry ON router_windows(finished);
CREATE TABLE IF NOT EXISTS router_maps(
 rid TEXT PRIMARY KEY, digest TEXT NOT NULL, version INTEGER, mapping BLOB NOT NULL);
CREATE TRIGGER IF NOT EXISTS router_map_cleanup AFTER DELETE ON router_agents
 BEGIN DELETE FROM router_maps WHERE rid=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS router_unbind AFTER DELETE ON bindings
 BEGIN DELETE FROM router_agents WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS router_rebind AFTER UPDATE OF pid ON bindings WHEN NEW.pid!=OLD.pid
 BEGIN DELETE FROM router_agents WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS router_cleanup AFTER DELETE ON router_agents
 BEGIN DELETE FROM router_windows WHERE rid=OLD.id; END;
"""

RouterId = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
Alias = Annotated[str, StringConstraints(pattern=r"^([0-9a-f]{16}|unknown)$")]
Counter = Annotated[int, Field(ge=0, le=2**53-1)]


class Collection(Strict):
    mode: Literal["standard", "latency", "paused"]
    seconds: Literal[300, 360]
    report_choices: bool = False
    video_probe: bool = False
    download_probe: bool = False


class CollectionChange(Collection):
    generation: int = Field(ge=0, le=2**53-1)
    confirm: bool


class Pulse(Strict):
    protocol: Literal[1]
    applied: int | None = Field(ge=0, le=2**53-1)
    queued: int = Field(ge=0, le=12)
    dropped: Counter
    recovered: Counter
    failures: Counter
    error: Literal["none", "memory", "configuration", "controller", "changed", "sampling",
                   "transport", "timeout", "server", "conflict", "invalid", "ack", "subscription_changed",
                   "invalid_time", "paused", "collection_changed", "invalid_group", "invalid_point", "older_context", "window_conflict"]
    last_error: Counter
    last_ack: Counter


def collection(db, rid):
    row = db.execute("SELECT * FROM router_collection WHERE rid=?", (rid,)).fetchone()
    desired = dict(generation=row["generation"], mode=row["mode"], seconds=row["seconds"],
                   report_choices=bool(row["report_choices"])) if row else dict(
        generation=0, mode="standard", seconds=300, report_choices=False)
    desired["video_probe"] = bool(db.execute("SELECT 1 FROM video_probes WHERE rid=?", (rid,)).fetchone())
    desired["download_probe"] = bool(db.execute("SELECT 1 FROM download_probes WHERE rid=?", (rid,)).fetchone())
    seen = row["seen"] if row else None
    health = json.loads(row["health"]) if seen else None
    link = "unknown" if not seen else "offline" if int(time.time()) - seen > 180 else "online"
    return dict(desired=desired, heartbeat=seen, link=link, health=health,
                applied=bool(health and health["applied"] == desired["generation"] and
                             (not desired["download_probe"] or health.get("download_supported"))))


def heartbeat(store, identity, data, download_supported=False, build=""):
    rid, key = identity
    with store.transaction() as db:
        # Re-check the credential under the write lock. A paused subscription
        # may still send liveness data, never samples or management requests.
        if not db.execute("SELECT 1 FROM router_agents WHERE id=? AND token_hash=? AND revoked IS NULL",
                          (rid, key)).fetchone():
            raise HTTPException(401, "unauthorized")
        health = data.model_dump()
        if metadata := diagnostics.collector_build(build):
            health["build"] = metadata
        if download_supported:
            health["download_supported"] = True
        db.execute("""INSERT INTO router_collection(rid,seen,health) VALUES(?,?,?)
                      ON CONFLICT(rid) DO UPDATE SET seen=excluded.seen,health=excluded.health""",
                   (rid, int(time.time()), json.dumps(health)))
        return dict(protocol=1, **collection(db, rid)["desired"])


def configure(store, rid, data):
    with store.transaction() as db:
        item = collection(db, rid)
        if not item["heartbeat"]:
            raise HTTPException(409, "collector_required")
        if (not data.confirm or item["desired"]["generation"] != data.generation or
                not db.execute("SELECT 1 FROM router_agents WHERE id=? AND revoked IS NULL", (rid,)).fetchone()):
            raise HTTPException(409, "plan_changed")
        db.execute("""UPDATE router_collection SET generation=generation+1,mode=?,seconds=?,report_choices=? WHERE rid=?""",
                   (data.mode, data.seconds, data.report_choices, rid))
        if data.mode == "standard" and item["desired"]["download_probe"] and "download_probe" not in data.model_fields_set:
            raise HTTPException(409, "download_setting_required")
        if data.download_probe:
            if data.mode != "standard" or not item["health"].get("download_supported"):
                raise HTTPException(409, "download_unsupported")
            db.execute("INSERT OR IGNORE INTO download_probes VALUES(?)", (rid,))
        else:
            db.execute("DELETE FROM download_probes WHERE rid=?", (rid,))
        if data.video_probe:
            if data.mode != "standard":
                raise HTTPException(422, "standard_required")
            db.execute("INSERT OR IGNORE INTO video_probes VALUES(?)", (rid,))
        else:
            db.execute("DELETE FROM video_probes WHERE rid=?", (rid,))
        return collection(db, rid)


class Enrollment(Strict):
    router_id: RouterId
    token_hash: Digest
    digest: Digest
    source_version: int | None = Field(None, ge=0)


class Match(Strict):
    digest: Digest
    router_id: RouterId | None = None
    include_names: bool = False


class Point(Strict):
    group: int = Field(ge=1, le=256)
    node: int = Field(ge=1, le=2000)
    at: int
    ms: Millis
    selected: bool


class Traffic(Strict):
    device: Alias
    topic: Literal["youtube", "psn", "game", "other"]
    protocol: Literal["tcp", "udp", "unknown"]
    exit: int = Field(ge=-1, le=2000)
    observations: int = Field(ge=1, le=65536)
    download: Counter
    upload: Counter


class VideoCheck(Strict):
    node: int = Field(ge=1, le=2000)
    ms: int = Field(ge=0, le=4000)


class Download(Strict):
    state: Literal["ok", "unavailable", "unverified", "failed"]
    node: int | None = Field(None, ge=1, le=2000)
    bytes: Literal[2097152] | None = None
    first_ms: int | None = Field(None, ge=1, le=13000)
    transfer_ms: int | None = Field(None, ge=1, le=13000)


class Window(Strict):
    download: Download | None = None
    video_checks: list[VideoCheck] | None = Field(None, max_length=3)
    digest: Digest
    runtime: Digest
    network: Alias
    started: int
    finished: int
    snapshots: int = Field(ge=0, le=128)
    available_kib: int = Field(ge=0, le=2**40)
    rss_kib: int = Field(ge=0, le=2**32)
    incomplete: bool
    points: list[Point] = Field(max_length=2048)
    traffic: list[Traffic] = Field(max_length=128)
    generation: Counter | None = None
    choices: dict[BusinessKind, Annotated[int, Field(ge=1, le=2000)]] | None = None
    observing_since: int | None = Field(None, ge=1)
    scenes: list[router_scenes.Scene] | None = Field(None, max_length=len(BUSINESS))


def prune(db, now):
    db.execute("DELETE FROM home_editions WHERE created<?", (now - RETENTION,))
    db.execute("DELETE FROM router_windows WHERE finished<?", (now - RETENTION,))
    db.execute("DELETE FROM router_agents WHERE revoked<?", (now - RETENTION,))


def digest(body):
    return hashlib.sha256(body.encode()).hexdigest()


def mapping(body):
    # No credentials or raw test URLs in the encrypted telemetry map.
    try:
        config = yaml.safe_load(body)
        nodes = [n["name"] for n in config["proxies"]]
        if not 0 < len(nodes) <= 2000 or not all(isinstance(n, str) for n in nodes) or len(set(nodes)) != len(nodes):
            raise ValueError()
        groups = [g.get("proxies", []) if g.get("type") == "url-test" else []
                  for g in config.get("proxy-groups", [])]
        if any(not isinstance(g, list) or not all(isinstance(n, str) for n in g) for g in groups):
            raise ValueError()
        identities = [node_id(p) if not emergency.is_emergency(p) and p.get("server") and p.get("port") and p.get("type")
                      and not p.get("dialer-proxy") else None for p in config["proxies"]]
        tests = [dict(name=g["name"], test=digest(json.dumps([g["url"], g.get("expected-status"), g.get("timeout")])))
                 if g.get("type") == "url-test" and g.get("url") else None
                 for g in config.get("proxy-groups", [])]
        return dict(nodes=nodes, groups=groups, identities=identities, tests=tests)
    except (yaml.YAMLError, KeyError, AttributeError, TypeError, ValueError):
        raise HTTPException(409, "unsupported_publication") from None


def edition(store, db, sid, fingerprint):
    # Downloads can change between the router refresh and its next report.
    # Only accept an exact mapping from the same subscription.
    old = db.execute("SELECT mapping FROM home_editions WHERE sid=? AND digest=? AND created>=?",
                     (sid, fingerprint, int(time.time()) - RETENTION)).fetchone()
    if old:
        return json.loads(store.cipher.decrypt(old[0]))
    base = db.execute("SELECT profile FROM subscriptions JOIN home_priority ON sid=id WHERE id=?", (sid,)).fetchone()
    if base and digest(base[0]) == fingerprint:
        return mapping(base[0])
    # A registered router can stay on the same delivered edition for longer
    # than the short cache. Its exact pinned map remains authoritative.
    existing = db.execute("""SELECT m.mapping FROM router_maps m JOIN router_agents a ON m.rid=a.id
                             WHERE a.sid=? AND a.revoked IS NULL AND m.digest=? AND m.version IS NULL LIMIT 1""",
                          (sid, fingerprint)).fetchone()
    if existing:
        data = json.loads(store.cipher.decrypt(existing[0]))
        if any(t and t["name"] == "家庭测速" for t in data.get("tests", [])):
            return data
    return None


def match(store, sid, data):
    def matched(names, **source):
        # The admin client resolves the two live choices locally. The server
        # never needs their selected indices or the router's control endpoint.
        result = dict(matched=True, digest=data.digest, count=len(names), **source)
        if data.include_names:
            result["nodes"] = names
        return result

    with store.transaction(False) as db:
        row = db.execute("""SELECT profile FROM delivered_subscriptions JOIN bindings ON sid=id
                            WHERE id=? AND paused=0""", (sid,)).fetchone()
        if not row:
            raise HTTPException(404, "not_found")
        if data.router_id:
            pin = db.execute("""SELECT mapping FROM router_maps JOIN router_agents ON rid=id
                                WHERE rid=? AND sid=? AND digest=? AND revoked IS NULL""",
                             (data.router_id, sid, data.digest)).fetchone()
            if pin:
                return dict(digest=data.digest, nodes=json.loads(store.cipher.decrypt(pin[0]))["nodes"])
            return dict(matched=False)
        prior = edition(store, db, sid, data.digest)
        if prior:
            return matched(prior["nodes"], edition=True)
        for version, encrypted in db.execute(
                "SELECT version,body FROM versions WHERE sid=? ORDER BY version DESC LIMIT 20", (sid,)):
            body = store.cipher.decrypt(encrypted).decode()
            if digest(body) == data.digest:
                return matched(mapping(body)["nodes"], version=version)
    return dict(matched=False)


def last_selection(store, rid, names):
    with store.transaction(False) as db:
        db.execute("BEGIN")
        policy = collection(db, rid)["desired"]
        if not policy["report_choices"] or policy["mode"] == "paused":
            return dict(state="disabled")
        row = db.execute("""SELECT w.payload,m.mapping,m.digest FROM router_windows w
                         JOIN router_maps m ON m.rid=w.rid JOIN router_agents a ON a.id=w.rid
                         JOIN subscriptions s ON s.id=a.sid WHERE a.revoked IS NULL AND s.paused=0
                         AND w.rid=? ORDER BY w.finished DESC LIMIT 1""", (rid,)).fetchone()
        if not row:
            return dict(state="missing")
        w = unpack(store, row)
        if (w.get("generation", 0) != policy["generation"] or w["digest"] != row["digest"]
                or not w.get("choices")):
            return dict(state="missing")
        nodes = json.loads(store.cipher.decrypt(row["mapping"]))["nodes"]
        picks = {k:dict(source_index=i, **({"name":nodes[i-1]} if names else {}))
                 for k,i in w["choices"].items()}
        return dict(state="stale" if time.time()-w["finished"]>900 else "sample",
                    sampled_at=w["finished"], selections=picks)


def save_map(store, db, rid, fingerprint, version, config):
    db.execute("INSERT OR REPLACE INTO router_maps VALUES(?,?,?,?)",
               (rid, fingerprint, version, store.cipher.encrypt(json.dumps(config).encode())))


def enroll(store, sid, data):
    with store.transaction() as db:
        row = db.execute("""SELECT profile FROM delivered_subscriptions JOIN bindings ON sid=id
                            WHERE id=? AND paused=0""", (sid,)).fetchone()
        if not row:
            raise HTTPException(409, "subscription_changed")
        body = row[0]
        if data.source_version:
            archived = db.execute("SELECT body FROM versions WHERE sid=? AND version=?",
                                  (sid, data.source_version)).fetchone()
            if not archived:
                raise HTTPException(409, "subscription_changed")
            body = store.cipher.decrypt(archived[0]).decode()
        selected = mapping(body) if digest(body) == data.digest else (
            edition(store, db, sid, data.digest) if data.source_version == 0 else None)
        if not selected:
            raise HTTPException(409, "subscription_changed")
        db.execute("INSERT INTO router_agents VALUES(?,?,?,?,NULL)",
                   (data.router_id, sid, data.token_hash, int(time.time())))
        if data.source_version is not None:
            save_map(store, db, data.router_id, data.digest, data.source_version or None, selected)
    return dict(router_id=data.router_id, state="registered")


def revoke(store, rid):
    with store.transaction() as db:
        db.execute("DELETE FROM router_maps WHERE rid=?", (rid,))
        db.execute("""UPDATE router_agents SET token_hash=NULL,revoked=coalesce(revoked,?)
                      WHERE id=?""", (int(time.time()), rid))
    return dict(router_id=rid, state="revoked")


def authorize(store, header):
    if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", header):
        raise HTTPException(401, "unauthorized")
    key = digest(header[7:])
    with store.transaction(False) as db:
        row = db.execute("SELECT id FROM router_agents WHERE token_hash=?", (key,)).fetchone()
    if not row:
        raise HTTPException(401, "unauthorized")
    return row[0], key


def binding(db, rid, key):
    row = db.execute("""SELECT token_hash,profile,paused,m.digest,m.mapping,a.sid FROM router_agents a
                        JOIN delivered_subscriptions s ON s.id=a.sid LEFT JOIN router_maps m ON m.rid=a.id
                        WHERE a.id=?""", (rid,)).fetchone()
    if not row or not hmac.compare_digest(row["token_hash"] or "", key):
        raise HTTPException(401, "unauthorized")
    if row["paused"]:
        raise HTTPException(409, "paused")
    return row["profile"], row["digest"], row["mapping"], row["sid"]


def validate(config, data, now):
    if not (now - 3600 <= data.finished <= now + 60 and 0 <= data.finished - data.started <= 420):
        raise HTTPException(422, "invalid_time")
    if data.snapshots == 0 and (not data.incomplete or data.traffic):
        raise HTTPException(422, "invalid_snapshot")
    nodes, groups = config["nodes"], config["groups"]
    if data.download:
        probe = data.download
        numeric = [probe.node, probe.bytes, probe.first_ms, probe.transfer_ms]
        if (data.incomplete or data.network == "unknown" or data.snapshots < 20 or data.finished - data.started < 300
                or (probe.state == "ok" and (not all(numeric) or probe.node > len(nodes)))
                or (probe.state != "ok" and any(numeric))):
            raise HTTPException(422, "invalid_point")
    if data.video_checks and (len({v.node for v in data.video_checks}) != len(data.video_checks)
                              or any(v.node > len(nodes) for v in data.video_checks)):
        raise HTTPException(422, "invalid_point")
    if any(i > len(nodes) for i in (data.choices or {}).values()):
        raise HTTPException(422, "invalid_exit")
    if any(t.exit > len(nodes) for t in data.traffic):
        raise HTTPException(422, "invalid_exit")
    if data.observing_since is not None and (data.observing_since > data.finished or data.scenes):
        raise HTTPException(422, "invalid_observation")
    kinds = set()
    for scene in data.scenes or []:
        if (scene.kind in kinds or max(scene.nodes) > len(nodes) or scene.changed_at > data.finished or
                scene.measured_at and not data.finished - 3600 <= scene.measured_at <= data.finished):
            raise HTTPException(422, "invalid_scene")
        kinds.add(scene.kind)
    seen = set()
    selected = set()
    members = {}
    for p in data.points:
        if (not data.finished - 600 <= p.at <= data.finished or p.node > len(nodes) or
                p.group > len(groups) or (p.group, p.node) in seen or p.selected and p.group in selected):
            raise HTTPException(422, "invalid_point")
        if p.group not in members:
            members[p.group] = set(groups[p.group - 1])
        if nodes[p.node - 1] not in members[p.group]:
            raise HTTPException(422, "invalid_group")
        seen.add((p.group, p.node))
        if p.selected:
            selected.add(p.group)


def ingest(store, identity, data):
    rid, key = identity
    now = int(time.time())
    with store.transaction(False) as db:
        context = binding(db, rid, key)
    body, pinned, encrypted, sid = context
    if pinned == data.digest:
        config = json.loads(store.cipher.decrypt(encrypted))
    elif digest(body) == data.digest:
        config = mapping(body)
    else:
        with store.transaction(False) as db:
            config = edition(store, db, sid, data.digest)
        if not config:
            raise HTTPException(409, "subscription_changed")
    validate(config, data, now)
    encoded = data.model_dump_json(exclude_none=True).encode()
    with store.transaction() as db:
        if binding(db, rid, key) != context:
            raise HTTPException(409, "subscription_changed")
        policy = collection(db, rid)["desired"]
        if (policy["mode"] == "paused" or policy["mode"] == "latency" and (data.traffic or data.scenes or data.observing_since)
                or data.download and (not policy["download_probe"] or policy["mode"] != "standard")
                or data.video_checks and not policy["video_probe"]
                or data.choices and not policy["report_choices"]
                or (data.generation or 0) != policy["generation"]):
            raise HTTPException(409, "collection_changed")
        prior = db.execute("""SELECT finished,payload FROM router_windows
                              WHERE rid=? AND finished BETWEEN ? AND ?""",
                           (rid, data.finished - 59, data.finished + 59)).fetchone()
        if prior:
            if prior[0] != data.finished or store.cipher.decrypt(prior[1]) != encoded:
                raise HTTPException(409, "window_conflict")
        else:
            if pinned != data.digest and (pinned or data.choices or digest(body) != data.digest or
                    db.execute("SELECT 1 FROM home_priority WHERE sid=?", (sid,)).fetchone()):
                last = db.execute("SELECT max(finished) FROM router_windows WHERE rid=?", (rid,)).fetchone()[0]
                if last and data.finished <= last:
                    raise HTTPException(409, "older_context")
                save_map(store, db, rid, data.digest, None, config)
            db.execute("INSERT INTO router_windows VALUES(?,?,?)",
                       (rid, data.finished, store.cipher.encrypt(encoded)))
            # Record positive evidence only. Upload time cannot establish when a
            # client downloaded its profile. Never let offline retries rewind it.
            exact = digest(body) == data.digest
            base = digest(db.execute("SELECT profile FROM subscriptions WHERE id=?", (sid,)).fetchone()[0]) if exact else None
            db.execute("""INSERT INTO router_sync VALUES(?,?,?,?,?) ON CONFLICT(rid) DO UPDATE SET
                          seen=excluded.seen,observed=excluded.observed,
                          base=CASE WHEN observed=excluded.observed THEN coalesce(excluded.base,base) ELSE excluded.base END,
                          last_match=coalesce(excluded.last_match,last_match) WHERE excluded.seen>seen""",
                       (rid, data.finished, data.digest, base, data.finished if exact else None))
            # Do not serve a ranking from a different home network during
            # the interval before the next scheduler tick. Ignore late retries.
            db.execute("""UPDATE home_priority SET body=NULL,report=NULL,expires=NULL
                       WHERE rid=? AND (network!=? OR ?) AND NOT EXISTS
                       (SELECT 1 FROM router_windows WHERE rid=? AND finished>?)""",
                       (rid, data.network, data.incomplete, rid, data.finished))
            scene_priority.invalidate(db, rid, data, now)
    receipt = dict(accepted=data.finished)
    if (policy["video_probe"] and not data.incomplete and data.finished >= now-60
            and data.finished-data.started >= 300):
        with store.transaction(False) as db:
            receipt["video_nodes"] = video_network.candidates(store, db, sid, config, data, now, scene_priority.service_node)
    if data.scenes:
        receipt["advice"] = router_scenes.advice(store, rid, json.loads(encoded), now)
    return receipt


def unpack(store, row):
    return json.loads(store.cipher.decrypt(row["payload"]))


def status(store):
    now = int(time.time())
    result = []
    with store.transaction(False) as db:
        for row in db.execute("""SELECT a.*,s.profile,s.paused,m.digest,m.version FROM router_agents a
                                 JOIN delivered_subscriptions s ON s.id=a.sid LEFT JOIN router_maps m ON m.rid=a.id
                                 ORDER BY created DESC"""):
            last = db.execute("""SELECT * FROM router_windows WHERE rid=? AND finished>=?
                                 ORDER BY finished DESC LIMIT 1""", (row["id"], now - RETENTION)).fetchone()
            w = unpack(store, last) if last else {}
            current = digest(row["profile"]) == w.get("digest") if w else None
            state = ("revoked" if row["revoked"] else "paused" if row["paused"] else
                     "waiting" if not w and now - row["created"] <= 900 else
                     "stale" if not w or now - w["finished"] > 900 else
                     "version_mismatch" if not current and row["digest"] != w["digest"] else
                     "partial" if w["incomplete"] or w["network"] == "unknown" else "healthy")
            result.append(dict(router_id=row["id"], subscription_id=row["sid"], state=state,
                               publication_current=current, source_version=row["version"],
                               last_sample=w.get("finished"), rss_kib=w.get("rss_kib"),
                               available_kib=w.get("available_kib"), snapshots=w.get("snapshots"),
                               delay_nodes=len(w.get("points", [])), collection=collection(db, row["id"])))
    return result


def stats(node, samples, now):
    latest = max(samples)
    good = sorted(n for n in samples.values() if n)
    return dict(source_index=node, attempts=len(samples), success=len(good),
                latest_at=latest, latest_ms=samples[latest] or None,
                median_ms=statistics.median(good) if good else None,
                p95_ms=good[math.ceil(.95*len(good))-1] if good else None,
                eligible=bool(samples[latest] and len(good) >= 3 and 0 <= now - latest <= 900))


def windows(db, rid, since, before):
    # Release SQLite's read lock before decrypting or processing a batch. A week-long
    # analysis must not stall the subscription publisher or concurrent reports.
    while True:
        batch = db.execute("""SELECT finished,payload FROM router_windows
                              WHERE rid=? AND finished>=? AND finished<?
                              ORDER BY finished DESC LIMIT 32""", (rid, since, before)).fetchall()
        if not batch:
            return
        yield from batch
        before = batch[-1]["finished"]


def quality_report(downloads, video, now, reason):
    # Observational diagnostics only. No delivery or ranking code reads this report.
    checks = []
    for index, samples in video.items():
        successes = [ms for _, ms in samples if ms]
        deltas = [abs(a[1]-b[1]) for a, b in zip(samples, samples[1:]) if a[1] and b[1]]
        checks.append(dict(source_index=index, latest_at=samples[0][0], attempts=len(samples),
                           successes=len(successes), median_ms=statistics.median(successes) if successes else None,
                           jitter_ms=statistics.median(deltas) if deltas else None,
                           fresh=not reason and 0 <= now-samples[0][0] <= 3600))
    return dict(downloads=downloads, youtube=checks[:40], playback_verified=False)


def publication(store, binding, observed):
    """Resolve only exact content from this subscription, never names or order."""
    base, delivered = digest(binding["base"]), digest(binding["profile"])
    current = mapping(binding["base"])
    archived = None
    if observed == base:
        source = current
    elif observed == delivered:
        source = mapping(binding["profile"])
    elif observed == binding["digest"] and binding["mapping"]:
        source = json.loads(store.cipher.decrypt(binding["mapping"]))
        archived = binding["version"]
    else:
        source = None
    if not binding["revoked"] and (not source or "identities" not in source):
        # A legacy collector may never have pinned a map. Only read history on
        # a miss, outside the publication transaction, capped by retention.
        with store.transaction(False) as db:
            for version, encrypted in db.execute(
                    "SELECT version,body FROM versions WHERE sid=? ORDER BY version DESC LIMIT 20", (binding["sid"],)):
                old = store.cipher.decrypt(encrypted).decode()
                if digest(old) == observed:
                    source, archived = mapping(old), version
                    break
    if source and observed == binding["observed"] and binding["origin"]:
        source = dict(source, base_digest=binding["origin"])
    sync = diagnostics.synchronization(base, delivered, observed, source, current, archived,
                                       binding["last_match"], binding["updated_at"])
    expected = {}
    if source:
        nodes = set(source["nodes"])
        for i, members in enumerate(source["groups"], 1):
            size = len(nodes.intersection(members))
            if size:
                expected[i] = size
    return sync, expected


def analyze(store, rid, hours, limit):
    now = int(time.time())
    since = now - hours * 3600
    groups = defaultdict(lambda: defaultdict(dict))
    activity = defaultdict(lambda: [0, 0, 0])
    current = {}
    downloads, video = [], defaultdict(list)
    used = excluded = partial = seconds = 0
    scope = None
    with store.transaction(False) as db:
        generation = collection(db, rid)["desired"]["generation"]
        for row in windows(db, rid, since, now + 61):
            w = unpack(store, row)
            context = w["digest"], w["runtime"], w["network"]
            if not scope:
                scope, last, w_latest_incomplete = context, w["finished"], w["incomplete"]
            if scope != context or (used and scope[2] == "unknown"):
                excluded += 1
                continue
            used += 1
            if w["network"] != "unknown" and not w["incomplete"] and w.get("generation", 0) == generation:
                sample = w.get("download")
                if sample and len(downloads) < 24:
                    point = dict(state=sample["state"], measured_at=w["finished"])
                    if sample["state"] == "ok":
                        point.update(source_index=sample["node"], first_ms=sample["first_ms"],
                                     transfer_ms=sample["transfer_ms"], bytes=sample["bytes"],
                                     mbps=round(sample["bytes"] * 8 / sample["transfer_ms"] / 1000, 2))
                    downloads.append(point)
                for check in w.get("video_checks") or []:
                    video[check["node"]].append((w["finished"], check["ms"]))
            partial += w["incomplete"]
            seconds += w["finished"] - w["started"]
            for p in w["points"]:
                if p["at"] >= since:
                    groups[p["group"]][p["node"]].setdefault(p["at"], p["ms"])
                if used == 1 and p["selected"]:
                    current[p["group"]] = p["node"]
            for t in w["traffic"]:
                counts = activity[t["device"], t["topic"], t["protocol"], t["exit"]]
                counts[0] += t["observations"]
                counts[1] += t["download"]
                counts[2] += t["upload"]
        binding = db.execute("""SELECT s.profile,s.paused,a.revoked,a.sid,m.digest,m.version,m.mapping,
                                b.profile AS base,b.updated_at,r.observed,r.base AS origin,r.last_match
                                FROM router_agents a JOIN subscriptions b ON b.id=a.sid
                                JOIN delivered_subscriptions s ON a.sid=s.id LEFT JOIN router_maps m ON m.rid=a.id
                                LEFT JOIN router_sync r ON r.rid=a.id
                                WHERE a.id=?""", (rid,)).fetchone()
        if not binding:
            raise HTTPException(404, "not_found")
    if not scope:
        return dict(status="missing", groups=[], activity=[], sync=None,
                    network_health=diagnostics.health([], "missing", False, 0, 0))
    is_current = scope[0] == digest(binding["profile"])
    reason = ("revoked" if binding["revoked"] else "paused" if binding["paused"] else
              "version_mismatch" if not is_current and scope[0] != binding["digest"] else
              "network_unknown" if scope[2] == "unknown" else "stale" if not 0 <= now-last <= 900 else None)
    for sample in downloads:
        sample["fresh"] = not reason and 0 <= now-sample["measured_at"] <= 4200
    # Old or unsupported maps must never invalidate the existing latency report.
    try:
        sync, expected = publication(store, binding, scope[0])
    except HTTPException:
        sync, expected = None, {}
    output, checks = [], []
    for group, nodes in sorted(groups.items()):
        rows = [stats(index, samples, now) for index, samples in nodes.items()]
        checks.append(diagnostics.group_health(group, rows, expected.get(group), now))
        eligible = sorted((n for n in rows if n["eligible"]),
                          key=lambda n: (-n["success"]/n["attempts"], n["p95_ms"], n["median_ms"], n["source_index"]))
        output.append(dict(group=group, observed=len(rows), failed_latest=sum(not n["latest_ms"] for n in rows),
                           current=next((n for n in rows if n["source_index"] == current.get(group)), None),
                           best=[] if reason else eligible[:limit]))
    for group in sorted(expected.keys()-groups.keys()):
        checks.append(diagnostics.group_health(group, [], expected[group], now))
    traffic = [dict(device=device, topic=topic, protocol=protocol, exit=exit_index,
                    observations=n, download_bytes=down, upload_bytes=up)
               for (device, topic, protocol, exit_index), (n, down, up) in activity.items()]
    traffic.sort(key=lambda entry: -entry["download_bytes"])
    return dict(status=reason or ("available" if any(g["best"] for g in output) else "insufficient"),
                publication_current=is_current, source_version=binding["version"],
                digest=scope[0], measured_at=last, windows=used, other_contexts=excluded, partial=partial,
                quality=quality_report(downloads, video, now, reason), sync=sync,
                network_health=diagnostics.health(checks, reason, w_latest_incomplete, used, excluded),
                covered_seconds=seconds, groups=output, activity=traffic[:40], omitted=max(0, len(traffic)-40))
