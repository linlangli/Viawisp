"""Local-only migration checks against the actual V1 download server."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.request import urlopen

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
from subscriptions import make_server
from control import Store, create_app
from worker import run_once, schedule


class Migration(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        admin, operator = (secrets.token_urlsafe(32) for _ in range(2))
        self.old = make_server(0, self.path, admin)
        self.addCleanup(self.old.server_close)
        Thread(target=self.old.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(self.old.shutdown)
        self.origin = f"http://127.0.0.1:{self.old.server_port}"
        self.original = 'proxies: [A,B,C,D]\n'
        entry = self.old.store.create("existing", self.original)
        self.id = entry["id"]
        self.url = self.origin + "/subscriptions/" + entry["token"] + ".yaml"
        self.old.store.change(self.id, {"action": "subscribe", "publisher": "a"*64})
        self.assertEqual(self.download(), self.original)
        self.key = Fernet.generate_key()
        self.store = Store(self.path, self.key)
        self.client = TestClient(create_app(self.store, admin, operator),
                                 headers={"Authorization": "Bearer " + admin})
        self.operator = {"Authorization": "Bearer " + operator}
        self.link = "/subscriptions/" + self.id
        self.source = dict(id="nice", name="nice", url="https://example.org/private-key")
        self.spec = dict(id="personal", name="个人", sources=["nice"], exclude_keywords=["剩余流量"])
        self.call("PUT", "/sources/nice", self.source)
        self.call("PUT", "/profiles/personal", self.spec)
        self.assertEqual(self.download(), self.original)
        self.call("PUT", self.link + "/binding", {"profile": "personal"})
        self.assertEqual(self.download(), self.original)

    def call(self, method, path, data=None, status=200, headers=None):
        r = self.client.request(method, "/api/v2" + path, json=data, headers=headers)
        self.assertEqual(r.status_code, status, r.text)
        return r.json()

    def download(self):
        with urlopen(self.url, timeout=3) as response:
            return response.read().decode()

    def run_job(self, job, count=4, state="done"):
        def build(spec, sources):
            self.assertEqual(sources[0]["url"], self.source["url"])
            return "proxies: [E,F,G,H]\n", {"passed": count}
        self.assertTrue(run_once(self.store, build))
        result = self.call("GET", "/jobs/" + job["job"])
        self.assertEqual(result["state"], state, result)
        return result["result"]

    def task_plan(self, action, target, values=None):
        change = dict(action=action, id=target, values=values or {})
        plan = self.call("POST", "/tasks/plan", change)
        self.assertNotIn("private-key", json.dumps(plan))
        return plan["preview"], dict(change=change, ticket=plan["ticket"], confirm=True)

    def test_management_revision_and_receipt(self):
        preview, approval = self.task_plan("subscription.edit", self.id, {"name": "renamed"})
        self.assertEqual(preview["before"]["name"], "existing")
        self.assertEqual(self.call("GET", self.link)["name"], "existing")
        self.call("POST", "/tasks/execute", approval, 403, self.operator)
        self.call("POST", "/tasks/execute", dict(approval, confirm=False), 409)
        altered = dict(approval, change=dict(approval["change"], values={"paused": True}))
        self.call("POST", "/tasks/execute", altered, 409)
        self.call("PATCH", self.link, {"name": "concurrent"})
        self.call("POST", "/tasks/execute", approval, 409)
        _, approval = self.task_plan("subscription.edit", self.id, {"name": "renamed"})
        result = self.call("POST", "/tasks/execute", approval)
        self.call("POST", "/tasks/execute", approval, 409)
        self.assertEqual(self.call("GET", self.link)["name"], "renamed")
        self.assertEqual(result, self.call("GET", "/tasks/receipts/" + result["receipt"]))
        _, undo = self.task_plan("undo", result["receipt"])
        self.call("POST", "/tasks/execute", undo)
        self.assertEqual(self.call("GET", self.link)["name"], "concurrent")
        self.assertEqual(self.download(), self.original)

    def test_management_shared_profile_and_undo(self):
        other = self.store.create("other", self.original)["id"]
        self.call("PUT", "/subscriptions/"+other+"/binding", {"profile":"personal"})
        old = self.call("GET", "/profiles/personal")
        preview, approval = self.task_plan("profile.patch", self.id, {"ranking":{"countries":["US"]}})
        self.assertEqual(preview["shared_with"], [other])
        self.assertEqual(len(self.call("GET", "/profiles")), 1)
        result = self.call("POST", "/tasks/execute", approval)
        self.assertEqual(result["state"], "queued")
        self.assertEqual(self.call("GET", "/profiles/personal"), old)
        self.assertEqual(self.call("GET", "/profiles/"+preview["clone"])["ranking"]["weights"], old["ranking"]["weights"])
        self.run_job(result)
        self.assertEqual(self.call("GET", "/tasks/receipts/"+result["receipt"])["state"], "done")
        _, undo = self.task_plan("undo", result["receipt"])
        self.run_job(self.call("POST", "/tasks/execute", undo))
        self.assertEqual(self.call("GET", "/profiles"), [old])
        self.assertEqual({s["pid"] for s in self.call("GET", "/subscriptions")}, {"personal"})

    def test_management_failed_refresh_recovery_and_versions(self):
        old = self.call("GET", "/profiles/personal")
        _, approval = self.task_plan("monitor.patch", self.id, {"ai_monitor": True})
        result = self.call("POST", "/tasks/execute", approval)
        self.run_job(result, 0, "failed")
        receipt = self.call("GET", "/tasks/receipts/"+result["receipt"])
        self.assertEqual(receipt["state"], "failed")
        self.assertEqual(self.download(),self.original)
        _, undo = self.task_plan("undo", receipt["receipt"])
        self.run_job(self.call("POST", "/tasks/execute", undo))
        self.assertEqual(self.call("GET", "/profiles/personal"),old)
        version = self.call("GET", self.link+"/versions")[0]["version"]
        _, rollback = self.task_plan("subscription.rollback", self.id, dict(version=version))
        self.call("POST", "/tasks/execute", rollback)
        self.assertEqual(self.download(),self.original)

    def test_atomic_source_workflow(self):
        second = self.store.create("other", self.original)["id"]
        self.call("PUT", "/subscriptions/"+second+"/binding", {"profile":"personal"})
        old = self.call("GET", "/profiles/personal")
        def staged(url):
            return dict(source_id="extra", name="Extra", handle=self.call("POST", "/tasks/import", dict(url=url))["handle"])
        def rejected(action, fields, reason):
            result = self.call("POST", "/tasks/plan", dict(action=action, id=self.id, values=fields), 409)
            self.assertEqual(result["detail"], reason)
        rejected("source.detach", {"source_id":"nice"}, "last_source")
        rejected("source.add", {"source_id":"nice"}, "already_attached")
        rejected("source.add", staged(self.source["url"]), "duplicate_source")
        fields = staged("https://example.org/private-key-2")
        preview, approval = self.task_plan("source.add", self.id, fields)
        self.assertNotIn(fields["handle"], json.dumps(preview))
        self.assertEqual(preview["after"]["sources"], ["nice", "extra"])
        self.assertEqual(preview["shared_with"], [second])
        self.assertEqual(len(self.call("GET","/sources")), 1)
        receipt = self.call("POST","/tasks/execute",approval)
        self.call("POST","/tasks/execute",approval,409)
        self.run_job(receipt)
        self.assertEqual(self.call("GET","/profiles/personal"),old)
        self.assertEqual(self.call("GET","/profiles/"+preview["clone"])["sources"], ["nice","extra"])
        self.call("GET","/tasks/receipts",status=403,headers=self.operator)
        recent = self.call("GET","/tasks/receipts")
        self.assertEqual(recent[0]["receipt"], receipt["receipt"])
        self.assertNotIn("private-key", json.dumps(recent))
        self.assertNotIn("undo", json.dumps(recent))
        _, undo = self.task_plan("undo",receipt["receipt"])
        self.run_job(self.call("POST","/tasks/execute",undo))
        self.assertEqual(self.call("GET","/profiles"),[old])
        self.assertEqual(len(self.call("GET","/sources")),1)
        rejected("source.add", fields, "private_input_expired")

    def test_detach_keeps_library_and_rolls_back_on_conflict(self):
        extra = dict(id="extra",name="Extra",url="https://example.org/extra")
        self.call("PUT","/sources/extra",extra)
        _, approval = self.task_plan("source.add", self.id, dict(source_id="extra"))
        self.run_job(self.call("POST","/tasks/execute",approval))
        _, detach = self.task_plan("source.detach",self.id,dict(source_id="extra"))
        self.call("PUT","/sources/extra",dict(extra,name="renamed"))
        self.call("POST","/tasks/execute",detach,409)
        self.assertEqual(self.call("GET","/profiles/personal")["sources"],["nice","extra"])
        _, detach = self.task_plan("source.detach",self.id,dict(source_id="extra"))
        self.run_job(self.call("POST","/tasks/execute",detach))
        self.assertEqual(self.call("GET","/profiles/personal")["sources"],["nice"])
        self.assertEqual(len(self.call("GET","/sources")),2)

    def test_template_validation_before_writes(self):
        original = self.call("GET","/profiles/personal")
        def reject(groups, reason):
            error = self.call("POST","/policies/compile",dict(action="policy.apply",id=self.id,values=dict(groups=groups)),409)
            self.assertEqual(error["detail"],reason)
        group = dict(name="自动切换",preset="performance")
        reject([dict(group,include=["Proxies"])],"group_cycle")
        reject([dict(group,include=["unknown"])],"unknown_group_reference")
        reject([dict(group,domains=["https://example.test/private"])],"invalid_group_item")
        reject([dict(group,preset="missing")],"unknown_preset")
        reject([dict(group,name="新组")],"unknown_group")
        reject([dict(group,allowed_regions=["JP"])],"regions_require_ai")
        reject([group,group],"duplicate_group")
        reject([dict(group,name="Final")],"custom_group_conflict")
        from unittest.mock import patch
        from worker import extension_catalog
        catalog=dict(extension_catalog(),capabilities=[])
        with patch("worker.extension_catalog", return_value=catalog):
            reject([group],"missing_capability")
        from presets import graph
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as empty:
            graph([dict(name="empty",source="none",include=[])])
        self.assertEqual(empty.exception.detail,"empty_group")
        self.assertEqual(self.call("GET","/profiles/personal"),original)
        self.assertEqual(self.call("GET","/tasks/receipts"),[])

    @unittest.skipUnless(os.getenv("MIHOMO_CORE"), "requires MIHOMO_CORE")
    def test_template_compile_apply_and_undo(self):
        other = self.store.create("other",self.original)["id"]
        self.call("PUT","/subscriptions/"+other+"/binding", {"profile":"personal"})
        old=self.call("GET","/profiles/personal")
        groups=[dict(name="自动切换",preset="performance"),
                dict(name="Ai",preset="privacy",allowed_regions=["JP","SG"]),
                dict(name="浏览器",preset="basic",create=True,domains=["example.org"])]
        change=dict(action="policy.apply",id=self.id,values=dict(groups=groups))
        self.call("POST","/policies/compile",change,403,self.operator)
        dry=self.call("POST","/policies/compile",change)
        self.assertEqual(set(dry),{"preview"})
        report=dry["preview"]["compilation"]
        self.assertEqual(report["validation"],"offline_mihomo_groups")
        self.assertFalse(report["live_nodes_checked"])
        self.assertIn("shared_ai_regions",report["warnings"])
        self.assertEqual(self.call("GET","/profiles"),[old])
        self.assertEqual(self.call("GET","/tasks/receipts"),[])
        self.assertEqual(self.download(),self.original)
        preview,approval=self.task_plan("policy.apply",self.id,change["values"])
        self.assertEqual(preview,dry["preview"])
        result=self.call("POST","/tasks/execute",approval)
        self.assertEqual(result["state"],"queued")
        self.assertEqual(self.call("GET","/profiles/personal"),old)
        saved=self.call("GET","/profiles/"+preview["clone"])
        self.assertEqual(saved["ranking"]["countries"],["JP","SG"])
        self.assertEqual(saved["ranking"]["weights"],old["ranking"]["weights"])
        self.assertEqual(saved["interval_hours"],old["interval_hours"])
        self.assertEqual(saved["groups"][1]["source"],"auto")
        self.assertEqual(saved["groups"][1]["type"],"fallback")
        self.assertEqual(saved["groups"][0],old["groups"][0])
        self.assertEqual(saved["groups"][-1]["domains"],["example.org"])
        self.run_job(result)
        _,undo=self.task_plan("undo",result["receipt"])
        self.run_job(self.call("POST","/tasks/execute",undo))
        self.assertEqual(self.call("GET","/profiles"),[old])
        change["values"]["groups"]=[dict(name="自动切换",preset="basic")]
        unchanged=self.call("POST","/policies/compile",change)["preview"]
        self.assertFalse(unchanged["refresh"])
        self.assertFalse(unchanged["clone"])
        self.assertEqual(unchanged["changed"],[])

    def test_private_import(self):
        data = {"url": self.source["url"]}
        self.call("POST", "/tasks/import", data, 403, self.operator)
        response = self.call("POST", "/tasks/import", data)
        self.assertNotIn("private-key", json.dumps(response))
        values = dict(name="new",handle=response["handle"])
        _, approval = self.task_plan("source.import", "new", values)
        receipt = self.call("POST","/tasks/execute",approval)
        self.assertNotIn("private-key",json.dumps(receipt))
        self.call("POST","/tasks/plan",approval["change"],409)
        self.assertEqual(len(self.call("GET","/sources")),2)
        _, undo = self.task_plan("undo",receipt["receipt"])
        self.call("POST","/tasks/execute",undo)
        self.assertEqual(len(self.call("GET","/sources")),1)
        from unittest.mock import patch
        with patch("changes.time.time",return_value=response["expires"]+1):
            self.call("POST","/tasks/execute",approval,409)

    def test_link_survives_publish_failure_rollback_and_restart(self):
        self.assertEqual(self.old.store.refresh("a"*64, "bad"), 0)
        j = self.call("POST", self.link + "/refresh", headers=self.operator)
        self.assertEqual(j, self.call("POST", self.link + "/refresh"))
        self.run_job(j)
        latest = self.download()
        self.assertEqual(latest, "proxies: [E,F,G,H]\n")
        for count in (0, 1):
            self.run_job(self.call("POST", self.link + "/refresh"), count, "failed")
            self.assertEqual(self.download(), latest)
        versions = self.call("GET", self.link + "/versions")
        self.assertEqual(len(versions), 1)
        queued = self.call("POST", self.link + "/refresh")
        self.call("POST", self.link + "/rollback", {"version": versions[0]["version"]})
        self.assertEqual(self.call("GET", "/jobs/" + queued["job"])["state"], "cancelled")
        Store(self.path, self.key)
        self.assertEqual(self.download(), self.original)
        self.assertEqual(self.call("GET", self.link)["token"], self.old.store.get(self.id)["token"])

    def test_compose_download_and_management(self):
        from web import application
        from unittest.mock import patch
        with patch.dict(os.environ, PILOT_SUBSCRIPTION_ADMIN_KEY=self.old.authorization.decode().split()[1]):
            app = TestClient(application(self.store))
        path = self.url[len(self.origin):]
        self.assertEqual(app.get(path).text, self.original)
        self.assertEqual(app.head(path).headers["cache-control"], "no-store")
        self.assertEqual(app.get("/api/v2/health").status_code, 401)
        self.call("DELETE", "/profiles/personal", status=409)
        self.call("DELETE", self.link, status=403, headers=self.operator)
        self.call("PATCH", self.link, {"paused": True}, 403, self.operator)
        job = self.call("POST", self.link + "/refresh")
        self.call("PATCH", self.link, {"paused": True, "name": "renamed"})
        self.assertEqual(app.get(path).status_code, 404)
        self.assertEqual(self.call("GET", "/jobs/" + job["job"])["state"], "cancelled")
        self.call("PATCH", self.link, {"paused": False})
        self.assertEqual(self.download(), self.original)
        self.assertEqual(app.get(path).text, self.original)
        self.assertEqual(self.call("DELETE", self.link)["removed"], 1)
        self.assertEqual(app.get(path).status_code, 404)
        self.assertEqual(self.call("DELETE", "/profiles/personal")["removed"], 1)

    def test_migration_rejects_wrong_key_and_nonempty_target(self):
        from maintenance import seed, snapshot
        from io import BytesIO
        from cryptography.fernet import InvalidToken
        data = BytesIO()
        snapshot(self.path, self.key, data)
        target = self.path / "new"
        target.mkdir()
        with self.assertRaises(InvalidToken):
            seed(target, Fernet.generate_key(), BytesIO(data.getvalue()))
        self.assertFalse(list(target.iterdir()))
        seed(target, self.key, BytesIO(data.getvalue()))
        with self.assertRaises(FileExistsError):
            seed(target, self.key, BytesIO(data.getvalue()))
        self.assertEqual(Store(target, self.key).get(self.id)["token"], self.old.store.get(self.id)["token"])

    def test_snapshot_preserves_links(self):
        from maintenance import snapshot
        from io import BytesIO
        data = BytesIO()
        snapshot(self.path, self.key, data)
        self.run_job(self.call("POST", self.link + "/refresh"))
        data.seek(0)
        snapshot(self.path, self.key, data, True)
        self.assertEqual(self.download(), self.original)
        self.old.store.create("new", self.original)
        data.seek(0)
        with self.assertRaisesRegex(ValueError, "links_changed"):
            snapshot(self.path, self.key, data, True)
        self.assertEqual(len(self.call("GET", "/subscriptions")), 2)

    def test_strategy_validation_and_discovery(self):
        self.call("GET", "/extensions", status=403, headers=self.operator)
        self.call("GET", "/capabilities", status=403, headers=self.operator)
        catalog = {entry["id"]: entry for entry in self.call("GET", "/capabilities")}
        self.assertNotIn("youtube", catalog)
        self.assertNotIn("udp_echo", catalog)
        self.assertNotIn("playback", catalog)
        self.assertEqual(catalog["network"]["types"]["network.available"], "boolean")
        group = dict(name="media", type="select", source="all", strategy="fast")
        spec = dict(self.spec, groups=[group])
        path = "/profiles/validate"
        self.call("POST", path, spec, 422)
        for invalid in [dict(filters=[dict(metric="download.mbps", gt=1)]),
                        dict(filters=[dict(metric="udp_echo.p95_ms", lt=100)]),
                        dict(filters=[dict(metric="ip.purity", eq="unsafe")]),
                        dict(filters=[dict(metric="network.available", gte=1)]),
                        dict(filters=[dict(metric="ip.country", eq="JP", lt=1)]),
                        dict(score=[dict(metric="ip.purity", prefer="higher", weight=50, min=0, max=100)]),
                        dict(select=dict(limit=0)), dict(select=dict(distinct_by="unknown")),
                        dict(script="bad")]:
            self.call("POST", path, dict(spec, strategies={"fast": invalid}), 422)
        self.assertNotIn("strategies", self.call("GET", "/profiles/personal"))

    def test_validation_and_permissions(self):
        self.call("GET", "/sources", status=401, headers={"Authorization": ""})
        self.call("GET", "/profiles", status=403, headers=self.operator)
        self.call("POST", self.link + "/rollback", {"version": 1}, 403, self.operator)
        self.call("DELETE", "/sources/nice", status=409)
        self.assertNotIn("private-key", str(self.call("GET", "/sources")))
        self.assertNotIn(b"private-key", self.store.path.read_bytes())
        cycle = dict(name="test", source="all", type="select", include=["test"])
        self.call("POST", "/profiles/validate", dict(self.spec, groups=[cycle]), 422)
        self.call("POST", "/profiles/validate", dict(self.spec, unknown=True), 422)
        self.call("GET", "/subscriptions/no-such-id", status=404)
        self.assertEqual(self.download(), self.original)

    def test_shared_identity_ignores_display_name_and_nested_key_order(self):
        from measurements import node_id
        proxy = {"type": "example", "name": "旧名", "options": {"b": [1.5, "线路"], "a": True},
                 "dialer-proxy": "中转", "port": 443, "password": "fixture"}
        published = dict(proxy, name="新名", options={"a": True, "b": [1.5, "线路"]})
        published["dialer-proxy"] += "【纯净度 89.2/100】"
        result = subprocess.check_output(["ruby", "-r./lib/core/node_identity", "-e",
            "puts JSON.parse(STDIN.read).map { |row| NodeIdentity.id(row) }"],
            input=json.dumps([proxy, published]), text=True, cwd=ROOT)
        self.assertEqual(result.splitlines(), [node_id(published)] * 2)
        self.assertNotEqual(node_id(proxy), node_id(dict(proxy, port=444)))
        self.assertNotEqual(node_id(proxy), node_id(dict(proxy, password="changed")))

    def test_device_rankings_are_private_scoped_and_never_publish(self):
        import hashlib
        path = self.link + "/devices"
        before = self.download()
        body = "proxies:\n" + "".join(f"  - name: test-{i}\n" for i in range(4))
        with self.store.transaction() as db:
            self.store.replace(db, self.id, body, "{}")
        report = dict(digest=hashlib.sha256(body.encode()).hexdigest(), nodes=[
            dict(index=i, samples_ms=values) for i, values in enumerate(
                [[50, 60, 55], [5, None, 6], [None]*3, [11, 10, 12]])])
        target = path + "/laptop/home"
        self.call("PUT", target, report, 403, self.operator)
        self.call("PUT", target, report)
        self.call("GET", target, status=403, headers=self.operator)
        report["nodes"][0]["samples_ms"] = [1, 2, 3]
        self.call("PUT", path + "/phone/home", report)
        self.call("PUT", path + "/laptop/office", report)
        self.assertEqual(len(self.call("GET", path)), 3)
        self.assertEqual(self.call("GET", path + "/laptop/office")["nodes"][0]["name"], "test-0")
        self.assertEqual([n["name"] for n in self.call("GET", target)["nodes"]],
                         ["test-3", "test-0", "test-1", "test-2"])
        self.assertEqual(self.download(), body)
        self.assertEqual(self.call("GET", "/health")["pending"], 0)
        self.call("PUT", target, dict(report, nodes=report["nodes"][:1]), 422)
        with self.store.transaction() as db:
            self.assertNotIn(b"test-0", db.execute("SELECT payload FROM device_reports").fetchone()[0])
            self.store.replace(db, self.id, before, "{}")
        self.call("PUT", target, report, 409)
        self.assertFalse(self.call("GET", target)["current"])

    def test_device_metric_freshness_merge_and_scope(self):
        from unittest.mock import patch
        import hashlib
        import time
        now = int(time.time())
        body = "proxies: [{name: A, type: direct}, {name: B, type: reject}]"
        with self.store.transaction() as db:
            self.store.replace(db, self.id, body, "{}")
        digest = hashlib.sha256(body.encode()).hexdigest()
        base = self.link + "/devices/laptop/home"
        path = base + "/metrics"
        self.assertEqual(self.call("GET", path)["status"], "missing")
        report = dict(digest=digest, measured_at=now, interval_minutes=30, nodes=[
            dict(index=0, samples_ms=[0, 10, 12]), dict(index=1, samples_ms=[None] * 3)])
        self.call("PUT", base, report)
        sample = dict(digest=digest, index=0, measured_at=now,
                      download=dict(mbps=52.3, first_byte_ms=150, total_ms=500, bytes=2097152, complete=True),
                      youtube=dict(error="failed"))
        self.call("PUT", path, sample, 403, self.operator)
        self.call("GET", path, status=403, headers=self.operator)
        for changes in [dict(origin="server"), dict(index=3), dict(measured_at=now+120),
                        dict(download=dict(sample["download"], secret="oops")), dict(youtube=dict(video="x"))]:
            self.call("PUT", path, dict(sample, **changes), 422)
        self.call("PUT", path, sample)
        self.call("PUT", path, dict(sample, measured_at=now-100), 409)
        self.call("PUT", base, report)
        result = self.call("GET", path)
        self.assertEqual(result["origin"], "device")
        first, second = [r["metrics"] for r in result["nodes"]]
        self.assertEqual(first["network"]["values"]["jitter_ms"], 6)
        self.assertEqual(first["download"]["values"]["mbps"], 52.3)
        self.assertEqual(first["youtube"]["status"], "failed")
        self.assertFalse(second["network"]["values"]["available"])
        self.assertEqual(second["download"]["status"], "missing")
        self.assertEqual(self.call("GET", path.replace("/home/", "/other/"))["status"], "missing")
        video = dict(resolution="1920x1080", startup_ms=240, sample_ms=15000, played_ms=14900,
                     stalls=1, buffering_ms=100, buffering_percent=0.67, min_buffer_ms=0,
                     frames=380, dropped_frames=0, dropped_percent=0)
        self.call("PUT", path, dict(digest=digest, measured_at=now, index=1, youtube=video))
        self.assertEqual(self.call("GET", path)["nodes"][1]["metrics"]["youtube"]["values"], video)
        with patch("device_metrics.time.time", return_value=now+1800):
            self.assertEqual(self.call("GET", base)["status"], "expired")
            result = self.call("GET", path)
            self.assertEqual(result["fallback"], "client_probe")
            first = result["nodes"][0]["metrics"]
            self.assertNotIn("values", first["network"])
            self.assertEqual(first["download"]["status"], "fresh")
        with patch("device_metrics.time.time", return_value=now+4000):
            result = self.call("GET", path)
            self.assertEqual(result["status"], "offline_suspected")
            self.assertEqual(result["nodes"], [])
        self.assertEqual(self.download(), body)
        with self.store.transaction() as db:
            self.store.replace(db, self.id, body+"\n", "{}")
        self.assertEqual(self.call("GET", path)["status"], "version_changed")
        self.call("PUT", path, sample, 409)

    def test_basic_defaults_preserve_old_and_custom_profiles(self):
        path = "/profiles/personal"
        spec = self.call("GET", path)
        preset = self.call("POST", "/profiles/validate", dict(self.spec, groups="basic"))
        self.assertEqual(spec, preset)
        self.assertEqual([g["name"] for g in spec["groups"]], ["Proxies", "自动切换", "Ai", "Final"])
        add = [dict(name="YouTube", type="select", source="all", roles=["youtube"], include=["自动切换"]),
               dict(name="PS5", type="select", source="all", domains=["playstation.net"], include=["自动切换"])]
        extended = self.call("POST", "/profiles/validate", dict(spec, groups=spec["groups"] + add))
        self.assertEqual(extended["groups"][-2]["roles"], ["youtube"])
        self.assertEqual(extended["groups"][-1]["domains"], ["playstation.net"])
        add[-1]["roles"] = ["youtube"]
        self.call("POST", "/profiles/validate", dict(spec, groups=spec["groups"] + add), 422)
        self.assertEqual(self.call("PUT", path, dict(self.spec, ai_monitor=True))["groups"], spec["groups"])
        self.call("POST", "/profiles/validate", dict(self.spec, auto_monitor="自动切换"), 422)
        custom = [dict(name="custom", type="select", source="all")]
        saved = self.call("PUT", path, dict(self.spec, groups=custom))
        self.assertEqual(self.call("PUT", path, self.spec)["groups"], saved["groups"])
        # Pre-upgrade profiles without explicit groups retain legacy defaults.
        del spec["groups"]
        with self.store.transaction() as db:
            db.execute("UPDATE profiles SET spec=? WHERE id='personal'", (json.dumps(spec),))
        self.assertNotIn("groups", self.call("PUT", path, self.spec))
        self.assertEqual(self.call("PUT", path, dict(self.spec, groups="basic")), preset)
        self.assertEqual(self.download(), self.original)

    def test_auto_monitor_independent_from_ai_and_preserves_publication(self):
        from worker import monitor_once
        from unittest.mock import patch
        self.call("POST", "/profiles/validate", dict(self.spec, auto_monitor="Ai"), 422)
        groups = self.call("GET", "/profiles/personal")["groups"]
        groups[1] = dict(name="自动切换", type="fallback", source="auto")
        self.call("PUT", "/profiles/personal", dict(self.spec, groups=groups, auto_monitor="自动切换", ai_monitor=True))
        for i in range(3):
            with patch("worker.time.time", return_value=2000000000+i*120):
                monitor_once(self.store, lambda *_: True)
                monitor_once(self.store, lambda *_: False, "auto")
        status = self.call("GET", "/subscriptions")[0]
        self.assertEqual(status["ai_monitor"]["status"], "ok")
        job = status["auto_monitor"]["job"]
        self.assertTrue(job)
        run_once(self.store, lambda *_: ("proxies: [A,B,C]\nproxy-groups: []", {"passed": 3}))
        self.assertEqual(self.call("GET", "/jobs/" + job)["result"]["error"], "no_auto_replacement")
        self.assertEqual(self.download(), self.original)

    def test_monitor_threshold_cooldown_and_publication_guard(self):
        from unittest.mock import patch
        from worker import monitor_once
        import time
        now = int(time.time())
        def tick(ok, seconds=120):
            nonlocal now
            now += seconds
            with patch("worker.time.time", return_value=now):
                monitor_once(self.store, lambda *_: ok)
            return self.call("GET", "/subscriptions")[0]["ai_monitor"]
        self.assertIsNone(tick(False))
        with self.store.transaction() as db:
            db.execute("UPDATE profiles SET due=12345")
        self.call("PUT", "/profiles/personal", dict(self.spec, ai_monitor=True))
        with self.store.transaction(False) as db:
            self.assertEqual(db.execute("SELECT due FROM profiles").fetchone()[0], 12345)
        self.assertEqual(tick(False)["failures"], 1)
        self.assertEqual(tick(False, 10)["failures"], 1)
        self.assertEqual(tick(True)["failures"], 0)
        for count in [1, 2]:
            self.assertEqual(tick(False)["failures"], count)
        job = tick(False)["job"]
        self.assertTrue(job)
        self.assertEqual(self.call("POST", self.link + "/refresh")["job"], job)
        run_once(self.store, lambda *_: ("proxies: [A,B,C]", {"passed": 3, "ai": 0}))
        self.assertEqual(self.call("GET", "/jobs/" + job)["result"]["error"], "no_ai_replacement")
        self.assertEqual(self.download(), self.original)
        for _ in range(3):
            self.assertEqual(tick(False)["job"], job)
        self.assertEqual(self.call("GET", "/health")["pending"], 0)
        retry = tick(False, 1800)["job"]
        self.assertNotEqual(retry, job)
        run_once(self.store, lambda *_: ("proxies: [A,B,C]", {"passed": 3, "ai": 1}))
        self.assertEqual(self.call("GET", "/jobs/" + retry)["state"], "done")
        self.assertEqual(self.download(), "proxies: [A,B,C]")
        self.call("PATCH", self.link, {"paused": True})
        self.assertEqual(tick(False)["checked"], 0)

    def test_monitor_ignores_probe_errors_and_stale_results(self):
        from worker import monitor_once
        self.call("PUT", "/profiles/personal", dict(self.spec, ai_monitor=True))
        monitor_once(self.store)
        check = self.call("GET", "/subscriptions")[0]["ai_monitor"]
        self.assertEqual((check["status"], check["failures"]), ("error", 0))
        with self.store.transaction() as db:
            db.execute("UPDATE ai_checks SET checked=0,failures=2")
        def disable(*args):
            self.call("PUT", "/profiles/personal", dict(self.spec, ai_monitor=False))
            return False
        monitor_once(self.store, disable)
        self.assertIsNone(self.call("GET", "/subscriptions")[0]["ai_monitor"])
        self.assertEqual(self.call("GET", "/health")["pending"], 0)

    def test_preview_create_and_schedule(self):
        self.run_job(self.call("POST", "/profiles/personal/preview"))
        self.assertEqual(self.download(), self.original)
        data = dict(profile="personal", name="second")
        headers = {"Idempotency-Key": "create1"}
        j = self.call("POST", "/subscriptions", data, headers=headers)
        second = self.run_job(j)["subscription"]
        self.assertEqual(j, self.call("POST", "/subscriptions", data, headers=headers))
        self.assertNotEqual(second, self.id)
        self.old.store.change(second, {"action": "pause"})
        with self.store.transaction() as db:
            db.execute("UPDATE profiles SET due=0")
        schedule(self.store)
        self.assertTrue(run_once(self.store, lambda *_: ("proxies: [A,B]", {"passed": 2})))
        self.assertFalse(run_once(self.store))
        self.assertEqual(self.download(), "proxies: [A,B]")

    def test_staging_and_detach(self):
        spec = dict(self.spec, id="new", interval_hours=0)
        staged = dict(profile=spec, sources=[self.source])
        self.call("POST", "/import", staged)
        self.call("POST", "/import", staged, 409)
        self.assertEqual(self.call("GET", "/profiles/new")["interval_hours"], 0)
        self.call("DELETE", self.link + "/binding")
        self.assertEqual(self.old.store.list_entries()[0]["publisher"], "a"*64)
        self.assertEqual(self.download(), self.original)

    def test_offline_sources_preserve_previous_version(self):
        job = self.call("POST", self.link + "/refresh")
        run_once(self.store, lambda *_: ("proxies: [X,Y]", {"passed": 2, "sources": [{"state": "cache"}]}))
        result = self.call("GET", "/jobs/" + job["job"])
        self.assertEqual(result["result"]["error"], "all_sources_offline")
        self.assertEqual(self.download(), self.original)

    def test_config_change_while_running(self):
        job = self.call("POST", self.link + "/refresh")
        def change(*_):
            self.call("PUT", "/profiles/personal", dict(self.spec, interval_hours=4))
            return "proxies: [A,B,C]", {"passed": 3}
        run_once(self.store, change)
        self.assertEqual(self.call("GET", "/jobs/" + job["job"])["state"], "failed")
        self.assertEqual(self.download(), self.original)

    def test_version_retention(self):
        for _ in range(22):
            self.run_job(self.call("POST", self.link + "/refresh"))
        self.assertEqual(len(self.call("GET", self.link + "/versions")), 20)

    def test_measurement_history_and_retention(self):
        from measurements import availability, record
        from unittest.mock import patch
        path = "/profiles/personal/metrics"
        self.assertEqual(self.call("GET", path)["runs"], 0)
        with patch("measurements.MAX_RUNS", 3), self.store.transaction() as db:
            for i, ok in enumerate([True, True, False, False]):
                source = {"name": "nice", "state": "online" if i < 3 else "cache"}
                node = {"key": "stable", "source": "nice", "name": f"node-{i}", "reachable": ok,
                        "network": {"median_ms": 20 if ok else None}, "reputation": None}
                if i >= 2:
                    node["node_id"] = "new-stable"
                if i == 3:
                    node["key"] = "reordered"
                record(self.store, db, {"pid": "personal", "kind": "refresh"},
                       {"nodes": [node], "sources": [source]})
            self.assertNotIn(b"node-", db.execute("SELECT sample FROM measurements").fetchone()[0])
            self.assertEqual(availability(self.store, db, 'personal'), {'stable': [1, 2], 'reordered': [0, 1]})
            self.assertEqual(availability(self.store, db, 'other'), {})
        metrics = self.call("GET", path)
        self.assertEqual(metrics["runs"], 3)
        self.assertEqual(metrics["nodes"][0]["name"], "node-3")
        self.assertEqual(metrics["nodes"][0]["history"]["consecutive_failures"], 2)
        self.assertEqual(metrics["nodes"][0]["history"]["online_percent"], 33.33)
        self.assertEqual(metrics["sources"][0]["fetch_history"]["online_percent"], 66.67)
        self.assertEqual(metrics["sources"][0]["node_online_percent"], 33.33)

    @unittest.skipUnless(os.getenv("MIHOMO_CORE"), "requires MIHOMO_CORE")
    def test_real_worker(self):
        import time
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from unittest.mock import patch
        import yaml

        class Probe(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(204 if self.path == "/204" else 200)
                if self.path == "/source":
                    self.send_header("Subscription-Userinfo", "upload=10; download=90; total=100; expire=1700000000")
                self.end_headers()
                if self.path == "/source":
                    self.wfile.write(json.dumps({"proxies": [
                        {"name": "剩余流量", "type": "direct"}, {"name": "JP Tokyo 0.5x", "type": "direct"}
                    ]}).encode())
                elif self.path == "/ip":
                    self.wfile.write(b'{"ip":"203.0.113.1","fraudScore":6,"countryCode":"JP"}')
                else:
                    self.wfile.write(b"ok")

        http = ThreadingHTTPServer(("127.0.0.1", 0), Probe)
        self.addCleanup(http.server_close)
        Thread(target=http.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(http.shutdown)
        url = f"http://127.0.0.1:{http.server_port}"
        fixture = self.path / "probe.rb"
        fixture.write_text(f"""
