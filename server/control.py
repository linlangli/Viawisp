"""V2 control plane. V1 remains the sole public download endpoint."""
import hmac
import admissions
import device_metrics
import emergency
import router_metrics
import router_scenes
import home_priority
from build_diagnostics import failure_result
from extensions import SCENES
import json
import os
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from cryptography.fernet import Fernet
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from subscriptions import SubscriptionStore, TOKEN, timestamp

Id = Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9_-]{1,64}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class EmergencyChange(Model):
    confirm: bool
    revision: router_metrics.Digest
    action: Literal["enable", "rotate", "disable"]


class RemoteAccess(Model):
    confirm: bool
    token_hash: router_metrics.Digest | None = None


class ClientAccess(RemoteAccess):
    action: Literal["enable", "rotate", "revoke"]
    role: Literal["read", "manage"] = "read"
    days: int = Field(default=30, ge=1, le=365)
    revision: router_metrics.Digest | None = None


class SourceDiagnosis(Model):
    source_id: Id
    confirm: bool = False
    revision: router_metrics.Digest | None = None
    router_id: router_metrics.RouterId | None = None
    url_digest: router_metrics.Digest | None = None


class Source(Model):
    id: Id
    name: Name
    url: str

    @field_validator("url")
    @classmethod
    def https(cls, value):
        url = urlsplit(value)
        if url.scheme != "https" or not url.hostname or url.username or url.fragment:
            raise ValueError("https")
        return value


class Condition(Model):
    metric: Name
    eq: bool | str | float | None = None
    gt: float | None = None
    gte: float | None = None
    lt: float | None = None
    lte: float | None = None


class ScoreTerm(Model):
    metric: Name
    prefer: Literal["higher", "lower"]
    weight: int = Field(ge=1, le=100)
    min: float = Field(ge=-1e18, le=1e18)
    max: float = Field(ge=-1e18, le=1e18)
    missing: Literal["exclude", "zero"] = "exclude"


class Selection(Model):
    limit: int | None = Field(None, ge=1, le=2000)
    distinct_by: Name | None = None


class Strategy(Model):
    filters: list[Condition] = Field(default_factory=list, max_length=32)
    tiers: list[Annotated[list[Condition], Field(min_length=1, max_length=16)]] = Field(default_factory=list, max_length=8)
    score: list[ScoreTerm] = Field(default_factory=list, max_length=16)
    select: Selection | None = None


class Group(Model):
    strategy: Id | None = None
    name: Name
    type: Literal["select", "fallback", "url-test"]
    source: Literal["all", "auto", "ai", "keyword", "selected", "none"]
    include: list[Name] = []
    roles: list[Literal["proxy", "ai", "final", "youtube"]] = []
    domains: list[Name] = []
    members: list[Name] = []
    keyword: Name | None = None
    check: dict | None = None


def basic_groups():
    # Persist expanded groups so agents can inspect and edit one group at a time.
    def group(scene, **kwargs):
        return Group(name=scene["group"], type=scene["group_type"], source=scene["source"], **kwargs)

    basic = SCENES["basic"]
    return [
        Group(name="Proxies", type="select", source="all", include=[basic["group"]], roles=["proxy"]),
        group(basic, check={"tolerance": 50}),
        group(SCENES["ai"], roles=["ai"]),
        Group(name="Final", type="select", source="none", include=["Proxies", "DIRECT"], roles=["final"]),
    ]


Country = Annotated[str, StringConstraints(pattern=r"^[A-Z]{2}$")]


class Weights(Model):
    purity: int = Field(60, ge=0, le=100)
    connectivity: int = Field(30, ge=0, le=100)
    latency: int = Field(10, ge=0, le=100)

    @model_validator(mode="after")
    def check_total(self):
        if self.purity + self.connectivity + self.latency != 100:
            raise ValueError("weights")
        return self


class Ranking(Model):
    countries: list[Country] = Field(default=["JP"], min_length=1)
    weights: Weights = Weights()
    min_purity: int = Field(60, ge=0, le=100)
    max_delay: int = Field(3000, gt=0)


class Override(Model):
    kind: Literal["DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD"]
    target: Name
    value: Name


class Routing(Model):
    # Sparse host maps. DNS uses exact names or +.suffix, never raw resolver URLs.
    exact: dict[str, Name] = Field(default_factory=dict, max_length=256)
    suffix: dict[str, Name] = Field(default_factory=dict, max_length=256)
    dns: dict[str, Name] = Field(default_factory=dict, max_length=256)


class QuotaLabel(Model):
    position: Literal["prefix", "suffix"] = "suffix"
    mode: Literal["both", "traffic", "days", "off"] = "both"
    warn_days: int = Field(3, ge=0, le=365)
    warn_percent: int = Field(10, ge=0, le=100)


