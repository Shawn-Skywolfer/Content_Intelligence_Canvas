from __future__ import annotations

import csv
import io
import sqlite3
from datetime import date, datetime, timedelta, timezone
from typing import Any

from app.config import Settings
from app.repositories import analytics as repository
from app.schemas.analytics import UsageLocaleRequest, UsageTrackRequest


_EVENT_FIELDS = (
    "event_id", "tab_session_id", "visitor_id", "bucket_date", "trigger_kind",
    "trigger_action", "view_name", "locale", "browser_locale", "client_type",
    "app_version", "client_ts", "tz_offset_min", "created_at",
)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _bucket_date(settings: Settings) -> date:
    return (_now() + timedelta(minutes=settings.stats_tz_offset_minutes)).date()


def _date_key(settings: Settings) -> str:
    return _bucket_date(settings).isoformat()


def _count(settings: Settings, query: str, params: tuple[Any, ...] = ()) -> int:
    row = repository.fetch_one(settings, query, params)
    return int(next(iter(row.values()))) if row else 0


def _total_uses(db: sqlite3.Connection) -> int:
    base = db.execute("SELECT value FROM usage_settings WHERE key='base_count'").fetchone()
    counted = db.execute("SELECT COUNT(*) FROM usage_daily_counts").fetchone()[0]
    return int(base[0] if base else 0) + int(counted)


