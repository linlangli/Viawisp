"""Private, bounded observations and per-profile network history."""
from collections import defaultdict
import hashlib
import json
import re
import struct
import statistics
import time

WINDOW = 30 * 86400
MAX_RUNS = 120


def node_id(proxy):
    """Match lib/core/node_identity.rb using the validated published node, never client input."""
    def canonical(value):
        if isinstance(value, dict):
            return {"map": [[str(k), canonical(v)] for k, v in sorted(value.items(), key=lambda pair: str(pair[0]))]}
        if isinstance(value, list):
            return [canonical(v) for v in value]
        if isinstance(value, float):
            return {"float": struct.pack(">d", value).hex()}
        return value

    config = {k: v for k, v in proxy.items() if k != "name"}
    if isinstance(config.get("dialer-proxy"), str):
        config["dialer-proxy"] = re.sub(r"^【套餐 [^【】]{1,96}】|【套餐 [^【】]{1,96}】$", "", config["dialer-proxy"], count=1)
        config["dialer-proxy"] = re.sub(r"【纯净度 (?:未知|[0-9.]+/100)】$", "", config["dialer-proxy"])
    data = json.dumps(canonical(config), ensure_ascii=False, separators=(",", ":"))
    return "v1_" + hashlib.sha256(data.encode()).hexdigest()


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
    identities = {}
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
            # Newest first. Bridge old snapshots only when the exact legacy key is known.
            if node.get("node_id"):
                identities[node["key"]] = node["node_id"]
            nodes[identities.get(node["key"], node["key"])].append(node)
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
        rows = nodes[node.get("node_id", node["key"])]
        past = history([n["reachable"] for n in rows])
        delays = [n["network"]["median_ms"] for n in rows if n["network"]["median_ms"] is not None]
        past["median_ms"] = statistics.median(delays) if delays else None
        exits = {(n["reputation"] or {}).get("exit_id") for n in rows}
        past["distinct_exits"] = len(exits - {None})
        node["history"] = past
    return dict(latest, runs=runs)
