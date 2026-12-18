"""Run one generated subscription on two simulated networks without Internet access."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.request import build_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
from control import basic_groups


class ProbeProxy(BaseHTTPRequestHandler):
    # Answer the tunnel request locally. Never forward to the requested host.
    def do_CONNECT(self):
        self.send_response(200)
        self.end_headers()
        self.handle_one_request()

    def do_HEAD(self):
        time.sleep(self.server.delay)
        self.send_response(200 if self.path == "/ai" else 204)
        self.end_headers()

    do_GET = do_HEAD

    def log_message(self, *args):
        pass


def check(config, expected):
    with tempfile.TemporaryDirectory() as tmp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            address = f"127.0.0.1:{sock.getsockname()[1]}"
        Path(tmp, "config.yaml").write_text(config)
        proc = subprocess.Popen([os.environ["MIHOMO_CORE"], "-d", tmp, "-ext-ctl", address],
                                stdout=subprocess.DEVNULL)
        try:
            client = build_opener(ProxyHandler({}))
            choices = {}
            for _ in range(80):
                time.sleep(0.1)
                try:
                    with client.open(f"http://{address}/proxies", timeout=1) as response:
                        state = json.load(response)["proxies"]
                    choices = {name: state[name]["now"] for name in ("Final", "Proxies", "自动切换", "Ai")}
                    if all(state[n]["extra"]["http://example.invalid/204"]["alive"] for n in "AB"):
                        if choices["自动切换"] == expected:
                            break
                except (OSError, KeyError):
                    continue
            else:
                raise AssertionError((expected, choices))
            assert choices == {"Final": "Proxies", "Proxies": "自动切换", "自动切换": expected, "Ai": "A"}
        finally:
            proc.terminate()
            proc.wait(timeout=5)


if __name__ == "__main__":
    ruby = """
include PilotProfile
TEST_URL = 'http://example.invalid/204'
AI_TEST_URL = 'http://example.invalid/ai'
TIMEOUT = 5000
puts JSON.generate(compile_groups(JSON.parse(STDIN.read), %w[A B], %w[A]))
"""
    groups = json.loads(subprocess.check_output(
        ["ruby", "-rjson", "-r./lib/profile", "-e", ruby], cwd=ROOT,
        input=json.dumps([g.model_dump(exclude_none=True) for g in basic_groups()]).encode()))
    with ThreadingHTTPServer(("127.0.0.1", 0), ProbeProxy) as a, ThreadingHTTPServer(("127.0.0.1", 0), ProbeProxy) as b:
        proxies = []
        for name, server in zip("AB", (a, b)):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            proxies.append(dict(name=name, type="http", server="127.0.0.1", port=server.server_port))
        config = json.dumps({"proxies": proxies, "proxy-groups": groups, "rules": ["MATCH,Final"]})
        try:
            a.delay, b.delay = 0.025, 0.25
            check(config, "A")
            a.delay, b.delay = b.delay, a.delay
            check(config, "B")
        finally:
            a.shutdown()
            b.shutdown()
    print("Basic mode: independent URL testing and stable AI fallback passed")
