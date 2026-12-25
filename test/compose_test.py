"""Opt-in integration check. Uses a unique Docker project and loopback ports."""
import importlib.util
import http.client
import ssl
import json
import os
from pathlib import Path
import secrets
import socket
from types import SimpleNamespace
import subprocess
import tempfile

BASE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("manage", BASE / "server/compose/manage.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
# This test targets the Linux Docker VM, never the host deployment directory.
m.platform = SimpleNamespace(system=lambda: "Linux", machine=lambda: "x86_64")
m.PROJECT = "viawisp-check-" + secrets.token_hex(5)
domain = "localhost"
bundle = json.loads(subprocess.check_output(
    ["node", "--input-type=module", "-e", "import {bundle} from './agent/servers.mjs'; console.log(JSON.stringify(bundle()))"],
    cwd=BASE))
config = "server/compose/compose.yaml"
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
bundle[config] = bundle[config].replace('"80:80", "443:443"', f'"127.0.0.1:{port}:443"').replace(
    "caddy:2-alpine", os.getenv("CADDY_TEST_IMAGE", "caddy:2-alpine"))
os.umask(0o077)
with tempfile.TemporaryDirectory() as root:
    m.ROOT = Path(root)
    m.CURRENT = m.ROOT / "current"
    m.ENV = m.ROOT / "service.env"
    m.BACKUPS = m.ROOT / "snapshots"
    try:
        m.install(domain, bundle, False)
        assert m.inspect(domain)["managed"]
        assert m.inspect("wrong.example")["blockers"]
        result = m.main("connect", domain)
        # Only this loopback test uses a self-signed certificate.
        def get(path):
            return subprocess.check_output(["curl", "-kfsS", "--noproxy", "*", "--retry", "5", "--retry-all-errors",
                                            f"https://localhost:{port}/" + path])
        assert get(".well-known/viawisp").decode() == result["instance"]
        token = m.compose(m.CURRENT, "exec", "-T", "api", "python", "-c",
                          "from control import settings; print(settings().create('legacy','proxies: [A]')['token'])",
                          stdout=subprocess.PIPE).stdout.decode().strip()
        link = "subscriptions/" + token + ".yaml"
        assert get(link) == b"proxies: [A]"
        # Use the local TLS gateway only. No bearer on the command line.
        def emergency(action=None):
            conn = http.client.HTTPSConnection("localhost", port, context=ssl._create_unverified_context(), timeout=5)
            try:
                headers = {"Authorization": "Bearer "+result["token"], "Content-Type": "application/json"}
                path = "/api/v2/emergency"
                if action:
                    revision = emergency()["revision"]
                    data = json.dumps(dict(action=action, confirm=True, revision=revision))
                    conn.request("PUT", path, data, headers)
                else:
                    conn.request("GET", path, headers=headers)
                res = conn.getresponse()
                assert res.status == 200, res.status
                return json.loads(res.read())
            finally:
                conn.close()

        assert not emergency()["enabled"]
        saved = m.main("backup", domain)["backup"]
        enabled = emergency("enable")
        assert enabled["ready"]
        conn = http.client.HTTPSConnection("localhost", port, context=ssl._create_unverified_context(), timeout=5)
        conn.request("GET", "/viawisp-emergency", headers={"Upgrade": "websocket", "Connection": "Upgrade",
                     "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13"})
        assert conn.getresponse().status == 101
        conn.close()
        assert m.main("restore", domain, saved)["restored"] == saved
        assert get(link) == b"proxies: [A]"
        assert m.install(domain, bundle, True)["backup"]
        assert get(link) == b"proxies: [A]"
        assert result == m.main("connect", domain)
        assert emergency() == enabled
        assert not emergency("disable")["enabled"]
        print("Viawisp Compose: gateway, API, snapshots, restore, upgrade and credentials passed")
    finally:
        release = m.CURRENT if m.CURRENT.exists() else m.ROOT / "staged"
        if release.exists() and m.ENV.exists():
            m.compose(release, "down", "-v", "--remove-orphans")
        for release in m.ROOT.glob("release-*"):
            subprocess.run(["docker", "image", "rm", "viawisp:" + release.name.lower()], stdout=m.QUIET)
