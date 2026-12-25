"""Fixed operations run through SSH. No caller-supplied commands or remote paths."""
import base64
import fcntl
import ipaddress
import json
import sqlite3
from contextlib import closing
import os
import platform
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile

# A systemd installation can predate the Viawisp rename. Never mix its
# credentials or services with those from a second installation.
def systemd_paths(name):
    return (Path(f"/etc/{name}-subscriptions"),
            Path(f"/var/lib/{name}-subscriptions/subscriptions.sqlite3"))


SYSTEMD_INSTALLS = [name for name in ("viawisp", "mihomo-pilot")
                    if any(path.exists() for path in systemd_paths(name))]
SYSTEMD_NAME = SYSTEMD_INSTALLS[0] if SYSTEMD_INSTALLS else "viawisp"
LEGACY_ENV, LEGACY_DB = systemd_paths(SYSTEMD_NAME)
SITES = Path("/etc/nginx/sites-enabled")
UPSTREAMS = (8765, 8766)
PROJECT = "viawisp"
ROOT = Path.home() / ".local/share/viawisp"
CURRENT = ROOT / "current"
ENV = ROOT / "service.env"
BACKUPS = ROOT / "snapshots"
QUIET = subprocess.DEVNULL


def docker(*args, **kwargs):
    return subprocess.run(["docker", *args], check=True, stderr=QUIET, **kwargs)


def proxy_mode():
    return "external" if ENV.exists() and "PROXY_MODE=external" in ENV.read_text().splitlines() else "caddy"


def emergency_override(domain):
    if not domain or not re.fullmatch(r"[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}", domain) or domain != alias_name():
        raise ValueError("alias_mismatch")
    return json.dumps({"services": {service: {"environment": {"VIAWISP_NODE_HOST": domain}}
                                    for service in ("api", "worker", "scheduler")}})


def compose(release, *args, **kwargs):
    folder = release / "server/compose"
    mode = ["-f", folder / "external.yaml"] if proxy_mode() == "external" else ["--profile", "caddy"]
    override = ROOT / "emergency-override.json"
    if proxy_mode() == "external" and override.exists():
        if override.is_symlink() or override.read_text() != emergency_override(alias_name()):
            raise ValueError("unexpected_emergency_override")
        mode.extend(["-f", override])
    # Do not let the SSH session override project credentials or enable Caddy.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("COMPOSE_", "PILOT_"))
           and k not in {"INSTANCE", "DOMAIN", "VIAWISP_IMAGE", "PROXYCHECK_API_KEY"}}
    return docker("compose", "--project-name", PROJECT, "--env-file", ENV,
                  "-f", folder / "compose.yaml", *mode, *args, env=env, **kwargs)


def legacy_ready(domain):
    if len(SYSTEMD_INSTALLS) > 1:
        return "multiple_systemd_installations"
    site = SITES / domain
    if not site.is_file():
        return "legacy_site_missing"
    nginx = re.sub(r"#[^\n]*", "", site.read_text())
    if not re.search(r"\bserver_name\s+" + re.escape(domain) + r"\s*;", nginx) or not all(
        f"proxy_pass http://127.0.0.1:{port};" in nginx for port in (8765, 8766)
    ):
        return "legacy_site_mismatch"
    for unit in ("subscriptions.service", "control.service", "worker.service", "schedule.timer", "schedule.service"):
        status = subprocess.check_output(["systemctl", "show", SYSTEMD_NAME + "-" + unit,
                                          "-p", "ActiveState", "-p", "UnitFileState"], text=True).splitlines()
        if "ActiveState=inactive" not in status or not set(status).intersection(
            {"UnitFileState=disabled", "UnitFileState=static", "UnitFileState=masked"}
        ):
            return "legacy_services_active"
    if not LEGACY_DB.is_file() or not all((LEGACY_ENV / f).is_file() for f in ("admin.env", "control.env")):
        return "legacy_files_missing"


