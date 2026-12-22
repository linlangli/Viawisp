"""Temporary SQLite database and real API handlers. No external services."""
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from control import Store, create_app
from maintenance import snapshot
from worker import schedule


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class Routers(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.key = Fernet.generate_key()
        self.store = Store(Path(tmp.name), self.key)
        self.body = """proxies:
- {name: Private-A}
- {name: Private-B}
proxy-groups:
- {name: test, type: url-test, proxies: [Private-A, Private-B]}
"""
        self.sid = self.store.create("test", self.body)["id"]
        with self.store.transaction() as db:
            db.execute("INSERT INTO bindings(sid,pid) VALUES(?,?)", (self.sid, "p"))
        self.admin, self.operator, self.token = (secrets.token_urlsafe(32) for _ in range(3))
        self.client = TestClient(create_app(self.store, self.admin, self.operator))
        self.rid = secrets.token_hex(16)
        self.reg = dict(router_id=self.rid, token_hash=digest(self.token), digest=digest(self.body))
        self.register = f"/subscriptions/{self.sid}/routers"
        self.route = "/routers/" + self.rid
        self.now = int(time.time())
        self.call("POST", self.register, self.reg)

    def call(self, method, path, body=None, code=200, token=None):
        reply = self.client.request(method, "/api/v2" + path, json=body,
                                    headers={"Authorization": "Bearer " + (token or self.admin)})
        self.assertEqual(reply.status_code, code, reply.text)
        self.assertNotIn(self.token, reply.text)
        self.assertNotIn(self.reg["token_hash"], reply.text)
        self.assertNotIn("Private-A", reply.text)
        return reply.json()

    def window(self, age, **changes):
        end = self.now - age
        data = dict(digest=digest(self.body), runtime="a"*64, network="e"*16,
                    started=end-280, finished=end, snapshots=20, rss_kib=10100,
                    available_kib=64000, incomplete=False,
                    points=[dict(group=1, node=1, at=end-1, ms=33, selected=True),
                            dict(group=1, node=2, at=end-1, ms=27, selected=False)],
                    traffic=[dict(device="b"*16, topic="youtube", protocol="udp", exit=1,
                                  observations=2, download=20, upload=3)])
        return {**data, **changes}

    def send(self, data, code=200):
        return self.call("POST", "/router-windows", data, code, self.token)

    def test_quality_is_opt_in_versioned_and_separate_from_ranking(self):
        pulse = dict(protocol=1, applied=0, queued=0, dropped=0, recovered=0, failures=0,
                     error="none", last_error=0, last_ack=0)
        path = self.route + "/collection"
        plan = dict(confirm=True, generation=0, mode="standard", seconds=300,
                    video_probe=True, download_probe=True)
        sample = dict(state="ok", node=1, bytes=2097152, first_ms=100, transfer_ms=1000)
        self.send(self.window(0, started=self.now-300, download=sample), 409)
        self.call("POST", "/router-heartbeat", pulse, 200, self.token)
        self.call("PUT", path, plan, 409)
        self.client.headers["X-Viawisp-Download"] = "1"
        self.assertFalse(self.call("POST", "/router-heartbeat", pulse, 200, self.token)["download_probe"])
        self.call("PUT", path, dict(plan, mode="latency"), 409)
        self.call("PUT", path, plan)
        self.assertTrue(self.call("POST", "/router-heartbeat", dict(pulse, applied=1), 200, self.token)["download_probe"])
        for invalid in [dict(sample, node=3), dict(sample, bytes=1024), dict(sample, state="failed")]:
            self.send(self.window(0, started=self.now-300, generation=1, download=invalid), 422)
        for age, ms in [(1800, 40), (900, 60), (0, 0)]:
            self.send(self.window(age, started=self.now-age-300, generation=1,
                                  video_checks=[dict(node=2, ms=ms)], download=sample if not age else None))
        before = self.call("GET", self.route+"/analysis")
        quality = before["quality"]
        self.assertFalse(quality["playback_verified"])
        self.assertTrue(quality["downloads"][0]["fresh"])
        self.assertEqual(quality["downloads"][0]["mbps"], 16.78)
        video, = quality["youtube"]
        self.assertEqual((video["attempts"], video["successes"], video["median_ms"], video["jitter_ms"]), (3, 2, 50, 20))
        self.call("PUT", path, dict(plan, generation=1, download_probe=False, video_probe=False))
        after = self.call("GET", self.route+"/analysis")
        self.assertEqual(before["groups"], after["groups"])
        self.assertEqual(after["quality"], dict(youtube=[], downloads=[], playback_verified=False))

    def test_remote_mcp(self):
        from web import application
        token = secrets.token_urlsafe(32)
        path = "/api/v2/mcp"
        body = dict(confirm=True,token_hash=digest(token))
        self.call("PUT","/remote-access",body,403,self.operator)
        pulse = dict(protocol=1, applied=0, queued=0, dropped=0, recovered=0, failures=0,
                     error="none", last_error=0, last_ack=0)
        self.call("POST","/router-heartbeat",pulse,200,self.token)
        with patch.dict(os.environ,PILOT_SUBSCRIPTION_ADMIN_KEY=self.admin), TestClient(application(self.store)) as api:
            headers = {"Authorization":"Bearer "+token,"Accept":"application/json, text/event-stream"}
            self.assertEqual(api.post(path,headers=headers).status_code,401)
            self.call("PUT","/remote-access",body)
            self.assertEqual(api.post(path,headers=dict(headers,Origin="https://example.invalid")).status_code,403)
            def rpc(name=None, **args):
                message = dict(jsonrpc="2.0",id=1,method="tools/list")
                if name:
                    message.update(method="tools/call",params=dict(name="viawisp_"+name,arguments=args))
                reply = api.post(path,headers=headers,json=message)
                self.assertEqual(reply.status_code,200,reply.text)
                data = reply.json()["result"]
                self.assertFalse(data.get("isError"),data)
                return data["structuredContent"] if name else data["tools"]
            self.assertEqual(len(rpc()),6)
            report = rpc("diagnose",router_id=self.rid)["data"]["diagnosis"]
            self.assertTrue(report["read_only"])
            self.assertFalse(report["probe_started"])
            self.assertIn("measurement_missing",[item["code"] for item in report["findings"]])
            self.assertEqual(rpc("discover")["data"]["subscriptions"][0]["id"],self.sid)
            op = dict(router_id=self.rid,goal="collection",mode="standard",video_probe=True)
            ticket = rpc("plan",operation=op)["data"]["ticket"]
            other = secrets.token_urlsafe(32)
            client = dict(action="enable",role="read",days=1,confirm=True,token_hash=digest(other))
            registered = self.call("PUT","/remote-clients/tablet",client)
            self.assertNotIn("token_hash", registered)
            self.assertEqual(self.call("GET","/remote-clients"), [registered])
            self.call("PUT","/remote-clients/tablet",client,409)
            headers["Authorization"]="Bearer "+other
            self.assertEqual(rpc("discover")["data"]["role"],"read")
            self.assertEqual(rpc("plan",operation=op)["reason"],"read_only")
            self.assertEqual(rpc("execute",operation=op,ticket=ticket,confirm=True)["reason"],"read_only")
            with patch("remote_mcp.time.time",return_value=registered["expires"]+1):
                self.assertEqual(api.post(path,headers=headers).status_code,401)
            managed=secrets.token_urlsafe(32)
            rotated=self.call("PUT","/remote-clients/tablet",dict(client,action="rotate",
                       role="manage",revision=registered["revision"],token_hash=digest(managed)))
            self.assertEqual(api.post(path,headers=headers).status_code,401)
            headers["Authorization"]="Bearer "+managed
            self.assertEqual(rpc("execute",operation=op,ticket=ticket,confirm=True)["status"],"blocked")
            self.assertEqual(rpc("plan",operation=op)["status"],"ready")
            self.call("PUT","/remote-clients/tablet",dict(action="revoke",revision=rotated["revision"],confirm=True))
            self.assertEqual(api.post(path,headers=headers).status_code,401)
            headers["Authorization"]="Bearer "+token
            def apply(operation,confirm=True):
                return rpc("execute",operation=operation,ticket=ticket,confirm=confirm)["status"]
            self.assertEqual(apply(op,False),"blocked")
            self.assertEqual(apply(dict(op,report_choices=True)),"blocked")
            with patch("remote_mcp.time.time",return_value=self.now+601):
                self.assertEqual(apply(op),"blocked")
            self.assertEqual(apply(op),"done")
            self.assertEqual(apply(op),"blocked")
            sample = self.window(0,generation=1,started=self.now-300,video_checks=[dict(node=1,ms=50)])
            self.assertIn("video_nodes",self.send(sample))
            diagnosis = rpc("diagnose", router_id=self.rid)["data"]
            self.assertEqual(diagnosis["sync"]["state"], "current")
            self.assertIn("no_eligible", diagnosis["network_health"]["issues"])
            self.send(dict(sample, video_checks=sample["video_checks"]*2),422)
            self.assertEqual(rpc("recover",router_id=self.rid)["status"],"ready")
            self.assertTrue(rpc("status",router_id=self.rid)["data"]["collection"]["desired"]["video_probe"])
            self.call("PUT","/remote-access",dict(confirm=True,token_hash=None))
            self.assertEqual(api.post(path,headers=headers).status_code,401)

    def test_heartbeat_policy_ack_and_isolation(self):
        path = self.route+"/collection"
        pulse = dict(protocol=1, applied=None, queued=2, dropped=3, recovered=4, failures=5,
                     error="transport", last_error=self.now, last_ack=0)
        def read():
            return self.call("GET", "/routers")[0]["collection"]
        def beat(**kw):
            return self.call("POST","/router-heartbeat",{**pulse,**kw},200,self.token)
        update = dict(confirm=True,generation=0,mode="latency",seconds=360)
        self.assertEqual(read()["link"],"unknown")
        self.call("PUT",path,update,409)
        self.call("POST","/router-heartbeat",pulse,401)
        self.call("POST","/router-heartbeat",dict(pulse,error="private-log"),422,self.token)
        self.assertEqual(beat()["generation"],0)
        self.assertFalse(read()["applied"])
        self.assertEqual(read()["health"]["queued"],2)
        self.assertIsNone(self.call("GET","/routers")[0]["last_sample"])
        for token,code in ((self.operator,403),(self.token,401)):
            self.call("PUT",path,update,code,token)
        self.call('PUT',path,dict(update,confirm=False),409)
        for invalid in (dict(seconds=1),dict(mode="shell"),dict(command="bogus")):
            self.call("PUT",path,{**update,**invalid},422)
        self.assertFalse(self.call("PUT",path,update)["applied"])
        self.call("PUT",path,update,409)
        self.assertEqual(beat(applied=0)["mode"],"latency")
        beat(applied=1)
        self.assertTrue(read()["applied"])
        self.send(self.window(0,traffic=[]),409)
        self.send(self.window(0,generation=1),409)
        self.send(self.window(0,generation=1,traffic=[],observing_since=self.now-900),409)
        self.send(self.window(0,generation=1,traffic=[]))
        with patch("router_metrics.time.time",return_value=self.now+1000):
            self.assertEqual(read()["link"],"offline")
            self.call("PUT",path,dict(update,mode="paused",generation=1))
            self.assertEqual(beat(applied=1)["generation"],2)
            self.assertEqual(read()["link"],"online")
            self.assertEqual(self.call("GET","/routers")[0]["state"],"stale")
        self.send(self.window(300,generation=2,traffic=[]),409)
        self.call("DELETE",self.route)
        self.assertIsNone(read()["heartbeat"])
        self.call("POST","/router-heartbeat",pulse,401,self.token)

    def test_opt_in_selection_uses_the_reported_version(self):
        path = self.route+"/selection"
        self.call("POST","/router-heartbeat",dict(protocol=1,applied=0,queued=0,dropped=0,recovered=0,
                  failures=0,error="none",last_error=0,last_ack=0),200,self.token)
        self.send(self.window(300,choices={"youtube":1}),409)
        self.assertEqual(self.call("GET",path)["state"],"disabled")
        self.call("PUT",self.route+"/collection",dict(confirm=True,generation=0,mode="standard",
                  seconds=300,report_choices=True))
        self.assertEqual(self.call("GET",path)["state"],"missing")
        self.send(self.window(0,generation=1,choices={"youtube":3}),422)
        self.send(self.window(0,generation=1,choices={"youtube":2}))
        self.assertEqual(self.call("GET",path)["selections"]["youtube"],dict(source_index=2))
        self.call("GET",path+"?names=true",None,403,self.operator)
        self.call("GET",path+"?names=true",None,401,self.token)
        response=self.client.get("/api/v2"+path+"?names=true",headers={"Authorization":"Bearer "+self.admin})
        self.assertEqual(response.json()["selections"]["youtube"]["name"],"Private-B")
        with patch("router_metrics.time.time",return_value=self.now+1000):
            self.assertEqual(self.call("GET",path)["state"],"stale")

    def test_auth_and_revocation(self):
        self.assertEqual(self.call("GET", "/health")["router_metrics"], 1)
        for key in [self.admin, self.operator, "wrong"]:
            self.call("POST", "/router-windows", self.window(0), 401, key)
        for path in ["/routers", self.route + "/analysis", "/subscriptions", "/health"]:
            self.call("GET", path, None, 401, self.token)
        self.call("POST", self.register, self.reg, 403, self.operator)
        self.call("DELETE", self.route, None, 403, self.operator)
        self.call("GET", "/routers", None, 403, self.operator)
        self.call("POST", self.register, self.reg, 409)
        self.send(self.window(0))
        self.call("DELETE", self.route)
        self.send(self.window(300), 401)
        self.assertEqual(self.call("GET", "/routers")[0]["state"], "revoked")
        self.assertEqual(self.call("GET", self.route+"/analysis")["status"], "revoked")
        with patch("worker.time.time", return_value=self.now+8*86400):
            schedule(self.store)
        self.assertEqual(self.call("GET", "/routers"), [])
        with self.store.transaction(False) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM router_windows").fetchone()[0], 0)

    def test_input_and_changes(self):
        for w in [self.window(0, host="no"), self.window(3601), self.window(-100),
                  self.window(0, network="192.0.2.1"), self.window(0, snapshots=0)]:
            self.send(w, 422)
        bad = self.window(0)
        bad["points"][0]["node"] = 3
        self.send(bad, 422)
        self.send(self.window(0, digest="b"*64), 409)
        self.send(self.window(0))
        self.send(self.window(1), 409)
        with self.store.transaction() as db:
            self.store.replace(db, self.sid, self.body+"\n", "{}")
        self.send(self.window(300), 409)
        self.assertEqual(self.call("GET", self.route+"/analysis")["status"], "version_mismatch")
        self.send(self.window(300, digest=digest(self.body+"\n")))
        with self.store.transaction() as db:
            db.execute("UPDATE subscriptions SET paused=1")
        self.send(self.window(900), 409)
        with self.store.transaction() as db:
            db.execute("UPDATE bindings SET pid='other'")
        self.send(self.window(900), 401)
        self.assertEqual(self.call("GET", "/routers"), [])

    def test_restore_does_not_resurrect_revoked_credentials(self):
        archive = io.BytesIO()
        snapshot(self.store.directory, self.key, archive)
        self.call("DELETE", self.route)
        archive.seek(0)
        with self.assertRaisesRegex(ValueError, "router_credentials_changed"):
            snapshot(self.store.directory, self.key, archive, restore=True)
        self.send(self.window(0), 401)

    def test_go_collector_wire_format(self):
        with TemporaryDirectory() as folder:
            target = Path(folder) / "sample.json"
            subprocess.run(["go", "test", "-count=1", "-run", "^TestController$"],
                           cwd=Path(__file__).resolve().parents[1] / "router", check=True,
                           env=dict(os.environ, VIAWISP_TEST_WINDOW=str(target)))
            data = json.loads(target.read_text())
        with self.store.transaction() as db:
            self.store.replace(db, self.sid, data["source"], "{}")
        self.send(data["window"])
        status, = self.call("GET", "/routers")
        self.assertEqual(status["state"], "healthy")
        rank = self.call("GET", self.route+"/analysis")
        self.assertEqual(rank["groups"][0]["current"]["latest_ms"], 34)
        self.assertEqual(rank["activity"][0]["download_bytes"], 25)

    def test_healthy_heartbeat_does_not_mask_failed_nodes(self):
        names = ["line"+str(n) for n in range(86)]
        body = json.dumps({"proxies":[dict(name=n) for n in names],
                           "proxy-groups":[dict(name="group",type="url-test",proxies=names)]})
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,body,"{}")
        for age in (600, 300, 0):
            points = [dict(group=1,node=i+1,at=self.now-age-1,ms=0 if i else 250,selected=not i) for i in range(86)]
            self.send(self.window(age, digest=digest(body), points=points))
        rank = self.call("GET", self.route+"/analysis")
        self.assertEqual(rank["status"], "available")
        self.assertEqual(self.call("GET", "/routers")[0]["state"], "healthy")
        health = rank["network_health"]
        self.assertEqual(health["level"], "critical")
        import router_diagnostics
        diagnosis = router_diagnostics.explain({"collection":{"link":"online"}},rank)
        self.assertEqual(diagnosis["level"], "critical")
        self.assertEqual(diagnosis["evidence"]["groups"][0]["missing"],0)
        self.assertIn("mass_failure",[f["code"] for f in diagnosis["findings"]])
        self.assertTrue(diagnosis["unconfirmed"])
        self.assertEqual(health["groups"][0], dict(group=1,expected=86,tested=86,failed=85,eligible=1,latest_at=self.now-1,
                         coverage_pct=100,success_pct=1.16,issues=["mass_failure","single_candidate"]))
        self.assertEqual([n["source_index"] for n in rank["groups"][0]["best"]], [1])

    def test_legacy_no_pin_only_uses_exact_archive_and_late_window_cannot_rewind(self):
        self.send(self.window(120))
        self.send(self.window(300))
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,self.body.replace("Private-A","Renamed"),"{}")
        sync = self.call("GET",self.route+"/analysis")["sync"]
        self.assertEqual(sync["state"],"older_base")
        self.assertGreater(sync["archived"],0)
        self.assertEqual(sync["last_match_at"], self.now-120)
        self.assertIsNone(sync["changes"])
        with self.store.transaction() as db:
            db.execute("DELETE FROM versions")
        self.assertEqual(self.call("GET",self.route+"/analysis")["sync"]["state"],"unknown")

    def test_missing_samples_do_not_count_as_failures(self):
        self.send(self.window(0,points=self.window(0)["points"][:1]))
        health = self.call("GET", self.route+"/analysis")["network_health"]
        self.assertIn("low_coverage", health["issues"])
        self.assertEqual(health["groups"][0]["coverage_pct"],50)
        self.assertEqual(health["groups"][0]["failed"],0)

    def test_heartbeat_build_is_optional_and_validated(self):
        pulse = dict(protocol=1, applied=0, queued=0, dropped=0, recovered=0, failures=0,
                     error="none", last_error=0, last_ack=0)
        for build in ["amd64/0.1.0-beta.7/"+("f"*64), "bad-build", ""]:
            self.client.headers["X-Viawisp-Build"] = build
            self.call("POST", "/router-heartbeat", pulse, 200, self.token)
            metadata = self.call("GET","/routers")[0]["collection"]["health"].get("build")
            self.assertEqual(metadata, dict(arch="amd64",version="0.1.0-beta.7",digest="f"*64)
                             if build.startswith("amd64") else None)

    def test_ranking_and_scope(self):
        path = self.route+"/analysis"
        self.assertEqual(self.call("GET", path)["status"], "missing")
        self.send(self.window(1500, network="f"*16))
        self.send(self.window(1200, runtime="c"*64))
        self.send(self.window(900))
        self.send(self.window(900))
        self.send(self.window(600, points=self.window(900)["points"]))
        self.send(self.window(300))
        self.assertEqual(self.call("GET", path)["status"], "insufficient")
        latest = self.window(0)
        latest["points"][0]["ms"] = 72
        latest["points"][1]["ms"] = 0
        self.send(latest)
        rank = self.call("GET", path)
        self.assertEqual(rank["status"], "available")
        check = rank["network_health"]
        self.assertEqual(check["level"], "warning")
        self.assertEqual(check["groups"][0]["coverage_pct"], 100)
        self.assertEqual(check["groups"][0]["success_pct"], 50)
        self.assertEqual(check["excluded"], 2)
        self.assertEqual(rank["other_contexts"], 2)
        self.assertEqual(rank["activity"][0]["download_bytes"], 80)
        node, = rank["groups"][0]["best"]
        self.assertEqual((node["source_index"],node["attempts"],node["p95_ms"]), (1,3,72))
        with patch("router_metrics.time.time", return_value=self.now+901):
            old = self.call("GET", path)
        self.assertEqual(old["status"], "stale")
        self.assertEqual(old["network_health"]["level"], "unknown")
        self.assertEqual(old["network_health"]["groups"][0]["tested"], 0)
        self.assertEqual(old["groups"][0]["best"], [])
        self.call("GET", path+"?hours=169", None, 422)

    def test_separate_routers_and_batched_history(self):
        for i in range(35):
            self.send(self.window(i*60, started=self.now-i*60-55))
        other, token = secrets.token_hex(16), secrets.token_urlsafe(32)
        self.call("POST", self.register, {**self.reg, "router_id": other, "token_hash": digest(token)})
        for age in (0, 300, 600):
            self.call("POST", "/router-windows", self.window(age, network="unknown"), token=token)
        rank = self.call("GET", self.route+"/analysis?hours=168")
        self.assertEqual((rank["windows"], rank["covered_seconds"]), (35, 35*55))
        self.assertEqual(rank["activity"][0]["download_bytes"], 35*20)
        rank = self.call("GET", f"/routers/{other}/analysis")
        self.assertEqual((rank["windows"], rank["status"]), (1, "network_unknown"))
        self.assertEqual(rank["groups"][0]["best"], [])
        self.call("DELETE", self.route)
        self.call("POST", "/router-windows", self.window(900), token=token)

    def scenes(self, age, kind="youtube", **overrides):
        at = self.now-age
        values = dict(kind=kind, scope="c"*64 if kind=="youtube" else "e"*64, mode="auto", current=1,
                      nodes=[1,2], guard="idle", changed_at=0, measured_at=at-20)
        if kind=="youtube":
            good = dict(startup_ms=1700, duration_ms=45000, played_ms=45000, quality_pct=96, stalls=0,
                        waiting_ms=0, buffer_ms=12000, dropped_pct=0.25)
            bad = dict(good, stalls=3, waiting_ms=1200)
            values.update(height=2160, streams=2, samples=[dict(node=1, video=[good,bad]),dict(node=2,video=[good,good])])
        else:
            values.update(samples=[dict(node=1, udp=[[80,81]*50]*3),dict(node=2,udp=[[50,51]*50]*3)])
        return dict(values, **overrides)

    def test_observe_without_route_changes(self):
        self.assertEqual(self.call("GET", "/health")["router_observe"], 1)
        since = self.now-700
        self.send(self.window(900))
        self.send(self.window(600, observing_since=since))
        self.assertEqual(self.call("GET",self.route+"/scenes")["observation"]["windows"],0)
        self.send(self.window(300, observing_since=since, scenes=[self.scenes(300)]),422)
        self.send(self.window(300, observing_since=self.now),422)
        self.send(self.window(300, observing_since=since))
        self.assertEqual(self.send(self.window(0, observing_since=since)), {"accepted": self.now})
        result = self.call("GET", self.route+"/scenes")
        self.assertEqual(result["phase"], "passive")
        self.assertEqual(result["scenes"],[])
        self.assertEqual(result["observation"],dict(mode="observe",passive=True,since=since,windows=2,
                        snapshots=40,covered_seconds=560,youtube=2,psn=0,game=0))
        self.assertEqual(result["activity"][0]["download_bytes"],40)

    def test_standard_observation_stops_across_collection_changes(self):
        pulse = dict(protocol=1, applied=0, queued=0, dropped=0, recovered=0, failures=0,
                     error="none", last_error=0, last_ack=0)
        self.call("POST","/router-heartbeat",pulse,200,self.token)
        self.send(self.window(300,observing_since=self.now-600))
        read = lambda: self.call("GET",self.route+"/scenes")
        self.assertEqual(read()["phase"],"passive")
        for generation, mode in enumerate(("paused","latency","standard")):
            self.call("PUT",self.route+"/collection",dict(confirm=True,generation=generation,mode=mode,seconds=300))
            self.assertNotIn("observation",read())
        self.send(self.window(0,generation=3,observing_since=self.now-600))
        self.assertEqual(read()["observation"]["windows"],1)

    def test_route_phases_do_not_infer_switch_from_measurements(self):
        path = self.route + "/scenes"
        self.assertEqual(self.call("GET", path)["phase"], "unknown")
        self.send(self.window(840))
        self.assertEqual(self.call("GET", path)["phase"], "none")
        self.send(self.window(560, scenes=[self.scenes(560, mode="observe")]))
        self.assertEqual(self.call("GET", path)["phase"], "fixed")
        self.send(self.window(280, scenes=[self.scenes(280, mode="paused"),
                                           self.scenes(280, "ps5", mode="observe")]))
        result = self.call("GET", path)
        self.assertEqual(result["phase"], "mixed")
        self.assertEqual([(s["phase"], s["auto_enabled"]) for s in result["scenes"]],
                         [("fixed", False), ("testing", False)])
        receipt = self.send(self.window(0, scenes=[self.scenes(0, "ps5", mode="observe")]))
        self.assertEqual(receipt["advice"], [])
        self.assertEqual(self.call("GET", path)["phase"], "testing")

    def test_scene_analysis_and_guards(self):
        path = self.route+"/scenes"
        self.assertEqual(self.call("GET","/health")["router_scenes"],1)
        self.call("GET",path,None,403,self.operator)
        self.call("GET",path,None,401,self.token)
        self.assertEqual(self.call("GET",path)["state"],"waiting")
        first=self.scenes(600)
        self.send(self.window(600,scenes=[first]))
        self.send(self.window(300,scenes=[first]))
        r=self.call("GET",path)
        self.assertEqual(r["scenes"][0]["reason"],"need_second_run")
        self.assertEqual(r["activity"][0]["devices"],1)
        latest=self.window(0,scenes=[self.scenes(0),self.scenes(0,"ps5")])
        receipt=self.send(latest)
        self.assertEqual([a["node"] for a in receipt["advice"]],[2,2])
        self.assertEqual(self.send(latest),receipt)
        video,game=self.call("GET",path)["scenes"]
        self.assertEqual(video["phase"], "auto")
        self.assertEqual(video["batches"],2)
        self.assertEqual(video["ranking"][1]["stalls"],3)
        self.assertEqual(game["ranking"][0]["jitter_p95_ms"],1)
        self.assertEqual(game["ranking"][0]["packets"],300)
        self.assertEqual(game["ranking"][0]["p95_ms"],51)
        with patch("router_scenes.time.time",return_value=self.now+901):
            self.assertEqual(self.call("GET",path)["scenes"],[])
        self.call("DELETE", self.route)
        self.assertEqual(self.call("GET",path)["scenes"],[])

    def test_scene_invalid_and_scope_changes(self):
        for bad in [self.scenes(0,nodes=[1,1]),self.scenes(0,streams=1),self.scenes(0,nodes=[1,3]),
                    self.scenes(0,measured_at=self.now+1),self.scenes(0,host="private.test"),
                    self.scenes(0,"ps5",samples=[]),self.scenes(0,"ps5",height=1080)]:
            self.send(self.window(0,scenes=[bad]),422)
        self.send(self.window(900,scenes=[self.scenes(900,scope="d"*64)]))
        self.send(self.window(600,scenes=[self.scenes(600)],network="b"*16))
        self.send(self.window(300,scenes=[self.scenes(300)],incomplete=True))
        self.assertEqual(self.send(self.window(0,scenes=[self.scenes(0)]))["advice"],[])
        self.assertEqual(self.call("GET",self.route+"/scenes")["scenes"][0]["batches"],1)

    def test_scene_prevents_regression_or_overrides(self):
        from router_scenes import compare
        def verdict(data):
            return compare(data,[data, data])["suggested"]
        for key, value in [("dropped_pct",3),("quality_pct",89),("startup_ms",3000),("played_ms",41500),("waiting_ms",1)]:
            data=self.scenes(0)
            data["samples"][1]["video"][0][key]=value
            self.assertIsNone(verdict(data))
        for trial in [[None]*100,[78]*100,[1,120]*50,[45]*98+[None,None]]:
            game=self.scenes(0,"ps5")
            game["samples"][1]["udp"][-1]=trial
            self.assertIsNone(verdict(game))
        self.send(self.window(0,scenes=[self.scenes(0,"ps5",guard="busy")]))
        receipt=self.send(self.window(0,scenes=[self.scenes(0,"ps5",guard="busy")]))
        self.assertEqual(receipt["advice"],[])
        self.assertEqual(self.call("GET",self.route+"/scenes")["scenes"][0]["guard"],"busy")

    def test_archive_requires_exact_subscription_and_rolls_forward(self):
        newer = self.body.replace("Private-A","Current")
        with self.store.transaction() as db:
            self.store.replace(db, self.sid, newer, "{}")
        url = f"/subscriptions/{self.sid}/router-match"
        self.call("POST", url, dict(digest=digest(self.body)), 403, self.operator)
        self.assertFalse(self.call("POST", url, dict(digest="b"*64))["matched"])
        match = self.call("POST", url, dict(digest=digest(self.body)))
        self.assertNotIn("nodes", match)
        self.assertEqual(self.call("GET", "/health")["router_snapshot_names"], 1)
        query = dict(digest=digest(self.body), include_names=True)
        self.call("POST", url, query, 403, self.operator)
        self.assertEqual(self.call("POST", url, dict(query, digest="b"*64)), {"matched": False})
        named = self.client.post("/api/v2"+url, json=query,
                                 headers={"Authorization": "Bearer "+self.admin})
        self.assertEqual(named.status_code, 200)
        self.assertEqual(named.json(), dict(match, nodes=["Private-A", "Private-B"]))
        other = secrets.token_hex(16)
        key = secrets.token_urlsafe(32)
        data = dict(router_id=other, token_hash=digest(key), digest=digest(self.body))
        self.call("POST", self.register, data, 409)
        self.call("POST", self.register, dict(data,source_version=match["version"]+1), 409)
        self.call("POST", self.register, dict(data,source_version=match["version"]))
        for age in [900,600,300]:
            self.call("POST", "/router-windows", self.window(age), token=key)
        rank = self.call("GET", f"/routers/{other}/analysis")
        self.assertFalse(rank["publication_current"])
        self.assertEqual(rank["status"], "available")
        self.call("POST", "/router-windows", self.window(0,digest=digest(newer)), token=key)
        self.call("POST", "/router-windows", self.window(1200), 409, key)
        rank = self.call("GET", f"/routers/{other}/analysis")
        self.assertTrue(rank["publication_current"])
        self.assertEqual(rank["status"], "insufficient")
        self.assertEqual(rank["other_contexts"], 3)


if __name__ == "__main__":
    unittest.main()
