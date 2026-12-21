"""Provider costs for YouTube only. Never obtain subscription URLs or run probes."""
from collections import Counter
import json
import re

from cryptography.fernet import InvalidToken
from measurements import WINDOW

DAY = 86400
MIB = 1024 ** 2
LOW_MIB = 1024
UNUSABLE = {"expired", "exhausted"}

# Legacy snapshots may lack the parsed multiplier. Only explicit markers in
# the node part count. Never use the source prefix, a resolution or a port.
LABEL = re.compile(
    r"倍率\s*[:：]?\s*(\d{1,3}(?:\.\d{1,4})?)(?![\d.])"
    r"|(?<![\w.])(\d{1,3}(?:\.\d{1,4})?)\s*(?:[xX×](?![a-zA-Z\d])|倍)"
    r"|(?<![\w.])[xX×]\s*(\d{1,3}(?:\.\d{1,4})?)(?![a-zA-Z\d.])")


def multiplier(name):
    values = {float(n) for match in LABEL.findall(name.split(" | ", 1)[-1]) for n in match if n}
    if len(values) == 1:
        rate = values.pop()
        return rate if rate > 0 else None


def natural(value):
    return value if type(value) is int and 0 <= value < 10**19 else None


def estimate(rate, provider, now):
    """Use the provider's own fetch time, including when a cache was reused."""
    quota = provider.get("quota") or {}
    fetched = natural(provider.get("fetched_at"))
    expires = natural(quota.get("expires_at"))
    if fetched is not None and fetched > now:
        fetched = None
    if not expires or expires > 253402300799:
        expires = None
    remaining = natural(quota.get("remaining_bytes"))
    fresh = fetched is not None and 0 <= now-fetched < DAY
    available = remaining / MIB if fresh and remaining is not None else None
    allowance = None
    if available is not None and expires and expires > now:
        days = max(1, (expires-now+DAY-1)//DAY)
        allowance = available / days
    daily = allowance / rate if allowance is not None and rate else None
    budget = allowance if allowance is not None else available
    if budget is not None and rate:
        budget /= rate
    if expires and expires <= now:
        state = "expired"
    elif remaining is not None and not fresh:
        state = "stale"
    elif available is None:
        state = "unknown"
    elif remaining == 0:
        state = "exhausted"
    elif budget < LOW_MIB:
        state = "low"
    else:
        state = "normal"
    return dict(multiplier=rate, state=state, expires_at=expires, fetched_at=fetched,
                remaining_mib=round(available, 2) if available is not None else None,
                allowance_mib=round(allowance, 2) if allowance is not None else None,
                daily_mib=round(daily, 2) if daily is not None else None)


def load(store, db, sid, mapping, now):
    """Join only a unique connection in the current binding's latest sample."""
    row = db.execute("""SELECT m.sample FROM measurements m JOIN bindings b ON b.pid=m.pid
                      WHERE b.sid=? AND m.measured BETWEEN ? AND ?
                      ORDER BY m.measured DESC, m.rowid DESC LIMIT 1""", (sid, now-WINDOW, now)).fetchone()
    sample = {}
    if row:
        try:
            sample = json.loads(store.cipher.decrypt(row[0]))
        except (InvalidToken, ValueError):
            # An unreadable optional measurement must not interrupt delivery.
            pass
    records = sample.get("nodes", [])
    counts = Counter(r.get("node_id") for r in records)
    keys = mapping.get("identities") or []
    unique = Counter(keys)
    facts = {r["node_id"]:r for r in records if r.get("node_id") and counts[r["node_id"]] == 1}
    providers = {s["name"]:s for s in sample.get("sources", []) if s.get("state") in ("online", "cache")}
    result = {}
    for i, name in enumerate(mapping["nodes"]):
        key = keys[i] if i < len(keys) else None
        node = facts.get(key, {}) if key and unique[key] == 1 else {}
        rate = node.get("multiplier")
        if type(rate) not in (float, int) or not 0.0001 <= rate < 1000:
            rate = multiplier(name)
        provider = providers.get(node.get("source"), {})
        result[i+1] = estimate(rate, provider, now)
    return result


def priority(cost):
    """Sort stable candidates first by billing risk, then playback breaks ties."""
    rate = cost["multiplier"]
    daily = cost["daily_mib"] if rate else cost["allowance_mib"]
    remaining = cost["remaining_mib"]
    return (cost["state"] in UNUSABLE, bool(rate and rate > 1), cost["state"] == "low",
            rate is None, rate or 0, daily is None, -(daily or 0),
            remaining is None, -(remaining or 0))


def deadline(cost, until):
    # SQLite's delivery deadlines are inclusive, provider expiry is exclusive.
    if cost["expires_at"]:
        until = min(until, cost["expires_at"]-1)
    if cost["remaining_mib"] is not None:
        until = min(until, cost["fetched_at"]+DAY-1)
    return until
