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
import yaml
from urllib.request import build_opener, ProxyHandler, Request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
from control import Group, basic_groups
from home_priority import render, target


class ProbeProxy(BaseHTTPRequestHandler):
    # Answer the tunnel request locally. Never forward to the requested host.
    def do_CONNECT(self):
        if getattr(self.server, "offline", False):
            self.send_error(503)
            return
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


def read_choices(config, state):
    script = """
    config, live = JSON.parse(STDIN.read)
    puts JSON.generate(OpenClash.describe(config, live, [], config)['selections'])
    """
    return json.loads(subprocess.check_output(
        ["ruby", "-rjson", "-r./agent/openclash", "-e", script], cwd=ROOT,
        input=json.dumps([yaml.safe_load(config), state]).encode()))


def check(config, expected, collector=False, measured=None, offline=None, scenes=None, flat=False):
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
                    probes = {n: state[n]["extra"]["http://example.invalid/204"] for n in "AB"}
                    if all(probes[n]["alive"] == (n != offline) and probes[n]["history"] for n in "AB"):
                        # A nested url-test group may cache its initial selection.
                        # Check actual HTTP measurements independently of that choice.
                        fast = min((n for n in "AB" if n != offline), key=lambda n: probes[n]["history"][-1]["delay"])
                        if choices["自动切换"] == expected and (not measured or fast == measured):
                            break
                except (OSError, KeyError, IndexError):
                    continue
            else:
                raise AssertionError((expected, choices))
            assert choices == {"Final": "Proxies", "Proxies": "自动切换", "自动切换": expected, "Ai": "A"}
            names = [g["name"] for g in yaml.safe_load(config)["proxy-groups"]]
            visible = {name for name in names if not state[name].get("hidden")}
            public = {"Final", "Proxies", "自动切换", "Ai"}
            if "YouTube" in names:
                public.update(("YouTube", "PS5"))
            assert visible == public, (visible, public)
            if flat:
                assert set(names) == public | {"家庭测速"}
                for name, winner in zip(("YouTube", "PS5"), scenes):
                    assert state[name]["type"] == "Fallback"
                    assert state[name]["now"] == winner, (name, state[name]["now"], winner)
                    assert sorted(state[name]["all"]) == [n for n in "ABC" if n in state]
            elif scenes:
                for (name, group), winner in zip([("YouTube","视频优选"),("PS5","游戏优选")], scenes):
                    assert state[name]["now"] == group
                    extra = ["C"] if "C" in state else []
                    assert state[name]["all"] == [group,"DIRECT","A","B",*extra]
                    actual = state[group]["now"]
                    assert actual in (winner if isinstance(winner,set) else {winner}), (group, actual, winner)
                    assert state[group]["all"][1] == "自动切换"
            elif measured:
                for name in ("YouTube", "PS5"):
                    assert state[name]["now"] == "自动切换"
                    assert state[name]["all"] == ["自动切换", "DIRECT", "A", "B"]
            if "YouTube" in names:
                selected = read_choices(config, state)
                for kind, name in (("youtube", "YouTube"), ("ps5", "PS5")):
                    final = state[name]["now"]
                    for _ in range(4):
                        if final in ("A", "B", "C"):
                            break
                        final = state[final]["now"]
                    assert selected[kind] == dict(state="node", source_index="ABC".index(final)+1), selected
                if collector and scenes:
                    # Exercise real hand selection on this disposable loopback core.
                    for name, choice in (("YouTube", "A" if flat else "DIRECT"), ("PS5", "B")):
                        request = Request(f"http://{address}/proxies/{name}", method="PUT",
                                          data=json.dumps({"name":choice}).encode(),
                                          headers={"Content-Type":"application/json"})
                        with client.open(request, timeout=2) as response:
                            assert response.status == 204
                    with client.open(f"http://{address}/proxies", timeout=2) as response:
                        manual = read_choices(config, json.load(response)["proxies"])
                    youtube = {"state":"node","source_index":1} if flat else {"state":"direct"}
                    assert manual == {"youtube":youtube, "ps5":{"state":"node","source_index":2}}, manual
            if collector:
                # Only pass the freshly created loopback controller and generated test configuration.
                subprocess.run(["go", "test", "-count=1", "-run", "^TestMihomo$"], cwd=ROOT / "router",
                               env=dict(os.environ, VIAWISP_TEST_CONFIG=json.dumps(yaml.safe_load(config)),
                                        VIAWISP_TEST_ADDR=address,
                                        VIAWISP_TEST_EXPECTED=state["家庭测速"]["now"] if measured else expected), check=True)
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
            check(config, "A", collector=True)
            a.delay, b.delay = b.delay, a.delay
            check(config, "B", collector=True)
            # The same link should now prioritize A even when the second
            # client's own native url-test measures B as faster.
            base = json.loads(config)
            additions = [Group(name="YouTube", roles=["youtube"], type="select", source="all", include=["自动切换", "DIRECT"]),
                         Group(name="PS5", domains=["playstation.net"], type="select", source="all", include=["自动切换", "DIRECT"])]
            base["proxy-groups"] = json.loads(subprocess.check_output(
                ["ruby", "-rjson", "-r./lib/profile", "-e", ruby], cwd=ROOT,
                input=json.dumps([g.model_dump(exclude_none=True) for g in basic_groups() + additions]).encode()))
            base["rules"] = ["DOMAIN-SUFFIX,playstation.net,PS5", "DOMAIN-SUFFIX,youtube.com,YouTube", "MATCH,Final"]
            order = [dict(index=i, median_ms=d, p95_ms=d, jitter_ms=0, success=3, attempts=3)
                     for i,d in [(1,25),(2,250)]]
            home = render(yaml.safe_dump(base, sort_keys=False), base, target(base), order)
            check(home, "A", collector=True, measured="B")
            a.delay, b.delay = b.delay, a.delay
            check(home, "A", collector=True, measured="A")
            split = render(yaml.safe_dump(base, sort_keys=False),base,target(base),order,
                           {"youtube":[2],"ps5":[1]})
            check(split, "A", collector=True, measured="A",scenes=("B","A"))
            merged = render(yaml.safe_dump(base, sort_keys=False), base, target(base), order,
                            {"youtube":[2],"ps5":[1]}, flat=True)
            check(merged, "A", collector=True, measured="A", scenes=("B","A"), flat=True)
            economy = render(yaml.safe_dump(base, sort_keys=False),base,target(base),order,
                             {"youtube":[],"youtube_economy":[2],"ps5":[1]})
            check(economy,"A",scenes=("B","A"))
            # Three distinct defaults in one real core with isolated endpoints.
            with ThreadingHTTPServer(("127.0.0.1", 0), ProbeProxy) as c:
                c.delay = 0.12
                threading.Thread(target=c.serve_forever, daemon=True).start()
                try:
                    triple = json.loads(json.dumps(base))
                    triple["proxies"].append(dict(name="C",type="http",server="127.0.0.1",port=c.server_port))
                    for group in triple["proxy-groups"]:
                        if group["name"] in ("YouTube","PS5","自动切换"):
                            group["proxies"].append("C")
                    three = render(yaml.safe_dump(triple,sort_keys=False), triple, target(triple), order,
                                   {"youtube":[2],"ps5":[3]})
                    check(three, "A", scenes=("B","C"))
                    direct = render(yaml.safe_dump(triple, sort_keys=False), triple, target(triple), order,
                                    {"youtube":[2],"ps5":[3]}, flat=True)
                    check(direct, "A", scenes=("B","C"), flat=True)
                finally:
                    c.shutdown()
            a.offline = True
            check(home, "B", offline="A")
            check(merged, "B", offline="A", scenes=("B","B"), flat=True)
            check(split, "B", offline="A", scenes=("B",{"B","自动切换"}))
        finally:
            a.shutdown()
            b.shutdown()
    print("Mihomo passed group visibility, home, video and game orders, offline fallback, AI and native Go samples")
