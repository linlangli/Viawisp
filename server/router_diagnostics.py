"""Read-only network and publication diagnostics. Never used to choose nodes."""
from collections import Counter
import re
import json
from pathlib import Path

RULES = json.loads(Path(__file__).with_name("diagnosis.json").read_text())


def node_changes(previous, current):
    """Compare endpoints first. Count same-name replacements only among leftovers."""
    def nodes(config):
        ids = config.get("identities") or []
        if len(ids) != len(config["nodes"]) or not all(ids):
            return None
        return dict(zip(config["nodes"], ids))

    left, right = nodes(previous), nodes(current)
    if left is None or right is None:
        return None
    for name in left.keys() & right.keys():
        if left[name] == right[name]:
            del left[name], right[name]

    def unmatched(a, b):
        available = Counter(b.values())
        result = set()
        for name, identity in a.items():
            if available[identity]:
                available[identity] -= 1
            else:
                result.add(name)
        return result

    old, new = unmatched(left, right), unmatched(right, left)
    return dict(added=len(new-old), removed=len(old-new), changed=len(old & new))


def synchronization(base, delivered, observed, source, current, archived, matched_at, updated_at):
    # Exact equality is always checked on full digests. Short tags are display-only.
    changes = node_changes(source, current) if source else None
    if observed == delivered:
        state = "current"
    elif observed == base:
        state = "base_only"
    elif not source:
        state = "unknown"
    elif source.get("base_digest") == base:
        state = "derived"
    elif archived or source.get("base_digest"):
        state = "older_base"
    elif changes is None:
        state = "unknown"
    elif any(changes.values()):
        state = "nodes_differ"
    else:
        state = "same_nodes"
    return dict(state=state, base=base[:12], delivered=delivered[:12], observed=observed[:12],
                archived=archived, published_at=updated_at, last_match_at=matched_at, changes=changes)


def group_health(index, rows, expected, now):
    # Rows may span many hours. Do not count old failures as recent failures.
    recent = [r for r in rows if 0 <= now-r["latest_at"] <= 900]
    tested = len(recent)
    failed = sum(r["latest_ms"] is None for r in recent)
    eligible = sum(r["eligible"] for r in rows)
    issues = []
    if not tested:
        issues.append("no_recent_samples")
    elif failed:
        if tested >= 3 and failed * 5 >= tested * 4:
            issues.append("mass_failure")
        elif failed * 5 >= tested:
            issues.append("high_failure")
    if expected and tested * 5 < expected * 4:
        issues.append("low_coverage")
    if tested and eligible == 0:
        issues.append("no_eligible")
    elif eligible == 1 and max(expected or 0, tested) > 1:
        issues.append("single_candidate")
    return dict(group=index, expected=expected, tested=tested, failed=failed, eligible=eligible,
                latest_at=max((r["latest_at"] for r in rows if r["latest_at"] <= now), default=None),
                success_pct=round((tested-failed)*100/tested, 2) if tested else None,
                coverage_pct=round(tested*100/expected, 2) if expected else None, issues=issues)


def health(groups, reason, incomplete, windows, excluded):
    issues = sorted({code for g in groups for code in g["issues"]})
    if reason or incomplete or not any(g["tested"] for g in groups):
        level = "unknown"
        issues.append(reason or ("partial" if incomplete else "no_measurements"))
    elif "mass_failure" in issues:
        level = "critical"
    elif issues:
        level = "warning"
    else:
        level = "normal"
    return dict(level=level, issues=issues, groups=groups, windows=windows, excluded=excluded)


def collector_build(header):
    # Older agents omit the header. Ignore malformed metadata without losing heartbeats.
    match = re.fullmatch(r"(amd64|arm64)/([0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+-]*)/([0-9a-f]{64})", header[:160])
    if match and len(header) <= 160 and len(match[2]) <= 80:
        return dict(arch=match[1], version=match[2], digest=match[3])

def explain(row, report):
    """Remote read-only explanation. Use the same issue dictionary as local MCP."""
    health = report.get("network_health") or {}
    sync = report.get("sync") or {}
    collection = row.get("collection") or {}
    issues = list(health.get("issues", []))
    if report["status"] != "available":
        issues.append("measurement_" + report["status"])
    if sync and sync["state"] not in ("current", "derived"):
        issues.append("sync_" + sync["state"])
    if collection.get("link") != "online":
        issues.append("router_offline" if collection.get("link") == "offline" else "heartbeat_unknown")
    if collection.get("applied") is False:
        issues.append("settings_pending")
    if (collection.get("desired") or {}).get("mode") == "paused":
        issues.append("collection_paused")
    if (collection.get("health") or {}).get("queued"):
        issues.append("report_backlog")
    groups, findings = [], []
    recent = health.get("level") in ("normal", "warning", "critical") and report["status"] in ("available","insufficient")
    for g in health.get("groups", []):
        missing = None if g["expected"] is None else max(0, g["expected"] - g["tested"])
        groups.append(dict(group=g["group"], expected=g["expected"], tested=g["tested"], failed=g["failed"],
                           successes=g["tested"]-g["failed"], missing=missing, eligible=g["eligible"], latest_at=g.get("latest_at")))
    for code in dict.fromkeys(issues):
        if code not in RULES or (not recent and code in ("mass_failure","high_failure","single_candidate","no_eligible","low_coverage")):
            continue
        level, fact, advice = RULES[code]
        findings.append(dict(code=code, level=level, fact=fact, advice=advice,
                             groups=[g["group"] for g in health.get("groups", []) if code in g["issues"]]))
    findings.sort(key=lambda f: ("critical","warning","unknown","normal").index(f["level"]))
    return dict(level=findings[0]["level"] if findings else health.get("level","unknown"), findings=findings,
                evidence=dict(groups=groups, recent=recent, measured_at=report.get("measured_at"), windows=health.get("windows"),
                              link=collection.get("link"), sync=sync.get("state"), changes=sync.get("changes")),
                actions=list(dict.fromkeys(f["advice"] for f in findings)),
                unconfirmed=["共同测速目标或预期状态码异常","并发请求超时或家庭网络异常","节点本身不可达"]
                if recent and set(issues).intersection(("mass_failure","high_failure")) else [],
                read_only=True, probe_started=False, requires_approval_for_probes=True)
