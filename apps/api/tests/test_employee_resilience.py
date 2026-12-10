import json
import time
from threading import Event

import httpx
import pytest
from fastapi.testclient import TestClient

from app.container import get_container
from app.main import app
from app.schemas.workspace import ProviderConfigRequest, ProviderModelDiscoveryRequest, ContentGenerateRequest
from app.services.ai.cancellation import CancellationToken, cancellation_scope
from app.services.ai.gateway import completion_scope
from employee_fixtures import sign_in


@pytest.fixture
def container(tmp_path, monkeypatch):
    monkeypatch.setenv("CIC_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CIC_AUTO_FAILOVER", "0")
    monkeypatch.delenv("CIC_SERVER_MODE", raising=False)
    get_container.cache_clear()
    yield get_container()
    get_container.cache_clear()


def test_employee_id_login_and_isolation(container, tmp_path):
    anonymous = TestClient(app)
    assert anonymous.get("/api/projects").status_code == 401
    assert anonymous.get("/api/auth/employee/me").status_code == 401
    for value in ("1000001", "100000001", "1000000a", "１２３４５６７８", 10000001):
        assert anonymous.post("/api/auth/employee/login", json={"employee_id": value}).status_code == 422
    first = sign_in(TestClient(app))
    second = sign_in(TestClient(app), employee_id="10000002")
    token = first.headers["X-Employee-Token"]
    assert anonymous.get("/api/auth/employee/me", headers={"Authorization": f"Bearer {token}"}).json() == {
        "employee_id": "10000001",
    }
    assert anonymous.get("/api/auth/employee/me", headers={"X-Employee-Token": token + "a"}).status_code == 401

    root = tmp_path / "private"
    root.mkdir()
    (root / "private.md").write_text("# 员工私有知识", encoding="utf-8")
    private = first.post("/api/knowledge-sources", json={"name": "个人知识库", "root_path": str(root)}).json()["id"]
    container.manifest.upsert_source("shared", "管理员 Wiki", str(tmp_path / "shared"))
    assert {source["id"] for source in first.get("/api/knowledge-sources").json()} == {private, "shared"}
    assert {source["id"] for source in second.get("/api/knowledge-sources").json()} == {"shared"}
    assert second.delete("/api/knowledge-sources/shared").status_code == 403
    assert first.post("/api/knowledge/original", json={"source_id": private, "path": "private.md"}).status_code == 200
    assert second.post("/api/knowledge/original", json={"source_id": private, "path": "private.md"}).status_code == 404
    assert second.post("/api/knowledge/search/start", json={"source_id": private, "query": "内部知识"}).status_code == 404
    assert second.post("/api/projects", json={"idea": "私人项目", "source_ids": [private]}).status_code == 404

    project_id = first.post("/api/projects", json={"idea": "我的项目", "source_ids": [private, "shared"]}).json()["id"]
    assert second.get("/api/projects").json() == []
    assert second.patch(f"/api/projects/{project_id}", json={"name": "改名"}).status_code == 404
    assert second.delete(f"/api/projects/{project_id}").status_code == 404
    assert second.get(f"/api/projects/{project_id}/canvas").status_code == 404
    asset = container.workspace.create_asset(project_id, "wechat", "草稿", "输出内容", [])
    assert second.get(f"/api/assets/{asset['id']}/export").status_code == 404
    assert anonymous.get(f"/api/assets/{asset['id']}/export", params={"employee_token": token}).status_code == 200
    second_project = second.post("/api/projects", json={"idea": "同事项目", "source_ids": ["shared"]}).json()["id"]
    assert first.get(f"/api/projects/{second_project}").status_code == 404
    output = second.post(f"/api/projects/{second_project}/nodes", json={
        "type": "output", "title": "同事草稿", "metadata": {"asset_id": asset["id"]},
    }).json()
    saved = second.post(f"/api/projects/{second_project}/nodes/{output['id']}/save-asset")
    assert saved.status_code == 200 and saved.json()["asset"]["id"] != asset["id"]
    assert container.workspace.get_asset(asset["id"])["body"] == "输出内容"
    assert first.post("/api/auth/employee/logout").json() == {"ok": True}
    returning = sign_in(TestClient(app))
    assert [project["id"] for project in returning.get("/api/projects").json()] == [project_id]
    assert returning.get(f"/api/projects/{project_id}/assets").json()[0]["id"] == asset["id"]


