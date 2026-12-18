"""Private, bounded observations and per-profile network history."""
from collections import defaultdict
import json
import statistics
import time

WINDOW = 30 * 86400
MAX_RUNS = 120


def record(store, db, job, sample):
    now = int(time.time())
    pid = job["pid"]
    sample.update(kind=job["kind"], measured_at=now)
    payload = store.cipher.encrypt(json.dumps(sample, ensure_ascii=False).encode())
    db.execute("INSERT INTO measurements VALUES(?,?,?)", (pid, now, payload))
    db.execute("DELETE FROM measurements WHERE measured < ?", (now - WINDOW,))
    db.execute("""DELETE FROM measurements WHERE rowid IN
                  (SELECT rowid FROM measurements WHERE pid=?
                   ORDER BY measured DESC, rowid DESC LIMIT -1 OFFSET ?)""", (pid, MAX_RUNS))


def history(values):
    failures = next((i for i, ok in enumerate(values) if ok), len(values))
    return dict(runs=len(values), online_percent=round(100 * sum(values) / len(values), 2),
                consecutive_failures=failures)


def recent_samples(store, db, pid, now):
    for row in db.execute("""SELECT sample FROM measurements WHERE pid=? AND measured>=?
                             ORDER BY measured DESC, rowid DESC LIMIT ?""", (pid, now - WINDOW, MAX_RUNS)):
        yield json.loads(store.cipher.decrypt(row[0]))


def availability(store, db, pid):
    counts = defaultdict(lambda: [0, 0])
    for sample in recent_samples(store, db, pid, int(time.time())):
        for node in sample["nodes"]:
            count = counts[node["key"]]
            count[0] += node["reachable"]
            count[1] += 1
    return dict(counts)


def report(store, db, pid):
    now = int(time.time())
    nodes = defaultdict(list)
    sources = defaultdict(list)
    counts = defaultdict(lambda: [0, 0])
    latest = None
    runs = 0
    for sample in recent_samples(store, db, pid, now):
        runs += 1
        if latest is None:
            latest = sample
        for source in sample["sources"]:
            sources[source["name"]].append(source["state"] == "online")
        for node in sample["nodes"]:
            nodes[node["key"]].append(node)
            count = counts[node["source"]]
            count[0] += node["reachable"]
            count[1] += 1
    if latest is None:
        return dict(runs=0, nodes=[], sources=[])
    for source in latest["sources"]:
        name = source["name"]
        passed, total = counts[name]
        source["fetch_history"] = history(sources[name])
        source["node_online_percent"] = round(100 * passed / total, 2) if total else None
        expiry = source.get("quota", {}).get("expires_at")
        if expiry:
            source["quota"]["seconds_to_expiry"] = expiry - now
    for node in latest["nodes"]:
        rows = nodes[node["key"]]
        past = history([n["reachable"] for n in rows])
        delays = [n["network"]["median_ms"] for n in rows if n["network"]["median_ms"] is not None]
        past["median_ms"] = statistics.median(delays) if delays else None
        exits = {(n["reputation"] or {}).get("exit_id") for n in rows}
        past["distinct_exits"] = len(exits - {None})
        node["history"] = past
    return dict(latest, runs=runs)
