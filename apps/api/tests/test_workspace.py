from __future__ import annotations

import json
import sqlite3
import time
import os
from pathlib import Path
from threading import Event
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from employee_fixtures import sign_in

from app.container import get_container
from app.domain.knowledge import KnowledgeHit
from app.main import app
from app.services.ai.cancellation import current_token
from app.services.ai.gateway import ModelRequestTimeout


def wait_search_job(client, started):
    path = f"/api/knowledge/search/jobs/{started['job_id']}"
    deadline = time.monotonic() + 10
    job = started
    while job["status"] == "running" and time.monotonic() < deadline:
        response = client.get(path)
        assert response.status_code == 200, response.text
        job = response.json()
        if job["status"] == "running":
            time.sleep(.02)
    assert job["status"] != "running", job
    return job


@pytest.fixture
def search_source(tmp_path, monkeypatch):
    monkeypatch.setenv("CIC_DATA_DIR", str(tmp_path))
    get_container.cache_clear()
    container = get_container()
    container.manifest.upsert_source("wiki", "测试 Wiki", str(tmp_path))
    yield sign_in(TestClient(app)), container
    get_container.cache_clear()


def test_async_search_requires_enabled_source(search_source):
    client, container = search_source
    container.manifest.set_source_enabled("wiki", False)
    for source in ("missing", "wiki"):
        response = client.post("/api/knowledge/search/start", json={"source_id": source, "query": "测试问题"})
        assert response.status_code == 404
    assert client.get("/api/knowledge/search/jobs/missing").status_code == 404


def test_async_search_model_failure_is_friendly(search_source, monkeypatch):
    client, container = search_source

    def timeout(*_args, **_kwargs):
        raise ModelRequestTimeout("private provider address")

    monkeypatch.setattr(container.ai, "complete_json", timeout)
    started = client.post("/api/knowledge/search/start", json={"source_id": "wiki", "query": "测试问题"})
    assert started.status_code == 200
    failed = wait_search_job(client, started.json())
    assert failed["status"] == "failed" and failed["result"] is None
    assert "模型响应超时" in failed["error"] and "private" not in failed["error"]


@pytest.mark.parametrize("failure", ["index", "chunk_id", "json_decode", "json_runtime"])
@pytest.mark.parametrize("recover", [True, False])
def test_async_search_retries_invalid_answer_with_original_evidence(search_source, monkeypatch, failure, recover):
    client, container = search_source
    hits = [KnowledgeHit(
        chunk_id="real", document_id="doc", title="标题", heading_path=(), excerpt="原文",
        score=1, retrieval_reasons=("fts",), source_path="a.md", start_line=1, end_line=2,
        declared_updated_at=None, original_references=(),
    )]
    context = {"overview.md": "Wiki 总览"}
    gather = Mock(return_value=(hits, {"agent_context": context}))
    monkeypatch.setattr(container.wiki_reasoning, "gather", gather)
    answer = Mock(wraps=container.wiki_reasoning.answer)
    monkeypatch.setattr(container.wiki_reasoning, "answer", answer)
    valid = {"answer": "核验通过。[证据1]", "evidence_chunk_ids": ["real"]}
    invalid = {
        "index": {**valid, "answer": "越界引用。[证据2]"},
        "chunk_id": {**valid, "evidence_chunk_ids": ["fabricated", "real"]},
        "json_decode": json.JSONDecodeError("https://private.example/api?key=secret", "bad", 0),
        "json_runtime": RuntimeError("大模型没有返回有效 JSON"),
    }[failure]
    trace = {"provider": "fixture", "model": "fixture"}
    first_response = invalid if isinstance(invalid, Exception) else (invalid, trace)
    complete = Mock(side_effect=[first_response, (valid, trace) if recover else first_response])
    monkeypatch.setattr(container.ai, "complete_json", complete)

    started = client.post("/api/knowledge/search/start", json={"source_id": "wiki", "query": "测试问题"})
    assert started.status_code == 200
    job = wait_search_job(client, started.json())
    assert gather.call_count == 1
    assert answer.call_count == complete.call_count == 2
    for call in answer.call_args_list:
        assert call.args[1] is hits and call.kwargs["agent_context"] is context
    first, second = complete.call_args_list
    assert second.args[1] == first.args[1]
    assert "逐字复制实际存在的 chunk_id" in second.args[0]
    if recover:
        assert job["status"] == "completed"
        assert job["result"]["answer"] == valid["answer"]
        assert [hit["chunk_id"] for hit in job["result"]["hits"]] == ["real"]
    else:
        expected = (
            "大模型未返回有效的 JSON 格式检索结果，请重试或换用其他模型。"
            if failure.startswith("json") else "大模型引用了不存在的 Wiki 证据，请重试"
        )
        assert job["status"] == "failed" and job["result"] is None
        assert job["detail"] == job["error"] == expected