def test_large_timeouts_and_duration_reach_the_model(container, monkeypatch):
    client = sign_in(TestClient(app))
    config = {"name": "内部模型", "base_url": "https://example.test/v1", "model_name": "test", "is_external": False}
    assert client.post("/api/providers", json=config | {"timeout_seconds": 4}).status_code == 422
    saved = client.post("/api/providers", json=config | {"timeout_seconds": 1800, "max_tokens": 48000}).json()
    assert saved["timeout_seconds"] == 1800
    assert ProviderConfigRequest(**config, timeout_seconds=7200).timeout_seconds == 7200
    assert ProviderModelDiscoveryRequest(base_url=config["base_url"], timeout_seconds=3600).timeout_seconds == 3600
    assert ContentGenerateRequest(node_ids=["node"], format="video_script", duration_seconds=1800).duration_seconds == 1800
    calls = []

    def model(_url, payload, **options):
        calls.append((payload, options))
        return httpx.Response(200, json={"choices": [{"message": {"content": "完成"}}]})

    monkeypatch.setattr(container.ai, "_request_chat", model)
    with completion_scope("wiki_map"):
        container.ai.complete("系统", "用户", provider=container.workspace.get_provider(saved["id"]))
    payload, options = calls[0]
    assert options["timeout"] == 1800
    assert payload["max_tokens"] == 48000


def test_thinking_recovery_continuation_overlap_and_json_repair(container, monkeypatch):
    provider = container.workspace.upsert_provider({
        "name": "测试", "model_name": "test", "base_url": "http://localhost/v1", "is_external": False,
        "extra": {"reasoning_mode": "effort", "reasoning_effort": "high"},
    })
    selected = []
    responses = iter([
        ("", "length"), ("", "length"), ("", "length"), ("", "length"),
        ("Opening and chapter 1", "length"), ("chapter 1, followed by chapter 2.", "stop"),
        ('{"broken":', "stop"), ('Output:\n```json\n{"valid": true}\n```', "stop"),
    ])

    def model(_url, payload, **_):
        selected.append(dict(payload))
        content, finish = next(responses)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}, "finish_reason": finish}]})

    monkeypatch.setattr(container.ai, "_request_chat", model)
    token = CancellationToken()
    snapshots = []
    token.on_context = lambda state: snapshots.append(dict(state))
    container.workspace.set_setting("active_provider_id", provider["id"])
    with cancellation_scope(token):
        body, _ = container.ai.complete("系统", "写长文章")
        assert body == "Opening and chapter 1, followed by chapter 2."
        assert any(snapshot.get("continuation") for snapshot in snapshots)
        parsed, _ = container.ai.complete_json("返回 JSON", "测试")
    assert parsed == {"valid": True}
    assert [call.get("reasoning_effort") for call in selected[:5]] == ["high", "high", "medium", "low", None]
    assert selected[4]["thinking"] == {"type": "disabled"}
    assert selected[1]["max_tokens"] > selected[0]["max_tokens"]
    assert "上次响应无法解析" in selected[-1]["messages"][0]["content"]


def test_sections_resume_at_next_checkpoint(container, monkeypatch):
    workflow = container.workflow
    state = CancellationToken()
    outline = {"sections": [{"title": f"第 {index} 段", "goal": "写作", "evidence_ids": []} for index in range(15)]}
    plans, generated = [], []

    def plan(*_):
        plans.append(True)
        return outline, {}

    def write(_system, user):
        index = json.loads(user)["section_index"]
        generated.append(index)
        if generated == [1, 2]:
            raise TimeoutError("simulated interruption")
        return f"Section {index}", {"model": "mock"}

    monkeypatch.setattr(container.ai, "complete", write)
    monkeypatch.setattr(container.ai, "complete_json", plan)
    generation = {"title": "Script", "duration_seconds": 1800}
    with cancellation_scope(state):
        with pytest.raises(TimeoutError):
            workflow._generate_sections("system", generation, [], lambda *_: None)
        assert len(state.context_snapshot["completed_sections"]) == 1
        body, _ = workflow._generate_sections("system", generation, [], lambda *_: None)
    assert len(plans) == 1
    assert generated == [1, 2, *range(2, 16)]
    assert body.endswith("Section 15")