class Profile(Model):
    quota_label: QuotaLabel | None = None
    id: Id
    name: Name
    sources: list[Id] = Field(min_length=1)
    exclude_keywords: list[Name] = []
    allowed_countries: list[Country] = []
    minimum_purity: int = Field(0, ge=0, le=100)
    groups: list[Group] | None = Field(None, min_length=1)
    proxy_domains: list[str] = []
    google_access: bool | None = None
    google_dns: bool | None = None
    routing: Routing | None = None
    route_templates: dict[Id, Routing] | None = Field(None, max_length=32)
    overrides: list[Override] | None = None
    rule_providers: dict[str, dict] | None = None
    strategies: dict[Id, Strategy] | None = Field(None, max_length=64)
    ranking: Ranking = Ranking()
    ai_monitor: bool | None = None
    auto_monitor: Name | None = None
    auto_monitor_ms: int | None = Field(None, ge=100, le=5000)
    interval_hours: int = Field(6, ge=0, le=720)
    min_retained_percent: int = Field(50, ge=0, le=100)

    @field_validator("groups", mode="before")
    @classmethod
    def expand_preset(cls, value):
        return basic_groups() if value == "basic" else value

    @field_validator("sources")
    @classmethod
    def unique(cls, value):
        if len(set(value)) != len(value):
            raise ValueError("duplicate")
        return value


class Import(Model):
    profile: Profile
    sources: list[Source] = Field(min_length=1)


class Binding(Model):
    profile: Id


class Publication(Binding):
    name: Name


class Edit(Model):
    name: Name | None = None
    paused: bool | None = None


class Rollback(Model):
    version: int = Field(gt=0)


SCHEMA = """
CREATE TABLE IF NOT EXISTS control_meta(name TEXT PRIMARY KEY,value BLOB);
CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,name TEXT UNIQUE,secret BLOB);
CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY,spec TEXT,due INTEGER);
CREATE TABLE IF NOT EXISTS measurements(pid TEXT, measured INTEGER, sample BLOB);
CREATE INDEX IF NOT EXISTS measurements_by_profile ON measurements(pid,measured);
CREATE TRIGGER IF NOT EXISTS cleanup_measurements AFTER DELETE ON profiles
 BEGIN DELETE FROM measurements WHERE pid=OLD.id; END;
CREATE TABLE IF NOT EXISTS bindings(sid TEXT PRIMARY KEY,pid TEXT,summary TEXT,legacy TEXT,writing INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS device_reports(sid TEXT,device TEXT,network TEXT,measured INTEGER,
 payload BLOB,PRIMARY KEY(sid,device,network));
CREATE TRIGGER IF NOT EXISTS clear_device_reports AFTER DELETE ON subscriptions
 BEGIN DELETE FROM device_reports WHERE sid=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS unbind_device_reports AFTER DELETE ON bindings
 BEGIN DELETE FROM device_reports WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS rebind_device_reports AFTER UPDATE OF pid ON bindings WHEN NEW.pid!=OLD.pid
 BEGIN DELETE FROM device_reports WHERE sid=OLD.sid; END;
CREATE TABLE IF NOT EXISTS ai_checks(sid TEXT PRIMARY KEY, checked INTEGER, status TEXT,
 failures INTEGER, triggered INTEGER, job TEXT);
CREATE TRIGGER IF NOT EXISTS clear_ai_check AFTER DELETE ON bindings
 BEGIN DELETE FROM ai_checks WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS rebind_ai_check AFTER UPDATE OF pid ON bindings WHEN NEW.pid!=OLD.pid
 BEGIN DELETE FROM ai_checks WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS reset_ai_check AFTER UPDATE OF profile,paused ON subscriptions
 BEGIN UPDATE ai_checks SET failures=0,checked=0,status='pending' WHERE sid=NEW.id; END;
CREATE TABLE IF NOT EXISTS auto_checks(sid TEXT PRIMARY KEY, checked INTEGER, status TEXT,
 failures INTEGER, triggered INTEGER, job TEXT);
CREATE TRIGGER IF NOT EXISTS clear_auto_check AFTER DELETE ON bindings
 BEGIN DELETE FROM auto_checks WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS rebind_auto_check AFTER UPDATE OF pid ON bindings WHEN NEW.pid!=OLD.pid
 BEGIN DELETE FROM auto_checks WHERE sid=OLD.sid; END;
CREATE TRIGGER IF NOT EXISTS reset_auto_check AFTER UPDATE OF profile,paused ON subscriptions
 BEGIN UPDATE auto_checks SET failures=0,checked=0,status='pending' WHERE sid=NEW.id; END;
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT,pid TEXT,sid TEXT,name TEXT,
 state TEXT,created TEXT,result TEXT,request_key TEXT UNIQUE);
CREATE UNIQUE INDEX IF NOT EXISTS pending ON jobs(kind,pid,ifnull(sid,''),ifnull(name,''))
 WHERE state IN ('queued','running');
CREATE TABLE IF NOT EXISTS versions(version INTEGER PRIMARY KEY AUTOINCREMENT,sid TEXT,
 created TEXT,body BLOB,summary TEXT);
CREATE INDEX IF NOT EXISTS by_link ON versions(sid,version);
CREATE TRIGGER IF NOT EXISTS managed_content BEFORE UPDATE OF profile ON subscriptions
 WHEN EXISTS(SELECT 1 FROM bindings WHERE sid=OLD.id AND writing=0)
 BEGIN SELECT RAISE(ABORT,'managed'); END;
CREATE TRIGGER IF NOT EXISTS cleanup AFTER DELETE ON subscriptions
 BEGIN DELETE FROM bindings WHERE sid=OLD.id; DELETE FROM versions WHERE sid=OLD.id; END;
"""


