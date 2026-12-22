"""Stateless cloud management. No shell, subscription secrets or controller access."""
from contextlib import asynccontextmanager
from functools import wraps
from contextvars import ContextVar
import hashlib
import hmac
import json
import re
import secrets
import time
from typing import Any, Literal

from fastapi import HTTPException
from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel, ConfigDict, StrictBool
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.responses import Response

import home_priority as hp
import router_metrics as rm
import router_scenes
import router_diagnostics


class Operation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    router_id: rm.RouterId
    goal: Literal["collection", "prioritize", "unprioritize"]
    mode: Literal["standard", "latency", "paused"] | None = None
    seconds: Literal[300, 360] | None = None
    report_choices: bool | None = None
    video_probe: bool | None = None
    download_probe: bool | None = None
    kind: Literal["youtube", "ps5"] | None = None
    verified: bool = False
    layout: Literal["flat", "nested"] | None = None


def public(value):
    if isinstance(value, dict):
        return {k: public(v) for k, v in value.items()
                if k not in ("digest", "runtime", "network_id", "revision", "device", "token", "scope_hash")}
    if isinstance(value, list):
        return [public(item) for item in value]
    return value


def result(data, message, status="done", reason=None, *, goal="status"):
    step = dict(kind={"ready":"confirm", "blocked":"stop", "done":"done"}[status], message=message)
    if status == "ready":
        step.update(tool="viawisp_execute", arguments=dict(operation=data["operation"], ticket=data["ticket"]))
    return dict(protocol=1, goal=goal, status=status, reason=reason, data=public(data),
                phase="unknown", planned_phase=None, outcome=reason or status, next=step)


def blocked(reason="plan_changed"):
    return result({}, "请重新检查目标和当前状态，再生成预览。", "blocked", reason)


# Each HTTP request has its own identity, including calls dispatched to worker threads.
principal = ContextVar("remote_principal", default=None)


class Gateway:
    def __init__(self, store, app):
        self.store, self.app = store, app

    def authorized(self, token):
        with self.store.transaction(False) as db:
            row = db.execute("SELECT value FROM control_meta WHERE name='remote_mcp'").fetchone()
            supplied = hashlib.sha256(token.encode()).hexdigest()
            if row and hmac.compare_digest(row[0], supplied):
                return ("legacy", "manage", supplied)
            for record in db.execute("SELECT value FROM control_meta WHERE name GLOB 'client:*'"):
                entry = json.loads(record[0])
                if hmac.compare_digest(entry["token_hash"], supplied) and entry["expires"] > time.time():
                    return (entry["id"], entry["role"], entry["revision"])
            return None

    async def __call__(self, scope, receive, send):
        headers = Headers(scope=scope)
        auth = headers.getlist("authorization")
        if "origin" in headers:
            status = 403
        elif len(auth) != 1 or not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", auth[0]):
            status = 401
        else:
            identity = await run_in_threadpool(self.authorized, auth[0][7:])
            if identity:
                context = principal.set(identity)
                try:
                    return await self.app(scope, receive, send)
                finally:
                    principal.reset(context)
            status = 401
        await Response(status_code=status, headers={"Cache-Control": "no-store"})(scope, receive, send)


