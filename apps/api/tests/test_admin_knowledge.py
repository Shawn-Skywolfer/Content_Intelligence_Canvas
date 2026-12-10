from __future__ import annotations

import io
import json
import time
import zipfile
from pathlib import Path
from threading import Event

import pytest
from fastapi.testclient import TestClient
from employee_fixtures import sign_in

from app.container import get_container
from app.domain.knowledge import KnowledgeHit
from app.main import app
from app.services.knowledge.wiki_reasoning import WikiNoEvidenceError


ADMIN = "/api/admin/knowledge-sources"
PUBLIC = "/api/knowledge-sources"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("CIC_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CIC_ANALYTICS_ADMIN_USER", "Admin")
    monkeypatch.setenv("CIC_ANALYTICS_ADMIN_PASS", "wiki-test-password")
    monkeypatch.delenv("CIC_ADMIN_MANAGED_KNOWLEDGE", raising=False)
    monkeypatch.delenv("CIC_SERVER_MODE", raising=False)
    get_container.cache_clear()
    yield sign_in(TestClient(app))
    get_container.cache_clear()


@pytest.fixture
def admin(client):
    result = client.post("/api/analytics/admin/login", json={"username": "Admin", "password": "wiki-test-password"})
    assert result.status_code == 200, result.text
    return {"X-Admin-Token": result.json()["token"]}


def wiki_zip(entries):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        for name, content in entries.items():
            archive.writestr(f"wiki/{name}", content)
    return stream.getvalue()


def upload(client, admin, entries, **params):
    result = client.post(f"{ADMIN}/upload-zip", headers=admin, params=params, content=wiki_zip(entries))
    assert result.status_code == 200, result.text
    return result.json()


def wait_for_job(client, admin, job):
    deadline = time.monotonic() + 15
    while job["status"] == "running" and time.monotonic() < deadline:
        time.sleep(.03)
        result = client.get(f"{ADMIN}/jobs/{job['job_id']}", headers=admin)
        assert result.status_code == 200, result.text
        job = result.json()
    assert job["status"] == "completed", job
    return job


def test_admin_auth_policy_and_managed_writes(client, admin, tmp_path, monkeypatch):
    assert client.get("/api/knowledge/policy").json() == {"admin_managed_knowledge": False, "server_mode": False}
    for method, endpoint, body in [
        ("GET", ADMIN, None), ("PUT", "/api/admin/knowledge-settings", {"admin_managed_knowledge": True}),
        ("POST", f"{ADMIN}/upload-zip", None), ("POST", f"{ADMIN}/sample/parse", None),
        ("GET", f"{ADMIN}/jobs/sample", None), ("PATCH", f"{ADMIN}/sample", {"enabled": False}),
        ("DELETE", f"{ADMIN}/sample", None),
    ]:
        for headers in ({}, {"X-Admin-Token": "wrong"}):
            assert client.request(method, endpoint, headers=headers, json=body).status_code == 401

    monkeypatch.setenv("CIC_ADMIN_MANAGED_KNOWLEDGE", "1")
    monkeypatch.setenv("CIC_SERVER_MODE", "cloud")
    get_container.cache_clear()
    assert client.get("/api/knowledge/policy").json() == {"admin_managed_knowledge": True, "server_mode": True}
    for method, endpoint, body in [
        ("POST", PUBLIC, {"name": "Wiki", "root_path": str(tmp_path)}),
        ("POST", f"{PUBLIC}/upload-zip", None), ("DELETE", f"{PUBLIC}/sample", None),
        ("POST", f"{PUBLIC}/sample/refresh", None), ("POST", f"{PUBLIC}/sample/refresh/start", None),
    ]:
        result = client.request(method, endpoint, json=body)
        assert result.status_code == 403, result.text
        assert "#/admin" in result.json()["detail"]
    assert client.get(PUBLIC).json() == []
    upload(client, admin, {"wiki.md": "# Shared content"}, auto_parse=False)
    assert len(client.get(PUBLIC).json()) == 1
    backup = client.get("/api/settings/export").json()
    assert client.post("/api/settings/import", json=backup).status_code == 403
    assert client.put("/api/admin/knowledge-settings", headers=admin, json={"admin_managed_knowledge": False}).status_code == 200
    get_container.cache_clear()
    assert not client.get("/api/knowledge/policy").json()["admin_managed_knowledge"]