def legacy_summary(domain, destination=None):
    problem = legacy_ready(domain)
    if problem:
        raise ValueError(problem)
    with closing(sqlite3.connect(LEGACY_DB.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("legacy_database_invalid")
        if db.execute("SELECT 1 FROM jobs WHERE state IN ('queued','running')").fetchone():
            raise ValueError("legacy_jobs_pending")
        counts = {table: db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0]
                  for table in ("subscriptions", "bindings", "sources", "profiles", "versions")}
        if not counts["subscriptions"]:
            raise ValueError("legacy_database_empty")
        if destination:
            with closing(sqlite3.connect(destination)) as copy:
                db.backup(copy)
                links = "SELECT id,token,paused FROM subscriptions ORDER BY id"
                if list(db.execute(links)) != list(copy.execute(links)):
                    raise ValueError("legacy_links_changed")
    return counts


def legacy_config():
    # Never source shell files. Only copy validated keys on the server.
    patterns = {"PILOT_SUBSCRIPTION_ADMIN_KEY": r"[A-Za-z0-9_-]{43}",
                "PILOT_OPERATOR_KEY": r"[A-Za-z0-9_-]{43}",
                "PILOT_DATA_KEY": r"[A-Za-z0-9_-]{43}=",
                "PROXYCHECK_API_KEY": r"[A-Za-z0-9_.-]{0,256}"}
    values = {}
    for filename in ("admin.env", "control.env"):
        for line in (LEGACY_ENV / filename).read_text().splitlines():
            name, _, value = line.partition("=")
            name = name.strip()
            if name in patterns:
                value = value.strip().strip("\"'")
                if name in values or not re.fullmatch(patterns[name], value):
                    raise ValueError("invalid_legacy_credentials")
                values[name] = value
    if not (set(patterns) - {"PROXYCHECK_API_KEY"}) <= values.keys() or (
        values["PILOT_SUBSCRIPTION_ADMIN_KEY"] == values["PILOT_OPERATOR_KEY"]
    ):
        raise ValueError("missing_legacy_credentials")
    return "".join(f"{k}={v}\n" for k, v in values.items())


def ip_endpoint(domain):
    if re.fullmatch(r"[0-9.]+", domain):
        ip = ipaddress.IPv4Address(domain)
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise ValueError("public_ipv4_required")
        return True
    return False


def primary():
    return next(line[7:] for line in ENV.read_text().splitlines() if line.startswith("DOMAIN="))


def alias_name():
    path = ROOT / "alias"
    return path.read_text().strip() if path.is_file() else None


def render_ip_site(folder, alias):
    config = (folder / "Caddyfile.ip").read_text()
    if alias:
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}", alias):
            raise ValueError("invalid_alias")
        config += f"""
{alias} {{
    request_body {{
        max_size 2MB
    }}
    reverse_proxy /viawisp-emergency api:8767
    reverse_proxy api:8766
}}
"""
    return config


def add_domain(domain, alias):
    if not ip_endpoint(domain) or primary() != domain or proxy_mode() != "caddy":
        raise ValueError("requires_ip_gateway")
    if alias_name() not in (None, alias):
        raise ValueError("alias_exists")
    folder = CURRENT / "server/compose"
    config = render_ip_site(folder, alias)
    if {i[4][0] for i in socket.getaddrinfo(alias, 443, type=socket.SOCK_STREAM)} != {domain}:
        raise ValueError("dns_mismatch")
    # Reload in memory first. A rejected config leaves the previous listener intact.
    def reload_config(text):
        compose(CURRENT, "exec", "-T", "gateway", "caddy", "reload", "--config", "-",
                "--adapter", "caddyfile", input=text.encode(), stdout=QUIET)
    path = folder / "Caddyfile"
    previous = path.read_text()
    reload_config(config)
    try:
        # Preserve the inode of the bind-mounted Caddyfile.
        path.write_text(config)
        (ROOT / "alias").write_text(alias)
    except OSError:
        reload_config(previous)
        path.write_text(previous)
        raise
    return {"added": alias}


def release_status():
    """Read deployment metadata only. Never contend with an upgrade or report raw logs."""
    result = {}
    lock = ROOT / "lock"
    if lock.is_file():
        with lock.open("rb") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
                result["maintenance_busy"] = False
            except BlockingIOError:
                result["maintenance_busy"] = True
    meta = CURRENT / "package.json"
    if meta.is_file():
        metadata = json.loads(meta.read_text())
        fingerprint = metadata.get("serverDigest")
        if isinstance(fingerprint, str) and re.fullmatch(r"[0-9a-f]{64}", fingerprint):
            result["active_digest"] = fingerprint
        version = metadata.get("version")
        if isinstance(version, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+){2}(?:-[a-zA-Z0-9.-]+)?", version):
            result["active_version"] = version
    if result.get("maintenance_busy"):
        latest = max(ROOT.glob("release-*/package.json"), key=lambda p: p.stat().st_mtime_ns, default=None)
        if latest and latest.parent.resolve() != CURRENT.resolve():
            fingerprint = json.loads(latest.read_text()).get("serverDigest")
            if isinstance(fingerprint, str) and re.fullmatch(r"[0-9a-f]{64}", fingerprint):
                result["staged_digest"] = fingerprint
                image = "viawisp:" + latest.parent.name.lower()
                try:
                    docker("image", "inspect", image, stdout=QUIET)
                    result["image_ready"] = True
                except subprocess.CalledProcessError:
                    result["image_ready"] = False
    return result


