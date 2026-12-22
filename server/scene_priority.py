"""Per-service orders for an existing home subscription. No probes or router commands."""
from collections import Counter
from itertools import takewhile
import json
import re

import router_scenes as scenes
import video_cost as vc
import video_network

from extensions import BUSINESS, SCENES, bind

GROUPS = {k: (s["group"], s["preferred"]) for k, s in BUSINESS.items()}
DEFAULT = SCENES["home"]["group"]
BLOCKED = {"changed", "unverified", "manual", "probe_failed", "warming"}
PSN = ("playstation.net", "playstation.com", "sonyentertainmentnetwork.com")

SCHEMA = """
CREATE TABLE IF NOT EXISTS scene_choices(
 sid TEXT, kind TEXT, scope TEXT, PRIMARY KEY(sid,kind));
CREATE TABLE IF NOT EXISTS scene_delivery(
 sid TEXT, expires INTEGER, body TEXT NOT NULL, published TEXT NOT NULL, PRIMARY KEY(sid,expires));
CREATE TABLE IF NOT EXISTS flat_scenes(
 sid TEXT PRIMARY KEY, baseline TEXT);
CREATE TRIGGER IF NOT EXISTS clear_flat_scenes AFTER DELETE ON home_priority
 BEGIN DELETE FROM flat_scenes WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS reset_flat_scenes AFTER UPDATE OF profile ON subscriptions
 BEGIN UPDATE flat_scenes SET baseline=NULL WHERE sid=NEW.id; END;
CREATE TRIGGER IF NOT EXISTS refresh_video_cost AFTER INSERT ON measurements
 BEGIN UPDATE home_priority SET checked=NULL WHERE sid IN
  (SELECT b.sid FROM bindings b JOIN scene_choices c ON c.sid=b.sid
   WHERE b.pid=NEW.pid AND c.kind='youtube'); END;
CREATE TRIGGER IF NOT EXISTS clear_scene_choices AFTER DELETE ON home_priority
 BEGIN DELETE FROM scene_choices WHERE sid=OLD.sid; DELETE FROM scene_delivery WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS clear_scene_body AFTER UPDATE OF body ON home_priority WHEN NEW.body IS NULL
 BEGIN DELETE FROM scene_delivery WHERE sid=NEW.sid; END;
"""


def identities(source, dest):
    """A source index belongs to one downloaded snapshot only."""
    old = source["identities"]
    new = dest["identities"]
    before, after = Counter(old), Counter(new)
    lookup = {key: i for i, key in enumerate(new, 1)
              if key and before[key] == after[key] == 1}
    return {i: lookup[key] for i, key in enumerate(old, 1) if key in lookup}


# Some providers encode account notices as functioning proxy aliases. A
# successful HTTP probe cannot certify those names as actual service choices.
RESERVED_LABEL = re.compile(
    r"(?:距离?下次|下次|流量)?重置(?:时间|剩余|还剩)?\s*[:：]?\s*\d"
    r"|(?:剩余流量|流量剩余|套餐到期|到期时间|有效期至)\s*[:：]?\s*(?:\d|不限|永[久不])"
    r"|(?:traffic\s+(?:left|remaining|reset)|(?:next\s+)?reset(?:\s+in)?|expires?(?:\s+on)?)\s*:?\s*\d"
    r"|(?<![a-z])ai\s*专用|仅供\s*ai\s*使用", re.IGNORECASE)


def service_node(node):
    name = node["name"]
    return (name not in {DEFAULT, "DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"}
            and node.get("type") not in {"direct", "reject", "reject-drop", "pass"}
            and not RESERVED_LABEL.search(name.split(" | ", 1)[-1]))


def selectors(config):
    """Only derive service orders from known, manual service groups."""
    groups = config["proxy-groups"]
    nodes = {n["name"] for n in config["proxies"]}
    candidates = {n["name"] for n in config["proxies"] if service_node(n)}
    used = [g["name"] for g in groups]
    rules = config.get("rules", [])
    result = {}
    if not isinstance(rules, list):
        return result
    for kind, (name, preferred) in GROUPS.items():
        if used.count(name) != 1 or name in nodes or preferred in nodes or preferred in used:
            continue
        group = groups[used.index(name)]
        options = group.get("proxies", [])
        if (group.get("type") != "select" or not isinstance(options, list) or not options
                or options[0] != DEFAULT or not all(isinstance(n, str) for n in options)
                or set(group) - {"name", "type", "proxies"}
                or not set(options[1:]).issubset(nodes | {"DIRECT", "REJECT"})
                or candidates.isdisjoint(options)):
            continue
        if kind == "youtube" and "RULE-SET,youtube_domain,YouTube" not in rules:
            continue
        if kind == "ps5" and not any(f"DOMAIN-SUFFIX,{domain},PS5" in rules for domain in PSN):
            continue
        result[kind] = candidates.intersection(options)
    return result


