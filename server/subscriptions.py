#!/usr/bin/env python3
"""Store and serve published Mihomo profiles behind an HTTPS reverse proxy."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import unicodedata
import uuid

API = "/api/v1/subscriptions"
ENTRY = re.compile(API + r"/([a-f0-9]{32})")
DOWNLOAD = re.compile(r"/subscriptions/([A-Za-z0-9_-]{43})\.yaml")
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
PROFILE_LIMIT = 20 * 1024**2
BODY_LIMIT = 2 * PROFILE_LIMIT


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class RequestError(Exception):
    def __init__(self, status):
        self.status = status


class SubscriptionStore:
    managed_view = 'served_subscriptions'

    def __init__(self, directory):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "subscriptions.sqlite3"
        with closing(self.connect()) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS subscriptions (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL UNIQUE,
                    token TEXT NOT NULL UNIQUE,
                    profile TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(subscriptions)")}
            if "paused" not in columns:
                db.execute("ALTER TABLE subscriptions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0")
            if "publisher" not in columns:
                db.execute("ALTER TABLE subscriptions ADD COLUMN publisher TEXT")
        self.path.chmod(0o600)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    def list_entries(self):
        with closing(self.connect()) as db:
            return [dict(row) for row in db.execute(
                "SELECT id, name, updated_at, paused, publisher FROM subscriptions ORDER BY name"
            )]

    def create(self, name, profile):
        entry = {
            "id": uuid.uuid4().hex,
            "name": name,
            "token": secrets.token_urlsafe(32),
            "updated_at": timestamp(),
        }
        try:
            with closing(self.connect()) as db, db:
                db.execute("""
                    INSERT INTO subscriptions (id, name, token, profile, updated_at)
                    VALUES (:id, :name, :token, :profile, :updated_at)
                """, {**entry, "profile": profile})
        except sqlite3.IntegrityError:
            raise RequestError(409) from None
        return entry

    def get(self, entry_id):
        with closing(self.connect()) as db:
            entry = db.execute(
                "SELECT id, name, token, updated_at FROM subscriptions WHERE id = ?", (entry_id,)
            ).fetchone()
        if entry is None:
            raise RequestError(404)
        return dict(entry)

    def update(self, entry_id, profile):
        with closing(self.connect()) as db, db:
            result = db.execute("""
                UPDATE subscriptions SET profile = ?, updated_at = ? WHERE id = ?
            """, (profile, timestamp(), entry_id))
            if not result.rowcount:
                raise RequestError(404)

    def delete(self, entry_id):
        with closing(self.connect()) as db, db:
            result = db.execute("DELETE FROM subscriptions WHERE id = ?", (entry_id,))
            if not result.rowcount:
                raise RequestError(404)

    def change(self, entry_id, data):
        action = data.get("action")
        with closing(self.connect()) as db, db:
            if action in ("pause", "resume"):
                result = db.execute("UPDATE subscriptions SET paused=? WHERE id=?", (int(action == "pause"), entry_id))
            elif action == "rotate":
                result = db.execute("UPDATE subscriptions SET token=? WHERE id=?", (secrets.token_urlsafe(32), entry_id))
            elif action in ("subscribe", "unsubscribe"):
                owner = data.get("publisher")
                if not isinstance(owner, str) or not re.fullmatch(r"[0-9a-f]{64}", owner):
                    raise RequestError(400)
                result = db.execute("UPDATE subscriptions SET publisher=? WHERE id=?",
                                    (owner if action == "subscribe" else None, entry_id))
            else:
                raise RequestError(400)
            if not result.rowcount:
                raise RequestError(404)

    def refresh(self, publisher, profile):
        with closing(self.connect()) as db, db:
            return db.execute("UPDATE subscriptions SET profile=?, updated_at=? WHERE publisher=? AND paused=0",
                              (profile, timestamp(), publisher)).rowcount

    def download(self, token):
        with closing(self.connect()) as db:
            # The standalone v1 download service may share a managed v2 database.
            managed = db.execute("SELECT 1 FROM sqlite_master WHERE type='view' AND name='served_subscriptions'").fetchone()
            query = (f"SELECT profile FROM {self.managed_view} WHERE token=? AND paused=0" if managed else
                     "SELECT profile FROM subscriptions WHERE token=? AND paused=0")
            entry = db.execute(query, (token,)).fetchone()
        if entry is None:
            raise RequestError(404)
        return entry["profile"]


class SubscriptionHandler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(20)
        super().setup()

    def log_message(self, *_args):
        # Request paths contain subscription secrets.
        pass

    def reply(self, status, body=b"", content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if body:
            self.send_header("Content-Type", content_type)
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def reply_json(self, status, payload):
        self.reply(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"))

    def read_payload(self, profile_required=True):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(415)
        if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1:
            raise RequestError(400)
        size = self.headers["Content-Length"]
        if not re.fullmatch(r"[0-9]{1,9}", size) or int(size) < 1:
            raise RequestError(400)
        if int(size) > BODY_LIMIT:
            raise RequestError(413)
        try:
            data = json.loads(self.rfile.read(int(size)).decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError
            if not profile_required:
                return data
            profile = data["yaml"]
            if not isinstance(profile, str) or not profile.strip():
                raise ValueError
            if len(profile.encode("utf-8")) > PROFILE_LIMIT:
                raise RequestError(413)
            return data
        except (ValueError, TypeError, KeyError, RecursionError):
            raise RequestError(400) from None

    def dispatch(self):
        try:
            public = DOWNLOAD.fullmatch(self.path)
            if public and self.command in ("GET", "HEAD"):
                profile = self.server.store.download(public[1])
                self.reply(200, profile.encode("utf-8"), "application/yaml; charset=utf-8")
                return

            entry = ENTRY.fullmatch(self.path)
            if self.path != API and not entry:
                raise RequestError(404)
            supplied = self.headers.get("Authorization", "").encode("latin-1")
            if not hmac.compare_digest(supplied, self.server.authorization):
                raise RequestError(401)
            self.dispatch_admin(entry[1] if entry else None)
        except RequestError as error:
            self.reply_json(error.status, {"error": error.status})
        except sqlite3.Error:
            self.reply_json(503, {"error": 503})
        except (TimeoutError, ConnectionError):
            pass

    def dispatch_admin(self, entry_id):
        store = self.server.store
        if self.command == "PATCH" and entry_id:
            store.change(entry_id, self.read_payload(False))
            self.reply(204)
        elif self.command == "PUT" and not entry_id:
            data = self.read_payload()
            publisher = data.get("publisher")
            if not isinstance(publisher, str) or not re.fullmatch(r"[0-9a-f]{64}", publisher):
                raise RequestError(400)
            self.reply_json(200, {"updated": store.refresh(publisher, data["yaml"])})
        elif self.command == "GET":
            self.reply_json(200, store.get(entry_id) if entry_id else store.list_entries())
        elif self.command == "POST" and entry_id is None:
            data = self.read_payload()
            name = data.get("name")
            if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 80
                    or any(unicodedata.category(char) in {"Cc", "Cs"} for char in name)):
                raise RequestError(400)
            self.reply_json(201, store.create(name.strip(), data["yaml"]))
        elif self.command == "PUT" and entry_id:
            store.update(entry_id, self.read_payload()["yaml"])
            self.reply(204)
        elif self.command == "DELETE" and entry_id:
            store.delete(entry_id)
            self.reply(204)
        else:
            raise RequestError(405)

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = dispatch


def make_server(port, directory, key):
    if not TOKEN.fullmatch(key):
        raise ValueError("PILOT_SUBSCRIPTION_ADMIN_KEY must be a 43-character URL-safe token")
    store = SubscriptionStore(directory)
    server = ThreadingHTTPServer(("127.0.0.1", port), SubscriptionHandler)
    server.store = store
    server.authorization = ("Bearer " + key).encode("ascii")
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data-dir", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        with make_server(args.port, args.data_dir, os.environ.get("PILOT_SUBSCRIPTION_ADMIN_KEY", "")) as server:
            print(f"Listening on 127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
    except ValueError as error:
        parser.error(str(error))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
