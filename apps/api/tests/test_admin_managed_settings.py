from __future__ import annotations

from unittest.mock import Mock

import httpx
from fastapi.testclient import TestClient
from employee_fixtures import sign_in

from app.container import get_container
from app.main import app


def test_managed_settings_require_admin_and_expose_only_safe_public_model_fields(tmp_path, monkeypatch):
    monkeypatch.setenv("CIC_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CIC_ADMIN_MANAGED_SETTINGS", "1")
    monkeypatch.setenv("CIC_ANALYTICS_ADMIN_PASS", "settings-test-password")
    get_container.cache_clear()
    try:
        client, container = sign_in(TestClient(app)), get_container()
        assert client.get("/api/system/policy").json()["admin_managed_settings"] is True
        protected = {
            "/providers": ["GET", "POST"], "/providers/a": ["DELETE"], "/providers/a/activate": ["POST"],
            "/providers/a/test": ["POST"], "/providers/a/test/start": ["POST"], "/providers/test/jobs/a": ["GET"],
            "/providers/a/quota": ["GET"], "/providers/discover-models": ["POST"],
            "/settings/network": ["GET", "PUT"], "/settings/network/test": ["POST"],
            "/settings/mcp-search": ["GET", "PUT"], "/settings/mcp-search/test": ["POST"],
            "/settings/deepseek-web": ["GET", "PUT"], "/settings/deepseek-web/test/start": ["POST"],
            "/settings/deepseek-web/test/jobs/a": ["GET"], "/settings/security": ["GET", "PUT"],
            "/settings/export": ["GET", "POST"], "/settings/import": ["POST"], "/content-formats": ["PUT"],
        }
        for path, methods in protected.items():
            for method in methods:
                assert client.request(method, f"/api{path}", json={}).status_code == 403, (method, path)
                assert client.request(method, f"/api/admin{path}", json={}).status_code == 401, (method, path)

        login = client.post("/api/analytics/admin/login", json={"username": "Admin", "password": "settings-test-password"})
        admin = {"X-Admin-Token": login.json()["token"]}
        provider = {
            "name": "配置名", "base_url": "https://private.example/v1", "api_key": "test-secret",
            "model_name": "task", "is_external": False,
            "extra": {"display_name": "任务模型", "description": "长文", "priority": 4, "proxy_url": "http://proxy.example",
                      "proxy_username": "alice", "proxy_password": "proxy-secret"},
        }
        saved = client.post("/api/admin/providers", headers=admin, json=provider)
        assert saved.status_code == 200, saved.text
        pid = saved.json()["id"]
        assert client.post(f"/api/admin/providers/{pid}/activate", headers=admin).status_code == 200
        monkeypatch.setattr(container.ai, "_request_chat", Mock(return_value=httpx.Response(
            200, json={"choices": [{"message": {"content": "OK"}}]}, request=httpx.Request("POST", "https://private.example"),
        )))
        assert client.post(f"/api/admin/providers/{pid}/test/start", headers=admin).status_code == 200
        assert client.post(f"/api/admin/providers/{pid}/health/reset", headers=admin).json()["health_status"] == "healthy"
        assert client.post("/api/admin/providers", headers=admin, json={
            **provider, "model_name": "hidden", "extra": {"user_selectable": False},
        }).status_code == 200
        available = client.get("/api/providers/available")
        assert available.status_code == 200
        row, = available.json()
        assert row["display_name"] == "任务模型" and row["is_default"] is True
        assert set(row) == {"id", "display_name", "model_name", "is_default", "is_external", "context_window",
                            "reasoning_mode", "description", "priority", "health_status", "consecutive_failures",
                            "cooldown_remaining_seconds", "last_error_summary"}
        assert not any(secret in available.text for secret in ("private.example", "test-secret", "proxy-secret", "alice"))
        project = container.workspace.create_project("托管任务", "查询", owner_id="10000001")
        job = container.workspace.create_magic_job(project["id"], ["node"], provider={"base_url": "https://private.example/v1", "network_mode": "custom_proxy"})
        container.workspace.update_magic_job(job["job_id"], detail="正在连接 https://private.example/v1",
                                             metrics={"endpoint": "http://proxy.example"})
        public_job = client.get(f"/api/magic/jobs/{job['job_id']}")
        public_log = client.get(f"/api/magic/jobs/{job['job_id']}/logs/export?format=json")
        for response in (public_job, public_log):
            assert response.status_code == 200
            assert not any(secret in response.text for secret in ("private.example", "proxy.example", "custom_proxy"))
        for endpoint in ("settings/network", "settings/mcp-search", "settings/deepseek-web", "settings/security", "content-formats"):
            response = client.get(f"/api/admin/{endpoint}", headers=admin)
            assert response.status_code == 200, response.text
            payload = {"formats": response.json()} if endpoint == "content-formats" else response.json()
            assert client.put(f"/api/admin/{endpoint}", headers=admin, json=payload).status_code == 200, endpoint
        assert client.delete(f"/api/admin/providers/{pid}", headers=admin).status_code == 204
        policy_url = "/api/admin/settings/system-policy"
        assert client.get(policy_url).status_code == 401
        assert client.put(policy_url, headers=admin, json={"admin_managed_settings": False, "auto_failover": True}).status_code == 200
        get_container.cache_clear()
        assert client.get("/api/system/policy").json()["auto_failover"] is True
        assert client.get("/api/providers").status_code == 200
    finally:
        get_container.cache_clear()
