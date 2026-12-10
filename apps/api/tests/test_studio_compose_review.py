from __future__ import annotations

import asyncio
import io
import json
import time
import zipfile
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from employee_fixtures import sign_in

from app.container import get_container
from app.main import app
from app.services.ai.gateway import ModelRequestTimeout
from app.services.studio import extract_document


@pytest.fixture
def studio(tmp_path, monkeypatch):
    monkeypatch.setenv("CIC_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CIC_AUTO_FAILOVER", "0")
    get_container.cache_clear()
    container = get_container()
    for sid, name, fact in (("a", "供电", "功率限制为 70 W。"), ("b", "散热", "仅适用于室内。")):
        root = tmp_path / sid
        root.mkdir()
        (root / "fact.md").write_text(f"# {name}\n\n{fact}\n", encoding="utf-8")
        container.manifest.upsert_source(sid, name, str(root))
        asyncio.run(container.indexer.refresh(name, root, source_id=sid))
        container.manifest.update_source_parse_state(sid, parse_status="ready")
    for model in ("main", "backup", "external"):
        container.workspace.upsert_provider({
            "id": model, "name": model, "model_name": model, "is_external": model == "external",
            "base_url": f"https://{model}.example/v1",
            "extra": {"display_name": f"模型 {model}", "priority": 1 if model == "external" else 10},
        })
    container.workspace.set_setting("active_provider_id", "main")
    yield sign_in(TestClient(app)), container
    get_container.cache_clear()


def wait(client, job, endpoint="/api/studio/jobs"):
    assert job.status_code == 200, job.text
    job = job.json()
    deadline = time.monotonic() + 10
    while job["status"] == "running" and time.monotonic() < deadline:
        time.sleep(.02)
        job = client.get(f"{endpoint}/{job['job_id']}").json()
    assert job["status"] != "running", job
    return job


def compose_values(**overrides):
    return {"purpose": "wechat", "audience": "技术读者", "direction": "分析功率与适用范围", "source_ids": ["a", "b"], **overrides}


def citation(index, source, quote):
    return {"index": index, "source_id": source, "path": "fact.md", "quote": quote}


def test_compose_two_wikis_validates_citations_and_resumes_draft_checks(studio, monkeypatch):
    client, container = studio
    calls = []
    gather = Mock(wraps=container.wiki_reasoning.gather)
    monkeypatch.setattr(container.wiki_reasoning, "gather", gather)

    def model(system, raw, provider):
        data = json.loads(raw)
        calls.append((provider["id"], system, data))
        if "question" in data:
            return '{"queries":[]}', {}
        assert "值得注意的是" in system and "知识库未提供" in system
        if "draft" in data and provider["id"] == "main":
            raise ModelRequestTimeout("connection diagnostic with sensitive endpoint")
        draft = {
            "title": "指标", "content": "70 W[5]。室内[7]。伪造[8]。",
            "citations": [citation(5, "a", "功率限制为 70 W。"), citation(7, "b", "仅适用于室内。"),
                          citation(8, "a", "不存在的值")],
        }
        if "draft" not in data:
            draft["content"] = "多余的内容" * 12 + draft["content"]
        return json.dumps(draft), {}

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    failed = wait(client, client.post("/api/studio/compose/start", json=compose_values(word_limit=20)))
    assert failed["status"] == "failed" and failed["stage_completed"] == "draft_ready"
    assert "sensitive" not in failed["error"]
    saved = container.workspace.get_studio_job(failed["job_id"])["context_snapshot"]
    assert len(saved["wiki_evidence"]) == 2 and saved["completed_draft"]
    assert client.post(f"/api/studio/jobs/{failed['job_id']}/resume", json={"provider_id": "external"}).status_code == 422

    result = wait(client, client.post(f"/api/studio/jobs/{failed['job_id']}/resume", json={"provider_id": "backup"}))
    assert result["status"] == "completed", result
    assert "context_snapshot" not in result and "request" not in result
    assert gather.call_count == 2
    assert [call[0] for call in calls] == ["main", "main", "main", "main", "backup"]
    draft = result["result"]
    assert draft["content"] == "70 W[1]。室内[2]。伪造。"
    assert [(ref["index"], ref["source_id"], ref["lines"]) for ref in draft["citations"]] == [(1, "a", [3, 3]), (2, "b", [3, 3])]
    project = container.workspace.create_project("创作", "输出", owner_id="10000001")
    response = client.post(f"/api/studio/compose/{result['job_id']}/save-to-project", json={"project_id": project["id"]})
    assert response.json()["body"] == draft["content"]


