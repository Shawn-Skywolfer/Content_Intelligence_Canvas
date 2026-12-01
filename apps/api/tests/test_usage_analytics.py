from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.cloud_deployment import create_cloud_app
from app.config import Settings
from app.services import analytics as analytics_service
from app.services.analytics_auth import login_failures, track_requests


DEFAULT_PASSWORD = "Admin@2026"
NEW_PASSWORD = "new-admin-password"


@pytest.fixture
def analytics_client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CIC_ANALYTICS_TOKEN_SECRET", "unit-test-token-secret")
    monkeypatch.delenv("SERVICE_PREFIX", raising=False)
    monkeypatch.delenv("CIC_SERVER_PASSWORD", raising=False)
    monkeypatch.delenv("CIC_ANALYTICS_ADMIN_PASS", raising=False)
    monkeypatch.delenv("CIC_INITIAL_USAGE_BASE", raising=False)
    monkeypatch.delenv("INITIAL_USAGE_BASE", raising=False)
    login_failures.reset()
    track_requests.reset()
    client = TestClient(create_cloud_app())
    yield client, tmp_path / "data"
    login_failures.reset()
    track_requests.reset()


def login(client: TestClient, password: str = DEFAULT_PASSWORD) -> str:
    response = client.post("/api/analytics/admin/login", json={"username": "Admin", "password": password})
    assert response.status_code == 200, response.text
    return response.json()["token"]


def event(event_id: str, tab: str, visitor: str, **extra):
    return {
        "event_id": event_id,
        "tab_session_id": tab,
        "visitor_id": visitor,
        "trigger_kind": "button_click",
        "trigger_action": "generate",
        "view_name": "canvas",
        "locale": "zh-CN",
        "browser_locale": "zh-CN",
        "client_type": "cloud",
        **extra,
    }


def test_health_is_lazy_and_initial_base_is_bounded(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CIC_INITIAL_USAGE_BASE", "1200")
    client = TestClient(create_cloud_app())
    assert client.get("/api/health").status_code == 200
    assert not (tmp_path / "app.db").exists()
    assert not (tmp_path / "usage_analytics.db").exists()
    assert client.get("/api/usage/summary").json()["total_uses"] == 1200
    assert (tmp_path / "usage_analytics.db").exists()
    for raw, expected in (("invalid", 0), ("-1", 0), ("10000001", 0), ("10000000", 10_000_000)):
        monkeypatch.setenv("CIC_INITIAL_USAGE_BASE", raw)
        assert Settings.from_env().parsed_initial_usage_base == expected


def test_same_tab_same_day_is_counted_once_and_body_is_limited(analytics_client):
    client, _ = analytics_client
    payload = event("event-1", "tab-1", "visitor-1")
    first = client.post("/api/usage/track", json=payload)
    second = client.post("/api/usage/track", json={**payload, "event_id": "event-2"})
    assert first.status_code == 200 and first.json()["result"] == "counted"
    assert second.json() == {
        **first.json(),
        "counted": False,
        "result": "duplicate_tab_day",
    }
    summary = client.get("/api/usage/summary")
    assert summary.json()["counted_uses"] == 1
    assert summary.headers["cache-control"] == "no-store"
    assert summary.headers["x-content-type-options"] == "nosniff"
    assert client.post("/api/usage/track", content=b"x" * 4097).status_code == 413


def test_new_tab_same_visitor_counts_again_but_dau_stays_one(analytics_client):
    client, _ = analytics_client
    token = login(client)
    assert client.post("/api/usage/track", json=event("event-1", "tab-1", "visitor-1")).json()["counted"]
    assert client.post("/api/usage/track", json=event("event-2", "tab-2", "visitor-1")).json()["counted"]
    stats = client.get("/api/analytics/admin/stats", headers={"X-Admin-Token": token}).json()
    assert stats["totals"]["counted_uses"] == 2
    assert stats["totals"]["dau"] == 1
    assert stats["totals"]["total_tab_sessions"] == 2
    assert stats["periods"]["today"]["unique_visitors"] == 1


def test_open_tab_counts_once_per_business_day(analytics_client, monkeypatch):
    client, _ = analytics_client
    current = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)
    monkeypatch.setattr(analytics_service, "_now", lambda: current)
    assert client.post("/api/usage/track", json=event("day-1", "tab-1", "visitor-1")).json()["bucket_date"] == "2026-01-01"
    current = current + timedelta(days=1)
    rollover = event("day-2", "tab-1", "visitor-1", trigger_kind="day_rollover_visible")
    assert client.post("/api/usage/track", json=rollover).json()["counted"]
    assert not client.post("/api/usage/track", json={**rollover, "event_id": "day-2-retry"}).json()["counted"]
    current = current + timedelta(days=1)
    assert client.post("/api/usage/track", json=event("day-3", "tab-1", "visitor-1")).json()["counted"]
    assert client.get("/api/usage/summary").json()["counted_uses"] == 3