def test_magic_soft_timeout_keeps_request_alive(container, monkeypatch):
    from app.api import workspace as routes

    provider = container.workspace.upsert_provider({
        "name": "慢模型", "model_name": "slow", "base_url": "http://localhost/v1", "is_external": False,
    })
    provider["timeout_seconds"] = .1
    monkeypatch.setattr(routes, "_select_provider", lambda _: provider)
    release = Event()
    calls = []

    def model(*_, **options):
        calls.append(options)
        assert release.wait(5)
        return httpx.Response(200, json={"choices": [{"message": {"content": "正常完成"}}]})

    monkeypatch.setattr(container.ai, "_request_chat", model)
    owner = sign_in(TestClient(app))
    other = sign_in(TestClient(app), employee_id="10000002")
    project = owner.post("/api/projects", json={"idea": "检测连接"}).json()["id"]
    canvas = owner.get(f"/api/projects/{project}/canvas").json()
    node_id = next(node["id"] for node in canvas["nodes"] if node["type"] == "idea")
    job = owner.post(f"/api/projects/{project}/magic/start", json={
        "node_ids": [node_id], "instruction": "整理这条思路",
    }).json()["job_id"]
    path = f"/api/magic/jobs/{job}"
    try:
        deadline = time.monotonic() + 4
        while not owner.get(path).json().get("awaiting_wait") and time.monotonic() < deadline:
            time.sleep(.03)
        assert owner.get(path).json()["awaiting_wait"]
        assert other.post(path + "/continue-wait", json={"extend_seconds": 300}).status_code == 404
        assert owner.post(path + "/continue-wait", json={"extend_seconds": 0}).json()["awaiting_wait"] is False
    finally:
        release.set()
    deadline = time.monotonic() + 4
    state = owner.get(path).json()
    while state["status"] == "running" and time.monotonic() < deadline:
        time.sleep(.03)
        state = owner.get(path).json()
    assert state["status"] == "completed", state
    assert len(calls) == 1 and calls[0]["timeout"] == float("inf")


def test_research_sse_completes_during_confirmation_grace(container, monkeypatch):
    from app.api import workspace as routes

    provider = container.workspace.upsert_provider({
        "name": "慢研究", "model_name": "slow", "base_url": "http://localhost/v1", "is_external": False,
        "extra": {"network_mode": "direct", "stream_output": True},
    })
    provider["timeout_seconds"] = .1
    monkeypatch.setattr(routes, "_select_provider", lambda _: provider)
    container.manifest.upsert_source("shared", "Shared Wiki", "wiki")
    release, connected = Event(), Event()
    reads = []

    class DelayedBody(httpx.SyncByteStream):
        def __iter__(self):
            connected.set()
            assert release.wait(5)
            yield b'data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}\n\n'

    def transport(request):
        reads.append(request.extensions["timeout"]["read"])
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=DelayedBody())

    real_client = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **options: real_client(transport=httpx.MockTransport(transport), **options))

    def research(*_):
        container.ai.complete_json("研究", "综合")
        return [], "test-run", True, "研究完成"

    monkeypatch.setattr(container.workflow, "quick_research", research)
    owner = sign_in(TestClient(app))
    project = owner.post("/api/projects", json={"idea": "流式研究"}).json()["id"]
    job = owner.post(f"/api/projects/{project}/research/quick/start", json={"query": "开始研究", "source_id": "shared"}).json()["job_id"]
    path = f"/api/research/jobs/{job}"
    try:
        assert connected.wait(4)
        deadline = time.monotonic() + 3
        while not owner.get(path).json().get("awaiting_wait") and time.monotonic() < deadline:
            time.sleep(.03)
        assert owner.get(path).json()["awaiting_wait"]
    finally:
        release.set()
    deadline = time.monotonic() + 3
    state = owner.get(path).json()
    while state["status"] == "running" and time.monotonic() < deadline:
        time.sleep(.03)
        state = owner.get(path).json()
    assert state["status"] == "completed", state
    assert not state.get("awaiting_wait")
    assert reads == [None]
