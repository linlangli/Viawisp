"""Admin-only, single-source diagnostics. No job, publishing or cache access."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time

from fastapi import HTTPException
from build_diagnostics import source_stats

ROOT = Path(__file__).resolve().parents[1]
SLOTS = threading.BoundedSemaphore(2)


def safe_trace(row):
    if not isinstance(row, dict):
        return {}
    out = {}
    for key, choices in (
        ("stage", ("prepare", "request", "dns", "connect", "tls", "read", "http", "redirect", "parse", "proxies")),
        ("client", ("unknown", "mihomo", "clash.meta")),
        ("response", ("unknown", "html", "json", "yaml", "text", "other")),
    ):
        if row.get(key) in choices:
            out[key] = row[key]
    for key, low, high in (("attempts", 0, 2), ("redirects", 0, 10),
                            ("first_status", 100, 599), ("http_status", 100, 599)):
        if type(row.get(key)) is int and low <= row[key] <= high:
            out[key] = row[key]
    return out


def probe(url):
    if not SLOTS.acquire(blocking=False):
        raise HTTPException(409, "diagnosis_busy")
    try:
        env = {k: os.environ[k] for k in ("PATH", "SSL_CERT_FILE", "MIHOMO_CORE") if k in os.environ}
        env.update(LANG="C.UTF-8", RUBYOPT="-EUTF-8:UTF-8")
        run = subprocess.run(["ruby", str(ROOT / "lib/source_request.rb")], input=url, env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             timeout=15, check=True)
        row = json.loads(run.stdout)
        result = safe_trace(row)
        if not result.get("stage"):
            raise ValueError()
        agent = row.get("user_agent")
        if isinstance(agent, str) and re.fullmatch(r"mihomo/[0-9][a-zA-Z0-9._-]{0,48}", agent):
            result["user_agent"] = agent
        error = source_stats({"fetch_error": row.get("error")}).get("fetch_error")
        if error:
            result["error"] = error
        result["usable_format"] = row.get("usable_format") is True and not error
        return result
    except subprocess.TimeoutExpired:
        return dict(error="source_timeout", usable_format=False)
    except (ValueError, OSError, subprocess.SubprocessError):
        raise HTTPException(502, "diagnosis_unavailable") from None
    finally:
        SLOTS.release()


def diagnose(store, sid, request):
    with store.transaction(False) as db:
        row = db.execute("""SELECT p.spec, s.name, s.secret FROM bindings b
            JOIN profiles p ON p.id=b.pid JOIN sources s ON s.id=? WHERE b.sid=?""",
                         (request.source_id, sid)).fetchone()
        if not row or request.source_id not in json.loads(row["spec"])["sources"]:
            raise HTTPException(409, "source_not_bound")
        if request.router_id and not db.execute(
                "SELECT 1 FROM router_agents WHERE id=? AND sid=? AND revoked IS NULL",
                (request.router_id, sid)).fetchone():
            raise HTTPException(409, "router_not_bound")
        revision = hashlib.sha256(row["secret"]).hexdigest()
        if not request.confirm:
            return dict(name=row["name"], revision=revision)
        if request.revision != revision or bool(request.router_id) != bool(request.url_digest):
            raise HTTPException(409, "diagnosis_changed")
        url = store.cipher.decrypt(row["secret"])
        if request.url_digest and not hmac.compare_digest(request.url_digest, hashlib.sha256(url).hexdigest()):
            raise HTTPException(409, "source_mismatch")
    return dict(checked_at=int(time.time()), server=probe(url))
