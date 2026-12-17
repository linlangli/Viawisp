"""Migrate a real stopped v2 fixture into an isolated Docker project."""
import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import patch
from urllib.request import build_opener, ProxyHandler, Request

from cryptography.fernet import Fernet

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE / "server"))
from control import Store
from compose import manage as m

m.platform = SimpleNamespace(system=lambda: "Linux", machine=lambda: "x86_64")
m.PROJECT = "viawisp-migration-" + secrets.token_hex(5)
domain = "sub.example.org"
bundle = json.loads(subprocess.check_output(
    ["node", "--input-type=module", "-e", "import {bundle} from './agent/servers.mjs'; console.log(JSON.stringify(bundle()))"],
    cwd=BASE))
config = "server/compose/external.yaml"
with socket.socket() as first, socket.socket() as second:
    for sock in (first, second):
        sock.bind(("127.0.0.1", 0))
    ports = [sock.getsockname()[1] for sock in (first, second)]
m.UPSTREAMS = ports
for old, new in zip((8765, 8766), ports):
    bundle[config] = bundle[config].replace(f"127.0.0.1:{old}:", f"127.0.0.1:{new}:")


def digest(path):
    return hashlib.sha256(path.read_bytes()).digest()


def get(port, path, credential=None):
    client = build_opener(ProxyHandler({}))
    headers = {"Authorization": "Bearer " + credential} if credential else {}
    with client.open(Request(f"http://127.0.0.1:{port}/{path}", headers=headers), timeout=5) as result:
        return result.read()


os.umask(0o077)
with tempfile.TemporaryDirectory() as root:
    m.ROOT = Path(root) / "instance"
    m.CURRENT = m.ROOT / "current"
    m.ENV = m.ROOT / "service.env"
    m.BACKUPS = m.ROOT / "snapshots"
    m.SITES = m.LEGACY_ENV = Path(root) / "old"
    m.LEGACY_ENV.mkdir()
    m.LEGACY_DB = m.LEGACY_ENV / "subscriptions.sqlite3"
    key = Fernet.generate_key()
    admin, operator = (secrets.token_urlsafe(32) for _ in range(2))
    (m.LEGACY_ENV / "admin.env").write_text(f"PILOT_SUBSCRIPTION_ADMIN_KEY={admin}\n")
    (m.LEGACY_ENV / "control.env").write_text(f"PILOT_OPERATOR_KEY={operator}\nPILOT_DATA_KEY={key.decode()}\n")
    (m.SITES / domain).write_text(f"server_name {domain};\nproxy_pass http://127.0.0.1:8765;\nproxy_pass http://127.0.0.1:8766;")
    store = Store(m.LEGACY_ENV, key)
    entry = store.create("old", "proxies: [A]")
    link = "subscriptions/" + entry["token"] + ".yaml"
    with store.transaction() as db:
        db.execute("INSERT INTO sources VALUES(?,?,?)", ("one", "one", store.cipher.encrypt(b"https://example.org")))
        db.execute("INSERT INTO profiles VALUES(?,?,?)", ("daily", '{"interval_hours":6}', int(time.time()) + 3600))
        db.execute("INSERT INTO bindings(sid,pid) VALUES(?,?)", (entry["id"], "daily"))
        store.replace(db, entry["id"], "proxies: [B]", "{}")
    original = digest(m.LEGACY_DB)
    try:
        with patch.object(m.subprocess, "check_output", return_value="ActiveState=inactive\nUnitFileState=disabled"):
            state = m.main("inspect", domain)
            assert state["action"] == "migrate" and not state["blockers"], state
            with patch("sys.stdin", StringIO(json.dumps(bundle))):
                result = m.main("migrate", domain)
            assert result["legacy"]["versions"] == 1
        assert m.main("connect", domain)["token"] == admin
        assert get(ports[0], link) == b"proxies: [B]"
        assert get(ports[0], ".well-known/viawisp").decode() == m.main("connect", domain)["instance"]
        assert json.loads(get(ports[1], "api/v2/subscriptions", operator))[0]["pid"] == "daily"
        assert json.loads(get(ports[1], "api/v2/profiles/daily", admin))["interval_hours"] == 6
        assert len(json.loads(get(ports[1], "api/v2/subscriptions/" + entry["id"] + "/versions", admin))) == 1
        assert digest(m.LEGACY_DB) == original
        assert m.main("inspect", domain)["proxy"] == "external"
        assert b"gateway" not in m.compose(m.CURRENT, "ps", "--services", stdout=subprocess.PIPE).stdout
        print("External proxy migration: old link, credentials, bindings, history, schedule and original DB passed")
    finally:
        release = m.CURRENT if m.CURRENT.exists() else m.ROOT / "staged"
        if release.exists() and m.ENV.exists():
            m.compose(release, "down", "-v", "--remove-orphans")
        for release in m.ROOT.glob("release-*"):
            subprocess.run(["docker", "image", "rm", "viawisp:" + release.name.lower()], stdout=m.QUIET)
