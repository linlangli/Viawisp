"""Device-only observations. No imports from the ranking or publication paths."""
import emergency
import hashlib
import json
import statistics
import time
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
import yaml

from measurements import node_id, WINDOW

TTL = {"network": 1800, "download": 3600, "youtube": 3600}
Millis = Annotated[int, Field(ge=0, le=120000)]
Samples = Annotated[list[Millis | None], Field(min_length=3, max_length=3)]
Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class DeviceSample(Strict):
    index: int = Field(ge=0)
    samples_ms: Samples


class DeviceReport(Strict):
    digest: Digest
    nodes: list[DeviceSample] = Field(min_length=1, max_length=2000)
    measured_at: int | None = None
    interval_minutes: int | None = Field(None, ge=5, le=1440)


class Network(Strict):
    samples_ms: Samples
    secondary_ms: Millis | None = None


class Download(Strict):
    mbps: float = Field(ge=0, le=1e9)
    first_byte_ms: Millis
    total_ms: Millis
    bytes: int = Field(ge=0, le=2**31)
    complete: bool


class Playback(Strict):
    resolution: Annotated[str, StringConstraints(pattern=r"^[0-9]{1,5}x[0-9]{1,5}$")]
    startup_ms: Millis
    sample_ms: Millis
    played_ms: Millis
    stalls: Millis
    buffering_ms: Millis
    buffering_percent: float = Field(ge=0, le=100)
    min_buffer_ms: Millis
    frames: Millis
    dropped_frames: Millis
    dropped_percent: float | None = Field(None, ge=0, le=100)


class Failed(Strict):
    error: Literal["failed"]


class SingleReport(Strict):
    digest: Digest
    index: int = Field(ge=0, lt=2000)
    measured_at: int
    network: Network | None = None
    download: Download | Failed | None = None
    youtube: Playback | Failed | None = None

    @model_validator(mode="after")
    def nonempty(self):
        if not (self.network or self.download or self.youtube):
            raise ValueError("missing_sample")
        return self


def network_stats(values):
    good = [n for n in values if n is not None]
    changes = [abs(a - b) for a, b in zip(good, good[1:])]
    return dict(samples_ms=values, successes=len(good), available=bool(good),
                success_percent=round(100 * len(good) / len(values), 2),
                median_ms=statistics.median(good) if good else None,
                jitter_ms=statistics.mean(changes) if changes else None)


def unpack(store, row):
    report = json.loads(store.cipher.decrypt(row["payload"]))
    # Original payloads contained only the latest full network sweep.
    if "samples" not in report:
        report["samples"] = {}
        report["ranked_at"] = row["measured"]
    return report


def save(store, sid, device, network, data):
    key = (sid, device, network)
    query = "SELECT profile,pid FROM delivered_subscriptions JOIN bindings ON sid=id WHERE id=? AND paused=0"
    with store.transaction(False) as db:
        row = db.execute(query, (sid,)).fetchone()
    if not row:
        raise HTTPException(404, "not_found")
    body = row["profile"]
    if hashlib.sha256(body.encode()).hexdigest() != data.digest:
        raise HTTPException(409, "subscription_changed")
    proxies = yaml.safe_load(body)["proxies"]
    if proxies and emergency.is_emergency(proxies[-1]):
        proxies.pop()
    now = int(time.time())
    measured = now if data.measured_at is None else data.measured_at
    if not now - WINDOW <= measured <= now + 60:
        raise HTTPException(422, "invalid_sample_time")
    measured = min(now, measured)
    sweep = isinstance(data, DeviceReport)
    if sweep:
        if sorted(n.index for n in data.nodes) != list(range(len(proxies))):
            raise HTTPException(422, "invalid_node_indices")
        ranked = []
        for sample in data.nodes:
            proxy = proxies[sample.index]
            ranked.append(dict(index=sample.index, name=proxy["name"], node_id=node_id(proxy),
                               **network_stats(sample.samples_ms)))
        ranked.sort(key=lambda n: (-n["successes"], n["median_ms"] or 0, n["name"]))
    elif data.index >= len(proxies):
        raise HTTPException(422, "invalid_node_index")

    with store.transaction() as db:
        live = db.execute(query, (sid,)).fetchone()
        if not live or tuple(live) != tuple(row):
            raise HTTPException(409, "subscription_changed")
        db.execute("DELETE FROM device_reports WHERE measured<?", (now - WINDOW,))
        previous = db.execute("SELECT * FROM device_reports WHERE sid=? AND device=? AND network=?", key).fetchone()
        report = unpack(store, previous) if previous else {}
        if report.get("digest") != data.digest:
            report = dict(digest=data.digest, nodes=[], samples={}, ranked_at=0)
        if sweep:
            if measured < report["ranked_at"]:
                raise HTTPException(409, "older_sample")
            report.update(nodes=ranked, ranked_at=measured)
            if data.interval_minutes:
                report["interval"] = data.interval_minutes * 60
        else:
            bucket = report["samples"].setdefault(str(data.index), {})
            for kind in TTL:
                item = getattr(data, kind)
                if item is None:
                    continue
                if measured < bucket.get(kind, {}).get("measured_at", 0) or (
                        kind == "network" and measured < report["ranked_at"]):
                    raise HTTPException(409, "older_sample")
                values = item.model_dump(exclude_unset=True)
                if kind == "network":
                    values.update(network_stats(item.samples_ms))
                bucket[kind] = dict(measured_at=measured, values=values)
        for index, items in list(report["samples"].items()):
            kept = {k: v for k, v in items.items() if v["measured_at"] >= now - WINDOW
                    and not (sweep and k == "network" and v["measured_at"] <= measured)}
            if kept:
                report["samples"][index] = kept
            else:
                del report["samples"][index]
        if report["ranked_at"] < now - WINDOW:
            report.update(nodes=[], ranked_at=0)
        payload = store.cipher.encrypt(json.dumps(report, ensure_ascii=False).encode())
        db.execute("INSERT OR REPLACE INTO device_reports VALUES(?,?,?,?,?)", (*key, now, payload))
        db.execute("""DELETE FROM device_reports WHERE rowid IN (SELECT rowid FROM device_reports WHERE sid=?
                      ORDER BY measured DESC,rowid DESC LIMIT -1 OFFSET 64)""", (sid,))
    return dict(origin="device", device=device, network=network, measured=measured,
                count=len(ranked) if sweep else 1)


