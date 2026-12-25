"""Offline delivery tests. All subscriptions, devices and router credentials are temporary."""
import json
import secrets
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from control import Store, create_app
from router_metrics import digest, mapping, save_map
from subscriptions import SubscriptionStore
from worker import schedule
from web import application


def document(names="ABC", change=0):
    proxies = [dict(name=n, type="http", server=n[-1]+".invalid", port=443,
                    password="synthetic-credential" if n != "A" else "example"+str(change)) for n in names]
    groups = [dict(name="Proxies", type="select", proxies=["自动切换", *names]),
              {"name":"自动切换", "type":"url-test", "lazy":False, "tolerance":50, "interval":300,
               "url":"https://example.invalid/check", "expected-status":204, "proxies": list(names)},
              dict(name="Ai", type="fallback", proxies=[names[0]])]
    return yaml.safe_dump({"proxies":proxies, "proxy-groups":groups, "rules":["MATCH,Proxies"]},
                          sort_keys=False, allow_unicode=True)


class Home(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.key = Fernet.generate_key()
        self.store = Store(self.path, self.key)
        self.admin, self.operator, self.token = [secrets.token_urlsafe(32) for _ in range(3)]
        self.api = TestClient(create_app(self.store, self.admin, self.operator))
        self.base = document()
        self.sid = self.store.create("home", self.base)["id"]
        token = self.store.get(self.sid)["token"]
        self.download = "/subscriptions/" + token + ".yaml"
        with patch.dict("os.environ", PILOT_SUBSCRIPTION_ADMIN_KEY=self.admin):
            self.public = TestClient(application(self.store))
        self.now = int(time.time())-1
        self.due = self.now+20000
        with self.store.transaction() as db:
            db.execute("INSERT INTO profiles VALUES('basic',?,?)", ('{"interval_hours":6}',self.due))
            db.execute("INSERT INTO bindings(sid,pid) VALUES(?,?)", (self.sid,"basic"))
        self.rid = secrets.token_hex(16)
        self.route = "/routers/"+self.rid+"/priority"
        self.enroll(self.rid, self.token)

    def api_call(self, method, route, data=None, token=None, code=200):
        reply = self.api.request(method, "/api/v2"+route, json=data,
                                 headers={"Authorization":"Bearer "+(token or self.admin)})
        self.assertEqual(reply.status_code, code, reply.text)
        self.assertNotIn("synthetic-credential", reply.text)
        self.assertNotIn(self.token, reply.text)
        return reply.json()

    def enroll(self, rid, token, doc=None):
        self.api_call("POST","/subscriptions/"+self.sid+"/routers",
                      dict(router_id=rid, token_hash=digest(token), digest=digest(doc or self.base),source_version=0))

    def test_passive_video_network(self):
        self.add_groups()
        for age in (900,600,300):
            self.report(age, observing_since=self.now-1800,
                        traffic=[dict(device="b"*16,topic="youtube",protocol="tcp",exit=3,
                                      download=15000000,upload=0,observations=5)])
        self.switch(True)
        self.switch(True, kind="youtube")
        report = self.switch(True, layout="flat")["business"]["youtube"]
        self.assertEqual(report["published_network"], [3])
        self.assertEqual(report["network"][0]["windows"], 3)
        self.assertFalse(report["published"])
        self.assertEqual(self.groups()["YouTube"][0], "C")
        self.assertEqual(self.groups()["PS5"][0], "自动切换")

    def test_remote_priority_requires_confirmation_and_live_revision(self):
        self.add_groups()
        self.seed()
        access = secrets.token_urlsafe(32)
        self.api_call("PUT","/remote-access",dict(confirm=True,token_hash=digest(access)))
        with self.public as api:
            def rpc(name, **args):
                reply = api.post("/api/v2/mcp",headers={"Authorization":"Bearer "+access,
                    "Accept":"application/json, text/event-stream"},
                    json=dict(jsonrpc="2.0",id=1,method="tools/call",
                              params=dict(name="viawisp_"+name,arguments=args)))
                return reply.json()["result"]["structuredContent"]
            op = dict(router_id=self.rid,goal="prioritize")
            plan = rpc("plan",operation=op)
            self.assertEqual(plan["status"],"ready")
            self.assertFalse(self.view()["enabled"])
            self.report(300)
            self.assertEqual(rpc("execute",confirm=True,**plan["next"]["arguments"])["status"],"blocked")
            for params in (op,dict(op,kind="youtube"),dict(op,layout="flat")):
                plan = rpc("plan",operation=params)
                self.assertEqual(rpc("execute",confirm=True,**plan["next"]["arguments"])["status"],"done")
            self.assertEqual(self.view()["layout"],"flat")

    def test_active_video_network_and_failed_probe(self):
        self.add_groups()
        pulse = dict(protocol=1, applied=0, queued=0, dropped=0, recovered=0, failures=0,
                     error="none", last_error=0, last_ack=0)
        self.api_call("POST","/router-heartbeat",pulse,self.token)
        self.api_call("PUT","/routers/"+self.rid+"/collection",
                      dict(mode="standard",seconds=300,confirm=True,generation=0,video_probe=True))
        for age in (1200,900,600,300,0):
            checks = [dict(node=1,ms=25),dict(node=3,ms=0 if age==0 else 40)] if age in (1200,0) else []
            ack = self.report(age,generation=1,video_checks=checks)
        self.assertEqual(ack["video_nodes"], [2,3,1])
        self.switch(True)
        info = self.switch(True, kind="youtube")["business"]["youtube"]
        self.assertEqual(info["published_network"], [1])
        self.assertEqual(info["network"][0]["delay_ms"], 25)
        self.assertEqual(self.groups()["视频优选"][0], "A")

    def report(self, age, delays=(90,30,65), group=2, body=None, **updates):
        end = self.now-age
        points = [dict(node=i+1, group=group, at=end-1, ms=d, selected=False) for i,d in enumerate(delays)]
        data = dict(digest=digest(body or self.base),runtime="a"*64,network="f"*16,started=end-300,
                    finished=end,snapshots=21,available_kib=98000,rss_kib=12500,traffic=[],points=points,incomplete=False)
        return self.api_call("POST","/router-windows",{**data,**updates}, self.token)

    def seed(self):
        for age in (1200,900,600):
            self.report(age)

    def view(self):
        return self.api_call("GET",self.route)

    def switch(self, enabled, plan=None, code=200, **settings):
        plan = plan or self.view()
        return self.api_call("PUT",self.route,dict(enabled=enabled, revision=plan["revision"],confirm=True,**settings),code=code)

    def get(self):
        r = self.public.get(self.download)
        self.assertEqual(r.status_code,200)
        self.assertEqual(r.headers["cache-control"],"no-store")
        return r.text

    def add_groups(self, collision=False):
        config = yaml.safe_load(self.base)
        for name in ("YouTube","PS5"):
            config["proxy-groups"].append(dict(name=name,type="select",proxies=["自动切换","DIRECT","A","B","C"]))
        if collision:
            config["proxy-groups"].append(dict(name="视频优选",type="select",proxies=["DIRECT"]))
        config["rules"] = ["RULE-SET,youtube_domain,YouTube","DOMAIN-SUFFIX,playstation.net,PS5","MATCH,Proxies"]
        self.base = yaml.safe_dump(config,allow_unicode=True,sort_keys=False)
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,self.base,"{}")

    def scenes(self,age):
        video = dict(startup_ms=1200,duration_ms=45000,played_ms=44500,quality_pct=99,
                     stalls=0,waiting_ms=0,buffer_ms=9000,dropped_pct=.1,media_kbps=25000)
        common = dict(current=1, nodes=[1,2,3], changed_at=0, guard="idle",measured_at=self.now-age)
        clips = [dict(node=i,video=[video,dict(video,**diff)]) for i,diff in enumerate(
                 [{},{"stalls":1},{"media_kbps":17000}],1)]
        runs = [dict(node=i,udp=[data]*3) for i,data in enumerate(
                [[70,71]*50,[10]*98+[None,None],[39,43]*50],1)]
        return [dict(common,kind="youtube",scope="c"*64,mode="paused",streams=2,height=2160,samples=clips),
                dict(common,kind="ps5",scope="d"*64,mode="observe",samples=runs)]

    def groups(self):
        return {g["name"]:g["proxies"] for g in yaml.safe_load(self.get())["proxy-groups"]}

    def hidden(self):
        return {g["name"] for g in yaml.safe_load(self.get())["proxy-groups"] if g.get("hidden") is True}

    def seed_scenes(self):
        self.add_groups()
        for age in (900,600,300):
            self.report(age,scenes=self.scenes(age))
        return self.switch(True)

    def test_flat_layout_preserves_calibration_and_reverses_without_republishing(self):
        self.seed_scenes()
        with self.store.transaction(False) as db:
            previous = db.execute("SELECT COUNT(*) FROM versions").fetchone()[0]
        self.assertEqual(self.api_call("GET","/health")["scene_layout"], 1)
        self.switch(True, layout="flat", code=409)
        self.switch(True, kind="youtube")
        original = self.switch(True, kind="ps5", verified=True)
        self.assertEqual(original["layout"], "nested")
        before = self.get()
        for extra in (dict(kind="youtube"),dict(verified=True)):
            self.switch(True, layout="flat", code=409, **extra)
        self.switch(False, layout="flat", code=409)
        merged = self.switch(True, layout="flat")
        self.assertEqual(merged["layout"], "flat")
        self.assertEqual(merged["business"], original["business"])
        self.assertTrue(merged["business"]["ps5"]["calibrated"])
        doc = yaml.safe_load(self.get())
        self.assertEqual(doc["rules"],yaml.safe_load(before)["rules"])
        self.assertEqual(doc["proxies"],yaml.safe_load(before)["proxies"])
        self.assertEqual(self.hidden(), {"家庭测速"})
        self.assertEqual(self.groups()["YouTube"], ["A","C","B"])
        self.assertEqual(self.groups()["PS5"], ["C","A","B"])
        for g in doc["proxy-groups"]:
            if g["name"] in ("YouTube","PS5"):
                self.assertEqual(g["type"],"fallback")
                self.assertTrue(g["lazy"])
                self.assertEqual(g["url"],"https://example.invalid/check")
        self.assertEqual(self.groups()["自动切换"],["B","C","A","家庭测速"])
        self.switch(True, layout="flat", plan=original, code=409)
        self.switch(True, layout="nested")
        self.assertEqual(self.get(),before)
        self.switch(True, layout="flat")
        self.switch(False,kind="youtube")
        self.assertEqual(self.groups()["YouTube"][:2],["自动切换","DIRECT"])
        self.assertEqual(self.groups()["PS5"][0],"C")
        self.switch(False)
        self.assertEqual(self.get(),self.base)
        with self.store.transaction(False) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM versions").fetchone()[0], previous)
            for name in ("flat_scenes","scene_choices","scene_delivery","jobs"):
                self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0],0)
            self.assertEqual(db.execute("SELECT due FROM profiles").fetchone()[0],self.due)

    def test_flat_skips_provider_notices_and_reserved_exits_even_if_healthy(self):
        self.add_groups()
        doc = yaml.safe_load(self.base)
        aliases = ["sample | 距离下次重置剩余：8 天【评分】", "sample | 家宽 AI专用", "sample | 剩余流量：10 GB",
                   "sample | 下次重置 12 天", "sample | 套餐到期 2031-01-01", "sample | Reset in 3 days", "local"]
        for i, name in enumerate(aliases):
            doc["proxies"].append(dict(name=name,type="direct" if name == "local" else "http",
                                       server=f"notice{i}.invalid",port=443))
        for group in doc["proxy-groups"]:
            if group["name"] in ("YouTube", "PS5"):
                group["proxies"][2:2] = aliases
            elif group["name"] == "自动切换":
                group["proxies"].extend(aliases)
        self.base = yaml.safe_dump(doc,allow_unicode=True,sort_keys=False)
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,self.base,"{}")
        for age in (900,600,300):
            self.report(age, delays=[100,50,80]+[10]*len(aliases), observing_since=self.now-1800)
        self.switch(True)
        self.tariffs([None,3,.5]+[.1]*len(aliases),[None,20,2]+[100]*len(aliases),[None,15,10]+[5]*len(aliases))
        self.switch(True,kind="youtube")
        self.switch(True,kind="ps5")
        report = self.switch(True,layout="flat")
        self.assertEqual(report["business"]["youtube"]["published_economy"],[])
        self.assertEqual(self.groups()["YouTube"],["A","C","B"])
        # Five inexpensive notices must not crowd out valid home candidates.
        self.assertEqual(self.groups()["PS5"],["B","C","A"])
        self.assertEqual(self.groups()["Ai"],["A"])
        self.assertEqual(yaml.safe_load(self.get())["proxies"],doc["proxies"])
        with self.store.transaction() as db:
            db.execute("DELETE FROM scene_delivery")
            db.execute("UPDATE home_priority SET expires=1")
        for kind in ("YouTube","PS5"):
            self.assertEqual(self.groups()[kind], ["A","B","C"])

    def test_flat_passive_savings_and_ps5_wait_for_real_calibration(self):
        self.add_groups()
        for age in (900,600,300):
            self.report(age,observing_since=self.now-1800)
        self.switch(True)
        self.tariffs([1,3,0.5],[2,80,30],[3,10,10])
        self.switch(True,kind="youtube")
        self.switch(True,kind="ps5")
        report = self.switch(True,layout="flat")["business"]
        self.assertEqual(report["youtube"]["published"],[])
        self.assertEqual(report["youtube"]["published_economy"],[3])
        self.assertEqual(self.groups()["YouTube"],["C","A","B"])
        self.assertEqual(report["ps5"]["published"],[])
        self.assertEqual(self.groups()["PS5"],["B","C","A"])
        self.report(0,scenes=self.scenes(0))
        schedule(self.store)
        self.assertFalse(self.view()["business"]["ps5"]["calibrated"])
        self.assertEqual(self.groups()["PS5"][0],"B")
        self.switch(True,kind="ps5",verified=True)
        self.assertEqual(self.groups()["PS5"][0],"C")

    def test_flat_expiry_invalidation_and_profile_change_never_reuse_stale_winners(self):
        self.seed_scenes()
        self.tariffs([3,1,0.5],[200,20,30],[1,30,10])
        self.switch(True, kind="youtube")
        self.switch(True, kind="ps5",verified=True)
        self.switch(True,layout="flat")
        self.assertEqual(self.groups()["YouTube"],["C","B","A"])
        self.assertEqual(self.groups()["PS5"],["C","A","B"])
        next_batch = self.scenes(0)
        next_batch[1]["scope"]="e"*64
        self.report(0,scenes=next_batch)
        self.assertEqual(self.groups()["PS5"][0],"B")
        self.assertNotIn("游戏优选", self.groups())
        schedule(self.store)
        self.assertFalse(self.view()["business"]["ps5"]["calibrated"])
        with self.store.transaction() as db:
            db.execute("UPDATE scene_delivery SET expires=-expires")
            db.execute("UPDATE home_priority SET expires=1")
        self.assertEqual(self.groups()["PS5"],["A","B","C"])
        self.assertNotIn("Viawisp home",self.get())
        self.assertNotIn("DIRECT",self.groups()["YouTube"])
        old = self.get()
        revised = yaml.safe_load(self.base)
        revised["proxy-groups"][-2]["proxies"].remove("A")
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,yaml.safe_dump(revised, allow_unicode=True, sort_keys=False),"{}")
        self.assertEqual(self.groups()["YouTube"],["B","C"])
        self.assertNotEqual(old, self.get())
        self.assertTrue(self.api_call("POST",f"/subscriptions/{self.sid}/router-match",
                                      {"digest":digest(self.get())})["edition"])

    def test_independent_delivery_calibration_revoke_and_snapshot(self):
        start = self.seed_scenes()
        self.assertEqual(self.hidden(), {"家庭测速"})
        self.assertEqual(self.api_call("GET","/health")["scene_priority"],1)
        self.assertNotIn("视频优选",self.groups())
        self.assertEqual(self.groups()["PS5"][0],"自动切换")
        self.assertNotIn("c"*64,json.dumps(start))
        self.switch(True,kind="youtube",verified=True,code=409)
        video = self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(self.hidden(), {"家庭测速", "视频优选"})
        self.assertEqual(video["published"],[1,3])
        self.assertEqual(video["top"][1]["media_kbps"],17000)
        self.switch(True,plan=start,kind="ps5",code=409)
        pending = self.switch(True,kind="ps5")["business"]["ps5"]
        self.assertEqual(self.hidden(), {"家庭测速", "视频优选", "游戏优选"})
        self.assertEqual([n["index"] for n in pending["top"]],[3,1])
        self.assertFalse(pending["calibrated"])
        self.assertEqual(self.groups()["游戏优选"],["自动切换"])
        listed = self.api_call("GET","/subscriptions")[0]["scene_priority"]
        self.assertEqual(listed,dict(youtube=dict(enabled=True,serving=True),ps5=dict(enabled=True,serving=False)))
        active = self.switch(True,kind="ps5",verified=True)["business"]
        self.assertTrue(active["ps5"]["calibrated"])
        self.assertEqual(active["ps5"]["published"],[3,1])
        self.assertEqual(active["ps5"]["top"][0]["packets"],300)
        doc = self.get()
        groups = self.groups()
        self.assertEqual(groups["自动切换"][0],"B")
        self.assertEqual(groups["视频优选"],["A","C","自动切换","B"])
        self.assertEqual(groups["游戏优选"],["C","A","自动切换","B"])
        self.assertEqual(groups["YouTube"],["视频优选","DIRECT","A","B","C"])
        self.assertEqual(groups["PS5"],["游戏优选","DIRECT","A","B","C"])
        self.assertEqual(yaml.safe_load(doc)["rules"],yaml.safe_load(self.base)["rules"])
        self.assertNotIn("media_kbps",doc)
        self.assertNotIn("d"*64,doc)
        self.assertEqual(self.api_call("POST",f"/subscriptions/{self.sid}/router-match",{"digest":digest(doc)})["edition"],True)
        self.switch(False,kind="youtube")
        prior = self.api_call("POST", f"/subscriptions/{self.sid}/router-match",
                              dict(digest=digest(doc), include_names=True))
        self.assertTrue(prior["edition"])
        self.assertEqual(prior["nodes"], ["A","B","C"])
        self.assertNotIn("视频优选",self.groups())
        self.assertEqual(self.groups()["PS5"][0],"游戏优选")
        self.switch(False)
        self.assertEqual(self.get(),self.base)
        with self.store.transaction(False) as db:
            for name in ("scene_choices","scene_delivery"):
                self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0],0)
            self.assertEqual(db.execute("SELECT due FROM profiles").fetchone()[0],self.due)

    def test_passive_repeated_no_privilege_or_fabricated_ranking(self):
        self.add_groups()
        for age in (1200,900,600):
            self.report(age,observing_since=self.now-1800)
        self.switch(True,kind="youtube",code=409)
        self.switch(True)
        self.switch(True,kind="ps5",verified=True,code=409)
        video = self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(video["reason"],"passive")
        self.assertEqual(self.groups()["视频优选"],["自动切换"])
        for age in (300,0):
            self.report(age,scenes=self.scenes(300))
            schedule(self.store)
            self.assertEqual(self.view()["business"]["youtube"]["reason"],"need_second_run")
            self.assertEqual(self.groups()["视频优选"],["自动切换"])

    def test_scene_guard_reset_and_independent_expiry(self):
        self.add_groups()
        for age in (1800,900,600,300):
            scenes = self.scenes(age)
            scenes[0]["measured_at"]=self.now-(3330 if age>300 else 300)
            self.report(age,scenes=scenes)
        self.switch(True)
        self.switch(True,kind="youtube")
        self.switch(True,kind="ps5",verified=True)
        with self.store.transaction() as db:
            # Simulate only the video deadline expiring with a stopped scheduler.
            self.assertEqual(db.execute("SELECT MIN(expires) FROM scene_delivery").fetchone()[0],self.now+270)
            db.execute("UPDATE scene_delivery SET expires=1 WHERE expires=?",(self.now+270,))
        self.assertEqual(self.groups()["视频优选"],["自动切换"])
        self.assertEqual(self.groups()["游戏优选"][0],"C")
        self.assertEqual(self.groups()["自动切换"][0],"B")
        updated = self.scenes(0)
        updated[1]["scope"]="e"*64
        updated[0]["guard"]="manual"
        self.report(0,scenes=updated)
        self.assertNotIn("游戏优选",self.groups())
        self.assertEqual(self.groups()["自动切换"][0],"B")
        schedule(self.store)
        current=self.view()["business"]
        self.assertEqual(current["youtube"]["reason"],"guarded")
        self.assertFalse(current["ps5"]["calibrated"])
        self.assertEqual(self.groups()["游戏优选"],["自动切换"])
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,self.base.replace("example0","example1"),"{}")
        self.assertNotIn("游戏优选",self.groups())

    def test_new_region_retracts_game_without_waiting_for_the_scheduler(self):
        self.seed_scenes()
        self.switch(True,kind="ps5",verified=True)
        old = self.get()
        self.report(1500,observing_since=self.now-1800)
        self.assertEqual(self.get(),old)
        updated = self.scenes(0)
        updated[1]["scope"]="b"*64
        self.report(0,scenes=updated)
        self.assertEqual(self.groups()["PS5"][0],"自动切换")
        self.assertFalse(self.view()["business"]["ps5"]["calibrated"])
        self.assertEqual(self.view()["business"]["ps5"]["published"],[])
        schedule(self.store)
        self.assertEqual(self.groups()["游戏优选"],["自动切换"])

    def test_collision_does_not_clobber_user_groups(self):
        self.add_groups(collision=True)
        self.seed()
        status=self.switch(True)["business"]
        self.assertFalse(status["youtube"]["supported"])
        self.switch(True,kind="youtube",code=409)
        self.assertEqual(self.groups()["视频优选"],["DIRECT"])
        self.assertNotIn("视频优选", self.hidden())
        self.assertTrue(status["ps5"]["supported"])

    def test_legacy_video_and_decoder_limit(self):
        self.add_groups()
        for age in (900,600,300,0):
            scenes = self.scenes(age)
            del scenes[0]["samples"][0]["video"][0]["media_kbps"]
            if not age:
                scenes[0]["samples"][2]["video"][0]["dropped_pct"]=3.0
            self.report(age,scenes=scenes)
            if age==300:
                self.switch(True)
                scene = self.switch(True,kind="youtube")["business"]["youtube"]
                self.assertEqual(scene["published"],[1,3])
                self.assertIsNone(scene["top"][0]["media_kbps"])
        schedule(self.store)
        self.assertEqual(self.view()["business"]["youtube"]["reason"],"decoder_limited")
        self.assertEqual(self.groups()["视频优选"],["自动切换"])

    @patch.dict("os.environ", VIAWISP_NODE_HOST="emergency.example.test")
    def test_emergency_overlay_preserves_home_ranking_and_indices(self):
        with self.store.transaction() as db:
            db.execute("INSERT INTO control_meta VALUES('emergency',?)",
                       (self.store.cipher.encrypt(secrets.token_bytes(32)),))
        initial = self.get()
        for age in (1200,900,600):
            self.report(age,body=initial)
        self.switch(True)
        ranked = self.get()
        self.assertEqual(self.groups()["家庭测速"],["A","B","C"])
        self.assertEqual(self.groups()["自动切换"][0],"B")
        self.assertEqual(self.groups()["自动切换"][-1],"🆘 Viawisp 应急节点")
        self.assertIsNone(mapping(ranked)["identities"][-1])
        self.report(300,body=ranked)
        schedule(self.store)
        self.assertTrue(self.view()["serving"])

    def test_existing_home_view_upgrade_preserves_order_and_source(self):
        self.seed_scenes()
        before = self.get()
        with self.store.transaction() as db:
            db.execute("DROP VIEW served_subscriptions")
            db.execute("""CREATE VIEW served_subscriptions AS SELECT s.id,s.token,s.paused,
                       COALESCE(h.body,s.profile) profile FROM subscriptions s LEFT JOIN home_priority h ON h.sid=s.id""")
        Store(self.path, self.key)
        self.assertEqual(self.get(),before)
        self.switch(True,kind="youtube")
        self.assertEqual(self.groups()["视频优选"][0],"A")

    def test_scene_remapping_uses_identity_and_original_members_only(self):
        self.seed_scenes()
        self.switch(True,kind="youtube")
        self.switch(True,kind="ps5",verified=True)
        config = yaml.safe_load(self.base)
        config["proxies"].reverse()
        config["proxies"][2]["password"]="different"
        config["proxy-groups"][-2]["proxies"].remove("C")
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,yaml.safe_dump(config,allow_unicode=True),"{}")
        schedule(self.store)
        status=self.view()["business"]
        self.assertEqual(status["youtube"]["reason"],"no_matching_node")
        self.assertEqual(status["youtube"]["published"],[])
        self.assertEqual(status["ps5"]["published"],[1])
        self.assertEqual(self.groups()["游戏优选"][0],"C")
        self.assertEqual(self.groups()["视频优选"],["自动切换"])

    def tariffs(self, rates, balances, days, *, fetched=60, pid="basic", duplicate=False):
        from measurements import record
        sample = dict(nodes=[],sources=[])
        for i, key in enumerate(mapping(self.base)["identities"]):
            source = f"synthetic-source-{i}"
            quota = {}
            if balances[i] is not None:
                quota["remaining_bytes"] = int(balances[i]*1024**3)
            if days[i] is not None:
                quota["expires_at"] = self.now+int(days[i]*86400)
            sample["sources"].append(dict(name=source,quota=quota,fetched_at=self.now-fetched,
                                          state="cache" if fetched>60 else "online"))
            sample["nodes"].append(dict(node_id=key,source=source,multiplier=rates[i]))
        if duplicate:
            sample["nodes"].append(sample["nodes"][0].copy())
        with self.store.transaction() as db:
            record(self.store,db,dict(pid=pid,kind="refresh"),sample)

    def test_video_billing_overrides_faster_playback_not_game_or_shared_http(self):
        initial = self.seed_scenes()
        self.tariffs([3,1,0.5],[200,20,30],[1,30,10])
        self.switch(True,kind="youtube",plan=initial,code=409)
        result = self.switch(True,kind="youtube")
        video = result["business"]["youtube"]
        self.assertEqual(video["published"],[3])
        self.assertEqual(video["top"][0]["cost"]["daily_mib"],6144)
        self.assertEqual(video["deferred"][0]["index"],1)
        self.assertEqual(self.groups()["视频优选"],["C","自动切换"])
        self.assertEqual(self.groups()["自动切换"][0],"B")
        self.assertEqual(self.switch(True,kind="ps5",verified=True)["business"]["ps5"]["published"],[3,1])
        self.assertNotIn("synthetic-source",json.dumps(result))
        for private in ["synthetic-source","remaining_mib","daily_mib","expires_at","multiplier"]:
            self.assertNotIn(private,self.get())
        report = self.api_call("GET",f"/routers/{self.rid}/scenes?video_node=3&video_node=1")
        self.assertEqual(report["scenes"][0]["best"],3)
        self.assertEqual(report["scenes"][1]["best"],3)
        self.assertEqual([v["cost"]["multiplier"] for v in report["video_costs"]],[0.5,3])
        self.assertNotIn("cost",report["scenes"][1]["ranking"][0])
        for params in ("video_node=4","video_node=1&video_node=1","video_node=0","video_node=99999"):
            self.api_call("GET",f"/routers/{self.rid}/scenes?"+params,code=422)

    def test_effective_daily_budget_and_low_remaining(self):
        self.seed_scenes()
        self.tariffs([1,1,1],[30,10,30],[30,20,3])
        video = self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(video["published"],[3,1])
        self.assertEqual(video["top"][0]["cost"]["daily_mib"],10240)
        self.tariffs([0.5,1,1],[0.25,5,25],[7,20,10])
        preview = self.view()["business"]["youtube"]
        self.assertEqual([r["index"] for r in preview["top"]],[3,1])
        self.assertEqual(preview["top"][1]["cost"]["state"],"low")
        self.tariffs([1,1,1],[100,5,5],[10,20,10])
        self.assertEqual(self.view()["business"]["youtube"]["top"][0]["index"],1)
        schedule(self.store)
        self.assertEqual(self.groups()["视频优选"][0],"A")

    def test_video_expiry_cutoff_preserves_game_when_scheduler_stops(self):
        self.seed_scenes()
        self.tariffs([1,0.5,1],[12,100,30],[120/86400,1,10])
        self.switch(True,kind="ps5",verified=True)
        report = self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(report["published"],[1,3])
        with self.store.transaction() as db:
            self.assertEqual(db.execute("SELECT MIN(expires) FROM scene_delivery").fetchone()[0],self.now+119)
            db.execute("UPDATE scene_delivery SET expires=1 WHERE expires=?",(self.now+119,))
        self.assertEqual(self.groups()["视频优选"],["C","自动切换"])
        self.assertEqual(self.groups()["游戏优选"][:2],["C","A"])
        self.tariffs([1,0.5,1],[0,8,10],[8,7,-1])
        report=self.view()["business"]["youtube"]
        self.assertEqual(report["reason"],"cost_limited")
        self.assertEqual(report["top"],[])
        self.assertEqual({r["cost"]["state"] for r in report["deferred"]},{"expired","exhausted"})

    def test_passive_reserves_are_not_playback_or_expensive(self):
        self.add_groups()
        for age in (900,600,300):
            self.report(age,observing_since=self.now-1200)
        self.tariffs([1,5,0.5],[55,200,33],[7,7,7])
        self.switch(True)
        report = self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(report["reason"],"passive")
        self.assertEqual(report["published"],[])
        self.assertEqual(report["published_economy"],[3,1])
        self.assertEqual(self.groups()["视频优选"],["C","A","自动切换"])
        self.assertEqual(self.groups()["自动切换"][0],"B")
        listed=self.api_call("GET","/subscriptions")[0]["scene_priority"]["youtube"]
        self.assertFalse(listed["serving"])
        self.assertTrue(listed["economy"])
        self.switch(False,kind="youtube")
        self.assertEqual(self.groups()["YouTube"][0],"自动切换")

    def test_missing_stale_ambiguous_and_other_profile_costs(self):
        self.seed_scenes()
        self.tariffs([1,1,1],[1,5,9],[12,9,9],pid="unrelated")
        unknown = self.view()["business"]["youtube"]["top"]
        self.assertTrue(all(r["cost"]["multiplier"] is None for r in unknown))
        self.tariffs([2,1,None],[0,5,10],[4,9,10],fetched=90000)
        video = self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(video["published"],[3])
        self.assertEqual(video["deferred"][0]["cost"]["state"],"stale")
        self.assertIsNone(video["top"][0]["cost"]["remaining_mib"])
        self.tariffs([2,1,1],[0,5,10],[4,9,10],duplicate=True)
        rows = self.view()["business"]["youtube"]["top"]
        self.assertEqual(rows[1]["index"],1)
        self.assertIsNone(rows[1]["cost"]["multiplier"])
        self.assertEqual(rows[1]["cost"]["state"],"unknown")

    def test_all_multiple_rates_only_when_needed(self):
        self.seed_scenes()
        self.tariffs([4,0.5,2],[90,10,20],[9,10,10])
        video=self.switch(True,kind="youtube")["business"]["youtube"]
        self.assertEqual(video["published"],[3,1])
        self.assertEqual(video["economy"],[])  # B stalled on playback
        self.assertEqual(self.groups()["视频优选"],["C","A","自动切换"])

    def test_live_advice_prefers_cheap_qualified_exit_without_sending_billing_to_router(self):
        self.add_groups()
        self.tariffs([3,1,1],[40,35,25],[10,15,5])
        for age in (300,0):
            trial = dict(self.scenes(age)[0],mode="auto",current=2)
            receipt = self.report(age,scenes=[trial])
        self.assertEqual([e["node"] for e in receipt["advice"]],[3])
        self.assertNotIn("cost",json.dumps(receipt))
        self.assertNotIn("mib",json.dumps(receipt))
        trial["current"]=1
        from router_scenes import compare
        from video_cost import estimate
        rows=compare(trial,[trial,trial],{i:estimate(r,{},self.now) for i,r in enumerate([3,1,1],1)})
        self.assertEqual(rows["best"],3)
        self.assertIsNone(rows["suggested"])

    def test_explicit_multiplier_labels(self):
        from video_cost import multiplier
        for marker,expected in [("JP [0.5x]",.5),("JP ×2",2),("HK x1.25",1.25),
                                ("日本 倍率：2",2),("美 3倍",3),("3x | Japan 1X",1),
                                ("JP 1920x1080",None),("JP 1x 2x",None),("JP 0x",None)]:
            self.assertEqual(multiplier(marker),expected)

    def test_same_link_priority_offline_rollback_and_stable_schedule(self):
        self.seed()
        self.assertEqual(self.api_call("GET","/health")["home_priority"],1)
        preview = self.view()
        self.assertEqual(preview["reason"],"ready")
        self.assertEqual([s["index"] for s in preview["top"]], [2,3,1])
        self.assertEqual(self.get(),self.base)
        self.assertTrue(self.switch(True,preview)["serving"])
        self.assertTrue(self.api_call("GET","/subscriptions")[0]["home_priority"]["serving"])
        active = self.get()
        self.assertIn("median=30", active)
        self.assertNotIn(self.rid, active)
        self.assertNotIn("f"*16,active)
        raw = yaml.safe_load(self.base)
        doc = yaml.safe_load(active)
        self.assertEqual(doc["rules"],raw["rules"])
        self.assertEqual(doc["proxies"],raw["proxies"])
        groups = {g["name"]:g for g in doc["proxy-groups"]}
        self.assertEqual([g["name"] for g in doc["proxy-groups"] if not g.get("hidden")],
                         [g["name"] for g in raw["proxy-groups"]])
        self.assertEqual(groups["Proxies"],raw["proxy-groups"][0])
        self.assertEqual(groups["Ai"],raw["proxy-groups"][2])
        self.assertEqual(groups["家庭测速"],dict(raw["proxy-groups"][1],name="家庭测速",hidden=True))
        self.assertEqual(groups["自动切换"]["type"],"fallback")
        self.assertEqual(groups["自动切换"]["proxies"],["B","C","A","家庭测速"])
        self.assertEqual(SubscriptionStore(self.path).download(self.store.get(self.sid)["token"]),active)
        self.assertEqual(self.public.head(self.download).status_code,200)
        self.report(300,(90,0,65))
        schedule(self.store)
        changed=self.get()
        self.assertNotEqual(changed,active)
        self.assertEqual(self.groups()["自动切换"][0],"C")
        with self.store.transaction() as db:
            self.assertEqual(db.execute("SELECT due FROM profiles").fetchone()[0],self.due)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0],0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM versions").fetchone()[0],0)
            self.assertEqual(db.execute("SELECT profile FROM subscriptions").fetchone()[0],self.base)
            db.execute("UPDATE home_priority SET expires=1")
        self.assertEqual(self.get(),self.base)
        self.assertEqual(self.api_call("GET","/subscriptions")[0]["home_priority"],{"enabled":True,"serving":False})
        self.assertFalse(self.switch(False)["enabled"])
        self.assertNotIn("home_priority",self.api_call("GET","/subscriptions")[0])
        self.assertEqual(self.get(),self.base)

    def test_publication_diff_ignores_renames_and_never_reorders(self):
        self.seed()
        def analysis():
            return self.api_call("GET", "/routers/"+self.rid+"/analysis")
        before = analysis()
        self.assertEqual(before["sync"]["state"], "current")
        self.assertEqual(before["sync"]["last_match_at"], self.now-600)
        self.switch(True)
        self.assertEqual(analysis()["sync"]["state"], "base_only")
        revised = document(["A", "new-B", "D"], change=1)
        with self.store.transaction() as db:
            self.store.replace(db, self.sid, revised, "{}")
        after = analysis()
        self.assertEqual(after["sync"]["state"], "older_base")
        self.assertEqual(after["sync"]["changes"], dict(added=1, removed=1, changed=1))
        self.assertEqual(after["groups"], before["groups"])
        self.assertNotIn(".invalid", json.dumps(after))
        self.report(300, body=revised)
        self.report(0, body=revised)
        self.assertEqual(analysis()["sync"]["state"], "current")
        self.assertEqual(analysis()["sync"]["last_match_at"], self.now)

    def test_old_map_and_new_release_are_joined_only_by_connection(self):
        self.seed()
        revised = document(["new-C","A","new-B","D"],change=1)
        with self.store.transaction() as db:
            # Existing installations predate the identity fields.
            data = mapping(self.base)
            save_map(self.store,db,self.rid,digest(self.base),None,{k:data[k] for k in ("nodes","groups")})
            self.store.replace(db,self.sid,revised,"{}")
        preview = self.view()
        self.assertEqual([s["index"] for s in preview["top"]],[3,1])
        self.switch(True)
        self.assertEqual(self.groups()["自动切换"],["new-B","new-C","家庭测速"])
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,document(["A","C","D"],change=2),"{}")
            db.execute("DELETE FROM versions")
        schedule(self.store)
        self.assertEqual(self.view()["eligible"],1)
        self.assertEqual(self.groups()["自动切换"],["C","家庭测速"])

    def test_dedup_partial_runtime_network_and_stale(self):
        self.report(1500,runtime="e"*64)
        self.report(1200,incomplete=True)
        self.report(900)
        self.report(600,points=[dict(node=1,group=2,ms=1,at=self.now-901,selected=False)])
        self.report(300)
        self.assertEqual(self.view()["reason"],"insufficient")
        self.switch(True,code=409)
        self.report(0)
        self.switch(True)
        with patch("time.time",return_value=self.now+901):
            self.assertEqual(self.view()["reason"],"stale")
        self.now+=300
        with patch("time.time",return_value=self.now+1):
            self.report(0,network="0"*16)
            schedule(self.store)
            self.assertEqual(self.view()["reason"],"network_changed")
        self.assertEqual(self.get(), self.base)

    def test_admin_concurrency_revocation(self):
        self.seed()
        change = self.view()
        for credential,code in [(self.operator,403),(self.token,401)]:
            self.api_call("GET",self.route,token=credential,code=code)
            self.api_call("PUT",self.route,dict(enabled=True,revision=change["revision"],confirm=True),credential,code)
        self.report(300)
        self.switch(True,change,409)
        self.assertEqual(self.get(), self.base)
        self.switch(True)
        other = secrets.token_hex(16)
        self.enroll(other,secrets.token_urlsafe(32),self.get())
        self.assertEqual(self.api_call("GET","/routers/"+other+"/priority")["reason"],"another_router")
        self.api_call("DELETE","/routers/"+self.rid)
        self.assertEqual(self.get(),self.base)
        self.assertFalse(self.view()["enabled"])

    def test_older_download_can_report_while_new_edition_is_active(self):
        self.seed()
        self.switch(True)
        downloaded = self.get()
        self.report(300,(91,0,50))
        schedule(self.store)
        self.assertNotEqual(self.get(),downloaded)
        self.report(0,body=downloaded,runtime="c"*64)
        sync = self.api_call("GET", "/routers/"+self.rid+"/analysis")["sync"]
        self.assertEqual(sync["state"], "derived")
        self.assertEqual(sync["changes"], dict(added=0, removed=0, changed=0))
        schedule(self.store)
        self.assertEqual(self.view()["reason"],"insufficient")
        self.assertEqual(self.api_call("GET","/routers")[0]["state"],"healthy")
        self.assertTrue(self.api_call("POST","/subscriptions/"+self.sid+"/router-match",
                                      {"digest":digest(downloaded)})["edition"])
        for _ in range(2):
            self.now+=300
            with patch("time.time",return_value=self.now+1):
                self.report(0,body=downloaded,runtime="c"*64)
                schedule(self.store)
        with patch("time.time",return_value=self.now+1):
            self.assertTrue(self.view()["serving"])
            self.assertEqual(self.view()["eligible"],3)
            self.assertFalse(self.switch(False)["enabled"])
        self.assertEqual(self.get(),self.base)

    def test_unbound_and_rollback_clear_priority(self):
        self.seed()
        self.switch(True)
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,document("CAB"),"{}")
        schedule(self.store)
        version = self.api_call("GET",f"/subscriptions/{self.sid}/versions")[0]["version"]
        self.api_call("POST",f"/subscriptions/{self.sid}/rollback",dict(version=version))
        self.assertFalse(self.view()["enabled"])
        self.assertEqual(self.get(),self.base)
        self.switch(True)
        self.api_call("DELETE",f"/subscriptions/{self.sid}/binding")
        self.assertEqual(self.get(),self.base)
        with self.store.transaction(False) as db:
            for table in ("home_priority","home_editions"):
                self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0],0)

    def test_paused_partial_and_new_measurement_target(self):
        self.seed()
        self.switch(True)
        path = "/subscriptions/" + self.sid
        self.api_call("PATCH",path,dict(paused=True))
        self.assertEqual(self.public.get(self.download).status_code,404)
        self.assertFalse(self.view()["serving"])
        self.api_call("PATCH",path,dict(paused=False))
        self.assertEqual(self.get(),self.base)
        schedule(self.store)
        self.assertTrue(self.view()["serving"])
        self.report(300,incomplete=True)
        self.assertEqual(self.get(),self.base)
        self.assertEqual(self.view()["reason"],"partial")
        self.report(0)
        new = self.base.replace(".invalid/check",".invalid/other")
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,new,"{}")
        schedule(self.store)
        self.assertEqual(self.view()["reason"],"test_changed")
        self.assertEqual(self.get(),new)
        self.assertFalse(self.switch(False)["enabled"])

    def test_high_loss_duplicate_identity_and_legacy_map_without_evidence(self):
        for age in (1200,900,600,300):
            self.report(age, (0 if age == 900 else 15, 60, 40))
        self.assertEqual([s["index"] for s in self.view()["top"]],[3,2])
        doc = yaml.safe_load(self.base)
        doc["proxies"].append(dict(doc["proxies"][2],name="twin"))
        doc["proxy-groups"][1]["proxies"].append("twin")
        with self.store.transaction() as db:
            self.store.replace(db,self.sid,yaml.safe_dump(doc,allow_unicode=True),"{}")
        self.assertEqual([s["index"] for s in self.view()["top"]],[2])
        with self.store.transaction() as db:
            data = mapping(self.base)
            save_map(self.store,db,self.rid,digest(self.base),None,{k:data[k] for k in ("nodes","groups")})
            db.execute("DELETE FROM versions")
        self.assertEqual(self.view()["reason"],"unverified_map")
        self.switch(True,code=409)

    def test_wrong_group_or_test_url_is_not_used(self):
        self.seed()
        for base, reason in [(self.base.replace("lazy: false","lazy: true"),"unsupported_group"),
                             (self.base.replace("自动切换","custom"),"unsupported_group"),
                             (self.base.replace("expected-status: 204","expected-status: 200"),"test_changed")]:
            with self.store.transaction() as db:
                self.store.replace(db,self.sid,base,"{}")
            self.assertEqual(self.view()["reason"],reason)
            self.switch(True,code=409)
            self.assertEqual(self.get(),base)


if __name__ == "__main__":
    unittest.main()