def inspect(domain, requested="auto"):
    managed = CURRENT.is_symlink() and ENV.is_file()
    pending = ROOT / "initializing"
    legacy = not managed and (LEGACY_ENV.exists() or LEGACY_DB.exists())
    action = "upgrade" if managed else ("migrate" if legacy else "deploy")
    mode = proxy_mode() if managed else ("external" if legacy or requested == "external" else "caddy")
    resume = pending.is_file() and pending.read_text() == f"{domain} {action} {mode}" and not managed
    state = dict(managed=managed, blockers=[], domain=domain, proxy=mode,
                 action=action, resume=resume,
                 snapshots=sorted(p.stem for p in BACKUPS.glob("*.db")) if managed else [])
    state["certificate"] = "external" if mode == "external" else (
        "acme_shortlived" if ip_endpoint(domain) else "automatic")
    if requested not in ("auto", mode):
        state["blockers"].append("proxy_mode_mismatch")
    blockers = state["blockers"]
    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "aarch64"):
        blockers.append("unsupported_platform")
    try:
        docker("info", stdout=QUIET)
        docker("compose", "version", stdout=QUIET)
        found = docker("volume", "ls", "-q", stdout=subprocess.PIPE).stdout.splitlines()
    except (OSError, subprocess.CalledProcessError):
        blockers.append("docker_or_compose_unavailable")
        return state
    if managed:
        if domain not in (primary(), alias_name()):
            blockers.append("domain_mismatch")
        else:
            try:
                state.update(release_status())
            except (ValueError, OSError, AttributeError):
                pass
        if (PROJECT + "_state").encode() not in found:
            blockers.append("missing_state_volume")
    else:
        if legacy:
            try:
                state["legacy"] = legacy_summary(domain)
            except ValueError as problem:
                blockers.append(str(problem))
            except (sqlite3.Error, OSError, subprocess.SubprocessError):
                blockers.append("legacy_inspection_failed")
        if resume and ENV.exists() and (ROOT / "staged").is_symlink():
            return state
        if (ROOT.exists() and not resume) or (PROJECT + "_state").encode() in found or docker(
            "ps", "-aq", "--filter", "label=com.docker.compose.project=" + PROJECT, stdout=subprocess.PIPE
        ).stdout.strip():
            blockers.append("existing_installation")
        for port in ((*UPSTREAMS, 8767) if mode == "external" else (80, 443)):
            with socket.socket() as sock:
                try:
                    sock.bind(("127.0.0.1" if mode == "external" else "", port))
                except OSError:
                    blockers.append("port_%d_unavailable" % port)
    return state


def backup():
    BACKUPS.mkdir(exist_ok=True)
    name = secrets.token_hex(12)
    tmp = BACKUPS / (name + ".tmp")
    with tmp.open("xb") as out:
        compose(CURRENT, "exec", "-T", "api", "python", "maintenance.py", "backup", stdout=out)
    with tmp.open("rb") as src:
        if src.read(16) != b"SQLite format 3\x00":
            raise ValueError("bad_snapshot")
    tmp.rename(tmp.with_suffix(".db"))
    return name


def start(release):
    compose(release, "up", "-d", "--wait", "--wait-timeout", "120", stdout=QUIET)


def activate(release, migrate):
    if migrate:
        snapshot = ROOT / "legacy.sqlite3"
        marker = ROOT / "imported"
        if not marker.exists():
            with snapshot.open("rb") as src:
                compose(release, "run", "--rm", "--no-deps", "-T", "api", "python",
                        "maintenance.py", "seed", stdin=src, stdout=QUIET)
            marker.touch()
        # Never allow an absent volume on retry to silently initialize an empty DB.
        with snapshot.open("rb") as src:
            compose(release, "run", "--rm", "--no-deps", "-T", "api", "python",
                    "maintenance.py", "verify", stdin=src, stdout=QUIET)
    start(release)


