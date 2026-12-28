"""Stage source membership, then commit it with the verified publication.

Only identifiers and revision fingerprints are persisted here. URLs stay in the
encrypted source library. A failed attempt never becomes a scheduler input.
"""
import hashlib
import json

from build_diagnostics import BuildFailure, diagnostic, source_stats

SCHEMA = """
CREATE TABLE IF NOT EXISTS source_admissions(
 job TEXT PRIMARY KEY, source TEXT NOT NULL, target_pid TEXT NOT NULL,
 guard TEXT NOT NULL, accepted TEXT, scheduled INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS publication_proofs(
 sid TEXT PRIMARY KEY, job TEXT NOT NULL, revision TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS invalidate_publication AFTER UPDATE OF profile ON subscriptions
 BEGIN DELETE FROM publication_proofs WHERE sid=NEW.id; END;
CREATE TRIGGER IF NOT EXISTS forget_publication AFTER DELETE ON subscriptions
 BEGIN DELETE FROM publication_proofs WHERE sid=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS forget_binding AFTER DELETE ON bindings
 BEGIN DELETE FROM publication_proofs WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS reset_publication AFTER UPDATE OF pid ON bindings WHEN NEW.pid!=OLD.pid
 BEGIN DELETE FROM publication_proofs WHERE sid=OLD.sid; END;
"""


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def source_key(db, key):
    row = db.execute("SELECT name, secret FROM sources WHERE id=?", (key,)).fetchone()
    return [key, row[0], hashlib.sha256(row[1]).hexdigest()] if row else None


def revision(db, sid):
    row = db.execute("""SELECT p.spec,s.token FROM bindings b JOIN profiles p ON b.pid=p.id
                        JOIN subscriptions s ON b.sid=s.id WHERE b.sid=? AND s.paused=0""", (sid,)).fetchone()
    if row:
        spec = json.loads(row[0])
        return fingerprint([sid, row["token"], spec, [source_key(db, k) for k in spec["sources"]]])


def guard(db, sid, pid, source, target_pid):
    # Owner changes can require a different fork and newly registered routers
    # must never be removed under an old preview.
    owners = list(r[0] for r in db.execute("SELECT sid FROM bindings WHERE pid=? ORDER BY sid", (pid,)))
    current = db.execute("SELECT name,profile FROM subscriptions WHERE id=?", (sid,)).fetchone()
    routers = [r[0] for r in db.execute("SELECT id FROM router_agents WHERE sid=? ORDER BY id", (sid,))]
    fork_taken = target_pid != pid and bool(db.execute("SELECT 1 FROM profiles WHERE id=?", (target_pid,)).fetchone())
    return fingerprint([revision(db, sid), source_key(db, source), owners, routers, fork_taken,
                        current and [current[0], hashlib.sha256(current[1].encode()).hexdigest()]])


def stage(db, job, sid, pid, source, target_pid):
    db.execute("INSERT INTO source_admissions(job,source,target_pid,guard) VALUES(?,?,?,?)",
               (job, source, target_pid, guard(db, sid, pid, source, target_pid)))


def active(db, sid):
    return db.execute("""SELECT id FROM jobs WHERE sid=? AND kind IN ('source_add','source_detach')
                         AND state IN ('queued','running')""", (sid,)).fetchone()


def resume_scheduled(db, enqueue):
    # Preflight already refreshes the entire subscription if it succeeds.
    # Replay ONLY a due scheduler tick missed during a failed preflight, never
    # the source addition itself. A later refresh or a changed binding wins.
    for row in db.execute("""SELECT j.id,j.sid,j.pid,j.state,j.rowid AS sequence FROM source_admissions a
                             JOIN jobs j ON j.id=a.job WHERE a.scheduled=1
                             AND j.state NOT IN ('queued','running')""").fetchall():
        db.execute("UPDATE source_admissions SET scheduled=0 WHERE job=?", (row["id"],))
        if row["state"] != "failed":
            continue
        due = db.execute("""SELECT 1 FROM bindings b JOIN subscriptions s ON b.sid=s.id
                            JOIN profiles p ON p.id=b.pid WHERE b.sid=? AND b.pid=? AND s.paused=0
                            AND json_extract(p.spec,'$.interval_hours')>0
                            AND NOT EXISTS (SELECT 1 FROM jobs WHERE sid=b.sid AND rowid>?)""",
                         (row["sid"], row["pid"], row["sequence"])).fetchone()
        if due:
            enqueue(db, "refresh", row["pid"], row["sid"])


def candidate(db, job, spec):
    row = db.execute("SELECT * FROM source_admissions WHERE job=?", (job["id"],)).fetchone()
    if not row or row["guard"] != guard(db, job["sid"], job["pid"], row["source"], row["target_pid"]):
        raise BuildFailure(diagnostic("inputs_changed"))
    if job["kind"] == "source_detach":
        remaining = [key for key in spec["sources"] if key != row["source"]]
        if not remaining or len(remaining) != len(spec["sources"]) - 1:
            raise BuildFailure(diagnostic("inputs_changed"))
        return dict(spec, id=row["target_pid"], sources=remaining)
    return dict(spec, id=row["target_pid"], sources=[*spec["sources"], row["source"]])


