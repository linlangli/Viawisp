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