class Store(SubscriptionStore):
    managed_view = 'delivered_subscriptions'

    def __init__(self, directory, key):
        self._active = ContextVar("task_db", default=None)
        self.directory = directory
        self.cipher = Fernet(key)
        super().__init__(directory)
        with closing(self.connect()) as db:
            import changes
            db.executescript(SCHEMA + router_metrics.SCHEMA + home_priority.SCHEMA + changes.SCHEMA)
            home_priority.install_view(db)
            with db:
                db.execute("INSERT OR IGNORE INTO control_meta VALUES('key_check',?)",
                           (self.cipher.encrypt(b"pilot-v2"),))
                self.cipher.decrypt(db.execute("SELECT value FROM control_meta WHERE name='key_check'").fetchone()[0])

        self.gateway = emergency.Gateway(self)

    def connect(self):
        db = super().connect()
        if hasattr(self, "gateway"):
            emergency.install_view(db, self.cipher)
        return db

    @contextmanager
    def atomic(self):
        # Inner API operations share the outer transaction and cannot commit separately.
        with self.transaction() as db:
            token = self._active.set(db)
            try:
                yield db
            finally:
                self._active.reset(token)

    @contextmanager
    def transaction(self, write=True):
        if self._active.get() is not None:
            yield self._active.get()
            return
        with closing(self.connect()) as db, db:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    def replace(self, db, sid, body, summary):
        old = one(db, """SELECT profile,updated_at,summary FROM subscriptions JOIN bindings
                         ON sid=id WHERE id=? AND paused=0""", sid)
        db.execute("INSERT INTO versions(sid,created,body,summary) VALUES(?,?,?,?)",
                   (sid, old["updated_at"], self.cipher.encrypt(old["profile"].encode()), old["summary"]))
        db.execute("""DELETE FROM versions WHERE sid=? AND version NOT IN
                      (SELECT version FROM versions WHERE sid=? ORDER BY version DESC LIMIT 20)""", (sid, sid))
        db.execute("UPDATE bindings SET writing=1 WHERE sid=?", (sid,))
        db.execute("UPDATE subscriptions SET profile=?,updated_at=? WHERE id=?", (body, timestamp(), sid))
        db.execute("UPDATE bindings SET writing=0,summary=? WHERE sid=?", (summary, sid))
        home_priority.refresh_baseline(self, db, sid, body)


def one(db, sql, *args):
    row = db.execute(sql, args).fetchone()
    if not row:
        raise HTTPException(404, "not_found")
    return row


def enqueue(db, kind, pid, sid=None, name=None, key=None):
    if kind == "refresh" and admissions.active(db, sid):
        raise HTTPException(409, "job_pending")
    args = (kind, pid, sid, name)
    if key:
        prior = db.execute("SELECT * FROM jobs WHERE request_key=?", (key,)).fetchone()
        if prior:
            if tuple(prior[k] for k in ("kind", "pid", "sid", "name")) != args:
                raise HTTPException(409, "key_reused")
            return {"job": prior["id"]}
    prior = db.execute("""SELECT id FROM jobs WHERE kind=? AND pid=? AND sid IS ? AND name IS ?
                          AND state IN ('queued','running')""", args).fetchone()
    if prior:
        return {"job": prior["id"]}
    job = uuid.uuid4().hex
    db.execute("INSERT INTO jobs VALUES(?,?,?,?,?,'queued',?,NULL,?)", (job, *args, timestamp(), key))
    return {"job": job}