def gateway(store):
    server = FastMCP("Viawisp", log_level="WARNING", host="0.0.0.0", streamable_http_path="/api/v2/mcp",
                     json_response=True, stateless_http=True, max_request_body_size=32768,
                     instructions="先 discover，再 status。写入先 plan，逐项告知影响并取得用户明确确认后 execute。")
    key = secrets.token_bytes(32)

    def cloud_tool(fn):
        # Decryption and YAML rendering must not stall downloads or heartbeats.
        @wraps(fn)
        async def invoke(**args):
            return await run_in_threadpool(fn, **args)
        return server.tool()(invoke)

    def target(rid):
        return next((r for r in rm.status(store) if r["router_id"] == rid and r["state"] != "revoked"), None)

    @cloud_tool
    def viawisp_discover() -> dict[str, Any]:
        """列出该实例的订阅和软路由。多台设备时先确认目标。"""
        with store.transaction(False) as db:
            subs = [dict(r) for r in db.execute("SELECT id,name,paused FROM subscriptions")]
        return result(dict(subscriptions=subs, routers=rm.status(store), scope="cloud", role=principal.get()[1]),
                      "使用 router_id 查询采集和排名。", goal="discover")

    @cloud_tool
    def viawisp_status(router_id: rm.RouterId,
                       view: Literal["collection", "rank", "scenes", "priority", "selection"] = "collection",
                       include_names: StrictBool = False) -> dict[str, Any]:
        """查询回执、家庭排名、场景、实际下发或节点快照。名称仅按需返回。"""
        row = target(router_id)
        if not row:
            return blocked("router_missing")
        try:
            data = {"collection": lambda: row, "rank": lambda: rm.analyze(store, router_id, 24, 10),
                    "priority": lambda: hp.evaluate(store, router_id),
                    "scenes": lambda: router_scenes.describe(store, router_id),
                    "selection": lambda: rm.last_selection(store, router_id, include_names)}[view]()
            return result(data, "以回执和样本时间为准。网络排名不代表实播画质。")
        except HTTPException as exc:
            return blocked(exc.detail)

    @cloud_tool
    def viawisp_diagnose(router_id: rm.RouterId) -> dict[str, Any]:
        """只读检查云端样本、心跳、队列和设置应用状态。"""
        row = target(router_id)
        if not row:
            return blocked("router_missing")
        report = rm.analyze(store, router_id, 24, 5)
        return result(dict(row, diagnosis=router_diagnostics.explain(row, report), network_health=report.get("network_health"), sync=report.get("sync"),
                           measurement_status=report["status"]),
                      "心跳只代表采集器状态。按 network_health 检查测速覆盖及失败，按 sync 核对内容版本。", goal="diagnose")

    def change(op, ticket=None):
        identity = principal.get()
        if not identity or identity[1] != "manage":
            return result({}, "此客户端只有查看权限。", "blocked", "read_only")
        row = target(op.router_id)
        if not row:
            return blocked("router_missing")
        collection = op.goal == "collection"
        try:
            if collection:
                if not op.mode or op.kind or op.layout or op.verified:
                    return blocked("invalid_collection")
                if not row["collection"]["heartbeat"]:
                    return blocked("collector_required")
                before = row["collection"]["desired"]
                values = {**before, **op.model_dump(include={"mode","seconds","report_choices","video_probe","download_probe"},
                                                      exclude_none=True)}
                if op.mode != "standard":
                    if op.video_probe or op.download_probe:
                        return blocked("standard_required")
                    values["video_probe"] = values["download_probe"] = False
                if values["download_probe"] and not row["collection"]["health"].get("download_supported"):
                    return blocked("collector_upgrade_required")
                if values == before and ticket is not None:
                    return blocked()
                if values == before:
                    return result(row, "设置已一致，请核对设备回执。")
                request = rm.CollectionChange(**values, confirm=True)
                effect = "切换窗口会清空旧队列，可能影响排名。离线设备重连后应用。"
                if values["download_probe"]:
                    effect += "采集器启动满一小时后，将通过当前代理出口每小时最多下载一次 2 MiB，会消耗流量。"
                if values["video_probe"]:
                    effect += "将对最多三条线路探测 YouTube，每轮间隔至少 15 分钟，会消耗流量。"
                if values["report_choices"]:
                    effect += "将上报业务组节点序号，可查询名称。"
            else:
                enable = op.goal == "prioritize"
                if (any(v is not None for v in (op.mode,op.seconds,op.report_choices,op.video_probe,op.download_probe))
                        or op.verified and (not enable or op.kind != "ps5")
                        or op.layout and (op.kind or not enable)):
                    return blocked("invalid_priority")
                before = hp.evaluate(store, op.router_id)
                request = hp.Change(revision=before["revision"], confirm=True, enabled=enable,
                                    kind=op.kind, verified=op.verified, layout=op.layout)
                hp.evaluate(store, op.router_id, request, preview_only=True)
                effect = "影响此订阅所有设备的下次刷新。关闭家庭排序会一并撤回专项排名。切换布局可能重置手选。"
            expiry = int(time.time()) + 300 if ticket is None else int(ticket.split(".")[0])
            payload = json.dumps([identity, op.model_dump(), row["subscription_id"], request.model_dump(), expiry],
                                 sort_keys=True).encode()
            signed = str(expiry) + "." + hmac.digest(key, payload, "sha256").hex()
            if ticket is None:
                return result(dict(subscription_id=row["subscription_id"], before=before,
                                   operation=op.model_dump(exclude_none=True), ticket=signed, expires=expiry),
                              effect + "明确确认后用原 operation 和 ticket 调用 viawisp_execute。", "ready", goal=op.goal)
            if expiry < time.time() or not hmac.compare_digest(ticket.encode(), signed.encode()):
                return blocked()
            saved = (rm.configure(store, op.router_id, request) if collection
                     else hp.evaluate(store, op.router_id, request))
            if collection:
                check = target(op.router_id)
                expected = {**values, "generation": values["generation"] + 1}
                if not check or check["collection"]["desired"] != expected or saved["desired"] != expected:
                    return blocked("unverified")
                saved = check["collection"]
            elif op.layout:
                if saved.get("layout") != op.layout:
                    return blocked("unverified")
            else:
                scope = saved.get("business", {}).get(op.kind, {}) if op.kind else saved
                if scope.get("enabled") != enable or op.verified and not scope.get("calibrated"):
                    return blocked("unverified")
            return result(saved, "云端已保存，请用 status 核对设备应用回执。" if collection else "已回读云端策略，设备按原计划刷新。", goal=op.goal)
        except HTTPException as exc:
            return blocked(exc.detail)
        except ValueError:
            return blocked()

    @cloud_tool
    def viawisp_plan(operation: Operation) -> dict[str, Any]:
        """预览采集或家庭排序修改。collection 须指定 mode。专项用 kind，PS5 实战校准后才可 verified。"""
        return change(operation)

    @cloud_tool
    def viawisp_execute(operation: Operation, ticket: str, confirm: StrictBool) -> dict[str, Any]:
        """仅在用户确认预览后提交原操作及五分钟内有效的票据。"""
        if not confirm or not re.fullmatch(r"[0-9]{10}\.[a-f0-9]{64}", ticket):
            return blocked("confirmation_required")
        return change(operation, ticket)

    @cloud_tool
    def viawisp_recover(router_id: rm.RouterId) -> dict[str, Any]:
        """只预览暂停采集，仍保留心跳。临时策略紧急撤销请用局域网 viawisp recover。"""
        return change(Operation(router_id=router_id, goal="collection", mode="paused"))

    remote = server.streamable_http_app()

    @asynccontextmanager
    async def lifespan(app):
        async with server.session_manager.run():
            yield

    return Gateway(store, remote), lifespan
