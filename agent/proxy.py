"""Provision dedicated sites or add the exact emergency route to a verified Viawisp site."""
import base64
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time

ROOT = Path.home() / ".local/share/viawisp"
NGINX = Path("/etc/nginx/conf.d")
CADDY = Path("/etc/caddy")
LE = Path("/etc/letsencrypt/live")
WEB = Path("/var/www/viawisp-acme")
EMERGENCY = """    location = /viawisp-emergency {
        access_log off;
        proxy_cache off;
        proxy_pass http://127.0.0.1:8767;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 1h;
    }
"""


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
{EMERGENCY}    location / {{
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
    reverse_proxy /viawisp-emergency 127.0.0.1:8767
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


def websocket(domain, tls, port=443, proxy_protocol=False, instance=None):
    key = base64.b64encode(os.urandom(16)).decode()
    expect = hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
    try:
        with socket.create_connection(("127.0.0.1", port if tls else 8767), 3) as sock:
            if proxy_protocol:
                sock.sendall(b"PROXY UNKNOWN\r\n")
            with ssl.create_default_context().wrap_socket(sock, server_hostname=domain) if tls else sock as conn:
                if instance:
                    conn.sendall(f"GET /.well-known/viawisp HTTP/1.1\r\nHost: {domain}\r\nConnection: close\r\n\r\n".encode())
                    with http.client.HTTPResponse(conn) as res:
                        res.begin()
                        return res.status == 200 and res.read(64) == instance.encode()
                conn.sendall((f"GET /viawisp-emergency HTTP/1.1\r\nHost: {domain}\r\n"
                              f"Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: {key}\r\n"
                              "Sec-WebSocket-Version: 13\r\n\r\n").encode())
                with http.client.HTTPResponse(conn) as res:
                    res.begin()
                    return res.status == 101 and res.getheader("Sec-WebSocket-Accept") == base64.b64encode(expect).decode()
    except (OSError, http.client.HTTPException):
        return False


def server_blocks(source):
    # Keep offsets in the untouched file. Quoted values and comments cannot introduce directives.
    tokens = re.compile(r"""#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\\.|[^\s{};#"'\\])+""")
    depth, line, directives = 0, [], []
    for token in tokens.finditer(source):
        word = token.group()
        if word.startswith("#"):
            continue
        if word == "{":
            if depth == 0:
                if line != ["server"]:
                    raise ValueError("custom_layout")
                directives = []
            depth += 1
            line = []
        elif word == "}":
            depth -= 1
            if depth == 0:
                yield directives, token.start()
            line = []
        elif word == ";":
            if line:
                directives.append((depth, line))
            line = []
        else:
            line.append(word)
    if depth or line:
        raise ValueError("custom_layout")


def gateway_site(domain, alias):
    config = run("nginx", "-T")
    base = NGINX.parent
    matches = []
    for filename in re.findall(r"(?m)^# configuration file (/.+):$", config):
        site = Path(filename)
        if site.parent not in (NGINX, base / "sites-enabled"):
            continue
        path = site.resolve(strict=True)
        if path.parent not in (NGINX, base / "sites-enabled", base / "sites-available") or not path.is_file():
            continue
        source = path.read_bytes().decode()
        if domain not in source:
            continue
        for directives, end in server_blocks(source):
            names = [v for level, args in directives if level == 1 and args[0] == "server_name" for v in args[1:]]
            listeners = [args for level, args in directives if level == 1 and args[0] == "listen" and "ssl" in args]
            if domain not in names or not listeners:
                continue
            endpoints = {(int(args[1].split(":")[-1]), "proxy_protocol" in args) for args in listeners
                         if re.fullmatch(r"(?:(?:127\.0\.0\.1|0\.0\.0\.0|\*):)?[0-9]{1,5}", args[1])}
            if len(endpoints) != 1 or not 0 < next(iter(endpoints))[0] < 65536:
                raise ValueError("custom_layout")
            if set(names) - {domain, alias} or not any(args in (["proxy_pass", "http://127.0.0.1:8765"],
                    ["proxy_pass", "http://127.0.0.1:8766"]) for _, args in directives):
                raise ValueError("custom_layout")
            if "/viawisp-emergency" in source:
                raise ValueError("existing_route")
            matches.append((site, path, source, end, *endpoints.pop()))
    if len(matches) != 1:
        raise ValueError("ambiguous_site" if matches else "site_not_found")
    return matches[0]


def replace_site(path, before, after):
    stat = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".viawisp-", delete=False) as out:
        tmp = Path(out.name)
        try:
            out.write(after.encode())
            out.flush()
            os.fchown(out.fileno(), stat.st_uid, stat.st_gid)
            os.fchmod(out.fileno(), stat.st_mode & 0o777)
            if path.is_symlink() or path.read_bytes() != before.encode():
                raise ValueError("site_changed")
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)