def test_upload_multiple_parse_replace_disable_delete_and_restart(client, admin, monkeypatch):
    container = get_container()
    entered, release = Event(), Event()

    def complete(_system, user):
        data = json.loads(user)
        if "agent_context" in data:
            entered.set()
            assert release.wait(10), "the test never released the mock provider"
            assert "overview.md" in data["agent_context"]
            summary = "供电词条导航"
        else:
            assert data["titles"] == ["冷却系统"]
            summary = "冷却词条简介"
        return {"summary": summary, "domains": ["设备", "设备", "运营"]}, {"model": "wiki-test"}

    monkeypatch.setattr(container.ai, "complete_json", complete)
    try:
        one = upload(client, admin, {
            "_agent_context/overview.md": "# 全局导航",
            "_agent_context/domain-map.md": "# 知识图谱",
            "stale.md": "# 待移除的供电系统\n\n这是旧目录中的完整原文。",
        }, name="供电")
        assert entered.wait(3)
        assert one["parse_status"] == "parsing"
        assert client.post(f"{ADMIN}/{one['id']}/parse", headers=admin).status_code == 409
        assert client.delete(f"{ADMIN}/{one['id']}", headers=admin).status_code == 409
        two = upload(client, admin, {"cooling.md": "# 冷却系统\n\n这是新 Wiki 的内容。"}, name="冷却")
    finally:
        release.set()
    for source in (one, two):
        wait_for_job(client, admin, source["refresh_job"])
        assert container.chunk_store.all_for_source(source["id"])

    get_container.cache_clear()
    container = get_container()
    sources = {source["id"]: source for source in client.get(ADMIN, headers=admin).json()}
    for source in sources.values():
        assert source["parse_status"] == "ready"
        assert source["parsed_model"] == "wiki-test"
        assert source["article_count"] == 1
        assert source["ai_domains"] == ["设备", "运营"]
        assert source["ai_summary"]
        assert source["last_parsed_at"]
        assert source["refresh_job"] is None

    project = client.post("/api/projects", json={"idea": "从 Wiki 研究", "default_source_id": one["id"]}).json()
    old_chunk = container.chunk_store.all_for_source(one["id"])[0]["chunk_id"]
    original = Path(one["root_path"])
    monkeypatch.setattr(container.ai, "complete_json", lambda *_: (
        {"summary": "新版词条", "domains": ["新版"]}, {"model": "wiki-test"},
    ))
    replaced = upload(client, admin, {"current.md": "# 新供电系统\n\n这是覆盖后的完整事实。"},
                      name="新版供电", replace_source_id=one["id"], auto_parse="false")
    assert replaced["id"] == one["id"]
    assert replaced["parse_status"] == "pending"
    assert replaced["ai_summary"] == ""
    assert not original.exists()
    assert not container.chunk_store.get_chunk(old_chunk)
    started = client.post(f"{ADMIN}/{one['id']}/parse", headers=admin)
    assert started.status_code == 200
    wait_for_job(client, admin, started.json())
    assert set(container.manifest.documents_for_source(one["id"])) == {"current.md"}
    assert {row["source_path"] for row in container.chunk_store.all_for_source(one["id"])} == {"current.md"}
    assert client.get(f"/api/projects/{project['id']}").json()["source_ids"] == [one["id"]]

    updated = client.patch(f"{ADMIN}/{one['id']}", headers=admin, json={"enabled": False, "name": "已归档供电"}).json()
    assert updated["enabled"] is False and updated["name"] == "已归档供电"
    assert client.patch(f"{ADMIN}/{one['id']}", headers=admin, json={"enabled": True}).json()["enabled"] is True
    assert client.delete(f"{ADMIN}/{one['id']}", headers=admin).status_code == 204
    assert container.manifest.get_source(one["id"]) is None
    assert not container.manifest.documents_for_source(one["id"])
    assert not container.chunk_store.all_for_source(one["id"])
    assert not Path(replaced["root_path"]).exists()
    assert Path(two["root_path"]).is_dir()


def test_failed_analysis_persists_error_and_article_count(client, admin):
    invalid = upload(client, admin, {
        "_agent_context/overview.md": "# 缺少 domain-map.md",
        "article.md": "# 可索引文章\n\n内容仍然可以建索引。",
    })
    wait_for_job(client, admin, invalid["refresh_job"])
    unconfigured = upload(client, admin, {"title.md": "# 没有模型\n\n已有可索引的词条。"})
    wait_for_job(client, admin, unconfigured["refresh_job"])
    get_container.cache_clear()
    sources = {source["id"]: source for source in client.get(PUBLIC).json()}
    for source, error in ((invalid, "domain-map.md"), (unconfigured, "尚未配置可用的大模型")):
        saved = sources[source["id"]]
        assert saved["parse_status"] == "failed"
        assert saved["article_count"] == 1
        assert error in saved["parse_error"]