def install(domain, files, upgrade, mode="caddy", migrate=False, progress=False):
    def report(stage):
        if progress:
            print("viawisp:" + stage, file=sys.stderr, flush=True)

    release = Path(tempfile.mkdtemp(dir=ROOT, prefix="release-"))
    for name, content in files.items():
        path = release / name
        if Path(name).is_absolute() or ".." in path.parts:
            raise ValueError("bad_path")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    if ip_endpoint(primary() if upgrade else domain) and (proxy_mode() if upgrade else mode) == "caddy":
        # The pinned issuer uses the public short-lived profile, never local PKI.
        folder = release / "server/compose"
        (folder / "Caddyfile").write_text(render_ip_site(folder, alias_name()))
    image = "viawisp:" + release.name.lower()
    report("build")
    docker("build", "-t", image, "-f", release / "server/compose/Dockerfile", release, stdout=QUIET)
    if upgrade:
        previous = ENV.read_text()
        config = re.sub(r"(?m)^VIAWISP_IMAGE=.*$", "VIAWISP_IMAGE=" + image, previous)
        report("backup")
        saved = backup()
        report("snapshot:" + saved)
    else:
        if migrate:
            credentials = legacy_config()
            temp_db = ROOT / "legacy.tmp"
            legacy_summary(domain, temp_db)
            temp_db.replace(ROOT / "legacy.sqlite3")
        else:
            key = base64.urlsafe_b64encode(os.urandom(32)).decode()
            credentials = f"PILOT_DATA_KEY={key}\nPILOT_SUBSCRIPTION_ADMIN_KEY={secrets.token_urlsafe(32)}\n"
        config = (f"DOMAIN={domain}\nVIAWISP_IMAGE={image}\nPROXY_MODE={mode}\n"
                  f"INSTANCE={secrets.token_hex(16)}\n" + credentials)
        saved = None
    if not upgrade:
        (ROOT / "staged").symlink_to(release)
    temp = ROOT / "next.env"
    temp.write_text(config)
    temp.replace(ENV)
    try:
        report("restart")
        activate(release, migrate)
    except Exception:
        if upgrade:
            report("rollback")
            ENV.write_text(previous)
            start(CURRENT)
        raise
    if upgrade:
        link = ROOT / "next"
        link.symlink_to(release)
        link.replace(CURRENT)
    else:
        (ROOT / "staged").replace(CURRENT)
    return dict(installed=True, backup=saved)


def release_identity():
    instance = next(v.split("=", 1)[1] for v in ENV.read_text().splitlines() if v.startswith("INSTANCE="))
    package = CURRENT / "package.json"
    digest = json.loads(package.read_text()).get("serverDigest") if package.is_file() else None
    return {"instance": instance, "digest": digest}


def main(op, domain, snapshot_id="", requested="auto"):
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", domain):
        raise ValueError("invalid_domain")
    ip_endpoint(domain)
    state = inspect(domain, requested)
    if op == "inspect":
        return state
    creating = op in ("deploy", "migrate")
    if state["blockers"] or (creating and op != state["action"]) or (not creating and not state["managed"]):
        raise ValueError("unexpected_state")
    ROOT.mkdir(parents=True, exist_ok=not creating or state["resume"])
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if op == "add_domain":
            return add_domain(domain, snapshot_id)
        if op == "repair":
            start(CURRENT)
            return {"started": True}
        if op == "verify":
            services = compose(CURRENT, "ps", "--status", "running", "--services",
                               stdout=subprocess.PIPE).stdout.decode().splitlines()
            expected = {"worker", "api", "scheduler"}
            if proxy_mode() == "caddy":
                expected.add("gateway")
            return {"missing": sorted(expected.difference(services)), **release_identity()}
        if op == "connect":
            config = dict(line.split("=", 1) for line in ENV.read_text().splitlines() if "=" in line)
            return dict(token=config["PILOT_SUBSCRIPTION_ADMIN_KEY"], instance=config["INSTANCE"])
        if op == "backup":
            return dict(backup=backup())
        if op == "restore" and re.fullmatch("[a-f0-9]{24}", snapshot_id):
            with (BACKUPS / (snapshot_id + ".db")).open("rb") as src:
                saved = backup()
                print("viawisp:snapshot:" + saved, file=sys.stderr, flush=True)
                try:
                    compose(CURRENT, "stop", "worker", "scheduler", "api", stdout=QUIET)
                    compose(CURRENT, "run", "--rm", "--no-deps", "-T", "api", "python",
                            "maintenance.py", "restore", stdin=src, stdout=QUIET)
                finally:
                    start(CURRENT)
                return dict(restored=snapshot_id, backup=saved)
        if op == "sync":
            request = json.load(sys.stdin)
            if request["expected"] != release_identity() or domain not in (primary(), alias_name()):
                raise ValueError("release_changed")
            return install(domain, request["files"], True, progress=True)
        if op == "upgrade":
            return install(domain, json.load(sys.stdin), True, progress=True)
        if creating:
            if CURRENT.exists():
                raise ValueError("already_deployed")
            pending = ROOT / "initializing"
            pending.write_text(f"{domain} {op} {state['proxy']}")
            files = json.load(sys.stdin)
            staged = ROOT / "staged"
            if state["resume"] and ENV.exists() and staged.is_symlink():
                activate(staged, op == "migrate")
                staged.replace(CURRENT)
                result = dict(installed=True, backup=None)
            else:
                if staged.is_symlink():
                    staged.unlink()
                result = install(domain, files, False, state["proxy"], op == "migrate", progress=True)
            pending.unlink()
            if op == "migrate":
                result["legacy"] = state["legacy"]
            return result
        raise ValueError("unknown_operation")


if __name__ == "__main__":
    os.umask(0o077)
    print(json.dumps(main(*sys.argv[1:])))