def test_compose_length_check_only_sends_cited_wiki_evidence(studio, monkeypatch):
    client, container = studio
    evidence_by_call = []

    def model(_system, raw, _provider):
        data = json.loads(raw)
        if "question" in data:
            return '{"queries":[]}', {}
        evidence_by_call.append({doc["source_id"] for doc in data["wiki_evidence"]})
        draft = {
            "title": "指标", "content": "供电限制 70 W[1]。",
            "citations": [citation(1, "a", "功率限制为 70 W。")],
        }
        if "draft" not in data:
            draft["content"] = "篇幅超长" * 12 + draft["content"]
        return json.dumps(draft), {}

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    job = wait(client, client.post("/api/studio/compose/start", json=compose_values(word_limit=20)))
    assert job["status"] == "completed", job
    assert evidence_by_call == [{"a", "b"}, {"a"}]
    saved = container.workspace.get_studio_job(job["job_id"])["context_snapshot"]
    assert saved["completed_draft"] == job["result"]


@pytest.mark.parametrize(("language", "limit", "draft", "repaired", "chosen", "length_detail"), [
    ("zh-CN", 3, "详细说明供电限制[1]。", "# **供电**\n\n**限制**[1]。", "# **供电**\n\n**限制**[1]。",
     "正文约 5 字，超出建议上限 3 字"),
    ("zh-CN", 5, "# **供电限制**[1]。", "详细说明\n\n**供电限制**[1]。", "# **供电限制**[1]。",
     "正文约 5 字，建议上限 5 字"),
    ("en", 3, "The exact power limit applies[1].", "**The power limit applies**[1].", "**The power limit applies**[1].",
     "about 4 words, above the suggested limit of 3"),
])
def test_compose_delivers_shorter_draft_when_compression_still_exceeds_limit(
    studio, monkeypatch, language, limit, draft, repaired, chosen, length_detail,
):
    client, container = studio
    compression_calls = []

    def model(_system, raw, _provider):
        data = json.loads(raw)
        if "question" in data:
            return '{"queries":[]}', {}
        if "draft" in data:
            compression_calls.append(data["draft"]["content"])
        return json.dumps({
            "title": "指标",
            "content": repaired if "draft" in data else draft,
            "citations": [citation(1, "a", "功率限制为 70 W。")],
        }), {}

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    job = wait(client, client.post("/api/studio/compose/start", json=compose_values(word_limit=limit, language=language)))
    assert (job["status"], job["progress"], job["phase"]) == ("completed", 100, "任务完成")
    assert compression_calls == [draft]
    result = job["result"]
    assert result["content"] == chosen
    assert result["citations"][0]["quote"] == "功率限制为 70 W。"
    assert length_detail in result["length_notice"] == job["detail"]
    saved = container.workspace.get_studio_job(job["job_id"])["context_snapshot"]
    assert saved["completed_draft"] == result


def test_review_and_revision_reuse_original_read_and_keep_verified_evidence(studio, monkeypatch):
    client, container = studio
    calls = []

    def model(_system, raw, provider):
        data = json.loads(raw)
        calls.append((provider["id"], data))
        if "question" in data:
            return '{"queries":[]}', {}
        if "findings" in data:
            assert data["findings"][0]["wiki_basis"][0]["excerpt"] == "功率限制为 70 W。"
            return json.dumps({"title": "修订", "content": "仅支持 70 W[1]。", "citations": [citation(1, "a", "功率限制为 70 W。")]}), {}
        return json.dumps({
            "verdict": "needs_revision", "summary": "功率不符",
            "findings": [
                {"category": "事实冲突", "severity": "high", "original_excerpt": "支持 100 W。", "issue": "超出上限",
                 "wiki_basis": [{"source_id": "a", "path": "fact.md", "excerpt": "功率限制为 70 W。"},
                                {"source_id": "b", "path": "fact.md", "excerpt": "功率限制为 70 W。"}],
                 "suggestion": "仅支持 70 W。"},
                {"category": "风格", "severity": "low", "original_excerpt": "不存在", "issue": "检查语气",
                 "wiki_basis": [], "suggestion": "用短句"},
            ],
        }), {}

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    reviewed = wait(client, client.post("/api/studio/review/start", json={
        "content": "支持 100 W。", "source_ids": ["a"], "review_presets": ["fact_check"], "prompt": "检查上限",
    }))
    assert reviewed["result"]["verdict"] == "high_risk"
    high, low = reviewed["result"]["findings"]
    assert len(high["wiki_basis"]) == 1 and low["original_excerpt"] == ""
    revised = wait(client, client.post(f"/api/studio/jobs/{reviewed['job_id']}/revise", json={"provider_id": "backup"}))
    assert revised["result"]["content"] == "仅支持 70 W[1]。"
    assert [provider for provider, _ in calls] == ["main", "main", "backup"]
    assert calls[-1][1]["wiki_evidence"] == calls[-2][1]["wiki_evidence"]
    container.manifest.set_source_enabled("a", False)
    assert client.post("/api/studio/review/start", json={"source_ids": ["a"], "content": "测试"}).status_code == 422


