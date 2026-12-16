"""Exercise the environment transaction using only synthetic secrets and temporary files."""
import base64
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'server/deploy'))
import environment as env


class Deployment(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        original = env.ROOT
        self.addCleanup(setattr, env, "ROOT", original)
        env.ROOT = self.root
        self.keys = {
            env.ADMIN: secrets.token_urlsafe(32),
            env.OPERATOR: secrets.token_urlsafe(32),
            env.DATA: base64.urlsafe_b64encode(os.urandom(32)).decode(),
            env.PROXY: "proxy-test",
        }
        self.admin, self.control = (self.root / name for name in env.FILES)

    def test_rotation_and_rollback(self):
        self.admin.write_text("PILOT_SUBSCRIPTION_ADMIN_KEY=previous\n")
        self.control.write_text(f'MIHOMO_CORE=/opt/core\nPILOT_DATA_KEY="{self.keys[env.DATA]}"\n')
        original = self.control.read_text()
        env.apply(self.keys)
        self.assertEqual(self.admin.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.control.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(self.keys[env.ADMIN], self.control.read_text())
        self.assertIn("MIHOMO_CORE=/opt/core", self.control.read_text())
        self.assertIn("PROXYCHECK_API_KEY=proxy-test", self.control.read_text())
        with self.assertRaises(ValueError):
            env.apply(self.keys)
        env.finish(True)
        self.assertEqual(self.control.read_text(), original)
        self.assertIn("previous", self.admin.read_text())
        env.apply(self.keys)
        env.finish(False)
        self.assertEqual(set(p.name for p in self.root.iterdir()), set(env.FILES))
        persisted = self.control.read_text()
        env.apply(dict(self.keys, PROXYCHECK_API_KEY=""))
        env.finish(False)
        self.assertEqual(self.control.read_text().splitlines().count("PROXYCHECK_API_KEY=proxy-test"), 1)
        with self.assertRaises(ValueError):
            env.apply(dict(self.keys, PILOT_DATA_KEY=base64.urlsafe_b64encode(os.urandom(32)).decode()))
        self.assertEqual(sorted(self.control.read_text().splitlines()), sorted(persisted.splitlines()))

    def test_invalid_and_partial_update(self):
        for name, bad in [(env.OPERATOR, self.keys[env.ADMIN]), (env.PROXY, "ok\nBAD=1"),
                          (env.ADMIN, ""), (env.DATA, "x" * 44)]:
            with self.assertRaises(ValueError):
                env.apply({**self.keys, name: bad})
        self.assertEqual(list(self.root.iterdir()), [])
        real_replace = env.replace
        def fail_second(path, text):
            if path == self.control:
                raise OSError("disk")
            real_replace(path, text)
        with patch.object(env, "replace", fail_second), self.assertRaises(OSError):
            env.apply(self.keys)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_runner_stream(self):
        # Stand in for the network, runner checkout and remote service manager.
        scripts = {
            "gh": 'echo "$GITHUB_SHA"',
            "git": 'if [ "$1" = rev-parse ]; then echo "$GITHUB_SHA"; else tar -czf - server/deploy/activate.sh; fi',
            "ssh": 'for arg; do :; done; sh -c "$arg"',
        }
        for name, body in scripts.items():
            path = self.root / name
            path.write_text("#!/bin/sh\n" + body + "\n")
            path.chmod(0o700)
        stage = self.root / 'server/deploy'
        stage.mkdir(parents=True)
        (stage / 'activate.sh').write_text('test -s .deploy-input && cp .deploy-input "$CHECK"')
        capture = self.root / 'capture'
        values = dict(self.keys, PATH=str(self.root)+':'+os.environ['PATH'], GITHUB_SHA="a"*40,
                      GITHUB_REPOSITORY="org/repo", CHECK=str(capture), DEPLOY_USER="pilot",
                      DEPLOY_HOST="example.test", DEPLOY_PORT="22", DEPLOY_KNOWN_HOSTS="fixture",
                      DEPLOY_SSH_KEY="fake")
        for missing in [True, False]:
            result = subprocess.run(["bash", PROJECT / "server/deploy/push.sh"], cwd=self.root,
                                    env={**values, env.DATA: "" if missing else self.keys[env.DATA]},
                                    capture_output=True, text=True)
            for token in self.keys.values():
                self.assertNotIn(token, result.stdout + result.stderr)
            self.assertEqual(result.returncode == 0, not missing, result.stderr)
            self.assertEqual(capture.exists(), not missing)
        self.assertEqual(json.loads(capture.read_text()), self.keys)


if __name__ == '__main__':
    unittest.main()
