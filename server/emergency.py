"""Optional VLESS/WS listener behind the existing HTTPS gateway.

Keep the private key out of publications, logs, worker inputs and API summaries.
Only the downloaded copy gets a per-link credential. The standalone admin export needs no
upstream subscription.
"""
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading
import time
import uuid

from fastapi import HTTPException
import yaml

from extensions import SCENES
from subscriptions import PROFILE_LIMIT

NAME = "🆘 Viawisp 应急节点"
PATH = "/viawisp-emergency"
PORT = 8767
EXPORT = "standalone"
AUTO = SCENES["home"]["group"]
MEASURE = SCENES["home"]["preferred"]
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
DUMPER = getattr(yaml, "CSafeDumper", yaml.SafeDumper)
# Require successful resolution to a public IPv4 before allowing DIRECT.
DENY = ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
        "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
        "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3")


def credential(seed, token):
    return str(uuid.UUID(bytes=hmac.digest(seed, token.encode(), "sha256")[:16], version=4))


def proxy(host, seed, token):
    return {"name": NAME, "type": "vless", "server": host, "port": 443, "tls": True,
            "uuid": credential(seed, token), "network": "ws", "ws-opts": {"path": PATH},
            "udp": True, "skip-cert-verify": False}


def standalone(node):
    return {"mode": "rule", "allow-lan": False, "proxies": [node],
            "proxy-groups": [{"name": "Proxies", "type": "select", "proxies": [NAME]}],
            "rules": ["MATCH,Proxies"]}


def is_emergency(node):
    return (node.get("type") == "vless" and node.get("name", "").startswith(NAME)
            and (node.get("ws-opts") or {}).get("path") == PATH)


def render(body, node):
    """Keep all upstream indices. Never race the emergency node in a url-test."""
    # Preserve scalar tags and values in credentials, DNS and rules. In
    # particular, a YAML 1.1 loader could otherwise rewrite a password like ON.
    root = yaml.compose(body, Loader=LOADER)
    sections = {key.value: value for key, value in root.value}
    nodes = sections["proxies"]
    names = [next(v.value for k, v in item.value if k.value == "name") for item in nodes.value]
    original = sections.get("proxy-groups")
    if original is None:
        original = yaml.compose("[]", Loader=LOADER)
        root.value.append((yaml.compose("proxy-groups", Loader=LOADER), original))
    groups = yaml.load(yaml.serialize(original, Dumper=DUMPER), Loader=LOADER)
    taken = set(names) | {g["name"] for g in groups}

    def reserve(name):
        while name in taken:
            name += "·"
        taken.add(name)
        return name

    label = reserve(NAME)
    nodes.value.append(yaml.compose(json.dumps(dict(node, name=label), ensure_ascii=False), Loader=LOADER))
    extra = []
    for group in groups:
        members = group.get("proxies", [])
        if not members or group.get("hidden") or members == ["REJECT"]:
            continue
        members = group["proxies"] = list(members)
        kind = group["type"]
        if kind == "select":
            # Preserve manual choices, including DIRECT and explicit rejections.
            if any(n in taken for n in members):
                members.append(label)
        elif kind == "fallback":
            members.append(label)
        elif kind == "url-test":
            # Keep the test at its original index for router measurements.
            # A second, ordered group holds the public name used by rules.
            name = group["name"]
            sampler = reserve(MEASURE if name == AUTO else name + " · 线路测速")
            group.update(name=sampler, hidden=True)
            fallback = {k: group[k] for k in ("url", "interval", "timeout", "expected-status") if k in group}
            fallback.update(name=name, type="fallback", lazy=False,
                            proxies=[sampler, *members, label])
            extra.append(fallback)
    groups.extend(extra)
    # Older policies may use a manual primary group with no automatic choice.
    primary = next((g for g in groups if g["name"] == "Proxies" and g["type"] == "select"), None)
    if primary and primary.get("proxies") and primary["proxies"][0] in names:
        automatic = reserve("Viawisp 自动回退")
        ordinary = [n for n in primary["proxies"] if n in names]
        groups.append(dict(name=automatic, type="fallback", proxies=[*ordinary, label], lazy=False,
                           url="https://www.gstatic.com/generate_204", interval=300))
        primary["proxies"].insert(0, automatic)
    original.value = yaml.compose(json.dumps(groups, ensure_ascii=False), Loader=LOADER).value
    doc = yaml.serialize(root, Dumper=DUMPER, allow_unicode=True, width=4096)
    if len(doc.encode()) > PROFILE_LIMIT:
        raise ValueError("delivery_limit")
    return doc


def deliver(cipher, body, token, encrypted):
    if not encrypted:
        return body
    try:
        host = os.environ["VIAWISP_NODE_HOST"]
        return render(body, proxy(host, cipher.decrypt(encrypted), token))
    except (KeyError, TypeError, ValueError, AttributeError, IndexError, StopIteration, yaml.YAMLError):
        # An incompatible legacy document must not take down its download.
        return body


def install_view(db, cipher):
    # One connection-local delivery view for downloads AND device/router hashes.
    # The persisted v1 view and all upstream measurements stay credential-free.
    db.create_function("emergency_delivery", 3, lambda *args: deliver(cipher, *args))
    db.execute("""CREATE TEMP VIEW delivered_subscriptions AS
                 SELECT s.id,s.token,s.paused,
                   CASE WHEN s.paused=0 AND b.sid IS NOT NULL AND m.value IS NOT NULL
                     THEN emergency_delivery(s.profile,s.token,m.value) ELSE s.profile END AS profile
                 FROM main.served_subscriptions s LEFT JOIN bindings b ON s.id=b.sid
                 LEFT JOIN control_meta m ON m.name='emergency'""")