def video_order(batches):
    # Both passes and all simultaneous streams must meet the playback target.
    rows = []
    for node in batches[0]["nodes"]:
        streams = [v for b in batches for s in b["samples"] if s["node"] == node for v in s["video"]]
        score = scenes.video_score(streams)
        if score["dropped_pct"] > 2:
            return [], "decoder_limited"
        if score.pop("eligible"):
            rates = [v.get("media_kbps") for v in streams]
            rows.append(dict(node=node, **score, media_kbps=min(rates) if all(rates) else None))
    # Missing throughput on older collectors is unknown, never zero. Only
    # compare it if every qualifying candidate has it for the complete trial.
    rates_available = all(r["media_kbps"] for r in rows)
    rows.sort(key=lambda r: (-r["quality_pct"], r["startup_ms"], -r["buffer_ms"],
                             -r["media_kbps"] if rates_available else 0, r["dropped_pct"], r["node"]))
    return rows, "no_qualified_node"


def game_order(batch):
    rows = []
    for sample in batch["samples"]:
        score = scenes.path(sample["udp"])
        if score["eligible"]:
            rows.append(dict(node=sample["node"], **score))
    rows.sort(key=lambda r: scenes.game_key(r, r["node"]))
    for row in rows:
        del row["eligible"]
    return rows, "no_qualified_node"


def video_batches(scene, batches, report):
    report.update(height=scene["height"], streams=scene["streams"])
    if len(batches) < 2:
        return [], "need_second_run"
    return video_order(batches)


def game_batches(scene, batches, report):
    # A game sample already contains three paired 100-packet rounds.
    report["batches"] = 1
    return game_order(batches[0])


ORDERS = bind(video=video_batches, udp=game_batches)


def assess(kind, history, now, mapping, dest, allowed):
    """Return sanitized metrics and the private scope used to bind PS5 consent."""
    report = dict(top=[], batches=0, measured_at=None, valid_until=None, reason="missing")
    if not history:
        return dict(report, reason="no_window"), None
    if not allowed:
        return dict(report, reason="unsupported_group"), None
    latest = history[0]
    scene = next((s for s in latest.get("scenes") or [] if s["kind"] == kind), None)
    if not scene:
        return dict(report, reason="passive" if latest.get("observing_since") else "missing"), None
    if scene["guard"] in BLOCKED:
        return dict(report, reason="guarded"), None
    if kind == "ps5" and scene["mode"] == "paused":
        return dict(report, reason="guarded"), None
    batches = scenes.paired_batches(scene, history, now)
    if not batches:
        return report, None
    report.update(batches=len(batches), measured_at=batches[0]["measured_at"])
    rows, failure = ORDERS[kind](scene, batches, report)
    batches = batches[:report["batches"]]
    if not rows:
        return dict(report, reason=failure), None
    for row in rows:
        index = mapping.get(row.pop("node"))
        if index and dest["nodes"][index-1] in allowed:
            report["top"].append(dict(index=index, **row))
    if not report["top"]:
        return dict(report, reason="no_matching_node"), None
    until = min(latest["finished"]+900, batches[-1]["measured_at"]+3600)
    return dict(report, reason="ready", valid_until=until), scene["scope"]


def choices(db, sid):
    return dict(db.execute("SELECT kind,scope FROM scene_choices WHERE sid=? ORDER BY kind", (sid,)))


def invalidate(db, rid, window, now):
    """Withdraw an unsafe edition immediately, even if the scheduler is offline."""
    active = db.execute("""SELECT h.sid,d.published FROM home_priority h JOIN scene_delivery d ON h.sid=d.sid
                         WHERE h.rid=? AND d.expires>=? AND NOT EXISTS
                         (SELECT 1 FROM router_windows WHERE rid=h.rid AND finished>?)
                         ORDER BY d.expires LIMIT 1""", (rid, now, window.finished)).fetchone()
    if not active:
        return
    sid, published = active
    incoming = {s.kind:s for s in window.scenes or []}
    for kind, order in json.loads(published).items():
        if not order or kind not in GROUPS:
            continue
        scene = incoming.get(kind)
        if (not scene or scene.guard in BLOCKED or not scene.samples or window.snapshots < 20
                or window.finished-window.started < 300 or scene.measured_at <= scene.changed_at
                or kind == "ps5" and (scene.mode == "paused" or choices(db, sid).get(kind) != scene.scope)):
            # Atomic documents contain both groups. Fall back to the remaining
            # HTTP edition until the next tick recomputes independent orders.
            db.execute("DELETE FROM scene_delivery WHERE sid=?", (sid,))
            break