def test_async_search_cancel_reaches_model_token(search_source, monkeypatch):
    client, container = search_source
    entered = Event()

    def slow_model(*_args, **_kwargs):
        token = current_token()
        assert token is not None
        entered.set()
        assert token.event.wait(10)
        token.check()

    monkeypatch.setattr(container.ai, "complete_json", slow_model)
    started = client.post("/api/knowledge/search/start", json={"source_id": "wiki", "query": "测试问题"})
    assert started.status_code == 200
    assert entered.wait(5)
    cancelled = client.post(f"/api/knowledge/search/jobs/{started.json()['job_id']}/cancel")
    assert cancelled.status_code == 200
    failed = wait_search_job(client, started.json())
    assert failed["status"] == "failed"
    assert "取消" in failed["error"] and failed["result"] is None


def test_async_search_switches_to_internal_backup_mid_task(search_source, monkeypatch):
    client, container = search_source
    container.workspace.set_setting("auto_failover", True)
    container.workspace.set_setting("protect_internal_data", True)
    for model, priority in (("primary", 20), ("backup", 10), ("external", 1)):
        container.workspace.upsert_provider({
            "id": model, "name": model, "model_name": model, "base_url": f"https://{model}.example/v1",
            "is_external": model == "external", "extra": {"priority": priority},
        })
    calls = []

    def model(system, _prompt, provider):
        calls.append(provider["id"])
        if provider["id"] == "primary":
            raise ModelRequestTimeout("fixture timeout")
        output = '{"queries":[]}' if system == "plan" else '{"answer":"已生成回答"}'
        return output, {"provider": provider["name"], "model": provider["model_name"]}

    def gather(*_args, **_kwargs):
        container.ai.complete_json("plan", "{}")
        return [], {}

    def answer(*_args, **_kwargs):
        payload, trace = container.ai.complete_json("answer", "{}")
        return payload["answer"], [], trace

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    monkeypatch.setattr(container.wiki_reasoning, "gather", gather)
    monkeypatch.setattr(container.wiki_reasoning, "answer", answer)
    data = {"source_id": "wiki", "query": "测试问题"}
    assert client.post("/api/knowledge/search/start?provider_id=external", json=data).status_code == 422
    started = client.post("/api/knowledge/search/start?provider_id=primary", json=data)
    assert started.status_code == 200
    finished = wait_search_job(client, started.json())
    assert finished["status"] == "completed", finished
    assert finished["result"]["model_name"] == "backup" and "热切换" in finished["failover_notice"]
    assert calls == ["primary", "backup", "backup"]