def test_auto_failover_reuses_real_map_reduce_results(studio, monkeypatch):
    client, container = studio
    container.workspace.set_setting("auto_failover", True)
    for name in ("main", "backup"):
        provider = container.workspace.get_provider(name)
        container.workspace.upsert_provider({**provider, "extra": {**provider["extra"], "context_window": 8192}})
    with open(container.manifest.get_source("a")["root_path"] + "/fact.md", "a", encoding="utf-8") as doc:
        doc.write("这段用于测试原文分片与证据恢复。\n" * 900)
    mapped, final = [], []

    def model(_system, raw, provider):
        data = json.loads(raw)
        if "question" in data:
            return '{"queries":[]}', {}
        if "wiki_parts" in data:
            mapped.append(provider["id"])
            return json.dumps({"evidence": [
                {"part_id": part["part_id"], "facts": ["功率限制为 70 W。"], "quotes": []}
                for part in data["wiki_parts"]
            ]}), {}
        final.append((provider["id"], data["wiki_evidence"]))
        if provider["id"] == "main":
            raise ModelRequestTimeout("生成阶段超时")
        return json.dumps({"title": "供电", "content": "功率 70 W[1]。",
                           "citations": [citation(1, "a", "功率限制为 70 W。")]}), {}

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    result = wait(client, client.post("/api/studio/compose/start", json=compose_values(source_ids=["a"])))
    assert result["status"] == "completed" and "已自动热切换" in result["failover_notice"], result
    assert len(mapped) >= 2 and set(mapped) == {"main"}
    assert [name for name, _ in final] == ["main", "backup"]
    assert final[0][1] == final[1][1] and final[1][1][0]["read_mode"] == "map_reduce"


def test_quick_research_manual_switch_retains_retrieval_payload(studio, monkeypatch):
    client, container = studio
    project = container.workspace.create_project("供电研究", "研究供电", default_source_id="a", source_ids=["a"], owner_id="10000001")
    calls = []

    def model(_system, raw, provider):
        data = json.loads(raw)
        calls.append((provider["id"], data))
        if "question" in data:
            return '{"queries":[]}', {}
        if provider["id"] == "main":
            raise ModelRequestTimeout("读取超时")
        return json.dumps({
            "findings": [{"type": "fact", "title": "功率上限", "body": "功率限制为 70 W。",
                          "evidence_chunk_ids": [data["evidence"][0]["chunk_id"]]}],
            "directions": [{"title": name, "body": "基于 Wiki", "source_finding_indexes": [0]}
                           for name in ("规格", "定位", "客户价值")],
        }), {}

    monkeypatch.setattr(container.ai, "_complete_for_provider", model)
    failed = wait(client, client.post(f"/api/projects/{project['id']}/research/quick/start",
        json={"query": "供电功率上限", "source_id": "a", "provider_id": "main"}),
        endpoint="/api/research/jobs")
    assert failed["status"] == "failed"
    result = wait(client, client.post(f"/api/research/jobs/{failed['job_id']}/resume", json={"provider_id": "backup"}),
                  endpoint="/api/research/jobs")
    assert result["status"] == "completed" and len(result["result"]["nodes"]) == 4
    assert [name for name, _ in calls] == ["main", "main", "backup"]
    assert calls[1][1]["evidence"] == calls[2][1]["evidence"]


def test_extract_review_files_and_reject_invalid_documents(studio):
    client, _ = studio
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:body><w:p><w:r><w:t>标题</w:t></w:r></w:p><w:tbl><w:tr><w:tc>'
            '<w:p><w:r><w:t>表格正文</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
    endpoint = "/api/studio/review/extract-file"
    for name, data, expected in (("测试.md", "# 标题".encode(), "# 标题"), ("测试.txt", "中文".encode("gbk"), "中文"),
                                 ("测试.docx", buffer.getvalue(), "标题\n表格正文")):
        response = client.post(endpoint, files={"file": (name, data)})
        assert response.status_code == 200, response.text
        assert response.json() == {"filename": name, "content": expected}
    assert client.post(endpoint, params={"filename": "坏.docx"}, content=b"invalid").status_code == 422
    assert client.post(endpoint, params={"filename": "大.txt"}, content=b"x" * (10 * 1024 * 1024 + 1)).status_code == 413
    with pytest.raises(ValueError, match="请选择"):
        extract_document("bad.pdf", b"%PDF")
