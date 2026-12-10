from __future__ import annotations

import json
import time
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from employee_fixtures import sign_in

from app.container import get_container
from app.main import app
from app.services.ai.gateway import ModelRequestTimeout, provider_task_scope
from app.services.ai.provider_health import ProviderHealthTracker, ProviderHTTPError


def test_health_cooldown_expires_and_success_resets():
    now = [100.0]
    health = ProviderHealthTracker(threshold=2, cooldown_seconds=120, clock=lambda: now[0])
    assert health.status("a")["health_status"] == "healthy"
    health.failure("a", "模型响应超时")
    assert health.status("a")["health_status"] == "degraded"
    health.failure("a", "模型响应超时")
    assert health.status("a")["cooldown_remaining_seconds"] == 120
    assert health.status("a")["health_status"] == "cooldown"
    now[0] += 120
    assert health.status("a")["health_status"] == "degraded"
    health.reset("a")
    assert health.status("a")["consecutive_failures"] == 0


@pytest.fixture
def models(tmp_path, monkeypatch):
    monkeypatch.setenv("CIC_DATA_DIR", str(tmp_path))
    get_container.cache_clear()
    container = get_container()
    for model, priority in (("main", 10), ("backup", 20), ("external", 0), ("disabled", 0), ("opt-out", 0)):
        container.workspace.upsert_provider({
            "id": model, "name": model, "model_name": model, "base_url": f"https://{model}.example/v1",
            "is_external": model == "external", "enabled": model != "disabled",
            "extra": {"priority": priority, "failover_enabled": model != "opt-out"},
        })
    container.workspace.set_setting("active_provider_id", "main")
    yield sign_in(TestClient(app)), container
    get_container.cache_clear()


def test_gateway_tracks_success_and_only_tries_compatible_same_boundary_models(models, monkeypatch):
    _, container = models
    repo, gateway = container.workspace, container.ai
    repo.set_setting("auto_failover", True)
    attempts = []
    notices = []

    def complete(system, user, provider):
        attempts.append((provider["id"], user))
        if provider["id"] == "main":
            raise ProviderHTTPError(429, "key=provider-secret HTTP 429")
        return "正文", {"model": provider["id"]}

    monkeypatch.setattr(gateway, "_complete_for_provider", complete)
    gateway.health.failure("backup", "模型响应超时")
    with provider_task_scope(repo.get_provider("main"), lambda provider, message: notices.append((provider["id"], message))):
        assert gateway.complete("处理", "内部材料")[1]["model"] == "backup"
        assert gateway.complete("修订", "已完成初稿")[1]["model"] == "backup"
    assert attempts == [("main", "内部材料"), ("backup", "内部材料"), ("backup", "已完成初稿")]
    assert len(notices) == 1 and "provider-secret" not in notices[0][1]
    assert gateway.health.status("backup")["health_status"] == "healthy"
    assert gateway.health.status("main")["last_error_summary"] == "模型请求过多或额度不足"

    repo.delete_provider("backup")
    with provider_task_scope(repo.get_provider("main"), lambda *_: pytest.fail("不能跨越数据边界")):
        with pytest.raises(ProviderHTTPError):
            gateway.complete("处理", "内部材料")
    assert attempts[-1][0] == "main"
    assert gateway.health.status("main")["health_status"] == "cooldown"


@pytest.mark.parametrize("auto", [True, False])
def test_magic_retry_inherits_reduced_wiki_and_draft(models, monkeypatch, auto):
    client, container = models
    workspace = container.workspace
    workspace.set_setting("auto_failover", auto)
    project = workspace.create_project("共创", "生成", "必须带适用范围", owner_id="10000001")
    node = workspace.create_node(project["id"], {"title": "资料", "body": "仅限室内"})
    original = {"source_id": "wiki", "path": "rule.md", "title": "规则", "text": "仅限室内", "chunk_id": "part"}
    originals = Mock(return_value=[original])
    prepare = Mock(return_value=[{**original, "read_mode": "map_reduce"}])
    monkeypatch.setattr(container.workflow, "_wiki_context", originals)
    monkeypatch.setattr("app.services.workflow.prepare_wiki_evidence", prepare)
    stages = []

    def complete(system, user, provider):
        data = json.loads(user)
        if "draft" in data:
            assert data["draft"] == "已保存初稿" and data["wiki_evidence"][0]["path"] == "rule.md"
            stages.append(("review", provider["id"]))
            if provider["id"] == "main":
                raise ModelRequestTimeout("provider host")
            return '{"compliant":true,"violations":[]}', {}
        stages.append(("draft", provider["id"]))
        return "已保存初稿", {"model": provider["id"]}

    monkeypatch.setattr(container.ai, "_complete_for_provider", complete)

    def settle(response):
        assert response.status_code == 200, response.text
        job = response.json()
        deadline = time.monotonic() + 8
        while job["status"] == "running" and time.monotonic() < deadline:
            time.sleep(.02)
            job = client.get(f"/api/magic/jobs/{job['job_id']}").json()
        return job

    job = settle(client.post(f"/api/projects/{project['id']}/magic/start",
                             json={"node_ids": [node["id"]], "instruction": "生成适用范围"}))
    if auto:
        assert any("已自动热切换" in event["detail"] for event in job["events"])
    else:
        assert job["status"] == "failed" and job["stage_completed"] == "draft_ready"
        stored = workspace.get_magic_job(job["job_id"])["context_snapshot"]
        assert stored["completed_draft"] == "已保存初稿" and stored["wiki_evidence"][0]["read_mode"] == "map_reduce"
        job = settle(client.post(f"/api/magic/jobs/{job['job_id']}/resume", json={"provider_id": "backup"}))
    assert job["status"] == "completed", job
    assert job["provider"]["id"] == "backup"
    assert stages == [("draft", "main"), ("review", "main"), ("review", "backup")]
    assert originals.call_count == prepare.call_count == 1