def read(store, sid, device, network, *, ranking=False):
    now = int(time.time())
    with store.transaction(False) as db:
        row = db.execute("""SELECT measured,payload,profile,paused FROM device_reports JOIN delivered_subscriptions ON sid=id
                            WHERE sid=? AND device=? AND network=? AND measured>=?""",
                         (sid, device, network, now - WINDOW)).fetchone()
    result = dict(origin="device", usage="user_experience", device=device, network=network, nodes=[], current=False,
                  status="missing", activity="unknown", fallback="client_probe")
    if not row:
        return result
    report = unpack(store, row)
    current = report["digest"] == hashlib.sha256(row["profile"].encode()).hexdigest()
    age = now - row["measured"]
    interval = report.get("interval")
    activity = ("silent" if age > 2 * interval + 300 else "recent") if interval else "unknown"
    result.update(current=current, last_seen=row["measured"], activity=activity,
                  measured=report["ranked_at"] or None)
    if not ranking:
        result["measured"] = max([report["ranked_at"]] + [
            item["measured_at"] for items in report["samples"].values() for item in items.values()
        ]) or None
    if not current or row["paused"]:
        return dict(result, status="paused" if row["paused"] else "version_changed")
    if activity == "silent":
        return dict(result, status="offline_suspected")
    if ranking:
        if not report["nodes"]:
            return result
        if now - report["ranked_at"] >= TTL["network"]:
            return dict(result, status="expired")
        return dict(result, nodes=report["nodes"], status="fresh", fallback=None)

    full = {n["index"]: n for n in report["nodes"] if "index" in n}
    legacy = {n["name"]: n for n in report["nodes"] if "index" not in n}
    states = set()
    for index, proxy in enumerate(yaml.safe_load(row["profile"])["proxies"]):
        if emergency.is_emergency(proxy):
            continue
        items = report["samples"].get(str(index), {})
        baseline = full.get(index) or legacy.get(proxy["name"])
        if baseline and "network" not in items:
            items["network"] = dict(measured_at=report["ranked_at"],
                                    values=network_stats(baseline["samples_ms"]))
        metrics = {kind: dict(status="missing") for kind in TTL}
        for kind, entry in items.items():
            stamp, values = entry["measured_at"], entry["values"]
            if stamp < now - WINDOW:
                continue
            expires = stamp + TTL[kind]
            state = "expired" if now >= expires else "failed" if "error" in values else "fresh"
            metrics[kind] = dict(status=state, measured_at=stamp, expires_at=expires)
            if state == "fresh":
                metrics[kind]["values"] = values
            states.add(state)
        result["nodes"].append(dict(name=proxy["name"], node_id=node_id(proxy), metrics=metrics))
    for status in ("fresh", "failed", "expired"):
        if status in states:
            result["status"] = status
            break
    if result["nodes"] and all(n["metrics"]["network"]["status"] == "fresh" for n in result["nodes"]):
        result["fallback"] = None
    return result
