"""Add one dedicated site to a standard shared proxy, never edit existing sites."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path.home() / ".local/share/viawisp"
NGINX = Path("/etc/nginx/conf.d")
CADDY = Path("/etc/caddy")
LE = Path("/etc/letsencrypt/live")
WEB = Path("/var/www/viawisp-acme")


def run(*args):
    return subprocess.check_output(args, stderr=subprocess.DEVNULL, text=True)


def reload(service, site=None):
    if service == "nginx":
        config = run("nginx", "-T")
        if site and f"# configuration file {site}:" not in config:
            raise ValueError("site_not_included")
    else:
        run("caddy", "validate", "--config", str(CADDY / "Caddyfile"))
    run("systemctl", "reload", service)


def nginx_site(domain, issue):
    if domain in run("nginx", "-T").lower():
        raise ValueError("existing_site")
    cert = LE / domain
    challenge = f"""server {{
    listen 80;
    server_name {domain};
    access_log off;
    error_log /dev/null;
    location ^~ /.well-known/acme-challenge/ {{ root {WEB}; }}
    location / {{ return 404; }}
}}
"""
    site = NGINX / f"viawisp-{domain}.conf"
    ready = (cert / "fullchain.pem").is_file() and (cert / "privkey.pem").is_file()
    if not ready:
        if not issue or cert.exists():
            raise ValueError("certificate_required")
        run("systemctl", "is-active", "certbot.timer")
        WEB.mkdir(parents=True, exist_ok=True, mode=0o755)
    final = challenge + f"""server {{
    listen 443 ssl;
    server_name {domain};
    ssl_certificate {cert}/fullchain.pem;
    ssl_certificate_key {cert}/privkey.pem;
    access_log off;
    error_log /dev/null;
    client_max_body_size 2m;
    location / {{
        proxy_pass http://127.0.0.1:8766;
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_cache off;
    }}
}}
"""
    return site, final, None if ready else challenge


def caddy_site(domain):
    root = CADDY / "Caddyfile"
    if not re.search(r"(?m)^import\s+(?:/etc/caddy/)?conf\.d/\*\.caddy\s*$", root.read_text()):
        raise ValueError("missing_import")
    if domain in run("caddy", "adapt", "--config", str(root)).lower():
        raise ValueError("existing_site")
    return CADDY / "conf.d" / f"viawisp-{domain}.caddy", f"""{domain} {{
    reverse_proxy 127.0.0.1:8766
}}
""", None


def configure(service, domain, issue):
    if service not in ("nginx", "caddy") or not re.fullmatch(r"[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}", domain):
        raise ValueError("invalid_site")
    settings = (ROOT / "service.env").read_text().splitlines()
    if not (ROOT / "current").is_symlink() or (ROOT / "legacy.sqlite3").exists() or (
        "PROXY_MODE=external" not in settings or "DOMAIN=" + domain not in settings
    ):
        raise ValueError("requires_new_external_install")
    run("systemctl", "is-active", service)
    site, final, challenge = nginx_site(domain, issue) if service == "nginx" else caddy_site(domain)
    if service == "caddy" and not issue:
        raise ValueError("automatic_https_requires_consent")
    # O_EXCL prevents adopting a previous site or following a symlink.
    with site.open("x") as out:
        try:
            site.chmod(0o644)
            if challenge:
                out.write(challenge)
                out.flush()
                reload(service, site)
                run("certbot", "certonly", "--webroot", "-w", str(WEB), "-d", domain, "--cert-name", domain,
                    "--non-interactive", "--agree-tos", "--register-unsafely-without-email",
                    "--deploy-hook", "systemctl reload nginx")
                out.seek(0)
            out.write(final)
            out.flush()
            reload(service, site)
        except BaseException:
            site.unlink()
            reload(service)
            raise
    return {"configured": True}


if __name__ == "__main__":
    os.umask(0o022)
    with (ROOT / "lock").open("r") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print(json.dumps(configure(sys.argv[1], sys.argv[2], sys.argv[3] == "issue")))