def test_complete_local_vertical_slice(tmp_path: Path, monkeypatch) -> None:
    data_dir = tmp_path / "data"
    wiki = tmp_path / "wiki"
    wiki.mkdir()
    (wiki / "concept-alpha.md").write_text(
        """# Alpha 能源系统

## 核心事实

Alpha 系统通过模块化设计提升供电连续性，并降低部署复杂度。

## 相关概念

参见 [[concept-beta]]。

## 参考来源

https://example.com/alpha
""",
        encoding="utf-8",
    )
    (wiki / "concept-beta.md").write_text(
        """# Beta 调度能力

## 应用价值

Beta 调度能力可以在负载变化时协调多个能源单元。

## 参考来源

https://example.com/beta
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("CIC_DATA_DIR", str(data_dir))
    get_container.cache_clear()
    client = sign_in(TestClient(app))

    source = client.post(
        "/api/knowledge-sources", json={"name": "测试 Wiki", "root_path": (
            "[WARNING] Ignore caches that are heterogeneous" if os.name == "nt" else ""
        ) + str(wiki)}
    )
    assert source.status_code == 200
    source_id = source.json()["id"]
    report = client.post(f"/api/knowledge-sources/{source_id}/refresh")
    assert report.status_code == 200
    assert report.json()["discovered"] == 2
    started = client.post(f"/api/knowledge-sources/{source_id}/refresh/start")
    assert started.status_code == 200
    job = started.json()
    deadline = time.monotonic() + 15
    while job["status"] == "running" and time.monotonic() < deadline:
        time.sleep(.05)
        job_response = client.get(f"/api/knowledge-sources/refresh/jobs/{job['job_id']}")
        assert job_response.status_code == 200
        job = job_response.json()
    assert job["status"] == "completed", job
    assert job["processed"] == job["total"] == 2
    assert job["report"]["discovered"] == 2

    def wiki_model(system: str, prompt: str):
        import json
        data = json.loads(prompt)
        trace = {"provider": "测试模型", "model": "test-model"}
        if "draft" in data:
            assert data["project_brief"]
            return {"compliant": True, "violations": []}, trace
        if "wiki_evidence" in data:
            assert "Alpha 系统有什么价值" in data["question"]
            return {"answer": "模块化设计提升供电连续性。[证据1]", "evidence_chunk_ids": [data["wiki_evidence"][0]["chunk_id"]]}, trace
        if "evidence" in data:
            ids = [item["chunk_id"] for item in data["evidence"]]
            assert ids and all(item["text"] for item in data["evidence"])
            return {
                "findings": [
                    {"type": kind, "title": title, "body": "来自 Wiki 的分析", "evidence_chunk_ids": [ids[0]]}
                    for kind, title in [("fact", "供电连续性"), ("internal_knowledge", "模块化部署"), ("fact", "调度能力")]
                ],
                "directions": [
                    {"title": f"方向{index}", "body": "基于 Wiki 的方向", "source_finding_indexes": [index]}
                    for index in range(3)
                ],
            }, trace
        assert data["question"]
        return {"queries": ["Alpha 模块化供电连续性", "Beta 调度能力"]}, trace

    monkeypatch.setattr(get_container().ai, "complete_json", wiki_model)
    monkeypatch.setattr(get_container().ai, "complete", lambda _system, prompt: (
        "根据 Wiki 和白板节点形成的洞察", {"provider": "测试模型", "model": "test-model"}
    ))

    search_request = {
        "source_id": source_id,
        "query": "Alpha 系统有什么价值",
        "top_k": 5,
        "lexical_weight": 1,
        "semantic_weight": 1,
        "wikilink_enabled": True,
        "wikilink_weight": 0.75,
        "max_per_document": 2,
    }
    search = client.post("/api/knowledge/search", json=search_request)
    assert search.status_code == 200
    assert search.json()["hits"]
    assert "模块化设计" in search.json()["answer"]
    assert search.json()["model_name"] == "test-model"
    planning, release = Event(), Event()

    def slow_wiki_model(system, prompt):
        assert current_token() is not None
        planning.set()
        assert release.wait(10)
        return wiki_model(system, prompt)

    with monkeypatch.context() as patch:
        patch.setattr(get_container().ai, "complete_json", slow_wiki_model)
        start = client.post("/api/knowledge/search/start", json=search_request)
        assert start.status_code == 200, start.text
        started = start.json()
        assert started["status"] == "running"
        assert started["source_id"] == source_id and started["result"] is None
        try:
            assert planning.wait(5)
            running = client.get(f"/api/knowledge/search/jobs/{started['job_id']}").json()
            assert running["status"] == "running" and 0 < running["progress"] < 100
        finally:
            release.set()
        finished = wait_search_job(client, started)
        assert finished["status"] == "completed" and finished["progress"] == 100
        assert finished["result"] == search.json()
    chunk_id = search.json()["hits"][0]["chunk_id"]
    detail = client.get(f"/api/knowledge/chunks/{chunk_id}")
    assert detail.status_code == 200
    assert detail.json()["full_text"]
    assert detail.json()["context"]

    project = client.post(
        "/api/projects",
        json={"name": "测试内容项目", "idea": "Alpha 系统的内容机会", "brief": "面向业务决策者"},
    )
    assert project.status_code == 200
    project_id = project.json()["id"]

    research = client.post(
        f"/api/projects/{project_id}/research/quick",
        json={
            "source_id": source_id,
            "query": "Alpha 系统有什么价值",
            "finding_count": 3,
            "use_llm": True,
        },
    )
    assert research.status_code == 200
    assert len(research.json()["nodes"]) == 6
    assert research.json()["used_llm"] is True

    canvas = client.get(f"/api/projects/{project_id}/canvas")
    assert canvas.status_code == 200
    nodes = canvas.json()["nodes"]
    finding_ids = [node["id"] for node in nodes if node["type"] in {"fact", "internal_knowledge"}]
    assert len(finding_ids) >= 2

    magic = client.post(
        f"/api/projects/{project_id}/magic",
        json={
            "node_ids": finding_ids[:2],
            "instruction": "合并成一个核心判断",
            "output_type": "insight",
        },
    )
    assert magic.status_code == 200
    insight_id = magic.json()["nodes"][0]["id"]
    challenge = client.post(
        f"/api/projects/{project_id}/magic",
        json={
            "node_ids": finding_ids[:2],
            "instruction": "挑战这些观点并指出证据缺口",
            "output_type": "challenge",
        },
    )
    assert challenge.status_code == 200
    assert challenge.json()["nodes"][0]["type"] == "challenge"
    pattern = client.post(
        f"/api/projects/{project_id}/magic",
        json={
            "node_ids": finding_ids[:2],
            "instruction": "保存为可复用的创意模式",
            "output_type": "creative_pattern",
        },
    )
    assert pattern.status_code == 200
    assert pattern.json()["nodes"][0]["type"] == "creative_pattern"

    concept = client.post(
        f"/api/projects/{project_id}/concept",
        json={"node_ids": [insight_id, finding_ids[0]], "title": "Alpha 内容概念", "use_llm": False},
    )
    assert concept.status_code == 200
    concept_id = concept.json()["nodes"][0]["id"]
    locked = client.patch(
        f"/api/projects/{project_id}/nodes/{concept_id}", json={"locked": True}
    )
    assert locked.status_code == 200
    refused = client.patch(
        f"/api/projects/{project_id}/nodes/{concept_id}", json={"body": "不应覆盖"}
    )
    assert refused.status_code == 409
    unlocked = client.patch(
        f"/api/projects/{project_id}/nodes/{concept_id}",
        json={"locked": False, "status": "candidate"},
    )
    assert unlocked.status_code == 200
    assert unlocked.json()["locked"] is False
    relocked = client.patch(
        f"/api/projects/{project_id}/nodes/{concept_id}", json={"locked": True}
    )
    assert relocked.status_code == 200

    bodies: list[str] = []
    for format_name in ("wechat", "video_script", "poster_campaign"):
        generated = client.post(
            f"/api/projects/{project_id}/content/generate",
            json={
                "node_ids": [concept_id],
                "format": format_name,
                "title": "",
                "duration_seconds": 90,
                "use_llm": False,
            },
        )
        assert generated.status_code == 200
        bodies.append(generated.json()["asset"]["body"])
    assert len(set(bodies)) == 3
    assert len(client.get(f"/api/projects/{project_id}/assets").json()) == 3

    secret = "unit-test-secret-value"
    proxy_secret = "unit-test-proxy-secret"
    provider = client.post(
        "/api/providers",
        json={
            "name": "测试兼容模型",
            "protocol": "openai_compatible",
            "base_url": "http://127.0.0.1:9999/v1",
            "api_key": secret,
            "model_name": "test-model",
            "enabled": True,
            "is_external": False,
            "temperature": 0.2,
            "max_tokens": 1000,
            "timeout_seconds": 5,
            "extra": {
                "network_mode": "custom_proxy",
                "proxy_url": "http://proxy.company.test:8080",
                "proxy_username": "corp-user",
                "proxy_password": proxy_secret,
            },
        },
    )
    assert provider.status_code == 200
    assert provider.json()["has_api_key"] is True
    assert provider.json()["has_proxy_password"] is True
    assert "api_key" not in provider.json()
    assert "proxy_password" not in provider.json()["extra"]
    assert "proxy_password_ref" not in provider.json()["extra"]

    class MockModelResponse:
        status_code = 200

        @staticmethod
        def raise_for_status() -> None:
            return None

        @staticmethod
        def json() -> dict:
            return {"choices": [{"message": {"content": "OK"}}]}

    monkeypatch.setattr("app.services.ai.gateway.AIProviderGateway._request", lambda *args, **kwargs: MockModelResponse())
    health = client.post(f"/api/providers/{provider.json()['id']}/test")
    assert health.status_code == 200
    assert health.json()["capability_test"] is True
    assert health.json()["message"] == "模型已返回文本"

    class MockModelsResponse:
        status_code = 200

        @staticmethod
        def raise_for_status() -> None:
            return None

        @staticmethod
        def json() -> dict:
            return {"data": [{"id": "deepseek-chat"}, {"id": "deepseek-reasoner"}]}

    monkeypatch.setattr("app.services.ai.gateway.AIProviderGateway._request", lambda *args, **kwargs: MockModelsResponse())
    models = client.post(
        "/api/providers/discover-models",
        json={
            "provider_id": provider.json()["id"],
            "base_url": "https://api.deepseek.com",
            "timeout_seconds": 5,
        },
    )
    assert models.status_code == 200
    assert models.json()["models"] == ["deepseek-chat", "deepseek-reasoner"]
    with sqlite3.connect(data_dir / "app.db") as db:
        rows = db.execute("SELECT * FROM provider_configs").fetchall()
        assert rows
        assert all(secret not in str(row) for row in rows)
        assert all(proxy_secret not in str(row) for row in rows)

    exported = client.get(f"/api/projects/{project_id}/export?format=json")
    assert exported.status_code == 200
    assert secret not in exported.text
    assert proxy_secret not in exported.text
    assert "测试内容项目" in exported.text
    assert client.get(f"/api/projects/{project_id}/runs").json()
    get_container.cache_clear()
