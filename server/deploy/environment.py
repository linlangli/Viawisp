#!/usr/bin/python3 -I
"""Root-owned deployment helper. Accept only the four application credentials."""
import base64
import json
import os
from pathlib import Path
import re
import sys
import tempfile

ROOT = Path("/etc/mihomo-pilot-subscriptions")
ADMIN = "PILOT_SUBSCRIPTION_ADMIN_KEY"
OPERATOR = "PILOT_OPERATOR_KEY"
DATA = "PILOT_DATA_KEY"
PROXY = "PROXYCHECK_API_KEY"
FILES = ("admin.env", "control.env")


def validate(values):
    if not isinstance(values, dict) or set(values) != {ADMIN, OPERATOR, DATA, PROXY}:
        raise ValueError("unexpected input")
    if not all(isinstance(v, str) for v in values.values()):
        raise ValueError("invalid type")
    if values[ADMIN] == values[OPERATOR] or not all(
        re.fullmatch(r"[A-Za-z0-9_-]{43}", values[name]) for name in (ADMIN, OPERATOR)
    ):
        raise ValueError("invalid role keys")
    data = values[DATA]
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}=", data) or base64.urlsafe_b64encode(
        base64.urlsafe_b64decode(data)).decode() != data:
        raise ValueError("invalid data key")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{0,256}", values[PROXY]):
        raise ValueError("invalid proxycheck key")


def replace(path, text):
    with tempfile.NamedTemporaryFile("w", dir=ROOT, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def merge(text, changes):
    kept = []
    seen = set()
    for line in text.splitlines():
        name, sep, value = line.partition("=")
        name = name.strip()
        if name not in changes or not sep:
            kept.append(line)
            continue
        if name in seen:
            raise ValueError("duplicate setting")
        seen.add(name)
        if name == DATA and value.strip().strip("\"'") != changes[DATA]:
            raise ValueError("data key mismatch")
    if DATA in changes and DATA not in seen and text.strip():
        raise ValueError("existing control file has no data key")
    return "".join(line + "\n" for line in kept) + "".join(f"{k}={v}\n" for k, v in changes.items())


def finish(rollback):
    backup = ROOT / ".pilot-previous"
    if rollback:
        originals = json.loads(backup.read_text())
        for name in FILES:
            if originals[name] is None:
                (ROOT / name).unlink(missing_ok=True)
            else:
                replace(ROOT / name, originals[name])
    backup.unlink()


def apply(values):
    validate(values)
    backup = ROOT / ".pilot-previous"
    if backup.exists():
        raise ValueError("previous transaction pending")
    originals = {}
    for name in FILES:
        path = ROOT / name
        if path.is_symlink():
            raise ValueError("refusing linked environment")
        originals[name] = path.read_text() if path.exists() else None
    control = {OPERATOR: values[OPERATOR], DATA: values[DATA]}
    if values[PROXY]:
        control[PROXY] = values[PROXY]
    updated = {
        "admin.env": merge(originals["admin.env"] or "", {ADMIN: values[ADMIN]}),
        "control.env": merge(originals["control.env"] or "", control),
    }
    replace(backup, json.dumps(originals))
    try:
        for name, text in updated.items():
            replace(ROOT / name, text)
    except BaseException:
        finish(True)
        raise


if __name__ == "__main__":
    import fcntl
    os.umask(0o077)
    try:
        if os.geteuid() or ROOT.is_symlink() or ROOT.stat().st_uid or ROOT.stat().st_mode & 0o022:
            raise ValueError("unsafe deployment directory")
        with (ROOT / ".pilot-lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if sys.argv[1:] == ["apply"]:
                apply(json.loads(sys.stdin.buffer.read(4096)))
            elif sys.argv[1:] in (["commit"], ["rollback"]):
                finish(sys.argv[1] == "rollback")
            else:
                raise ValueError("invalid command")
    except Exception:
        sys.exit("Environment update failed. Check permissions, key formats, data key and pending transaction.")
