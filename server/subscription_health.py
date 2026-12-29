"""Read-only aggregation. Never feed these summaries back into a build."""
from collections import defaultdict
import json

from build_diagnostics import count, source_stats
from source_diagnosis import safe_trace
from measurements import recent_samples, MAX_RUNS


def pass_rate(row):
    tested, passed = row.get("tested"), row.get("passed")
    if count(tested) and count(passed) and tested and passed <= tested:
        return round(100 * passed / tested, 2)


def fetch_history(rows, now):
    """Newest first. Missing evidence is not a successful or failed fetch."""
    recent = [item for at, item in rows if now - at <= 86400]
    ok = sum(item["state"] == "online" for item in recent)
    failures = next((i for i, (_, r) in enumerate(rows) if r["state"] == "online"), len(rows))
    def fetched(row):
        stamp = row.get("fetched_at")
        if type(stamp) is int and 0 < stamp <= now:
            return stamp

    last = max(filter(None, (fetched(r) for _, r in rows)), default=None)
    latest = rows[0][1] if rows else {}
    error = source_stats(latest).get("fetch_error")
    same = 0
    if error:
        for _, row in rows[:failures]:
            if row.get("fetch_error") != error:
                break
            same += 1
    return dict(request_trace=safe_trace(latest.get("request_trace")) or None,
                observed_at=rows[0][0] if rows else None, latest_state=latest.get("state"),
                fetch_error=error, last_success_at=last, same_error_failures=same,
                cache_fetched_at=fetched(latest) if latest.get("state") == "cache" else None,
                consecutive_failures=failures if rows else None,
                attempts_24h=len(recent), successes_24h=ok,
                success_pct_24h=round(100 * ok / len(recent), 2) if recent else None)


def report(store, db, binding, now):
    """Fetch history is shared within the bound profile. Publication counts
    and changes always belong to this subscription, never to a preview."""
    pid = binding["pid"]
    spec = json.loads(binding["spec"] or "{}")
    result = dict(id=binding["id"], pid=pid, updated_at=binding["updated_at"], checked_at=now,
                  interval_hours=spec.get("interval_hours"), due=binding["due"] if spec.get("interval_hours") else None,
                  sources=[], history_limited=False)
    if not pid:
        return result
    names = {r["id"]: r["name"] for r in db.execute("SELECT id,name FROM sources")}
    bound = [names[s] for s in spec.get("sources", []) if s in names]
    records = defaultdict(list)
    runs = 0
    for sample in recent_samples(store, db, pid, now):
        at = sample.get("measured_at")
        if type(at) is not int or not 0 < at <= now:
            continue
        runs += 1
        for row in sample.get("sources", []):
            if row.get("state") in ("online", "cache", "missing"):
                records[row["name"]].append((at, row))
    result["history_limited"] = runs >= MAX_RUNS
    live = json.loads(binding["summary"] or "{}")
    previous = db.execute("SELECT summary FROM versions WHERE sid=? ORDER BY version DESC LIMIT 1",
                          (binding["id"],)).fetchone()
    prev = json.loads(previous[0] or "{}") if previous else {}
    old = {r["name"]: r for r in prev.get("sources", [])}
    current = {r["name"]: r for r in live.get("sources", [])}
    for name in bound:
        latest = fetch_history(records[name], now)
        rate = pass_rate(current.get(name, {}))
        prior = pass_rate(old.get(name, {}))
        delta = round(rate - prior, 2) if rate is not None and prior is not None else None
        result["sources"].append(dict(name=name, **latest, pass_pct=rate, previous_pass_pct=prior,
                                      pass_delta_pp=delta))
    return result