def test_dau_wau_mau_daily_monthly_and_distributions(analytics_client, monkeypatch):
    client, _ = analytics_client
    current = datetime(2026, 12, 31, 12, tzinfo=timezone.utc)
    scenarios = (
        (0, "visitor-now", "zh-CN", "generate"),
        (5, "visitor-week", "en", "export"),
        (10, "visitor-month", "en", "generate"),
        (40, "visitor-old", "zh-CN", "generate"),
    )
    for age, visitor, locale, action in scenarios:
        monkeypatch.setattr(analytics_service, "_now", lambda age=age: current - timedelta(days=age))
        payload = event(f"event-{age}", f"tab-{age}", visitor, locale=locale, browser_locale=locale, trigger_action=action)
        assert client.post("/api/usage/track", json=payload).json()["counted"]
    monkeypatch.setattr(analytics_service, "_now", lambda: current)
    stats = client.get("/api/analytics/admin/stats?days=30&months=12", headers={"X-Admin-Token": login(client)}).json()
    assert stats["totals"]["dau"] == 1
    assert stats["totals"]["wau"] == 2
    assert stats["totals"]["mau"] == 3
    assert stats["totals"]["counted_uses"] == 4
    assert stats["totals"]["unique_visitors"] == 4
    assert stats["totals"]["dau_mau_ratio"] == pytest.approx(1 / 3, abs=0.0001)
    assert len(stats["daily"]) == 30 and len(stats["monthly"]) == 12
    assert stats["daily"][-1]["uses"] == 1 and stats["daily"][-1]["dau"] == 1
    assert stats["distribution"]["locale"] == {"zh-CN": 2, "en": 2}
    assert stats["distribution"]["trigger_action"] == {"generate": 3, "export": 1}
    assert stats["distribution"]["visitor_locale"] == {"zh-CN": 2, "en": 2}
    assert stats["periods"]["last_7_days"]["uses"] == 2
    assert stats["periods"]["last_30_days"]["uses"] == 3


def test_locale_sync_does_not_count_and_records_can_be_filtered(analytics_client):
    client, _ = analytics_client
    client.post("/api/usage/track", json=event("event-1", "tab-1", "visitor-1"))
    response = client.post("/api/usage/locale", json={
        "tab_session_id": "tab-1", "visitor_id": "visitor-1", "locale": "en", "browser_locale": "en-US",
    })
    assert response.status_code == 200 and response.json()["counted"] is False
    token = login(client)
    stats = client.get("/api/analytics/admin/stats", headers={"X-Admin-Token": token}).json()
    assert stats["totals"]["counted_uses"] == 1
    assert stats["distribution"]["visitor_locale"] == {"en": 1}
    records = client.get(
        "/api/analytics/admin/records?locale=zh-CN&trigger_kind=button_click&view_name=canvas",
        headers={"X-Admin-Token": token},
    ).json()
    assert records["total"] == 1 and records["items"][0]["event_id"] == "event-1"
    assert client.get("/api/analytics/admin/records?locale=en", headers={"X-Admin-Token": token}).json()["total"] == 0


def test_base_calibration_updates_total_and_writes_audit(analytics_client):
    client, _ = analytics_client
    client.post("/api/usage/track", json=event("event-1", "tab-1", "visitor-1"))
    token = login(client)
    response = client.put(
        "/api/analytics/admin/settings/base",
        headers={"X-Admin-Token": token},
        json={"base_count": 1200, "reason": "迁移历史统计"},
    )
    assert response.status_code == 200 and response.json()["total_uses"] == 1201
    assert client.get("/api/usage/summary").json()["total_uses"] == 1201
    settings = client.get("/api/analytics/admin/settings", headers={"X-Admin-Token": token}).json()
    assert settings["base_count"] == 1200
    assert settings["using_default_password"] is True
    assert settings["recent_audit"][0]["old_value"] == "0"
    assert settings["recent_audit"][0]["new_value"] == "1200"
    assert settings["recent_audit"][0]["reason"] == "迁移历史统计"


