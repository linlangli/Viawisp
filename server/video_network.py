"""Home network evidence is distinct from decoded player measurements."""
from collections import defaultdict, Counter
import statistics

import video_cost as vc


def safe(cost):
    return (cost["state"] not in vc.UNUSABLE | {"low"}
            and (cost["multiplier"] or 0) <= 1)


def candidates(store, db, sid, config, window, now, eligible_node):
    # Return only indices from this exact map. No configurable URL or command.
    costs = vc.load(store, db, sid, config, now)
    ids = config.get("identities", [])
    unique = Counter(ids)
    delays = {p.node:p.ms for p in window.points if p.ms and p.at >= now-600}
    eligible = [i for i in delays if i <= len(ids) and ids[i-1] and unique[ids[i-1]] == 1
                and safe(costs[i]) and eligible_node({"name":config["nodes"][i-1]})]
    return sorted(eligible, key=lambda i:(vc.priority(costs[i]), delays[i], i))[:3]


def rank(history, mapping, home, costs, tested, allowed, dest, now):
    """Require repeated evidence. Observed aggregate rate is not available bandwidth."""
    usage, probes = defaultdict(list), defaultdict(list)
    for w in history:
        if w["incomplete"] or w["snapshots"] < 20 or w["finished"]-w["started"] < 300:
            continue
        if w["finished"] < now-2400 or w.get("generation",0) != history[0].get("generation",0):
            continue
        totals = Counter()
        for t in w.get("traffic", []):
            if t["topic"] == "youtube" and t["exit"] in mapping:
                totals[mapping[t["exit"]]] += t["download"]
        for i, size in totals.items():
            if size >= 1048576:
                usage[i].append((w["finished"], round(size * 8 / (w["finished"]-w["started"]) / 1000)))
        for p in w.get("video_checks") or []:
            if p["node"] in mapping:
                probes[mapping[p["node"]]].append((w["finished"], p["ms"]))
    ranked = []
    for row in home:
        i = row["index"]
        if i in tested or dest["nodes"][i-1] not in allowed or not safe(costs[i]):
            continue
        traffic, checks = usage[i], probes[i]
        if checks and not checks[0][1]:
            continue
        good = [(at,ms) for at,ms in checks if ms]
        if len(checks) and len(good)*5 < len(checks)*4:
            continue
        deadlines = [rows[1][0]+2400 for rows in (traffic,good) if len(rows)>=2]
        if not deadlines:
            continue
        until = min(row["latest_at"]+900,max(deadlines))
        if until < now:
            continue
        ranked.append(dict(index=i, cost=costs[i], valid_until=until, windows=len(traffic),
                           observed_kbps=round(statistics.median(n for _,n in traffic)) if traffic else None,
                           checks=len(checks), delay_ms=round(statistics.median(n for _,n in good)) if good else None,
                           p95_ms=row["p95_ms"], jitter_ms=row["jitter_ms"]))
    ranked.sort(key=lambda r:(vc.priority(r["cost"]),r["delay_ms"] is None,
                              (r["delay_ms"] or 0)+r["p95_ms"]+r["jitter_ms"],
                              -(r["observed_kbps"] or 0),r["index"]))
    return ranked[:3]