def emergency_gateway(domain, instance, revision=None, destination=None, deployment=None):
    settings = (ROOT / "service.env").read_text().splitlines()
    alias = (ROOT / "alias").read_text().strip() if (ROOT / "alias").is_file() else None
    override = ROOT / "emergency-override.json"
    primary = next((line[7:] for line in settings if line.startswith("DOMAIN=")), None)
    current = alias if override.is_file() else primary
    if not (ROOT / "current").is_symlink() or "PROXY_MODE=external" not in settings or (
            "INSTANCE=" + instance not in settings or current != domain):
        return {"state": "binding_mismatch"}
    if destination and (destination != alias or override.exists() or not deployment):
        return {"state": "binding_mismatch"}
    target = destination or domain
    if not websocket(target, False):
        return {"state": "listener_unavailable"}
    try:
        run("systemctl", "is-active", "nginx")
        site, path, source, end, port, protocol = gateway_site(target, primary if target == alias else alias)
    except (OSError, subprocess.CalledProcessError):
        return {"state": "nginx_unavailable"}
    except ValueError as exc:
        return {"state": str(exc)}
    if not websocket(target, True, port, protocol, instance):
        return {"state": "local_identity_failed"}
    if websocket(target, True, port, protocol):
        return {"state": "local_ready"}
    release = (ROOT / "current").resolve()
    digest = hashlib.sha256(f"{site}\0{path}\0{source}\0{EMERGENCY}\0{target}\0{release}".encode()).hexdigest()
    if revision is None:
        return {"state": "missing", "revision": digest}
    if revision != digest:
        return {"state": "site_changed"}
    backup = secrets.token_hex(12)
    folder = ROOT / "gateway-backups"
    folder.mkdir(mode=0o700, exist_ok=True)
    with (folder / (backup + ".conf")).open("xb") as out:
        os.fchmod(out.fileno(), 0o600)
        out.write(source.encode())
        out.flush()
        os.fsync(out.fileno())
    updated = source[:end] + "\n" + EMERGENCY + source[end:]
    replace_site(path, source, updated)
    switched = False
    try:
        reload("nginx", site)
        if destination:
            content = deployment.emergency_override(destination)
            with override.open("x") as out:
                switched = True
                os.fchmod(out.fileno(), 0o600)
                out.write(content)
            deployment.start(deployment.CURRENT)
        for _ in range(10):
            time.sleep(0.3)
            if websocket(target, True, port, protocol):
                return {"state": "configured", "backup": backup}
        raise ValueError("unverified")
    except Exception:
        restored = True
        if switched:
            try:
                override.unlink()
                deployment.start(deployment.CURRENT)
            except Exception:
                restored = False
        try:
            replace_site(path, updated, source)
            reload("nginx", site)
        except Exception:
            restored = False
        return {"state": "rolled_back" if restored else "rollback_unverified", "backup": backup}


if __name__ == "__main__":
    os.umask(0o022)
    with (ROOT / "lock").open("r") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if sys.argv[1] == "emergency":
            print(json.dumps(emergency_gateway(**json.load(sys.stdin), deployment=deployment)))
        else:
            print(json.dumps(configure(sys.argv[1], sys.argv[2], sys.argv[3] == "issue")))
