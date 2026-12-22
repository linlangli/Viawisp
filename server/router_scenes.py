"""Paired observations on one router. Never mix URL tests with application measurements."""
import math
import json
import time
import statistics
from typing import Annotated, Literal

from pydantic import Field, model_validator

from device_metrics import Digest, Millis, Strict
import video_cost as vc
from extensions import BUSINESS, BusinessKind, bind

Node = Annotated[int, Field(ge=1, le=2000)]
Packet = Annotated[int, Field(ge=1, le=2000)] | None
Round = Annotated[list[Packet], Field(min_length=100, max_length=100)]


class Playback(Strict):
    startup_ms: Millis
    duration_ms: int = Field(ge=45000, le=60000)
    played_ms: Millis
    quality_pct: int = Field(ge=0, le=100)
    stalls: int = Field(ge=0, le=1000)
    waiting_ms: Millis
    buffer_ms: Millis
    dropped_pct: float = Field(ge=0, le=100)
    media_kbps: int | None = Field(None, ge=1, le=10_000_000)


class Sample(Strict):
    node: Node
    video: list[Playback] | None = Field(None, min_length=1, max_length=2)
    udp: list[Round] | None = Field(None, min_length=3, max_length=3)


class Scene(Strict):
    kind: BusinessKind
    scope: Digest
    mode: Literal["observe", "auto", "paused"]
    current: Node
    nodes: list[Node] = Field(min_length=2, max_length=4)
    height: Literal[1080, 2160] | None = None
    streams: int | None = Field(None, ge=1, le=2)
    guard: Literal["idle", "busy", "warming", "cooldown", "manual", "changed", "unverified", "probe_failed"]
    changed_at: int = Field(ge=0)
    measured_at: int = Field(ge=0)
    samples: list[Sample] = Field(max_length=4)

    @model_validator(mode="after")
    def paired(self):
        video = BUSINESS[self.kind]["adapter"] == "video"
        if (self.current not in self.nodes or len(set(self.nodes)) != len(self.nodes) or
                video != (self.height is not None) or video != (self.streams is not None) or
                bool(self.samples) != bool(self.measured_at)):
            raise ValueError("invalid scene")
        if self.samples and sorted(s.node for s in self.samples) != sorted(self.nodes):
            raise ValueError("unpaired candidates")
        for sample in self.samples:
            if video:
                if sample.udp is not None or len(sample.video or []) != self.streams:
                    raise ValueError("invalid streams")
            elif not sample.udp or sample.video is not None:
                raise ValueError("invalid rounds")
        return self


def percentile(values):
    return sorted(values)[math.ceil(.95 * len(values)) - 1] if values else None


def path(rounds):
    received = [n for r in rounds for n in r if n is not None]
    differences = [abs(a-b) for r in rounds for a, b in zip(r, r[1:]) if a is not None and b is not None]
    sent = 100 * len(rounds)
    loss = round(100 * (sent-len(received)) / sent, 2)
    jitter = percentile(differences)
    return dict(loss_pct=loss, p95_ms=percentile(received), packets=sent,
                median_ms=statistics.median(received) if received else None, jitter_p95_ms=jitter,
                eligible=loss <= 1 and jitter is not None and jitter <= 15)


def game_key(score, node):
    # Enforce the loss and jitter limits first. Among stable candidates
    # prefer low tail latency, avoiding a slower route over a 1 ms jitter gap.
    return (not score["eligible"], score["p95_ms"] or math.inf, score["median_ms"] or math.inf,
            score["loss_pct"], score["jitter_p95_ms"] if score["jitter_p95_ms"] is not None else math.inf, node)


def improves(candidate, current):
    old, new = current["p95_ms"], candidate["p95_ms"]
    return (old is not None and candidate["eligible"] and candidate["loss_pct"] <= current["loss_pct"]
            and (old - new >= 10 or new * 100 <= old * 85))


def video_score(streams):
    worst = dict(quality_pct=min(v["quality_pct"] for v in streams),
                 stalls=max(v["stalls"] for v in streams), waiting_ms=max(v["waiting_ms"] for v in streams),
                 startup_ms=max(v["startup_ms"] for v in streams), buffer_ms=min(v["buffer_ms"] for v in streams),
                 dropped_pct=max(v["dropped_pct"] for v in streams))
    return dict(**worst, eligible=worst["quality_pct"] >= 90 and not worst["stalls"] and not worst["waiting_ms"]
                and worst["startup_ms"] < 3000 and worst["dropped_pct"] <= 2 and
                all(v["played_ms"] >= .95 * v["duration_ms"] for v in streams))


def route_phase(scene):
    """Interpret the deployed wire format without reclassifying old samples."""
    if scene["guard"] in ("changed", "unverified"):
        return "unknown"
    if scene["mode"] == "auto":
        return "auto"
    if scene["kind"] == "ps5" and scene["mode"] == "observe":
        return "testing"
    return "fixed"