def check_contribution(sources, summary):
    rows = summary.get("sources", [])
    index = len(sources)
    if len(rows) != index or any(row.get("name") != src["name"] for row, src in zip(rows, sources)):
        raise BuildFailure(diagnostic("source_unverified", index))
    info = source_stats(rows[-1])
    if info.get("state") != "online":
        reason = "source_cached" if info.get("state") == "cache" else "source_unavailable"
    elif info.get("passed", 0) > 0:
        if (all(key in info for key in ("received", "malformed", "candidates", "excluded", "duplicates",
                                         "unique", "isolated", "tested", "unreachable", "filtered"))
                and info["received"] == info["malformed"] + info["candidates"]
                and info["candidates"] == info["excluded"] + info["duplicates"] + info["unique"]
                and info["unique"] == info["isolated"] + info["tested"]
                and info["tested"] == info["unreachable"] + info["filtered"] + info["passed"]
                and all((s.get("state") in ("online", "cache") and "passed" in source_stats(s))
                        or (s.get("state") == "missing" and s.get("passed", 0) == 0) for s in rows)
                and sum(s.get("passed", 0) for s in rows) == summary.get("passed")):
            return
        reason = "source_unverified"
    elif info.get("candidates") == 0:
        reason = "source_empty"
    elif info.get("isolated") and info.get("tested") == 0:
        reason = "source_all_invalid"
    elif info.get("unique") == 0 and info.get("duplicates"):
        reason = "source_duplicate"
    elif info.get("filtered") or info.get("excluded"):
        reason = "source_filtered"
    elif info.get("tested"):
        reason = "source_unreachable"
    else:
        reason = "source_unverified"
    raise BuildFailure(diagnostic(reason, index), rows)


def activate(db, job, spec):
    # Must run after the second guard check, inside the publication transaction.
    pid, sid = job["pid"], job["sid"]
    due = db.execute("SELECT due FROM profiles WHERE id=?", (pid,)).fetchone()[0]
    if spec["id"] == pid:
        db.execute("UPDATE profiles SET spec=? WHERE id=?", (json.dumps(spec), pid))
    else:
        db.execute("INSERT INTO profiles VALUES(?,?,?)", (spec["id"], json.dumps(spec), due))
        db.execute("UPDATE bindings SET pid=? WHERE sid=? AND pid=?", (spec["id"], sid, pid))


def published(store, db, job, sid, spec, body, summary):
    # A successfully returned write is not proof of replacement. Check the
    # stored baseline before recording a receipt for its delivered edition.
    saved = db.execute("""SELECT s.profile,b.summary,p.spec FROM subscriptions s JOIN bindings b ON s.id=b.sid
                          JOIN profiles p ON b.pid=p.id WHERE s.id=? AND s.paused=0 AND b.pid=?""",
                       (sid, spec["id"])).fetchone()
    if (not saved or saved["profile"] != body or json.loads(saved["summary"] or "{}") != summary
            or json.loads(saved["spec"]) != spec):
        raise BuildFailure(diagnostic("publish_failed"))
    current = revision(db, sid)
    db.execute("INSERT OR REPLACE INTO publication_proofs VALUES(?,?,?)", (sid, job["id"], current))
    if job["kind"] not in ("source_add", "source_detach"):
        return
    from changes import digest, projection
    db.execute("UPDATE source_admissions SET accepted=? WHERE job=?", (current, job["id"]))
    record = db.execute("SELECT undo FROM task_receipts WHERE job=?", (job["id"],)).fetchone()
    if record and record[0]:
        undo = json.loads(store.cipher.decrypt(record[0]))
        undo["guard"] = digest(projection(db))
        db.execute("UPDATE task_receipts SET undo=? WHERE job=?",
                   (store.cipher.encrypt(json.dumps(undo).encode()), job["id"]))


def receipt(db, result, job):
    row = db.execute("SELECT * FROM source_admissions WHERE job=?", (result["job"],)).fetchone()
    if not row:  # Legacy, immediately bound operation. No evidence of preflight.
        return
    sid = job["sid"]
    result.update(subscription=sid, source_id=row["source"])
    if job["state"] != "done":
        result.update(admission="pending" if job["state"] in ("queued", "running") else "not_activated",
                      can_undo=False)
        return
    result.update(state="unverified", admission="superseded")
    latest = db.execute("""SELECT p.job,j.result,d.profile FROM publication_proofs p
                           JOIN jobs j ON p.job=j.id JOIN delivered_subscriptions d ON d.id=p.sid
                           WHERE p.sid=? AND p.revision=? AND j.state='done' AND d.paused=0""",
                        (sid, row["accepted"])).fetchone()
    if not latest or revision(db, sid) != row["accepted"]:
        return
    # A later scheduled/monitor refresh is valid evidence only for the same
    # binding, complete configuration and source revisions. Never adopt a
    # different job to turn a failed admission into a successful one.
    summary = json.loads(latest["result"])
    source = source_key(db, row["source"])
    matches = [s for s in summary.get("sources", []) if source and s.get("name") == source[1]]
    if len(matches) != 1:
        return
    stats = source_stats(matches[0])
    result.update(source=stats, publication_job=latest["job"], passed=summary.get("passed"),
                  isolated=summary.get("isolated", 0))
    if stats.get("passed", 0) > 0:
        result.update(state="done", admission="published",
                      delivery_sha256=hashlib.sha256(latest["profile"].encode()).hexdigest())
