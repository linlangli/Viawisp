"""Isolated real-core checks. The test proxies answer locally without forwarding."""
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.request import build_opener, ProxyHandler

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
import yaml

from basic_mode import ProbeProxy
from control import Store, enqueue
from worker import run_once
import emergency as em
import router_metrics
from web import application

ADMIN = "a" * 43
API = "/api/v2/emergency"


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def profile(nodes):
    names = [n["name"] for n in nodes]
    return json.dumps({"proxies": nodes, "proxy-groups": [
        dict(name="Proxies", type="select", proxies=["自动切换", *names]),
        dict(name="自动切换", type="url-test", proxies=names, url="http://example.invalid/204",
             interval=1, lazy=False, timeout=500, **{"expected-status": 204}),
        dict(name="Final", type="select", proxies=["Proxies", "DIRECT"])],
        "rules": ["MATCH,Final"]})


class EmergencyTest(unittest.TestCase):
    def test_scoped_groups_and_legacy(self):
        ordinary = [dict(name=n, type="http", server="fixture.test", port=80, password="ON") for n in "AB"]
        node = em.proxy("service.test", b"x"*32, "test")
        config = json.loads(profile(ordinary))
        config["proxy-groups"] += [
            dict(name="only-a", type="fallback", proxies=["A"]),
            dict(name="locked", type="select", proxies=["REJECT"]),
            dict(name="local", type="select", proxies=["DIRECT"])]
        config["proxy-groups"][0]["proxies"] = ["A","B"]
        before = yaml.safe_dump(config, allow_unicode=True)
        doc = yaml.safe_load(em.render(before, node))
        self.assertEqual(doc["rules"], config["rules"])
        self.assertEqual(doc["proxies"][:-1], ordinary)
        groups = {g["name"]:g["proxies"] for g in doc["proxy-groups"]}
        self.assertEqual(groups["only-a"], ["A",em.NAME])
        self.assertEqual(groups["locked"], ["REJECT"])
        self.assertEqual(groups["local"], ["DIRECT"])
        self.assertEqual(groups[groups["Proxies"][0]], ["A","B",em.NAME])
        self.assertEqual(em.deliver(None, before, "test", None), before)

    def test_gateway(self):
        with ExitStack() as stack:
            temp = Path(stack.enter_context(tempfile.TemporaryDirectory()))
            stack.enter_context(patch.dict(os.environ, INSTANCE="fixture", PILOT_SUBSCRIPTION_ADMIN_KEY=ADMIN,
                                            PILOT_OPERATOR_KEY="b"*43, VIAWISP_NODE_HOST="sub.example.test"))
            stack.enter_context(patch.object(em, "PORT", port()))
            # Restrict the real listener to this test process's loopback network.
            listener = em.listener
            target = stack.enter_context(ThreadingHTTPServer(("127.0.0.1",0),ProbeProxy))
            target.delay = 0
            threading.Thread(target=target.serve_forever,daemon=True).start()
            stack.callback(target.shutdown)
            def local_listener(users):
                config = listener(users)
                config["listeners"][0]["listen"] = "127.0.0.1"
                config["rules"].insert(0, f"DST-PORT,{target.server_port},DIRECT")
                return config
            stack.enter_context(patch.object(em, "listener", local_listener))
            store = Store(temp, Fernet.generate_key())
            client = stack.enter_context(TestClient(application(store), headers={"Authorization": "Bearer "+ADMIN}))
            def change(action, revision=None):
                revision = revision or client.get(API).json()["revision"]
                return client.put(API, json=dict(action=action, confirm=True, revision=revision))
            self.assertEqual(client.get(API+"/export").status_code, 409)
            self.assertEqual(client.get(API, headers={"Authorization": "Bearer "+"b"*43}).status_code, 403)
            self.assertEqual(client.get(API+"/export", headers={"Authorization": "Bearer "+"b"*43}).status_code, 403)
            status = client.get(API).json()
            self.assertFalse(status["enabled"])
            self.assertEqual(client.put(API, json=dict(action="enable", revision=status["revision"], confirm=False)).status_code, 409)
            self.assertTrue(change("enable").json()["ready"])
            self.assertEqual(change("rotate", status["revision"]).status_code, 409)
            export = client.get(API+"/export").json()
            standalone = export["proxies"][0]
            self.assertEqual(standalone["name"], em.NAME)
            self.assertTrue(standalone["tls"])
            self.assertFalse(standalone["skip-cert-verify"])
            self.assertTrue(em.ready())
            body = profile([dict(name="A", server="127.0.0.1", port=1234, type="http")])
            a, b = [store.create(name, body) for name in "ab"]
            self.assertEqual(store.download(a["token"]), body)
            with store.transaction() as db:
                for entry in (a,b):
                    db.execute("INSERT INTO bindings(sid,pid) VALUES(?,?)", (entry["id"],"fixture"))
            def download(entry):
                doc = client.get("/subscriptions/"+entry["token"]+".yaml")
                self.assertEqual(doc.status_code, 200)
                return doc.text
            doc = download(a)
            config = yaml.safe_load(doc)
            self.assertEqual([n["name"] for n in config["proxies"]], ["A",em.NAME])
            ids = {standalone["uuid"], config["proxies"][-1]["uuid"], yaml.safe_load(download(b))["proxies"][-1]["uuid"]}
            self.assertEqual(len(ids), 3)
            with store.transaction(False) as db:
                self.assertEqual(db.execute("SELECT profile FROM subscriptions WHERE id=?", (a["id"],)).fetchone()[0], body)
                self.assertEqual(em.edition(db, a["id"], body), doc)
            with store.transaction() as db:
                db.execute("INSERT INTO profiles(id,spec) VALUES(?,?)", ("fixture", json.dumps(dict(sources=[]))))
                job = enqueue(db, "refresh", "fixture", a["id"])["job"]
            self.assertTrue(run_once(store, lambda *_: ("", {"passed":0,"sources":[{"state":"offline"}]})))
            with store.transaction(False) as db:
                result = db.execute("SELECT result FROM jobs WHERE id=?", (job,)).fetchone()[0]
                self.assertEqual(json.loads(result)["error"], "all_sources_offline")
            self.assertEqual(download(a), doc)
            enrollment = router_metrics.Enrollment(router_id="a"*32, token_hash="c"*64,
                                                     digest=router_metrics.digest(doc))
            self.assertEqual(router_metrics.enroll(store, a["id"], enrollment)["state"], "registered")
            for key in ids:
                self.assertNotIn(key, client.get(API).text + client.get("/api/v2/subscriptions").text)
            path = temp / "config.yaml"
            for item in (json.dumps(export, ensure_ascii=False), doc):
                path.write_text(item)
                subprocess.run([os.environ["MIHOMO_CORE"], "-d", str(temp), "-t"], check=True, stdout=subprocess.DEVNULL)
            # Exercise the real VLESS client and server on the private hop.
            # TLS termination is checked separately in compose_test.py.
            mixed = port()
            export["mixed-port"] = mixed
            standalone.update(server="127.0.0.1", port=em.PORT, tls=False)
            path.write_text(json.dumps(export, ensure_ascii=False))
            proc = subprocess.Popen([os.environ["MIHOMO_CORE"], "-d", str(temp)], stdout=subprocess.DEVNULL)
            stack.callback(proc.wait,timeout=5)
            stack.callback(proc.terminate)
            def tunnel():
                conn = http.client.HTTPConnection("127.0.0.1", mixed, timeout=1)
                try:
                    conn.request("GET", f"http://127.0.0.1:{target.server_port}/204")
                    return conn.getresponse().status == 204
                except (OSError, http.client.HTTPException):
                    return False
                finally:
                    conn.close()
            for _ in range(30):
                if tunnel():
                    break
                time.sleep(.1)
            else:
                self.fail("independent client could not reach loopback fixture")
            self.assertTrue(change("rotate").json()["ready"])
            self.assertFalse(tunnel())
            self.assertNotIn(yaml.safe_load(download(a))["proxies"][-1]["uuid"], ids)
            self.assertNotIn(client.get(API+"/export").json()["proxies"][0]["uuid"], ids)
            store.change(a["id"], {"action":"pause"})
            self.assertEqual(client.get("/subscriptions/"+a["token"]+".yaml").status_code, 404)
            self.assertFalse(change("disable").json()["enabled"])
            self.assertFalse(em.ready())
            self.assertEqual(download(b), body)
            self.assertEqual(client.get(API+"/export").status_code,409)

    def test_switch(self):
        with ExitStack() as stack:
            tmp = stack.enter_context(tempfile.TemporaryDirectory())
            servers, nodes = [], []
            for name in ("A","B",em.NAME):
                server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1",0), ProbeProxy))
                server.delay = 0.01
                servers.append(server)
                threading.Thread(target=server.serve_forever,daemon=True).start()
                stack.callback(server.shutdown)
                nodes.append(dict(name=name, server="127.0.0.1", port=server.server_port, type="http"))
            config = em.render(profile(nodes[:2]), nodes[-1])
            Path(tmp,"config.yaml").write_text(config)
            address = "127.0.0.1:"+str(port())
            core = subprocess.Popen([os.environ["MIHOMO_CORE"],"-d",tmp,"-ext-ctl",address],stdout=subprocess.DEVNULL)
            stack.callback(core.wait,timeout=5)
            stack.callback(core.terminate)
            client = build_opener(ProxyHandler({}))
            def selected(want):
                last = {}
                for _ in range(80):
                    time.sleep(.1)
                    try:
                        with client.open("http://"+address+"/proxies",timeout=1) as response:
                            data = json.load(response)["proxies"]
                        group = data["自动切换"]
                        self.assertEqual(data["Proxies"]["now"],"自动切换")
                        self.assertIn(em.NAME,data["Proxies"]["all"])
                        self.assertNotIn(em.NAME,data["家庭测速"]["all"])
                        choice = group["now"]
                        if choice == "家庭测速":
                            choice = data[choice]["now"]
                        last = {k:(data[k].get("now"),data[k]["alive"]) for k in ("A","B","家庭测速","自动切换",em.NAME)}
                        if choice in want and data[choice]["history"]:
                            return
                    except (OSError,KeyError):
                        pass
                self.fail((want,last))
            selected(["A","B"])
            servers[0].offline=True
            selected(["B"])
            servers[1].offline=True
            selected([em.NAME])
            servers[0].offline=False
            selected(["A"])


if __name__ == "__main__":
    unittest.main()