def video_scores(rows, current, costs):
    scores = {i: video_score(s["video"]) for i, s in rows.items()}
    current_passes = scores[current]["eligible"]
    for i, score in scores.items():
        if costs and i in costs:
            score["cost"] = costs[i]
            if costs[i]["state"] in vc.UNUSABLE:
                score["eligible"] = False
    order = sorted(scores, key=lambda i: (not scores[i]["eligible"],
                   vc.priority(scores[i]["cost"]) if "cost" in scores[i] else (),
                   scores[i]["waiting_ms"],
                   -scores[i]["quality_pct"], scores[i]["startup_ms"], -scores[i]["buffer_ms"], i))
    return scores, order, current_passes


def game_scores(rows, current, costs):
    scores = {i: path(s["udp"]) for i, s in rows.items()}
    order = sorted(scores, key=lambda i: game_key(scores[i], i))
    return scores, order, scores[current]["eligible"]


def video_switch(result, rows, batches, scores, current, current_passes, passed):
    if any(s["dropped_pct"] > 2 for s in scores.values()):
        return dict(result, reason="decoder_limited")
    # The router independently verifies two playback failures on the
    # current path. A billing change alone cannot authorize a live switch.
    if current_passes:
        return dict(result, reason="current_ok")
    if len(batches) < 2:
        return dict(result, reason="need_second_run")
    previous = {s["node"]: video_score(s["video"]) for s in batches[1]["samples"]}
    if previous[current]["eligible"] or any(s["dropped_pct"] > 2 for s in previous.values()):
        return dict(result, reason="unstable")
    better = [i for i in passed if previous[i]["eligible"]]
    return dict(result, suggested=better[0] if better else None, reason="improved" if better else "margin")


def game_switch(result, rows, batches, scores, current, current_passes, passed):
    better = [i for i in passed if i != current and improves(scores[i], scores[current]) and
              all(improves(path([new]), path([old])) for new, old in
                  zip(rows[i]["udp"][-2:], rows[current]["udp"][-2:]))]
    return dict(result, suggested=better[0] if better else None, reason="improved" if better else "margin")


RANKERS = bind(video=(video_scores, video_switch), udp=(game_scores, game_switch))


def compare(scene, batches, costs=None):
    """A failed experiment is not a failed node. Require simultaneous peer measurements."""
    result = dict(kind=scene["kind"], mode=scene["mode"], current=scene["current"], nodes=scene["nodes"],
                  phase=route_phase(scene), auto_enabled=scene["mode"] == "auto",
                  height=scene.get("height"), streams=scene.get("streams"), guard=scene["guard"],
                  changed_at=scene["changed_at"], measured_at=batches[0]["measured_at"] if batches else None,
                  batches=len(batches), ranking=[], best=None, suggested=None, reason="missing")
    if not batches:
        return result
    current = scene["current"]
    rows = {s["node"]: s for s in batches[0]["samples"]}
    score, suggest = RANKERS[scene["kind"]]
    scores, order, current_passes = score(rows, current, costs)
    result["ranking"] = [dict(source_index=i, **scores[i]) for i in order]
    passed = [i for i in order if scores[i]["eligible"]]
    if not passed:
        return dict(result, reason="no_qualified_node")
    result["best"] = passed[0]
    return suggest(result, rows, batches, scores, current, current_passes, passed)


def paired_batches(scene, history, now):
    batches = []
    for w in history:
        prior = next((s for s in w.get("scenes") or [] if s["kind"] == scene["kind"]), None)
        if (w["incomplete"] or not prior or prior["guard"] in ("changed", "unverified", "manual", "probe_failed")
                or any(prior.get(k) != scene.get(k) for k in
                       ("scope", "nodes", "current", "changed_at", "streams", "height"))):
            break
        at = prior["measured_at"]
        if not at or at <= scene["changed_at"] or not 0 <= now - at <= 3600:
            continue
        if not batches or batches[-1]["measured_at"] - at >= 60:
            batches.append(prior)
        if len(batches) == 2:
            break
    return batches


def analyze(scene, history, now, costs=None):
    return compare(scene, paired_batches(scene, history, now), costs)


def advice(store, rid, w, now):
    # Return only an index in the router's own current shortlist. No URLs, rules or commands.
    if (w["incomplete"] or w["network"] == "unknown" or not 0 <= now-w["finished"] <= 30
            or not any(s["mode"] == "auto" and s["guard"] == "idle" for s in w["scenes"])):
        return []
    result = []
    for scene, report in reports(store, rid, w, now):
        if (scene["mode"] == "auto" and scene["guard"] == "idle" and report["suggested"] and
                (not scene["changed_at"] or now - scene["changed_at"] >= 1800)):
            result.append(dict(scope=scene["scope"], current=scene["current"], node=report["suggested"],
                               measured_at=report["measured_at"]))
    return result


