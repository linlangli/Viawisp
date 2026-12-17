"""Validate public IP and optional DNS policy in Caddy without contacting a CA."""
import json
import os
from pathlib import Path
import subprocess
import sys

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE / "server/compose"))
from manage import render_ip_site

for alias in (None, "sub.example.org"):
    config = render_ip_site(BASE / "server/compose", alias)
    out = subprocess.check_output([
        "docker", "run", "-i", "--rm", "--network", "none", "-e", "DOMAIN=8.8.8.8",
        "-e", "INSTANCE=fixture", os.getenv("CADDY_TEST_IMAGE", "caddy:2-alpine"),
        "caddy", "adapt", "--validate", "--adapter", "caddyfile", "--config", "-"
    ], input=config.encode())
    apps = json.loads(out)["apps"]
    policies = apps["tls"]["automation"]["policies"]
    ip = next(p for p in policies if "8.8.8.8" in p.get("subjects", []))
    assert ip["issuers"] == [{"ca": "https://acme-v02.api.letsencrypt.org/directory",
                               "module": "acme", "profile": "shortlived"}]
    server = apps["http"]["servers"]["srv0"]
    assert any(p.get("default_sni") == "8.8.8.8" for p in server["tls_connection_policies"])
    if alias:
        assert alias in json.dumps(server["routes"])
print("Caddy public IP ACME policy and optional alias passed")