def track_usage(settings: Settings, payload: UsageTrackRequest) -> dict[str, Any]:
    now = repository.utc_now()
    bucket_date = _date_key(settings)
    event_id = payload.event_id
    with repository.write_tx(settings) as db:
        db.execute(
            """INSERT INTO usage_visitors(
                   visitor_id,first_seen_at,last_seen_at,first_locale,last_locale,browser_locale
               ) VALUES(?,?,?,?,?,?)
               ON CONFLICT(visitor_id) DO UPDATE SET
                   last_seen_at=excluded.last_seen_at,
                   last_locale=COALESCE(excluded.last_locale,usage_visitors.last_locale),
                   browser_locale=COALESCE(excluded.browser_locale,usage_visitors.browser_locale)""",
            (payload.visitor_id, now, now, payload.locale, payload.locale, payload.browser_locale),
        )
        inserted_session = db.execute(
            """INSERT INTO usage_tab_sessions(
                   tab_session_id,visitor_id,first_seen_at,last_seen_at,locale,browser_locale,client_type,app_version
               ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tab_session_id) DO NOTHING""",
            (
                payload.tab_session_id, payload.visitor_id, now, now, payload.locale,
                payload.browser_locale, payload.client_type, payload.app_version,
            ),
        ).rowcount
        if inserted_session:
            db.execute(
                "UPDATE usage_visitors SET total_tab_sessions=total_tab_sessions+1 WHERE visitor_id=?",
                (payload.visitor_id,),
            )
        else:
            db.execute(
                """UPDATE usage_tab_sessions SET last_seen_at=?,
                       locale=COALESCE(?,locale),browser_locale=COALESCE(?,browser_locale),
                       client_type=COALESCE(?,client_type),app_version=COALESCE(?,app_version)
                   WHERE tab_session_id=?""",
                (
                    now, payload.locale, payload.browser_locale, payload.client_type,
                    payload.app_version, payload.tab_session_id,
                ),
            )
        counted = db.execute(
            """INSERT INTO usage_daily_counts(
                   event_id,tab_session_id,visitor_id,bucket_date,trigger_kind,trigger_action,view_name,
                   locale,browser_locale,client_type,app_version,client_ts,tz_offset_min,created_at
               ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
            (
                event_id, payload.tab_session_id, payload.visitor_id, bucket_date, payload.trigger_kind,
                payload.trigger_action, payload.view_name, payload.locale, payload.browser_locale,
                payload.client_type, payload.app_version, payload.client_ts, payload.tz_offset_min, now,
            ),
        ).rowcount > 0
        if counted:
            db.execute(
                """UPDATE usage_tab_sessions SET counted_days=counted_days+1,last_bucket_date=?
                   WHERE tab_session_id=?""",
                (bucket_date, payload.tab_session_id),
            )
            db.execute(
                "UPDATE usage_visitors SET total_counted_uses=total_counted_uses+1 WHERE visitor_id=?",
                (payload.visitor_id,),
            )
        total = _total_uses(db)
    return {
        "ok": True,
        "counted": counted,
        "result": "counted" if counted else "duplicate_tab_day",
        "bucket_date": bucket_date,
        "total_uses": total,
    }


def sync_locale(settings: Settings, payload: UsageLocaleRequest) -> dict[str, Any]:
    now = repository.utc_now()
    with repository.write_tx(settings) as db:
        db.execute(
            """INSERT INTO usage_visitors(visitor_id,first_seen_at,last_seen_at,first_locale,last_locale,browser_locale)
               VALUES(?,?,?,?,?,?) ON CONFLICT(visitor_id) DO UPDATE SET
                   last_seen_at=excluded.last_seen_at,last_locale=excluded.last_locale,
                   browser_locale=COALESCE(excluded.browser_locale,usage_visitors.browser_locale)""",
            (payload.visitor_id, now, now, payload.locale, payload.locale, payload.browser_locale),
        )
        inserted = db.execute(
            """INSERT INTO usage_tab_sessions(
                   tab_session_id,visitor_id,first_seen_at,last_seen_at,locale,browser_locale,client_type,app_version
               ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tab_session_id) DO NOTHING""",
            (
                payload.tab_session_id, payload.visitor_id, now, now, payload.locale,
                payload.browser_locale, payload.client_type, payload.app_version,
            ),
        ).rowcount
        if inserted:
            db.execute(
                "UPDATE usage_visitors SET total_tab_sessions=total_tab_sessions+1 WHERE visitor_id=?",
                (payload.visitor_id,),
            )
        else:
            db.execute(
                """UPDATE usage_tab_sessions SET last_seen_at=?,locale=?,browser_locale=COALESCE(?,browser_locale),
                       client_type=COALESCE(?,client_type),app_version=COALESCE(?,app_version) WHERE tab_session_id=?""",
                (
                    now, payload.locale, payload.browser_locale, payload.client_type,
                    payload.app_version, payload.tab_session_id,
                ),
            )
        total = _total_uses(db)
    return {"ok": True, "counted": False, "total_uses": total}


def get_summary(settings: Settings) -> dict[str, Any]:
    base = repository.get_base_count(settings)
    counted = _count(settings, "SELECT COUNT(*) FROM usage_daily_counts")
    return {
        "total_uses": base + counted,
        "base_count": base,
        "counted_uses": counted,
        "generated_at": repository.utc_now(),
    }


def _period_stats(settings: Settings, start: str, end: str) -> dict[str, int]:
    row = repository.fetch_one(
        settings,
        """SELECT COUNT(*) AS uses,COUNT(DISTINCT visitor_id) AS unique_visitors,
                  COUNT(DISTINCT tab_session_id) AS tab_sessions,
                  SUM(CASE WHEN trigger_kind='button_click' THEN 1 ELSE 0 END) AS button_clicks,
                  SUM(CASE WHEN trigger_kind='day_rollover_visible' THEN 1 ELSE 0 END) AS day_rollovers
           FROM usage_daily_counts WHERE bucket_date BETWEEN ? AND ?""",
        (start, end),
    ) or {}
    return {key: int(row.get(key) or 0) for key in (
        "uses", "unique_visitors", "tab_sessions", "button_clicks", "day_rollovers"
    )}


def _month_start(value: date, offset: int) -> date:
    index = value.year * 12 + value.month - 1 - offset
    return date(index // 12, index % 12 + 1, 1)


def get_stats(settings: Settings, days: int = 30, months: int = 12) -> dict[str, Any]:
    today = _bucket_date(settings)
    today_key = today.isoformat()
    week_start = (today - timedelta(days=6)).isoformat()
    month_window_start = (today - timedelta(days=29)).isoformat()
    summary = get_summary(settings)
    dau = _count(settings, "SELECT COUNT(DISTINCT visitor_id) FROM usage_daily_counts WHERE bucket_date=?", (today_key,))
    wau = _count(
        settings, "SELECT COUNT(DISTINCT visitor_id) FROM usage_daily_counts WHERE bucket_date BETWEEN ? AND ?",
        (week_start, today_key),
    )
    mau = _count(
        settings, "SELECT COUNT(DISTINCT visitor_id) FROM usage_daily_counts WHERE bucket_date BETWEEN ? AND ?",
        (month_window_start, today_key),
    )
    totals = {
        **summary,
        "today_uses": _count(settings, "SELECT COUNT(*) FROM usage_daily_counts WHERE bucket_date=?", (today_key,)),
        "dau": dau,
        "wau": wau,
        "mau": mau,
        "unique_visitors": _count(settings, "SELECT COUNT(*) FROM usage_visitors"),
        "total_tab_sessions": _count(settings, "SELECT COUNT(*) FROM usage_tab_sessions"),
        "dau_mau_ratio": round(dau / mau, 4) if mau else 0,
    }
    periods = {
        "today": _period_stats(settings, today_key, today_key),
        "last_7_days": _period_stats(settings, week_start, today_key),
        "last_30_days": _period_stats(settings, month_window_start, today_key),
    }
    daily_start = today - timedelta(days=days - 1)
    daily_rows = repository.fetch_all(
        settings,
        """SELECT bucket_date AS date,COUNT(*) AS uses,COUNT(DISTINCT visitor_id) AS dau,
                  COUNT(DISTINCT tab_session_id) AS tab_sessions,
                  SUM(CASE WHEN trigger_kind='button_click' THEN 1 ELSE 0 END) AS button_clicks,
                  SUM(CASE WHEN trigger_kind='day_rollover_visible' THEN 1 ELSE 0 END) AS day_rollovers
           FROM usage_daily_counts WHERE bucket_date BETWEEN ? AND ? GROUP BY bucket_date ORDER BY bucket_date""",
        (daily_start.isoformat(), today_key),
    )
    by_date = {row["date"]: row for row in daily_rows}
    daily = []
    for offset in range(days):
        key = (daily_start + timedelta(days=offset)).isoformat()
        row = by_date.get(key, {})
        daily.append({
            "date": key,
            **{field: int(row.get(field) or 0) for field in (
                "uses", "dau", "tab_sessions", "button_clicks", "day_rollovers"
            )},
        })
    first_month = _month_start(today.replace(day=1), months - 1)
    monthly_rows = repository.fetch_all(
        settings,
        """SELECT substr(bucket_date,1,7) AS month,COUNT(*) AS uses,
                  COUNT(DISTINCT visitor_id) AS mau,COUNT(DISTINCT tab_session_id) AS tab_sessions
           FROM usage_daily_counts WHERE bucket_date>=? GROUP BY substr(bucket_date,1,7) ORDER BY month""",
        (first_month.isoformat(),),
    )
    by_month = {row["month"]: row for row in monthly_rows}
    monthly = []
    for offset in range(months - 1, -1, -1):
        key = _month_start(today.replace(day=1), offset).isoformat()[:7]
        row = by_month.get(key, {})
        monthly.append({"month": key, **{field: int(row.get(field) or 0) for field in ("uses", "mau", "tab_sessions")}})
    distribution: dict[str, dict[str, int]] = {}
    event_fields = {
        "locale": "locale", "browser_locale": "browser_locale", "trigger_action": "trigger_action",
        "view_name": "view_name", "client_type": "client_type", "trigger_kind": "trigger_kind",
    }
    for name, field in event_fields.items():
        rows = repository.fetch_all(
            settings,
            f"SELECT COALESCE(NULLIF({field},''),'unknown') AS name,COUNT(*) AS value FROM usage_daily_counts GROUP BY name ORDER BY value DESC,name",
        )
        distribution[name] = {str(row["name"]): int(row["value"]) for row in rows}
    visitor_rows = repository.fetch_all(
        settings,
        "SELECT COALESCE(NULLIF(last_locale,''),'unknown') AS name,COUNT(*) AS value FROM usage_visitors GROUP BY name ORDER BY value DESC,name",
    )
    distribution["visitor_locale"] = {str(row["name"]): int(row["value"]) for row in visitor_rows}
    return {"totals": totals, "periods": periods, "daily": daily, "monthly": monthly, "distribution": distribution}


def get_records(
    settings: Settings,
    page: int = 1,
    page_size: int = 50,
    locale: str | None = None,
    trigger_kind: str | None = None,
    view_name: str | None = None,
) -> dict[str, Any]:
    conditions: list[str] = []
    params: list[Any] = []
    for field, value in (("locale", locale), ("trigger_kind", trigger_kind), ("view_name", view_name)):
        if value:
            conditions.append(f"{field}=?")
            params.append(value)
    where = " WHERE " + " AND ".join(conditions) if conditions else ""
    total = _count(settings, f"SELECT COUNT(*) FROM usage_daily_counts{where}", tuple(params))
    items = repository.fetch_all(
        settings,
        f"""SELECT id,event_id,tab_session_id,visitor_id,bucket_date,trigger_kind,trigger_action,view_name,
                   locale,browser_locale,client_type,app_version,client_ts,tz_offset_min,created_at
            FROM usage_daily_counts{where} ORDER BY id DESC LIMIT ? OFFSET ?""",
        (*params, page_size, (page - 1) * page_size),
    )
    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "pages": (total + page_size - 1) // page_size,
    }


def get_admin_settings(settings: Settings, using_default_password: bool, managed_by_env: bool) -> dict[str, Any]:
    values = {
        row["key"]: row["value"]
        for row in repository.fetch_all(settings, "SELECT key,value FROM usage_settings")
    }
    audits = repository.fetch_all(
        settings,
        "SELECT id,key,old_value,new_value,reason,actor,created_at FROM usage_audit ORDER BY id DESC LIMIT 20",
    )
    return {
        "admin_username": settings.analytics_admin_username,
        "base_count": int(values.get("base_count", "0")),
        "base_default": int(values.get("base_default", "0")),
        "db_created_at": values.get("db_created_at"),
        "token_version": int(values.get("token_version", "1")),
        "using_default_password": using_default_password,
        "managed_by_env": managed_by_env,
        "recent_audit": audits,
    }


def calibrate_base(settings: Settings, base_count: int, reason: str, actor: str) -> dict[str, Any]:
    if not 0 <= base_count <= 10_000_000:
        raise ValueError("前期用户使用基数必须在 0 到 10000000 之间")
    with repository.write_tx(settings) as db:
        row = db.execute("SELECT value FROM usage_settings WHERE key='base_count'").fetchone()
        old_value = str(row["value"]) if row else "0"
        now = repository.utc_now()
        db.execute(
            """INSERT INTO usage_settings(key,value,updated_at) VALUES('base_count',?,?)
               ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at""",
            (str(base_count), now),
        )
        db.execute(
            "INSERT INTO usage_audit(key,old_value,new_value,reason,actor,created_at) VALUES(?,?,?,?,?,?)",
            ("base_count", old_value, str(base_count), reason.strip(), actor, now),
        )
        total = _total_uses(db)
    return {"ok": True, "base_count": base_count, "total_uses": total}


def storage_diagnostics(settings: Settings) -> dict[str, Any]:
    repository.ensure_initialized(settings)
    path = settings.analytics_db_path
    pragmas = repository.fetch_all(settings, "PRAGMA journal_mode")
    wal_mode = str(next(iter(pragmas[0].values()))) if pragmas else "unknown"
    wal_path = path.with_name(path.name + "-wal")
    return {
        "data_dir": str(settings.data_dir),
        "database_path": str(path),
        "database_exists": path.exists(),
        "file_size_bytes": path.stat().st_size if path.exists() else 0,
        "wal_file_size_bytes": wal_path.stat().st_size if wal_path.exists() else 0,
        "wal_mode": wal_mode,
        "synchronous": "NORMAL",
        "busy_timeout": 5000,
        "foreign_keys": True,
        "db_created_at": repository.get_setting(settings, "db_created_at"),
        "schema_version": int(repository.get_setting(settings, "schema_version", "1") or 1),
        "counted_uses": _count(settings, "SELECT COUNT(*) FROM usage_daily_counts"),
    }


def _csv_safe(value: Any) -> Any:
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + value
    return value


def export_events_csv(settings: Settings) -> str:
    rows = repository.fetch_all(
        settings,
        "SELECT id,event_id,tab_session_id,visitor_id,bucket_date,trigger_kind,trigger_action,view_name,locale,browser_locale,client_type,app_version,client_ts,tz_offset_min,created_at FROM usage_daily_counts ORDER BY id",
    )
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=("id", *_EVENT_FIELDS))
    writer.writeheader()
    for row in rows:
        writer.writerow({key: _csv_safe(row.get(key)) for key in writer.fieldnames})
    return "\ufeff" + output.getvalue()


def export_backup_json(settings: Settings) -> dict[str, Any]:
    return {
        "backup_type": "cic-usage-analytics-backup",
        "version": 1,
        "exported_at": repository.utc_now(),
        "base_count": repository.get_base_count(settings),
        "visitors": repository.fetch_all(settings, "SELECT * FROM usage_visitors ORDER BY visitor_id"),
        "tab_sessions": repository.fetch_all(settings, "SELECT * FROM usage_tab_sessions ORDER BY tab_session_id"),
        "events": repository.fetch_all(
            settings,
            "SELECT event_id,tab_session_id,visitor_id,bucket_date,trigger_kind,trigger_action,view_name,locale,browser_locale,client_type,app_version,client_ts,tz_offset_min,created_at FROM usage_daily_counts ORDER BY id",
        ),
        "audit": repository.fetch_all(
            settings, "SELECT key,old_value,new_value,reason,actor,created_at FROM usage_audit ORDER BY id"
        ),
    }


def _optional_text(value: Any, maximum: int = 500) -> str | None:
    if value is None:
        return None
    if not isinstance(value, (str, int, float)):
        raise ValueError("备份字段类型无效")
    return str(value)[:maximum]


def import_backup_json(settings: Settings, payload: dict[str, Any], apply_base: bool, actor: str) -> dict[str, Any]:
    if payload.get("backup_type") != "cic-usage-analytics-backup" or payload.get("version") != 1:
        raise ValueError("不是此应用支持的使用统计备份")
    raw_events = payload.get("events")
    raw_visitors = payload.get("visitors", [])
    raw_sessions = payload.get("tab_sessions", [])
    if not isinstance(raw_events, list) or len(raw_events) > 100_000:
        raise ValueError("备份事件列表无效或超过数量限制")
    if not isinstance(raw_visitors, list) or not isinstance(raw_sessions, list) or len(raw_visitors) > 100_000 or len(raw_sessions) > 100_000:
        raise ValueError("备份访客或标签会话列表无效")
    if any(not isinstance(item, dict) for item in (*raw_visitors, *raw_sessions)):
        raise ValueError("备份访客或标签会话格式无效")
    events: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_events:
        if not isinstance(raw, dict):
            raise ValueError("备份事件格式无效")
        event_id = _optional_text(raw.get("event_id"), 100)
        tab_id = _optional_text(raw.get("tab_session_id"), 100)
        visitor_id = _optional_text(raw.get("visitor_id"), 100)
        bucket = raw.get("bucket_date")
        kind = raw.get("trigger_kind")
        if event_id and event_id in seen:
            continue
        if not event_id or not tab_id or not visitor_id:
            raise ValueError("备份事件缺少必要标识")
        date.fromisoformat(str(bucket))
        if kind not in {"button_click", "day_rollover_visible"}:
            raise ValueError("备份事件触发方式无效")
        seen.add(event_id)
        event = {field: _optional_text(raw.get(field)) for field in _EVENT_FIELDS}
        event.update({
            "event_id": event_id,
            "tab_session_id": tab_id,
            "visitor_id": visitor_id,
            "bucket_date": str(bucket),
            "trigger_kind": kind,
            "created_at": _optional_text(raw.get("created_at"), 64) or repository.utc_now(),
            "tz_offset_min": raw.get("tz_offset_min") if isinstance(raw.get("tz_offset_min"), int) else None,
        })
        events.append(event)
    imported = 0
    with repository.write_tx(settings) as db:
        now = repository.utc_now()
        for raw in raw_visitors:
            visitor_id = _optional_text(raw.get("visitor_id"), 100)
            if not visitor_id:
                raise ValueError("备份访客缺少标识")
            first_seen = _optional_text(raw.get("first_seen_at"), 64) or now
            last_seen = _optional_text(raw.get("last_seen_at"), 64) or first_seen
            first_locale = _optional_text(raw.get("first_locale"), 64)
            last_locale = _optional_text(raw.get("last_locale"), 64)
            browser_locale = _optional_text(raw.get("browser_locale"), 64)
            db.execute(
                """INSERT INTO usage_visitors(visitor_id,first_seen_at,last_seen_at,first_locale,last_locale,browser_locale)
                   VALUES(?,?,?,?,?,?) ON CONFLICT(visitor_id) DO UPDATE SET
                       last_seen_at=MAX(usage_visitors.last_seen_at,excluded.last_seen_at),
                       last_locale=COALESCE(excluded.last_locale,usage_visitors.last_locale),
                       browser_locale=COALESCE(excluded.browser_locale,usage_visitors.browser_locale)""",
                (visitor_id, first_seen, last_seen, first_locale, last_locale, browser_locale),
            )
        for raw in raw_sessions:
            tab_id = _optional_text(raw.get("tab_session_id"), 100)
            visitor_id = _optional_text(raw.get("visitor_id"), 100)
            if not tab_id or not visitor_id:
                raise ValueError("备份标签会话缺少标识")
            first_seen = _optional_text(raw.get("first_seen_at"), 64) or now
            last_seen = _optional_text(raw.get("last_seen_at"), 64) or first_seen
            db.execute(
                """INSERT INTO usage_visitors(visitor_id,first_seen_at,last_seen_at)
                   VALUES(?,?,?) ON CONFLICT(visitor_id) DO NOTHING""",
                (visitor_id, first_seen, last_seen),
            )
            db.execute(
                """INSERT INTO usage_tab_sessions(
                       tab_session_id,visitor_id,first_seen_at,last_seen_at,locale,browser_locale,client_type,app_version
                   ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tab_session_id) DO UPDATE SET
                       last_seen_at=MAX(usage_tab_sessions.last_seen_at,excluded.last_seen_at),
                       locale=COALESCE(excluded.locale,usage_tab_sessions.locale),
                       browser_locale=COALESCE(excluded.browser_locale,usage_tab_sessions.browser_locale)""",
                (
                    tab_id, visitor_id, first_seen, last_seen, _optional_text(raw.get("locale"), 64),
                    _optional_text(raw.get("browser_locale"), 64), _optional_text(raw.get("client_type"), 32),
                    _optional_text(raw.get("app_version"), 64),
                ),
            )
        for event in events:
            db.execute(
                """INSERT INTO usage_visitors(visitor_id,first_seen_at,last_seen_at,first_locale,last_locale,browser_locale)
                   VALUES(?,?,?,?,?,?) ON CONFLICT(visitor_id) DO UPDATE SET
                       last_locale=COALESCE(excluded.last_locale,usage_visitors.last_locale),
                       browser_locale=COALESCE(excluded.browser_locale,usage_visitors.browser_locale)""",
                (
                    event["visitor_id"], now, now, event["locale"], event["locale"], event["browser_locale"],
                ),
            )
            db.execute(
                """INSERT INTO usage_tab_sessions(
                       tab_session_id,visitor_id,first_seen_at,last_seen_at,locale,browser_locale,client_type,app_version
                   ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tab_session_id) DO NOTHING""",
                (
                    event["tab_session_id"], event["visitor_id"], now, now, event["locale"],
                    event["browser_locale"], event["client_type"], event["app_version"],
                ),
            )
            cursor = db.execute(
                f"""INSERT INTO usage_daily_counts({','.join(_EVENT_FIELDS)})
                    VALUES({','.join('?' for _ in _EVENT_FIELDS)}) ON CONFLICT DO NOTHING""",
                tuple(event[field] for field in _EVENT_FIELDS),
            )
            imported += max(cursor.rowcount, 0)
        db.execute(
            """UPDATE usage_visitors SET
                   total_tab_sessions=(SELECT COUNT(*) FROM usage_tab_sessions s WHERE s.visitor_id=usage_visitors.visitor_id),
                   total_counted_uses=(SELECT COUNT(*) FROM usage_daily_counts e WHERE e.visitor_id=usage_visitors.visitor_id)"""
        )
        db.execute(
            """UPDATE usage_tab_sessions SET
                   counted_days=(SELECT COUNT(*) FROM usage_daily_counts e WHERE e.tab_session_id=usage_tab_sessions.tab_session_id),
                   last_bucket_date=(SELECT MAX(bucket_date) FROM usage_daily_counts e WHERE e.tab_session_id=usage_tab_sessions.tab_session_id)"""
        )
        if apply_base:
            base_count = payload.get("base_count")
            if isinstance(base_count, bool) or not isinstance(base_count, int) or not 0 <= base_count <= 10_000_000:
                raise ValueError("备份中的前期用户使用基数无效")
            row = db.execute("SELECT value FROM usage_settings WHERE key='base_count'").fetchone()
            old_value = str(row["value"]) if row else "0"
            db.execute(
                """INSERT INTO usage_settings(key,value,updated_at) VALUES('base_count',?,?)
                   ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at""",
                (str(base_count), now),
            )
            db.execute(
                "INSERT INTO usage_audit(key,old_value,new_value,reason,actor,created_at) VALUES(?,?,?,?,?,?)",
                ("base_count", old_value, str(base_count), "从 JSON 备份恢复", actor, now),
            )
        total = _total_uses(db)
        counted = db.execute("SELECT COUNT(*) FROM usage_daily_counts").fetchone()[0]
    return {
        "ok": True,
        "imported_events": imported,
        "duplicate_events": len(events) - imported,
        "counted_uses": int(counted),
        "total_uses": total,
    }