def router_costs(store, db, rid, fingerprint, now):
    """Local recommendations use the exact source indices of the measured file."""
    from router_metrics import digest, mapping
    row = db.execute("""SELECT a.sid,s.profile,m.digest,m.mapping FROM router_agents a
                      JOIN subscriptions s ON s.id=a.sid LEFT JOIN router_maps m ON m.rid=a.id
                      WHERE a.id=? AND a.revoked IS NULL AND s.paused=0""", (rid,)).fetchone()
    if not row:
        return {}
    if row["digest"] == fingerprint:
        source = json.loads(store.cipher.decrypt(row["mapping"]))
    elif digest(row["profile"]) == fingerprint:
        source = mapping(row["profile"])
    else:
        return {}
    return vc.load(store, db, row["sid"], source, now)


def reports(store, rid, last, now, costs=None):
    from router_metrics import unpack, windows
    history = []
    with store.transaction(False) as db:
        if costs is None and any(s["kind"] == "youtube" for s in last.get("scenes") or []):
            costs = router_costs(store, db, rid, last["digest"], now)
        for row in windows(db, rid, now-3600, now+61):
            w = unpack(store, row)
            if any(w[k] != last[k] for k in ("digest", "runtime", "network")):
                break
            history.append(w)
    if not history or history[0]["finished"] != last["finished"]:
        return []
    return [(scene, analyze(scene, history, now, costs)) for scene in last.get("scenes") or []]


def describe(store, rid, video_nodes=None):
    from router_metrics import status, unpack, windows, RETENTION
    from fastapi import HTTPException
    now = int(time.time())
    row = next((r for r in status(store) if r["router_id"] == rid), None)
    if not row:
        raise HTTPException(404, "not_found")
    data = dict(state=row["state"], phase="unknown", measured_at=row["last_sample"], publication_current=row["publication_current"],
                source_version=row["source_version"], scenes=[], activity=[])
    if row["state"] != "healthy":
        return data
    with store.transaction(False) as db:
        first = next(windows(db, rid, now-RETENTION, now+61), None)
        if not first or first["finished"] != row["last_sample"] or first["finished"] > now:
            return dict(data, state="stale")
        last = unpack(store, first)
        desired = row["collection"]["desired"]
        # Do not present observations from before a pause or settings change as current.
        if desired["mode"] != "standard" or (last.get("generation") or 0) != desired["generation"]:
            return data
        costs = None
        if video_nodes:
            costs = router_costs(store, db, rid, last["digest"], now)
            if any(n not in costs for n in video_nodes) or len(set(video_nodes)) != len(video_nodes):
                raise HTTPException(422, "invalid_node")
            data["video_costs"] = [dict(index=n, cost=costs[n]) for n in video_nodes]
        activity = {}
        since = last.get("observing_since")
        if since:
            data["observation"] = dict(mode="observe", passive=True, since=since, windows=0,
                                       snapshots=0, covered_seconds=0, youtube=0, psn=0, game=0)
        for rec in windows(db, rid, now-86400, now+1):
            w = unpack(store, rec)
            if any(w[k] != last[k] for k in ("digest", "runtime", "network")):
                break
            if (w.get("generation") or 0) != desired["generation"]:
                break
            if w["incomplete"]:
                continue
            if since:
                if w.get("observing_since") != since:
                    break
                # Do not attribute pre-activation traffic to a new observation.
                if w["started"] < since:
                    continue
                info = data["observation"]
                info["windows"] += 1
                info["snapshots"] += w["snapshots"]
                info["covered_seconds"] += w["finished"] - w["started"]
                for topic in {t["topic"] for t in w["traffic"] if t["topic"] != "other" and t["device"] != "unknown"}:
                    info[topic] += 1
            for t in w["traffic"]:
                if t["topic"] == "other" or t["device"] == "unknown":
                    continue
                key = (t["topic"], t["exit"])
                entry = activity.setdefault(key, dict(topic=t["topic"], exit=t["exit"], devices=set(),
                                                       download_bytes=0, upload_bytes=0, last_seen=w["finished"]))
                entry["devices"].add(t["device"])
                entry["download_bytes"] += t["download"]
                entry["upload_bytes"] += t["upload"]
    scenes = [r for _, r in reports(store, rid, last, now, costs)]
    phases = {s["phase"] for s in scenes}
    data["phase"] = ("passive" if since else "mixed" if len(phases) > 1 else next(iter(phases), "none"))
    return dict(data, digest=last["digest"], scenes=scenes,
                activity=[dict(a, devices=len(a["devices"])) for a in
                          sorted(activity.values(), key=lambda a: -a["download_bytes"])[:20]])