def edition(db, sid, body):
    row = db.execute("""SELECT emergency_delivery(?,token,(SELECT value FROM control_meta WHERE name='emergency'))
                        FROM subscriptions WHERE id=?""", (body, sid)).fetchone()
    return row[0] if row else None


def listener(users):
    # The unencrypted hop is confined to the Compose network / local reverse
    # proxy. Public clients always verify the gateway's HTTPS certificate.
    return {"log-level": "silent", "ipv6": False, "mode": "rule",
            "listeners": [{"name": "viawisp", "type": "vless", "port": PORT,
                           "listen": "0.0.0.0", "ws-path": PATH, "allow-insecure": True,
                           "users": [{"username": str(i), "uuid": uid} for i, uid in enumerate(users)]}],
            "rules": ["DST-PORT,25,REJECT", "IP-CIDR6,::/0,REJECT,no-resolve",
                      *(f"IP-CIDR,{net},REJECT" for net in DENY),
                      "IP-CIDR,0.0.0.0/0,DIRECT", "MATCH,REJECT"]}


def ready():
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=1)
    try:
        conn.request("GET", PATH, headers={"Upgrade": "websocket", "Connection": "Upgrade",
                     "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13"})
        return conn.getresponse().status == 101
    except (OSError, http.client.HTTPException):
        return False
    finally:
        conn.close()


class Gateway:
    """One child in the API container. Fail closed on lost state or revocation."""
    def __init__(self, store):
        self.store = store
        self.host = os.getenv("VIAWISP_NODE_HOST")
        self.lock = threading.Lock()
        self.shutdown = threading.Event()
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.process = None
        self.users = ()

    def stop(self):
        if self.process:
            self.process.terminate()
            try:
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process = None
        self.users = ()

    def sync(self, users):
        if not users:
            self.stop()
            return
        if users == self.users and self.process.poll() is None and ready():
            return
        self.stop()
        with tempfile.TemporaryDirectory(prefix="viawisp-node-") as directory:
            Path(directory, "config.yaml").write_text(json.dumps(listener(users)))
            self.process = subprocess.Popen([os.getenv("MIHOMO_CORE", "/usr/local/bin/mihomo"), "-d", directory],
                                            env={"HOME": directory}, stdout=subprocess.DEVNULL,
                                            stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
            for _ in range(50):
                time.sleep(.05)
                if self.process.poll() is not None:
                    break
                if ready():
                    self.users = users
                    return
        self.stop()
        raise HTTPException(503, "listener_unavailable")

    def state(self, db):
        record = db.execute("SELECT value FROM control_meta WHERE name='emergency'").fetchone()
        seed = self.store.cipher.decrypt(record[0]) if record else None
        tokens = [r[0] for r in db.execute("""SELECT token FROM subscriptions JOIN bindings ON sid=id
                                               WHERE paused=0 ORDER BY id""")]
        revision = hashlib.sha256(json.dumps([self.host, seed and seed.hex(), tokens]).encode()).hexdigest()
        users = tuple(credential(seed, token) for token in [EXPORT, *tokens]) if seed else ()
        return dict(enabled=bool(seed), host=self.host, subscriptions=len(tokens), revision=revision), users

    def watch(self):
        while not self.shutdown.is_set():
            with self.lock:
                try:
                    with self.store.transaction(False) as db:
                        if not db.execute("SELECT 1 FROM control_meta WHERE name='emergency'").fetchone():
                            users = ()
                        else:
                            _, users = self.state(db)
                    self.sync(users)
                except Exception:
                    self.stop()
            self.shutdown.wait(3)

    def close(self):
        self.shutdown.set()
        self.thread.join()
        self.stop()

    def status(self):
        with self.lock, self.store.transaction(False) as db:
            info, users = self.state(db)
            return dict(info, ready=bool(users and users == self.users and self.process.poll() is None and ready()))

    def change(self, data):
        if not data.confirm or not self.host or not self.thread.is_alive():
            raise HTTPException(409, "gateway_required")
        with self.lock:
            try:
                with self.store.transaction() as db:
                    info, _ = self.state(db)
                    if data.revision != info["revision"] or info["enabled"] == (data.action == "enable"):
                        raise HTTPException(409, "emergency_changed")
                    db.execute("DELETE FROM control_meta WHERE name='emergency'")
                    if data.action != "disable":
                        db.execute("INSERT INTO control_meta VALUES('emergency',?)",
                                   (self.store.cipher.encrypt(secrets.token_bytes(32)),))
                    info, users = self.state(db)
                    self.sync(users)
            except Exception:
                with self.store.transaction(False) as db:
                    _, original = self.state(db)
                self.sync(original)
                raise
        return dict(info, ready=bool(users))

    def export(self):
        with self.lock, self.store.transaction(False) as db:
            row = db.execute("SELECT value FROM control_meta WHERE name='emergency'").fetchone()
            if not row or not self.users or self.process.poll() is not None or not ready():
                raise HTTPException(409, "emergency_not_ready")
            node = proxy(self.host, self.store.cipher.decrypt(row[0]), EXPORT)
            if node["uuid"] != self.users[0]:
                raise HTTPException(409, "emergency_changed")
            return standalone(node)
