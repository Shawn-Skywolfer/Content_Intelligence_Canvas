from __future__ import annotations

import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from app.config import Settings


MIGRATIONS = (
    """
    CREATE TABLE IF NOT EXISTS usage_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_visitors (
        visitor_id TEXT PRIMARY KEY,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        first_locale TEXT,
        last_locale TEXT,
        browser_locale TEXT,
        total_tab_sessions INTEGER NOT NULL DEFAULT 0,
        total_counted_uses INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS usage_tab_sessions (
        tab_session_id TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        counted_days INTEGER NOT NULL DEFAULT 0,
        last_bucket_date TEXT,
        locale TEXT,
        browser_locale TEXT,
        client_type TEXT,
        app_version TEXT
    );
    CREATE TABLE IF NOT EXISTS usage_daily_counts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        tab_session_id TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        bucket_date TEXT NOT NULL,
        trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('button_click','day_rollover_visible')),
        trigger_action TEXT,
        view_name TEXT,
        locale TEXT,
        browser_locale TEXT,
        client_type TEXT,
        app_version TEXT,
        client_ts TEXT,
        tz_offset_min INTEGER,
        created_at TEXT NOT NULL,
        UNIQUE(tab_session_id, bucket_date)
    );
    CREATE INDEX IF NOT EXISTS ix_usage_daily_bucket ON usage_daily_counts(bucket_date);
    CREATE INDEX IF NOT EXISTS ix_usage_daily_visitor ON usage_daily_counts(visitor_id, bucket_date);
    CREATE TABLE IF NOT EXISTS usage_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        reason TEXT,
        actor TEXT,
        created_at TEXT NOT NULL
    );
    """,
)

_write_lock = threading.RLock()
_initialized: set[Path] = set()


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _database_path(settings: Settings) -> Path:
    return settings.analytics_db_path.expanduser().resolve()


def _connect(settings: Settings) -> sqlite3.Connection:
    connection = sqlite3.connect(_database_path(settings), timeout=5)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=NORMAL")
    connection.execute("PRAGMA busy_timeout=5000")
    connection.execute("PRAGMA foreign_keys=ON")
    return connection


def ensure_initialized(settings: Settings) -> None:
    path = _database_path(settings)
    with _write_lock:
        if path in _initialized and path.exists():
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        connection = _connect(settings)
        try:
            for migration in MIGRATIONS:
                connection.executescript(migration)
            now = utc_now()
            base = str(settings.parsed_initial_usage_base)
            seeds = {
                "base_count": base,
                "base_default": base,
                "db_created_at": now,
                "token_version": "1",
                "schema_version": "1",
            }
            connection.executemany(
                """INSERT INTO usage_settings(key, value, updated_at) VALUES(?, ?, ?)
                   ON CONFLICT(key) DO NOTHING""",
                [(key, value, now) for key, value in seeds.items()],
            )
            connection.execute("PRAGMA user_version=1")
            connection.commit()
            _initialized.add(path)
        finally:
            connection.close()


@contextmanager
def write_tx(settings: Settings) -> Iterator[sqlite3.Connection]:
    ensure_initialized(settings)
    for attempt in range(6):
        connection: sqlite3.Connection | None = None
        try:
            with _write_lock:
                connection = _connect(settings)
                connection.execute("BEGIN IMMEDIATE")
                yield connection
                connection.commit()
            return
        except sqlite3.OperationalError as exc:
            if connection is not None:
                connection.rollback()
            if "locked" not in str(exc).lower() and "busy" not in str(exc).lower():
                raise
            if attempt == 5:
                raise
            time.sleep(0.05 * (attempt + 1))
        finally:
            if connection is not None:
                connection.close()


def fetch_one(settings: Settings, query: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    rows = fetch_all(settings, query, params)
    return rows[0] if rows else None


def fetch_all(settings: Settings, query: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    ensure_initialized(settings)
    for attempt in range(6):
        connection = _connect(settings)
        try:
            return [dict(row) for row in connection.execute(query, params).fetchall()]
        except sqlite3.OperationalError as exc:
            if ("locked" not in str(exc).lower() and "busy" not in str(exc).lower()) or attempt == 5:
                raise
            time.sleep(0.05 * (attempt + 1))
        finally:
            connection.close()
    return []


def get_setting(settings: Settings, key: str, default: str | None = None) -> str | None:
    row = fetch_one(settings, "SELECT value FROM usage_settings WHERE key=?", (key,))
    return str(row["value"]) if row is not None else default


def get_base_count(settings: Settings) -> int:
    return int(get_setting(settings, "base_count", "0") or 0)


def checkpoint(settings: Settings) -> None:
    path = _database_path(settings)
    if not path.exists():
        return
    with _write_lock:
        connection = _connect(settings)
        try:
            connection.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
        finally:
            connection.close()