TracePoint.new(:call) do |event|
  next unless [:run_pipeline, :with_probe_kernel].include?(event.method_id)
  event.disable
  {{TEST_URL: '204', IPPURE_URL: 'ip', AI_TEST_URL: 'ai', EXIT_IP_URL: 'trace'}}.each do |name, path|
    Object.send(:remove_const, name)
    Object.const_set(name, '{url}/' + path)
  end
end.enable
""")
        providers = yaml.safe_load((ROOT / "templates/base.yaml").read_text())["rule-providers"]
        groups = [dict(name="Proxies", type="select", source="all", roles=["proxy"]),
                  dict(name="自动切换", type="fallback", source="auto"),
                  dict(name="Ai", type="fallback", source="ai", roles=["ai"])]
        spec = dict(self.spec, groups=groups, min_retained_percent=0, rule_providers={
            k: {"type": "inline", "behavior": "domain", "payload": ["example.org"]} for k in providers
        })
        self.call("PUT", "/profiles/personal", spec)
        cached = {"203.0.113.1": {"checked_at": int(time.time()), "result": {"detections": {"risk": 0}}}}
        with self.store.transaction() as db:
            db.execute("INSERT INTO control_meta VALUES('proxycheck',?)",
                       (self.store.cipher.encrypt(json.dumps(cached).encode()),))
            db.execute("UPDATE sources SET secret=?", (self.store.cipher.encrypt((url + "/source").encode()),))
        job = self.call("POST", self.link + "/refresh")
        spawn = subprocess.Popen

        def local_probe(*args, **kwargs):
            kwargs["env"]["RUBYOPT"] += " -r" + str(fixture)
            return spawn(*args, **kwargs)

        with patch("worker.subprocess.Popen", local_probe):
            self.assertTrue(run_once(self.store))
        result = self.call("GET", "/jobs/" + job["job"])
        self.assertEqual(result["state"], "done", result)
        self.assertEqual(result["result"]["preferred"]["purity"], 96.4)
        self.assertEqual(result["result"]["automatic"], {"count": 1, "first": "nice | JP Tokyo 0.5x"})
        self.call("GET", "/profiles/personal/metrics", status=403, headers=self.operator)
        metrics = self.call("GET", "/profiles/personal/metrics")
        quota = metrics["sources"][0]["quota"]
        self.assertEqual(quota["remaining_bytes"], 0)
        self.assertLess(quota["seconds_to_expiry"], 0)
        node = metrics["nodes"][0]
        self.assertEqual(node["chatgpt"]["successes"], 3)
        self.assertEqual(node["multiplier"], 0.5)
        self.assertEqual(node["network"]["successes"], 3)
        self.assertIsNotNone(node["network"]["secondary_ms"])
        self.assertEqual(node["history"]["online_percent"], 100)
        self.assertNotIn("remaining_bytes", json.dumps(result))
        self.assertNotIn("remaining_bytes", self.download())
        self.assertNotIn(url, json.dumps(metrics))
        with self.store.transaction(False) as db:
            cached = db.execute("SELECT value FROM control_meta WHERE name LIKE 'source:%'").fetchone()[0]
            self.assertNotIn(b"Tokyo", cached)
            self.assertEqual(len(json.loads(self.store.cipher.decrypt(cached))["nodes"]), 2)
        current = yaml.safe_load(self.download())
        self.assertEqual(len(current["proxies"]), 1)
        self.assertIn("JP Tokyo", current["proxies"][0]["name"])
        import hashlib
        target = self.link + "/devices/laptop/home"
        self.call("PUT", target, dict(digest=hashlib.sha256(self.download().encode()).hexdigest(),
                                     nodes=[dict(index=0, samples_ms=[10, 11, 12])]))
        self.assertEqual(node["node_id"], self.call("GET", target)["nodes"][0]["node_id"])
        self.assertNotIn(node["node_id"], self.download())
        from worker import monitor_once
        self.call("PUT", "/profiles/personal", dict(spec, ai_monitor=True, auto_monitor="自动切换"))
        with patch("worker.subprocess.Popen", local_probe):
            monitor_once(self.store)
            monitor_once(self.store, kind="auto")
        self.assertEqual(self.call("GET", "/subscriptions")[0]["auto_monitor"]["status"], "ok")
        self.assertEqual(self.call("GET", "/subscriptions")[0]["ai_monitor"]["status"], "ok")
        self.assertEqual(current["proxy-groups"][1]["proxies"], [current["proxies"][0]["name"]])
        self.assertNotIn("external-controller", current)

        # Publish the preset through the same worker and Mihomo validator.
        self.call("PUT", "/profiles/personal", dict(spec, groups="basic", ai_monitor=True))
        job = self.call("POST", self.link + "/refresh")
        with patch("worker.subprocess.Popen", local_probe):
            self.assertTrue(run_once(self.store))
        result = self.call("GET", "/jobs/" + job["job"])
        self.assertEqual(result["state"], "done", result)
        current = yaml.safe_load(self.download())
        manual, auto, ai, final = current["proxy-groups"]
        self.assertEqual(manual["proxies"], ["自动切换", current["proxies"][0]["name"]])
        self.assertEqual(auto["proxies"], manual["proxies"][1:])
        self.assertEqual([auto[k] for k in ["type", "interval", "lazy", "tolerance", "expected-status"]],
                         ["url-test", 300, False, 50, 204])
        self.assertEqual(ai["type"], "fallback")
        self.assertNotIn("tolerance", ai)
        self.assertEqual(final["proxies"], ["Proxies", "DIRECT"])
        self.assertEqual(current["rules"][-1], "MATCH,Final")
        self.assertNotIn("external-controller", current)

        # A custom strategy can request ChatGPT without an AI group.
        strategy = dict(filters=[dict(metric="chatgpt.available", eq=True), dict(metric="provider.multiplier", lte=1)],
                        score=[dict(metric="ip.purity", min=0, max=100, prefer="higher", weight=100)],
                        select=dict(limit=1, distinct_by="ip.exit_id"))
        groups = [groups[0], dict(groups[1], strategy="fast"),
                  dict(name="reuse", type="select", source="keyword", keyword="Tokyo", strategy="fast"),
                  dict(name="empty", type="select", source="all", strategy="empty")]
        custom = dict(spec, groups=groups, strategies={"fast": strategy,
                      "empty": dict(filters=[dict(metric="provider.remaining_bytes", gt=0)])})
        self.call("PUT", "/profiles/personal", custom)
        for action in ["/profiles/personal/preview", self.link + "/refresh"]:
            job = self.call("POST", action)
            with patch("worker.subprocess.Popen", local_probe):
                self.assertTrue(run_once(self.store))
            result = self.call("GET", "/jobs/" + job["job"])
            self.assertEqual(result["state"], "done", result)
            self.assertEqual(result["result"]["ai"], 0)
            self.assertEqual([r["count"] for r in result["result"]["strategy_groups"]], [1, 1, 0])
            if action.endswith("/preview"):
                self.assertEqual(yaml.safe_load(self.download()), current)
        published = yaml.safe_load(self.download())["proxy-groups"]
        self.assertEqual(published[1]["proxies"], published[2]["proxies"])
        self.assertEqual(published[3]["proxies"], ["REJECT"])
        self.assertNotIn("strategy", published[1])

    def test_v1_client_compatibility(self):
        config = self.path / "subscription-server.json"
        config.write_text(json.dumps(dict(url=self.origin, key=self.old.authorization.decode().split()[1])))
        def cli(*args):
            return json.loads(subprocess.check_output([ROOT / "bin/viawisp.rb", "subscription",
                              *args, "--json", "--state-dir", self.path], env=dict(os.environ, HOME=str(self.path), RUBYOPT="-r./test/keychain_stub"), cwd=ROOT))
        self.assertEqual(cli("list")[0]["id"], self.id)
        self.assertEqual(cli("url", self.id)["url"], self.url)
        target = self.path / "export.yaml"
        cli("export", self.id, "-o", target)
        self.assertEqual(target.read_text(), self.original)


if __name__ == "__main__":
    unittest.main()
