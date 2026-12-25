import importlib.util
import json
import os
from pathlib import Path
import pty
import secrets
import subprocess
import tempfile
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("proxy", BASE / "agent/proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class Onboarding(unittest.TestCase):
    def test_gateway_alias_pinned_and_restart_rollback(self):
        from unittest.mock import Mock
        spec = importlib.util.spec_from_file_location("deployment", BASE / "server/compose/manage.py")
        deployment = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(deployment)
        domain, alias, instance = "gone.example.org", "api.example.org", "d"*32
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "current").symlink_to(root)
            (root / "alias").write_text(alias)
            (root / "service.env").write_text(f"DOMAIN={domain}\nINSTANCE={instance}\nPROXY_MODE=external\n")
            site = root / "conf.d" / "viawisp.conf"
            site.parent.mkdir()
            source = f"server {{ listen 127.0.0.1:8443 ssl; server_name {alias}; location / {{ proxy_pass http://127.0.0.1:8766; }} }}"
            site.write_text(source)
            override = root / "emergency-override.json"
            deployment.ROOT = root
            deployment.ENV = root / "service.env"
            deployment.start = Mock(side_effect=[RuntimeError, None, None])
            deployment.docker = Mock()
            def apply(revision=None, dest=alias):
                return proxy.emergency_gateway(domain, instance, revision, dest, deployment)
            with patch.multiple(proxy, ROOT=root, NGINX=site.parent), patch.object(
                    proxy, "run", return_value=f"# configuration file {site}:\n"), patch.object(
                    proxy, "websocket", side_effect=[True, True, False]*3 + [True]), patch.object(
                    proxy.time, "sleep"), patch.object(proxy, "reload"):
                self.assertEqual(apply(dest="other.example.org")["state"], "binding_mismatch")
                revision = apply()["revision"]
                self.assertEqual(apply(revision)["state"], "rolled_back")
                self.assertFalse(override.exists())
                self.assertEqual(site.read_text(), source)
                self.assertEqual(apply(revision)["state"], "configured")
                self.assertEqual(json.loads(override.read_text())["services"]["api"]["environment"], {"VIAWISP_NODE_HOST": alias})
                deployment.compose(root, "ps")
                self.assertIn(override, deployment.docker.call_args.args)
                override.write_text("{}")
                with self.assertRaises(ValueError):
                    deployment.compose(root, "ps")

    def test_gateway_only_updates_current_https_site_and_rolls_back(self):
        domain = "sub.example.org"
        instance = "a" * 32
        original = """server { listen 80; server_name sub.example.org; return 404; }
server {
    listen 127.0.0.1:8443 ssl; # }
    server_name sub.example.org;
    location / { proxy_pass http://127.0.0.1:8766; }
}
"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "current").symlink_to(root)
            (root / "service.env").write_text(f"DOMAIN={domain}\nINSTANCE={instance}\nPROXY_MODE=external\n")
            target = root / 'sites-available' / domain
            site = root / 'sites-enabled' / domain
            target.parent.mkdir()
            site.parent.mkdir()
            site.symlink_to(target)
            target.write_text(original)
            with patch.multiple(proxy, ROOT=root, NGINX=root / 'conf.d'), patch.object(
                    proxy, "run", return_value=f"# configuration file {site}:\n"), patch.object(
                    proxy, "websocket", side_effect=lambda _, tls, *args: not tls or len(args)==3), patch.object(
                    proxy.time, "sleep"), patch.object(proxy, "reload") as reload:
                def apply(revision=None):
                    return proxy.emergency_gateway(domain, instance, revision)
                self.assertEqual(proxy.emergency_gateway(domain, "b"*32)["state"], "binding_mismatch")
                revision = apply()["revision"]
                self.assertEqual(target.read_text(), original)
                target.write_text(original + "\n")
                self.assertEqual(apply(revision)["state"], "site_changed")
                target.write_text(original.replace("sub.example.org;", "sub.example.org other.example.org;"))
                self.assertEqual(apply()["state"], "custom_layout")
                target.write_text(original.replace("location / ", "location = /viawisp-emergency "))
                self.assertEqual(apply()["state"], "existing_route")
                reload.assert_not_called()
                target.write_text(original)
                self.assertEqual(apply(revision)["state"], "rolled_back")
                self.assertEqual(target.read_text(), original)
                self.assertEqual(reload.call_count, 2)
                with patch.object(proxy, "websocket", side_effect=[True, True, False, True]):
                    result = apply(revision)
                self.assertEqual(result["state"], "configured")
                self.assertTrue(site.is_symlink())
                self.assertEqual(target.read_text().replace("\n" + proxy.EMERGENCY, ""), original)
                backup = root / "gateway-backups" / (result["backup"]+".conf")
                self.assertEqual(backup.read_text(), original)
                self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
                self.assertEqual(apply()["state"], "existing_route")

    def test_pairing_consumes_ticket_and_only_sends_public_key(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            ssh = home / "ssh"
            ssh.write_text("""#!/bin/sh
for cmd do :; done
if [ "$cmd" != true ]; then cat >> "$HOME/sent"; fi
""")
            ssh.chmod(0o700)
            folder = home / ".config/viawisp/ssh"
            folder.mkdir(parents=True)
            ticket = folder / secrets.token_hex(16)
            ticket.write_text(json.dumps(dict(target=dict(host="host", user="user"), expires=4102444800000)))
            ticket.chmod(0o600)
            env = dict(os.environ, HOME=root, PATH=root + ":" + os.environ['PATH'])
            master, slave = pty.openpty()
            try:
                cmd = [BASE / "bin/viawisp", "pair", ticket.name]
                subprocess.run(cmd, stdin=slave, stdout=slave, env=env, check=True, timeout=10)
                self.assertFalse(ticket.exists())
                self.assertNotEqual(subprocess.run(cmd, stdin=slave, stdout=slave, stderr=slave, env=env).returncode, 0)
                contents = (home / 'sent').read_text()
                self.assertRegex(contents, r"^ssh-ed25519 [a-zA-Z0-9+/=]+( viawisp)?\n$")
                self.assertNotIn('PRIVATE', contents)
            finally:
                os.close(slave)
                os.close(master)

    def test_new_site_rollback_and_conflict(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "current").symlink_to(root)
            (root / "service.env").write_text('DOMAIN=sub.example.org\nPROXY_MODE=external\n')
            site = root / "viawisp-sub.example.org.conf"
            with patch.multiple(proxy, ROOT=root, NGINX=root, WEB=root / 'web', LE=root / 'certs'), patch.object(
                    proxy, 'run', return_value=''), patch.object(proxy, 'reload', side_effect=[RuntimeError, None]):
                with self.assertRaises(RuntimeError):
                    proxy.configure('nginx', 'sub.example.org', True)
                self.assertFalse(site.exists())
                site.write_text("existing")
                with self.assertRaises(FileExistsError):
                    proxy.configure('nginx', 'sub.example.org', True)
                self.assertEqual(site.read_text(), "existing")
                (root / "legacy.sqlite3").touch()
                with self.assertRaises(ValueError):
                    proxy.configure('nginx', 'sub.example.org', True)


if __name__ == "__main__":
    unittest.main()