def plan_video(report, costs, home_rows, tested, allowed, dest):
    """Keep HTTP-only savings separate from verified playback results."""
    ready, deferred = [], []
    for row in report["top"]:
        cost = costs[row["index"]]
        if cost["state"] in vc.UNUSABLE:
            deferred.append(dict(index=row["index"], cost=cost))
        else:
            ready.append(dict(row, cost=cost))
    ready.sort(key=lambda r: vc.priority(r["cost"]))  # stable for equal billing evidence
    # Even in passive mode a known inexpensive HTTP-tested node can precede
    # the shared auto group. Do not promote a node which failed the video trial.
    economy = []
    for row in home_rows:
        index = row["index"]
        cost = costs[index]
        if (index not in tested and dest["nodes"][index-1] in allowed
                and cost["multiplier"] and cost["multiplier"] <= 1
                and cost["state"] not in vc.UNUSABLE | {"low"}):
            economy.append(dict(index=index, cost=cost, valid_until=row["latest_at"]+900))
    economy.sort(key=lambda r: vc.priority(r["cost"]))
    if economy or report.get("network") or any((r["cost"]["multiplier"] or 0) <= 1 for r in ready):
        # A confirmed high multiplier is a last resort, never a preferred
        # second choice ahead of a safe, lower-rate reserve.
        multiple = [row for row in ready if (row["cost"]["multiplier"] or 0) > 1]
        deferred.extend(dict(index=r["index"], cost=r["cost"]) for r in multiple)
        ready = [r for r in ready if r not in multiple]
    if report["top"] and not ready:
        report.update(reason="cost_limited", valid_until=None)
    report.update(top=ready, deferred=deferred, economy=economy[:5])


def inspect(store, db, sid, now, config, history, source, dest, selected, home_rows=()):
    active = db.execute("SELECT published FROM scene_delivery WHERE sid=? AND expires>=? ORDER BY expires LIMIT 1",
                        (sid, now)).fetchone()
    published = json.loads(active[0]) if active else {}
    supported = selectors(config) if config else {}
    mapping = identities(source, dest) if source else {}
    history = list(takewhile(lambda w: not w["incomplete"] and w["snapshots"] >= 20 and
                             w["finished"]-w["started"] >= 300, history))
    reports, scopes, costs = {}, {}, {}
    for kind in GROUPS:
        report, scope = assess(kind, history, now, mapping, dest, supported.get(kind))
        if kind == "youtube":
            report.update(network=[], published_network=published.get("youtube_network", []), published_economy=published.get("youtube_economy", []), economy=[], deferred=[])
            if kind in supported and history:
                costs = vc.load(store, db, sid, dest, now)
                tested = {mapping.get(n) for s in history[0].get("scenes") or []
                          if s["kind"] == kind and s["samples"] for n in s["nodes"]}
                report["network"] = video_network.rank(history, mapping, home_rows, costs, tested,
                                                       supported[kind], dest, now)
                plan_video(report, costs, home_rows, tested, supported[kind], dest)
                report["cost_aware"] = any(c["multiplier"] or c["state"] != "unknown" or c["expires_at"]
                                           for i, c in costs.items() if dest["nodes"][i-1] in supported[kind])
        scopes[kind] = scope
        reports[kind] = dict(report, supported=kind in supported, enabled=kind in selected,
                             calibrated=bool(kind == "ps5" and scope and selected.get(kind) == scope),
                             published=published.get(kind, []))
    return reports, scopes, costs


