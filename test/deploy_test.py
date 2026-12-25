"""Agent deployment state transitions without an SSH host or Docker daemon."""
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server/compose'))
import manage


class Deployment(unittest.TestCase):
    domain = "sub.example.org"

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "instance"
        self.volumes = b""
        def docker(*args, **kwargs):
            return SimpleNamespace(stdout=self.volumes if args[0] == 'volume' else b'')
        patches = [
            patch.multiple(manage, ROOT=root, CURRENT=root / 'current', ENV=root / 'service.env',
                           BACKUPS=root / 'snapshots', docker=docker),
            patch.object(manage, "platform", SimpleNamespace(system=lambda: 'Linux', machine=lambda: 'aarch64')),
            patch.object(manage, "socket"),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def deploy(self):
        with patch('sys.stdin', io.StringIO(json.dumps({'server/compose/compose.yaml': 'fixture'}))):
            return manage.main("deploy", self.domain)

    def test_inspection_during_upgrade(self):
        self.deploy()
        self.volumes = b'viawisp_state\n'
        (manage.CURRENT / 'package.json').write_text(json.dumps(dict(version="1.2.3-beta.4")))
        staged = manage.ROOT / 'release-incoming'
        staged.mkdir()
        (staged / 'package.json').write_text(json.dumps(dict(serverDigest='d'*64)))
        self.assertFalse(manage.inspect(self.domain)["maintenance_busy"])
        with (manage.ROOT / 'lock').open("rb") as lock:
            manage.fcntl.flock(lock, manage.fcntl.LOCK_EX)
            state = manage.inspect(self.domain)
            self.assertEqual(state["active_version"], "1.2.3-beta.4")
            self.assertTrue(state["maintenance_busy"])
            self.assertTrue(state["image_ready"])
            self.assertEqual(state["staged_digest"], "d"*64)

    def test_sync_checks_instance_and_previous_release_under_lock(self):
        self.deploy()
        self.volumes = b'viawisp_state\n'
        release = manage.release_identity()
        self.assertIsNone(release['digest'])

        def sync(expected):
            payload = {'expected': expected, 'files': {'file': 'contents'}}
            with patch('sys.stdin', io.StringIO(json.dumps(payload))):
                return manage.main("sync", self.domain)

        with patch.object(manage, 'install') as install:
            with self.assertRaisesRegex(ValueError, 'release_changed'):
                sync(dict(release, instance='other'))
            (manage.CURRENT / 'package.json').write_text(json.dumps({'serverDigest': 'b' * 64}))
            with self.assertRaisesRegex(ValueError, 'release_changed'):
                sync(release)
            install.assert_not_called()
            sync(dict(release, digest='b' * 64))
            install.assert_called_once_with(self.domain, {'file': 'contents'}, True, progress=True)

    def test_sync_reports_snapshot_before_failed_restart(self):
        self.deploy()
        with patch('sys.stderr', io.StringIO()) as events, patch.object(manage, 'backup', return_value='a' * 24), \
                patch.object(manage, 'activate', side_effect=RuntimeError('failed')):
            with self.assertRaises(RuntimeError):
                manage.install(self.domain, {}, True, progress=True)
            self.assertEqual(events.getvalue().splitlines(), [
                'viawisp:build', 'viawisp:backup', 'viawisp:snapshot:' + 'a' * 24,
                'viawisp:restart', 'viawisp:rollback'])

    def test_existing_volume_and_paths_are_never_adopted(self):
        self.volumes = b'viawisp_state\n'
        with self.assertRaises(ValueError):
            self.deploy()
        self.assertFalse(manage.ROOT.exists())
        self.volumes = b''
        manage.ROOT.mkdir()
        with self.assertRaises(ValueError):
            self.deploy()
        self.assertEqual(list(manage.ROOT.iterdir()), [])

    def test_legacy_allows_only_explicit_migration(self):
        with patch.object(manage, 'LEGACY_ENV', manage.ROOT.parent), patch.object(
            manage, 'legacy_summary', return_value={"subscriptions": 1}
        ):
            plan = manage.main("inspect", self.domain)
            self.assertEqual((plan["action"], plan["proxy"]), ("migrate", "external"))
            self.assertIn("proxy_mode_mismatch", manage.inspect(self.domain, "caddy")["blockers"])
            with self.assertRaises(ValueError):
                self.deploy()
            self.assertFalse(manage.ROOT.exists())
            with patch.object(manage, 'legacy_summary', side_effect=ValueError("legacy_services_active")):
                with self.assertRaises(ValueError):
                    manage.main("migrate", self.domain)
            self.assertFalse(manage.ROOT.exists())

    def test_external_never_binds_public_ports(self):
        plan = manage.main("inspect", self.domain, requested="external")
        self.assertEqual(plan["action"], "deploy")
        bind = manage.socket.socket.return_value.__enter__.return_value.bind
        self.assertEqual([c.args[0] for c in bind.call_args_list], [('127.0.0.1', 8765), ('127.0.0.1', 8766), ('127.0.0.1', 8767)])

    def test_failed_start_resumes_only_on_same_domain_and_keeps_keys(self):
        with patch.object(manage, "start", side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                self.deploy()
        self.volumes = b'viawisp_state\n'
        saved = manage.ENV.read_bytes()
        self.assertTrue(manage.inspect(self.domain)['resume'])
        with self.assertRaises(ValueError):
            manage.main("deploy", "other.example.org")
        with patch.object(manage, "start"):
            self.assertTrue(self.deploy()['installed'])
        self.assertEqual(manage.ENV.read_bytes(), saved)
        self.assertTrue(manage.inspect(self.domain)['managed'])
        with self.assertRaises(ValueError):
            self.deploy()
        with self.assertRaises(ValueError):
            manage.main("connect", "other.example.org")
        self.volumes = b''
        with self.assertRaises(ValueError):
            manage.main("upgrade", self.domain)


if __name__ == '__main__':
    unittest.main()