def test_admin_login_rate_limit_bearer_auth_and_password_version(analytics_client):
    client, _ = analytics_client
    assert client.get("/api/analytics/admin/stats").status_code == 401
    token = login(client)
    bearer = base64.b64encode(token.encode()).decode()
    assert token != bearer
    assert client.get("/api/analytics/admin/stats", headers={"Authorization": f"Bearer {token}"}).status_code == 200
    changed = client.post(
        "/api/analytics/admin/password",
        headers={"X-Admin-Token": token},
        json={"current_password": DEFAULT_PASSWORD, "new_password": NEW_PASSWORD},
    )
    assert changed.status_code == 200 and changed.json()["token_version"] == 2
    assert client.get("/api/analytics/admin/stats", headers={"X-Admin-Token": token}).status_code == 401
    new_token = login(client, NEW_PASSWORD)
    assert client.get("/api/analytics/admin/stats", headers={"X-Admin-Token": new_token}).status_code == 200
    for _ in range(10):
        assert client.post("/api/analytics/admin/login", json={"username": "Admin", "password": "wrong"}).status_code == 401
    assert client.post("/api/analytics/admin/login", json={"username": "Admin", "password": NEW_PASSWORD}).status_code == 429


def test_environment_password_is_managed_and_track_rate_is_limited(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CIC_ANALYTICS_ADMIN_PASS", "environment-password")
    monkeypatch.setenv("CIC_ANALYTICS_TOKEN_SECRET", "unit-test-token-secret")
    login_failures.reset()
    track_requests.reset()
    client = TestClient(create_cloud_app())
    token = login(client, "environment-password")
    settings = client.get("/api/analytics/admin/settings", headers={"X-Admin-Token": token}).json()
    assert settings["managed_by_env"] is True and settings["using_default_password"] is False
    assert client.post(
        "/api/analytics/admin/password", headers={"X-Admin-Token": token},
        json={"current_password": "environment-password", "new_password": NEW_PASSWORD},
    ).status_code == 409
    for index in range(60):
        response = client.post("/api/usage/track", json=event(f"event-{index}", "tab-1", "visitor-1"))
        assert response.status_code == 200
    assert client.post("/api/usage/track", json=event("event-60", "tab-1", "visitor-1")).status_code == 429
    login_failures.reset()
    track_requests.reset()


def test_cloud_prefix_basic_auth_persistence_csv_and_backup_restore(analytics_client, monkeypatch):
    client, data_dir = analytics_client
    monkeypatch.setenv("SERVICE_PREFIX", "/ContentIntelligenceCanvas")
    monkeypatch.setenv("CIC_SERVER_PASSWORD", "cloud-password")
    prefixed = TestClient(create_cloud_app())
    assert prefixed.get("/ContentIntelligenceCanvas/api/health").status_code == 200
    assert not (data_dir / "app.db").exists()
    login_response = prefixed.post(
        "/ContentIntelligenceCanvas/api/analytics/admin/login",
        json={"username": "Admin", "password": DEFAULT_PASSWORD},
        auth=("admin", "cloud-password"),
    )
    assert login_response.status_code == 200
    token = login_response.json()["token"]
    basic = ("admin", "cloud-password")
    tracked = prefixed.post(
        "/ContentIntelligenceCanvas/api/usage/track",
        json=event("event-formula", "tab-cloud", "visitor-cloud", trigger_action="=2+2"),
        auth=basic,
    )
    assert tracked.status_code == 200 and tracked.json()["total_uses"] == 1
    headers = {"X-Admin-Token": token}
    csv_response = prefixed.get("/ContentIntelligenceCanvas/api/analytics/admin/export/events.csv", auth=basic, headers=headers)
    assert csv_response.status_code == 200
    assert "Content-Disposition" in csv_response.headers
    assert "'=2+2" in csv_response.content.decode("utf-8-sig")
    backup_response = prefixed.get("/ContentIntelligenceCanvas/api/analytics/admin/export/backup.json", auth=basic, headers=headers)
    assert backup_response.status_code == 200
    backup = backup_response.json()
    assert backup["events"][0]["event_id"] == "event-formula"
    assert prefixed.get(
        "/ContentIntelligenceCanvas/api/analytics/admin/storage", auth=basic, headers=headers
    ).json()["wal_mode"] == "wal"
    restarted = TestClient(create_cloud_app())
    assert restarted.get("/ContentIntelligenceCanvas/api/usage/summary", auth=basic).json()["counted_uses"] == 1

    restored_dir = data_dir.parent / "restored"
    monkeypatch.setenv("DATA_DIR", str(restored_dir))
    restored = TestClient(create_cloud_app())
    imported = restored.post(
        "/ContentIntelligenceCanvas/api/analytics/admin/import/backup.json?apply_base=1",
        json=backup,
        auth=basic,
        headers=headers,
    )
    assert imported.status_code == 200, imported.text
    assert imported.json()["imported_events"] == 1
    assert imported.json()["counted_uses"] == 1
    assert imported.json()["total_uses"] == 1
    duplicate = restored.post(
        "/ContentIntelligenceCanvas/api/analytics/admin/import/backup.json",
        json=backup,
        auth=basic,
        headers=headers,
    ).json()
    assert duplicate["imported_events"] == 0 and duplicate["duplicate_events"] == 1