def flat_group(kind, group, probe, nodes, orders, home, costs, until):
    """Only real members can enter automatic failover, never DIRECT or another group."""
    indices = {n["name"]: i for i, n in enumerate(nodes, 1) if service_node(n)}
    allowed = {indices[n] for n in group["proxies"] if n in indices}
    if not allowed:
        raise ValueError("empty_service_group")
    # Keep the ranked scene prefix distinct from HTTP-only and unmeasured
    # backups. Never use a position from a different subscription version.
    front = list(orders[kind])
    if kind == "youtube":
        front.extend(orders.get("youtube_network", []))
        front.extend(orders.get("youtube_economy", []))
    ordered = dict.fromkeys([*front, *(s["index"] for s in home),
                             *(indices[n] for n in group["proxies"] if n in indices)])
    members = [i for i in ordered if i in allowed]
    if kind == "youtube":
        # Don't reintroduce a cost-deferred HTTP winner ahead of safe reserves.
        # A removed candidate must stay out through this edition's expiry.
        def unavailable(i):
            c = costs.get(i)
            return c and (c["state"] in vc.UNUSABLE or c["expires_at"] and c["expires_at"] <= until)

        usable = [i for i in members if not unavailable(i)]
        if usable:
            members = usable
        preferred = set(front)

        def tier(i):
            if i in preferred:
                return (0, False, False)
            cost = costs.get(i)
            rate = cost["multiplier"] if cost else vc.multiplier(nodes[i-1]["name"])
            return (1, bool(rate and rate > 1), bool(cost and cost["state"] == "low"))
        members.sort(key=tier)
    check = {k:probe[k] for k in ("url", "timeout", "expected-status") if k in probe}
    names = [nodes[i-1]["name"] for i in members]
    # Mihomo shares per-node health for an identical test URL. Leave the
    # existing non-lazy sampler in charge of regular whole-pool measurements.
    interval = probe.get("interval", 300)
    if set(names).issubset(probe["proxies"]):
        interval = max(interval, 3600)
    return dict(check, name=group["name"], type="fallback", lazy=True, interval=interval, proxies=names)


def apply_groups(groups, probe, nodes, orders, home, *, flat=False, costs=None, until=0):
    for kind, order in orders.items():
        if kind in ("youtube_economy","youtube_network"):
            continue
        name, preferred = GROUPS[kind]
        index = next(i for i,g in enumerate(groups) if g["name"] == name)
        g = groups[index]
        if flat:
            groups[index] = flat_group(kind, g, probe, nodes, orders, home, costs or {}, until)
            continue
        groups[index] = dict(g, proxies=[preferred, *g["proxies"][1:]])
        members = [nodes[i-1]["name"] for i in order]
        # Mihomo can mark a nested selector down on the first health check
        # while its own member checks are still running. Keep direct, verified
        # alternatives *after* the selector so that a stale failure cannot
        # send traffic back to a known dead first choice.
        reserve = [nodes[s["index"]-1]["name"] for s in home if members and s["index"] not in order
                   and nodes[s["index"]-1]["name"] in g["proxies"] and service_node(nodes[s["index"]-1])]
        if kind == "youtube":
            members.extend(nodes[i-1]["name"] for i in orders.get("youtube_network", []) if i not in order)
        if kind == "youtube" and "youtube_economy" in orders:
            members.extend(nodes[i-1]["name"] for i in orders["youtube_economy"] if i not in order and i not in orders.get("youtube_network", []))
            reserve = []  # never re-add an expired or high-cost HTTP candidate
        settings = {k:probe[k] for k in ("url", "interval", "timeout", "expected-status") if k in probe}
        groups.append(dict(settings, type="fallback", name=preferred, hidden=True, lazy=True,
                           proxies=members+[DEFAULT]+reserve))


def editions(selected, reports, scopes, home, now):
    """Precompute the few expiry boundaries, including when the scheduler is offline."""
    enabled = {k:r for k,r in reports.items() if k in selected and r["supported"]}
    if not enabled:
        return
    qualified = {k:r for k,r in enabled.items() if r["top"] and
                 (k != "ps5" or scopes[k] and selected[k] == scopes[k])}
    home_until = home["expires"] if home else 0
    deadlines = {home_until, *(r["valid_until"] for r in qualified.values())}
    video = enabled.get("youtube", {})
    plans = {}
    if video.get("network") and home_until:
        plans["youtube_network"] = [(r["index"],vc.deadline(r["cost"], min(home_until, r["valid_until"])))
                                    for r in video["network"]]
        deadlines.update(end for _,end in plans["youtube_network"])
    if video.get("cost_aware"):
        for key, rows, expiry in (("youtube", video["top"], video["valid_until"]),
                                  ("youtube_economy", video["economy"], home_until)):
            plans[key] = [(r["index"], vc.deadline(r["cost"], min(expiry, r.get("valid_until", expiry))))
                          for r in rows if expiry]
            deadlines.update(until for _, until in plans[key])
    for deadline in sorted(deadlines):
        if deadline < now:
            continue
        orders = {k:[s["index"] for s in r["top"]] if k in qualified and r["valid_until"] >= deadline
                  else [] for k,r in enabled.items()}
        for key, entries in plans.items():
            orders[key] = [idx for idx, until in entries if until >= deadline]
        if "youtube_economy" in orders:
            orders["youtube_economy"] = [i for i in orders["youtube_economy"] if i not in orders.get("youtube_network", [])]
        yield deadline, home["top"] if home_until >= deadline else [], orders
