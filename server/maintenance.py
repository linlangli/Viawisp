"""Offline restore or online SQLite snapshot, using a private container pipe."""
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import sys
from tempfile import TemporaryDirectory, NamedTemporaryFile

from cryptography.fernet import Fernet


def router_credentials(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='router_agents'").fetchone():
        return set()
    return set(db.execute("""SELECT a.id,a.sid,b.pid,a.token_hash FROM router_agents a
                             JOIN bindings b ON b.sid=a.sid WHERE a.token_hash IS NOT NULL"""))


def snapshot(directory, key, stream, restore=False):
    live = Path(directory) / "subscriptions.sqlite3"
    with TemporaryDirectory() as folder:
        path = Path(folder) / "snapshot.db"
        if restore:
            with path.open("xb") as target:
                shutil.copyfileobj(stream, target)
        with closing(sqlite3.connect(live.as_uri() + "?mode=rw", uri=True)) as db, closing(sqlite3.connect(path)) as copy:
            if not restore:
                db.backup(copy)
            if copy.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("invalid_snapshot")
            check = copy.execute("SELECT value FROM control_meta WHERE name='key_check'").fetchone()[0]
            if Fernet(key).decrypt(check) != b"pilot-v2":
                raise ValueError("wrong_instance")
            if restore:
                # Never invalidate new links or resurrect deleted/rotated secrets.
                links = "SELECT id,token FROM subscriptions"
                if set(db.execute(links)) != set(copy.execute(links)):
                    raise ValueError("links_changed")
                if router_credentials(db) != router_credentials(copy):
                    raise ValueError("router_credentials_changed")
                # Keep current access across restore, never resurrect a revoked bearer.
                with copy:
                    copy.execute("DELETE FROM control_meta WHERE name IN ('remote_mcp','emergency') OR name GLOB 'client:*'")
                    copy.executemany("INSERT INTO control_meta VALUES(?,?)",
                                     db.execute("SELECT name,value FROM control_meta WHERE name IN ('remote_mcp','emergency') OR name GLOB 'client:*'"))
                copy.backup(db)
            else:
                with path.open("rb") as source:
                    shutil.copyfileobj(source, stream)


def seed(directory, key, stream, verify=False):
    """Validate a legacy snapshot before making it visible to any service."""
    live = Path(directory) / "subscriptions.sqlite3"
    with NamedTemporaryFile(dir=directory) as tmp:
        shutil.copyfileobj(stream, tmp)
        tmp.flush()
        os.fsync(tmp.fileno())
        cipher = Fernet(key)
        with closing(sqlite3.connect(Path(tmp.name).as_uri() + "?mode=ro", uri=True)) as db:
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("invalid_snapshot")
            check = db.execute("SELECT value FROM control_meta WHERE name='key_check'").fetchone()[0]
            if cipher.decrypt(check) != b"pilot-v2":
                raise ValueError("wrong_key")
            for row in db.execute("SELECT secret FROM sources"):
                cipher.decrypt(row[0])
            if db.execute("SELECT 1 FROM jobs WHERE state IN ('queued','running')").fetchone():
                raise ValueError("unfinished_jobs")
            links = list(db.execute("SELECT id,token FROM subscriptions ORDER BY id"))
            if not links:
                raise ValueError("empty_database")
            if verify:
                with closing(sqlite3.connect(live.as_uri() + "?mode=ro", uri=True)) as actual:
                    if actual.execute("SELECT value FROM control_meta WHERE name='key_check'").fetchone()[0] != check:
                        raise ValueError("wrong_instance")
                    if list(actual.execute("SELECT id,token FROM subscriptions ORDER BY id")) != links:
                        raise ValueError("links_changed")
                    return
        # Hard link makes an atomic, exclusive install on the same volume.
        os.link(tmp.name, live)


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1] in ("seed", "verify"):
        seed(os.environ["PILOT_DATA_DIR"], os.environ["PILOT_DATA_KEY"], sys.stdin.buffer, sys.argv[1] == "verify")
        sys.exit(0)
    restore = sys.argv[1] == "restore"
    snapshot(os.environ["PILOT_DATA_DIR"], os.environ["PILOT_DATA_KEY"],
             sys.stdin.buffer if restore else sys.stdout.buffer, restore)