def settings():
    directory = Path(os.environ["PILOT_DATA_DIR"])
    if not (directory / "subscriptions.sqlite3").is_file():
        raise RuntimeError("V1 database missing; check PILOT_DATA_DIR")
    return Store(directory, os.environ["PILOT_DATA_KEY"])


def create_app(store=None, admin=None, operator=None):
    package = Path(__file__).resolve().parent.parent / "package.json"
    metadata = json.loads(package.read_text()) if package.is_file() else {}
    digest = metadata.get("serverDigest")
    store = store or settings()
    admin = admin or os.environ["PILOT_SUBSCRIPTION_ADMIN_KEY"]
    operator = operator or os.getenv("PILOT_OPERATOR_KEY")
    if not TOKEN.fullmatch(admin) or (operator and (not TOKEN.fullmatch(operator) or operator == admin)):
        raise ValueError("invalid credentials")

    def auth(request: Request, authorization: str = Header("")):
        # Device credentials only allow telemetry and the fixed collection settings receipt.
        if request.scope.get("endpoint") in (router_upload, router_heartbeat):
            request.state.admin = False
            request.state.router = router_metrics.authorize(store, authorization)
            return
        supplied = authorization.encode()
        request.state.admin = hmac.compare_digest(supplied, f"Bearer {admin}".encode())
        if not request.state.admin and not (operator and hmac.compare_digest(supplied, f"Bearer {operator}".encode())):
            raise HTTPException(401, "unauthorized")

    def manage(request: Request):
        if not request.state.admin:
            raise HTTPException(403, "admin_required")

    app = FastAPI(dependencies=[Depends(auth)], docs_url=None, redoc_url=None, openapi_url=None)
    private = [Depends(manage)]
    base = "/api/v2"

    @app.middleware("http")
    async def no_cache(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"detail": "invalid_input", "fields": [e["loc"] for e in exc.errors()]}, 422)

    @app.exception_handler(sqlite3.IntegrityError)
    async def conflict(request, exc):
        return JSONResponse({"detail": "conflict"}, 409)

    @app.exception_handler(sqlite3.OperationalError)
    async def unavailable(request, exc):
        return JSONResponse({"detail": "database_unavailable"}, 503)

    @app.get(base + "/emergency", dependencies=private)
    def emergency_status():
        return store.gateway.status()

    @app.put(base + "/emergency", dependencies=private)
    def emergency_change(data: EmergencyChange):
        return store.gateway.change(data)

    @app.get(base + "/emergency/export", dependencies=private)
    def emergency_export():
        return store.gateway.export()

    @app.get(base + "/remote-access", dependencies=private)
    def access_status():
        with store.transaction(False) as db:
            return {"enabled": bool(db.execute("SELECT 1 FROM control_meta WHERE name='remote_mcp'").fetchone())}

    @app.put(base + "/remote-access", dependencies=private)
    def access_change(data: RemoteAccess):
        if not data.confirm or "token_hash" not in data.model_fields_set:
            raise HTTPException(422, "confirmation_required")
        with store.transaction() as db:
            db.execute("DELETE FROM control_meta WHERE name='remote_mcp'")
            if data.token_hash:
                db.execute("INSERT INTO control_meta VALUES('remote_mcp',?)", (data.token_hash,))
        return access_status()

    @app.get(base + "/remote-clients", dependencies=private)
    def clients():
        with store.transaction(False) as db:
            rows = db.execute("SELECT value FROM control_meta WHERE name GLOB 'client:*' ORDER BY name")
            return [{k: v for k, v in json.loads(row[0]).items() if k != "token_hash"} for row in rows]

    @app.put(base + "/remote-clients/{id}", dependencies=private)
    def client_change(id: Id, data: ClientAccess):
        if not data.confirm or bool(data.token_hash) != (data.action != "revoke"):
            raise HTTPException(422, "confirmation_required")
        name = "client:" + id
        with store.transaction() as db:
            old = db.execute("SELECT value FROM control_meta WHERE name=?", (name,)).fetchone()
            if bool(old) == (data.action == "enable") or (old and json.loads(old[0])["revision"] != data.revision):
                raise HTTPException(409, "client_changed")
            if data.action == "revoke":
                db.execute("DELETE FROM control_meta WHERE name=?", (name,))
                return {"id": id, "removed": True}
            import secrets
            entry = dict(id=id, role=data.role, expires=int(time.time()) + data.days * 86400,
                         revision=secrets.token_hex(32))
            db.execute("INSERT OR REPLACE INTO control_meta VALUES(?,?)",
                       (name, json.dumps(dict(entry, token_hash=data.token_hash))))
            return entry

    @app.get(base + "/health")
    def health():
        with store.transaction(False) as db:
            pending = db.execute("SELECT COUNT(*) FROM jobs WHERE state IN ('queued','running')").fetchone()[0]
        return {"api": 2, "emergency": int(bool(store.gateway.host)), "task_protocol": 1, "source_workflows": 1, "policy_templates": 1, "domain_routing": 1, "remote_clients": 1, "server_version": metadata.get("version"), "pending": pending, "server_digest": digest, "device_metrics": 1, "extension_catalog": 1,
                "router_diagnostics": 1, "router_metrics": 1, "router_collection": 1, "router_download": 1, "video_network": 1, "router_history": 1, "router_snapshot_names": 1,
                "router_scenes": 1, "router_observe": 1, "source_preflight": 1, "detach_preflight": 1, "subscription_health": 1, "source_diagnosis": 1,
                "home_priority": 1, "scene_priority": 1, "scene_layout": 1, "video_cost": 1}

    @app.get(base + "/routers/{rid}/priority", dependencies=private)
    def inspect_priority(rid: router_metrics.RouterId):
        return home_priority.evaluate(store, rid)

    @app.put(base + "/routers/{rid}/priority", dependencies=private)
    def change_priority(rid: router_metrics.RouterId, data: home_priority.Change):
        return home_priority.evaluate(store, rid, data)

    @app.post(base + "/subscriptions/{id}/router-match", dependencies=private)
    def match_router(id: Id, data: router_metrics.Match):
        return router_metrics.match(store, id, data)

    @app.post(base + "/router-heartbeat")
    def router_heartbeat(request: Request, data: router_metrics.Pulse):
        return router_metrics.heartbeat(store, request.state.router, data, request.headers.get("X-Viawisp-Download") == "1",
                                        request.headers.get("X-Viawisp-Build", ""))

    @app.get(base + "/routers/{rid}/selection", dependencies=private)
    def last_selection(rid: router_metrics.RouterId, names: bool = False):
        return router_metrics.last_selection(store, rid, names)

    @app.put(base + "/routers/{rid}/collection", dependencies=private)
    def set_collection(rid: router_metrics.RouterId, data: router_metrics.CollectionChange):
        return router_metrics.configure(store, rid, data)

    @app.post(base + "/router-windows")
    def router_upload(request: Request, data: router_metrics.Window):
        return router_metrics.ingest(store, request.state.router, data)

    @app.post(base + "/subscriptions/{id}/routers", dependencies=private)
    def enroll_router(id: Id, data: router_metrics.Enrollment):
        return router_metrics.enroll(store, id, data)

    @app.get(base + "/routers", dependencies=private)
    def router_status():
        return router_metrics.status(store)

    @app.delete(base + "/routers/{rid}", dependencies=private)
    def revoke_router(rid: router_metrics.RouterId):
        return router_metrics.revoke(store, rid)

    @app.get(base + "/routers/{rid}/scenes", dependencies=private)
    def router_applications(rid: router_metrics.RouterId,
                            video_node: Annotated[list[router_scenes.Node] | None, Query(max_length=4)] = None):
        return router_scenes.describe(store, rid, video_node)

    @app.get(base + "/routers/{rid}/analysis", dependencies=private)
    def router_analysis(rid: router_metrics.RouterId, hours: int = 24, limit: int = 5):
        if not 1 <= hours <= 168 or not 1 <= limit <= 20:
            raise HTTPException(422, "invalid_range")
        return router_metrics.analyze(store, rid, hours, limit)

    @app.get(base + "/extensions", dependencies=private)
    def extensions():
        from worker import extension_catalog
        return extension_catalog()

    @app.get(base + "/capabilities", dependencies=private)
    def capabilities():
        from worker import capability_catalog
        return capability_catalog()

    @app.get(base + "/sources", dependencies=private)
    def sources():
        with store.transaction(False) as db:
            return [dict(r) for r in db.execute("SELECT id,name FROM sources ORDER BY name")]

    @app.put(base + "/sources/{id}", dependencies=private)
    def source(id: Id, data: Source):
        if data.id != id:
            raise HTTPException(400, "id_mismatch")
        with store.transaction() as db:
            db.execute("""INSERT INTO sources VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
                          name=excluded.name,secret=excluded.secret""",
                       (id, data.name, store.cipher.encrypt(data.url.encode())))
        return {"id": id}

    @app.delete(base + "/sources/{id}", dependencies=private)
    def remove(id: Id):
        with store.transaction() as db:
            if any(id in json.loads(row[0])["sources"] for row in db.execute("SELECT spec FROM profiles")):
                raise HTTPException(409, "in_use")
            return {"removed": db.execute("DELETE FROM sources WHERE id=?", (id,)).rowcount}

    @app.post(base + "/import", dependencies=private)
    def migrate(data: Import):
        # Only stage new records. Never overwrite or attach a publication here.
        from worker import validate
        if data.profile.sources != [s.id for s in data.sources] or data.profile.interval_hours:
            raise HTTPException(422, "invalid_import")
        spec = data.profile.model_dump(exclude_none=True)
        validate(spec)
        with store.transaction() as db:
            for src in data.sources:
                existing = db.execute("SELECT name,secret FROM sources WHERE id=?", (src.id,)).fetchone()
                if existing:
                    if existing["name"] != src.name or store.cipher.decrypt(existing["secret"]).decode() != src.url:
                        raise HTTPException(409, "source_conflict")
                else:
                    db.execute("INSERT INTO sources VALUES(?,?,?)",
                               (src.id, src.name, store.cipher.encrypt(src.url.encode())))
            db.execute("INSERT INTO profiles VALUES(?,?,0)", (data.profile.id, json.dumps(spec)))
        return {"staged": data.profile.id, "sources": len(data.sources)}

    @app.get(base + "/profiles", dependencies=private)
    def profiles():
        with store.transaction(False) as db:
            return [json.loads(row[0]) for row in db.execute("SELECT spec FROM profiles ORDER BY id")]

    @app.get(base + "/profiles/{id}", dependencies=private)
    def profile(id: Id):
        with store.transaction(False) as db:
            return json.loads(one(db, "SELECT spec FROM profiles WHERE id=?", id)[0])

    @app.get(base + "/profiles/{id}/metrics", dependencies=private)
    def metrics(id: Id):
        from measurements import report
        with store.transaction(False) as db:
            one(db, "SELECT id FROM profiles WHERE id=?", id)
            return dict(report(store, db, id), origin="server", usage="server_health")

    @app.delete(base + "/profiles/{id}", dependencies=private)
    def remove_profile(id: Id):
        with store.transaction() as db:
            if db.execute("SELECT 1 FROM bindings WHERE pid=?", (id,)).fetchone() or db.execute(
                "SELECT 1 FROM jobs WHERE pid=? AND state IN ('queued','running')", (id,)
            ).fetchone():
                raise HTTPException(409, "in_use")
            return {"removed": db.execute("DELETE FROM profiles WHERE id=?", (id,)).rowcount}

    @app.post(base + "/profiles/validate", dependencies=private)
    @app.put(base + "/profiles/{id}", dependencies=private)
    def apply(data: Profile, request: Request):
        from worker import validate
        if request.path_params.get("id", data.id) != data.id:
            raise HTTPException(400, "id_mismatch")
        # Omitted groups must never migrate a saved profile (including implicit
        # legacy fallback/DIRECT). Explicit first-node monitoring needs fallback.
        inherit = data.groups is None
        if inherit:
            with store.transaction(False) as db:
                previous = db.execute("SELECT spec FROM profiles WHERE id=?", (data.id,)).fetchone()
            if previous:
                data.groups = Profile.model_validate_json(previous["spec"]).groups
            elif not data.auto_monitor:
                data.groups = basic_groups()
        spec = data.model_dump(exclude_none=True)
        validate(spec)
        with store.transaction() as db:
            for source_id in data.sources:
                one(db, "SELECT id FROM sources WHERE id=?", source_id)
            if request.method == "PUT":
                prior = db.execute("SELECT spec,due FROM profiles WHERE id=?", (data.id,)).fetchone()
                if inherit and (prior and prior["spec"]) != (previous and previous["spec"]):
                    raise HTTPException(409, "profile_changed")
                due = int(time.time()) + data.interval_hours * 3600
                if prior:
                    old = json.loads(prior["spec"])
                    controls = {"ai_monitor", "auto_monitor", "auto_monitor_ms"}
                    for kind in ("ai", "auto"):
                        if any(old.get(k) != spec.get(k) for k in controls if k.startswith(kind + "_")):
                            db.execute(f"DELETE FROM {kind}_checks WHERE sid IN (SELECT sid FROM bindings WHERE pid=?)", (data.id,))
                    if {k:v for k,v in old.items() if k not in controls} == {k:v for k,v in spec.items() if k not in controls} and old != spec:
                        due = prior["due"]
                db.execute("""INSERT INTO profiles VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
                              spec=excluded.spec,due=excluded.due""",
                           (data.id, json.dumps(spec), due))
        return spec

    @app.post(base + "/profiles/{id}/preview", dependencies=private)
    def preview(id: Id):
        with store.transaction() as db:
            one(db, "SELECT id FROM profiles WHERE id=?", id)
            return enqueue(db, "preview", id)

    links = base + "/subscriptions"
    reports = links + "/{id}/devices"

    @app.put(reports + "/{device}/{network}", dependencies=private)
    def upload_report(id: Id, device: Id, network: Id, data: device_metrics.DeviceReport):
        return device_metrics.save(store, id, device, network, data)

    @app.put(reports + "/{device}/{network}/metrics", dependencies=private)
    def upload_metrics(id: Id, device: Id, network: Id, data: device_metrics.SingleReport):
        return device_metrics.save(store, id, device, network, data)

    @app.get(reports + "/{device}/{network}/metrics", dependencies=private)
    def device_measurements(id: Id, device: Id, network: Id):
        return device_metrics.read(store, id, device, network)

    @app.get(reports, dependencies=private)
    def devices(id: Id):
        with store.transaction(False) as db:
            return [dict(r) for r in db.execute("SELECT device,network,measured FROM device_reports WHERE sid=? AND measured>=? ORDER BY measured DESC",
                                                (id, int(time.time()) - 30 * 86400))]

    @app.get(reports + "/{device}/{network}", dependencies=private)
    def device_report(id: Id, device: Id, network: Id):
        return device_metrics.read(store, id, device, network, ranking=True)

    @app.get(links)
    def listing():
        with store.transaction(False) as db:
            # Scheduled refreshes have no management receipt. Only surface the
            # last attempt for the current binding, separately from live stats.
            pending = {r["sid"]: r["state"] for r in db.execute(
                "SELECT sid,state FROM jobs WHERE kind IN ('source_add','source_detach') AND state IN ('queued','running')")}
            failures = {}
            for job in db.execute("""SELECT sid,created,result FROM jobs WHERE state='failed' AND rowid IN (
                    SELECT MAX(j.rowid) FROM jobs j JOIN bindings b ON b.sid=j.sid AND b.pid=j.pid
                    WHERE j.kind='refresh' GROUP BY j.sid)"""):
                failures[job["sid"]] = dict(created=job["created"], **failure_result(json.loads(job["result"] or "{}")))
            auto = {r["sid"]: dict(r) for r in db.execute("SELECT * FROM auto_checks")}
            checks = {r["sid"]: dict(r) for r in db.execute("SELECT * FROM ai_checks")}
            orders = {r["sid"]: {"enabled": True, "serving": bool(r["serving"])}
                      for r in db.execute("""SELECT sid, body IS NOT NULL AND
                      expires>=CAST(strftime('%s','now') AS INTEGER) serving FROM home_priority""")}
            services = {}
            for sid, kind, published in db.execute("""SELECT c.sid,c.kind,(
                    SELECT d.published FROM scene_delivery d WHERE d.sid=c.sid
                    AND d.expires>=CAST(strftime('%s','now') AS INTEGER) ORDER BY d.expires LIMIT 1)
                    FROM scene_choices c JOIN home_priority h ON h.sid=c.sid"""):
                orders_now = json.loads(published or "{}")
                status = dict(enabled=True, serving=bool(orders_now.get(kind)))
                if kind == "youtube" and orders_now.get("youtube_network"):
                    status["network"] = True
                if kind == "youtube" and orders_now.get("youtube_economy"):
                    status["economy"] = True
                services.setdefault(sid, {})[kind] = status
            return [{**dict(r), "summary": json.loads(r["summary"] or "{}"),
                     **({"source_admission": pending[r["id"]]} if r["id"] in pending else {}),
                     **({"last_build_failure": failures[r["id"]]} if r["id"] in failures else {}),
                     **({"home_priority": orders[r["id"]]} if r["id"] in orders else {}),
                     **({"scene_priority": services[r["id"]]} if r["id"] in services else {}),
                     "ai_monitor": checks.get(r["id"]), "auto_monitor": auto.get(r["id"])} for r in db.execute(
                """SELECT id,name,paused,updated_at,pid,summary FROM subscriptions
                   LEFT JOIN bindings ON id=sid ORDER BY name""")]

    @app.post(links + "/{id}/source-diagnosis", dependencies=private)
    def diagnose_source(id: Id, data: SourceDiagnosis):
        from source_diagnosis import diagnose
        return diagnose(store, id, data)

    @app.get(links + "/{id}/health", dependencies=private)
    def subscription_health(id: Id):
        from subscription_health import report
        with store.transaction(False) as db:
            db.execute("BEGIN")
            row = one(db, """SELECT s.id,s.updated_at,b.pid,b.summary,p.spec,p.due FROM subscriptions s
                          LEFT JOIN bindings b ON s.id=b.sid LEFT JOIN profiles p ON b.pid=p.id
                          WHERE s.id=?""", id)
            return report(store, db, row, int(time.time()))

    @app.get(links + "/{id}")
    def get(id: Id):
        with store.transaction(False) as db:
            return dict(one(db, "SELECT id,name,token,updated_at FROM subscriptions WHERE id=?", id))

    def cancel_updates(db, sid):
        db.execute("UPDATE jobs SET state='cancelled' WHERE sid=? AND state IN ('queued','running')", (sid,))

    @app.patch(links + "/{id}", dependencies=private)
    def edit(id: Id, data: Edit):
        if data.name is None and data.paused is None:
            raise HTTPException(422, "empty_edit")
        with store.transaction() as db:
            one(db, "SELECT id FROM subscriptions WHERE id=?", id)
            db.execute("UPDATE subscriptions SET name=coalesce(?,name),paused=coalesce(?,paused) WHERE id=?",
                       (data.name, data.paused, id))
            if data.paused:
                cancel_updates(db, id)
            return dict(one(db, "SELECT id,name,paused FROM subscriptions WHERE id=?", id))

    @app.delete(links + "/{id}", dependencies=private)
    def remove_subscription(id: Id):
        with store.transaction() as db:
            cancel_updates(db, id)
            return {"removed": db.execute("DELETE FROM subscriptions WHERE id=?", (id,)).rowcount}

    @app.post(links, dependencies=private)
    def create(data: Publication, idempotency_key: Id | None = Header(None)):
        with store.transaction() as db:
            one(db, "SELECT id FROM profiles WHERE id=?", data.profile)
            return enqueue(db, "create", data.profile, name=data.name, key=idempotency_key)

    @app.put(links + "/{id}/binding", dependencies=private)
    def bind(id: Id, data: Binding):
        with store.transaction() as db:
            one(db, "SELECT id FROM profiles WHERE id=?", data.profile)
            owner = one(db, "SELECT publisher FROM subscriptions WHERE id=?", id)[0]
            db.execute("INSERT INTO bindings(sid,pid,legacy) VALUES(?,?,?) ON CONFLICT(sid) DO UPDATE SET pid=excluded.pid",
                       (id, data.profile, owner))
            db.execute("UPDATE subscriptions SET publisher=NULL WHERE id=?", (id,))
            db.execute("""UPDATE jobs SET state='cancelled' WHERE sid=? AND pid!=?
                          AND state IN ('queued','running')""", (id, data.profile))
        return {"id": id, "profile": data.profile}

    @app.delete(links + "/{id}/binding", dependencies=private)
    def unbind(id: Id):
        with store.transaction() as db:
            owner = one(db, "SELECT legacy FROM bindings WHERE sid=?", id)[0]
            db.execute("DELETE FROM bindings WHERE sid=?", (id,))
            db.execute("UPDATE subscriptions SET publisher=? WHERE id=?", (owner, id))
            db.execute("UPDATE jobs SET state='cancelled' WHERE sid=? AND state IN ('queued','running')", (id,))
        return {"id": id, "profile": None}

    @app.post(links + "/{id}/refresh")
    def refresh(id: Id, idempotency_key: Id | None = Header(None)):
        with store.transaction() as db:
            pid = one(db, "SELECT pid FROM bindings JOIN subscriptions ON sid=id WHERE sid=? AND paused=0", id)[0]
            return enqueue(db, "refresh", pid, id, key=idempotency_key)

    @app.get(base + "/jobs/{id}")
    def job(id: Id):
        with store.transaction(False) as db:
            row = one(db, "SELECT id,state,created,kind,result FROM jobs WHERE id=?", id)
            result = json.loads(row["result"] or "{}")
            return {**dict(row), "result": failure_result(result) if row["state"] == "failed" else result}

    @app.get(links + "/{id}/versions", dependencies=private)
    def versions(id: Id):
        with store.transaction(False) as db:
            return [dict(r) for r in db.execute(
                "SELECT version,created FROM versions WHERE sid=? ORDER BY version DESC", (id,))]

    @app.post(links + "/{id}/rollback", dependencies=private)
    def rollback(id: Id, data: Rollback):
        with store.transaction() as db:
            row = one(db, "SELECT body,summary FROM versions WHERE sid=? AND version=?", id, data.version)
            db.execute("DELETE FROM home_priority WHERE sid=?", (id,))
            store.replace(db, id, store.cipher.decrypt(row["body"]).decode(), row["summary"])
            db.execute("UPDATE jobs SET state='cancelled' WHERE sid=? AND state IN ('queued','running')", (id,))
        return {"id": id, "restored": data.version}

    import changes
    changes.install(app, base, private, store, dict(source=source, remove=remove, remove_profile=remove_profile,
                    bind=bind, unbind=unbind, create=create, refresh=refresh, edit=edit, rollback=rollback,
                    remove_subscription=remove_subscription))
    return app