def test_project_binding_controls_originals_and_quick_research(client, tmp_path, monkeypatch):
    container = get_container()
    manifest, workflow = container.manifest, container.workflow
    for source_id in ("unrelated", "alpha", "beta"):
        directory = tmp_path / source_id
        directory.mkdir()
        (directory / "shared.md").write_text(f"# {source_id}\n\nFull original for {source_id}", encoding="utf-8")
        manifest.upsert_source(source_id, source_id, str(directory))

    project = client.post("/api/projects", json={"idea": "研究问题", "source_ids": ["alpha", "alpha"]}).json()
    project_id = project["id"]
    assert project["default_source_id"] == "alpha" and project["source_ids"] == ["alpha"]
    node = next(item for item in container.workspace.get_canvas(project_id)["nodes"] if item["type"] == "idea")
    node["metadata"]["research_source_id"] = "unrelated"
    node["metadata"]["evidence"] = [{"source_id": "unrelated", "path": "shared.md"}]
    container.workspace.update_node(project_id, node["id"], {"metadata": node["metadata"]})
    calls = []
    empty = set()

    def gather(source_id, *_args, **_kwargs):
        calls.append(source_id)
        if source_id in empty:
            raise WikiNoEvidenceError("无命中")
        score = {"alpha": .2, "beta": .8, "unrelated": 1}[source_id]
        return [KnowledgeHit(source_id, source_id, source_id, (), "excerpt", score, (), "shared.md", 1, 2, None, ())], {}

    monkeypatch.setattr(workflow.wiki_reasoning, "gather", gather)
    originals = workflow._wiki_context("研究主题", [node], project_id=project_id)
    assert calls == ["alpha"]
    assert [item["text"] for item in originals] == ["# alpha\n\nFull original for alpha"]

    updated = client.patch(f"/api/projects/{project_id}", json={"default_source_id": "beta", "source_ids": ["alpha", "alpha"]}).json()
    assert updated["source_ids"] == ["alpha", "beta"] and updated["default_source_id"] == "beta"
    calls.clear()
    originals = workflow._wiki_context("研究主题", [node], project_id=project_id)
    assert calls == ["alpha", "beta"]
    assert [item["source_id"] for item in originals] == ["beta", "alpha"]
    assert originals[0]["text"].endswith("Full original for beta")
    empty.add("alpha")
    assert [item["source_id"] for item in workflow._wiki_context("研究主题", [node])] == ["beta"]
    empty.add("beta")
    with pytest.raises(WikiNoEvidenceError):
        workflow._wiki_context("研究主题", [node])
    node["metadata"]["evidence"].append({"source_id": "alpha", "path": "shared.md"})
    container.workspace.update_node(project_id, node["id"], {"metadata": node["metadata"]})
    assert [item["source_id"] for item in workflow._wiki_context("研究主题", [node])] == ["alpha"]
    empty.clear()

    def complete(_system, user):
        evidence = json.loads(user)["evidence"]
        assert [item["chunk_id"] for item in evidence] == ["beta"]
        return {
            "findings": [{"type": "fact", "title": "发现", "body": "来自 beta 的证据", "evidence_chunk_ids": ["beta"]}],
            "directions": [{"title": f"方向 {i}", "body": "来自 beta 的方向", "source_finding_indexes": [0]} for i in range(3)],
        }, {"model": "wiki-test"}

    monkeypatch.setattr(container.ai, "complete_json", complete)
    research = client.post(f"/api/projects/{project_id}/research/quick", json={"query": "研究知识库", "finding_count": 3})
    assert research.status_code == 200, research.text
    assert research.json()["nodes"][0]["metadata"]["evidence"][0]["source_id"] == "beta"
    calls.clear()
    manifest.set_source_enabled("beta", False)
    assert [item["source_id"] for item in workflow._wiki_context("研究主题", [node])] == ["alpha"]
    assert calls == ["alpha"]
    invalid = client.post(f"/api/projects/{project_id}/research/quick", json={"query": "研究知识库", "source_id": "beta"})
    assert invalid.status_code == 422 and "已停用" in invalid.json()["detail"]
    manifest.delete_source("alpha")
    with pytest.raises(ValueError, match="项目绑定的知识库已停用或不存在"):
        workflow._wiki_context("研究主题", [node])
    assert calls == ["alpha"]
    cleared = client.patch(f"/api/projects/{project_id}", json={"source_ids": []}).json()
    assert cleared["default_source_id"] is None and cleared["source_ids"] == []
