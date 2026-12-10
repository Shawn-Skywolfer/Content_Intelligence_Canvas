import json
from threading import Barrier, Event, Lock, Thread, get_ident
from types import SimpleNamespace

import pytest

from app.domain.knowledge import KnowledgeHit
from app.repositories.workspace import WorkspaceRepository
from app.services.ai.cancellation import (
    CancellationToken, OperationCancelled, cancellation_scope, check_cancelled, current_token,
)
from app.services.ai.context_budget import json_tokens
from app.services.ai.gateway import AIProviderGateway, provider_scope
from app.services.ai.provider_health import ProviderUnavailable
from app.services.ai.secret_store import LocalSecretStore
from app.services.knowledge.agent_context import with_agent_context
from app.services.knowledge.wiki_mapreduce import prepare_wiki_evidence
from app.services.workflow import ContentWorkflowService
from test_wiki_originals import fixture


def test_workflow_maps_all_long_articles_in_parallel_and_preserves_lineage(tmp_path):
    manifest, original_chunks, _ = fixture(tmp_path)
    texts = {
        "a": "# 起点\n\n" + "甲条件" * 4200 + "\n\n# 结尾\n来源 A 的文末指标 800V",
        "b": "# 第二篇\n\n" + "乙结论。\n\n" * 2000 + "# 尾注\n来源 B 的文末指标 96%",
    }
    for source, text in texts.items():
        (tmp_path / source / "same.md").write_text(text, encoding="utf-8")

    def get_chunk(chunk_id):
        if chunk_id == "a-second-anchor":
            return {**original_chunks.get_chunk("a"), "references": ["第二个章节"]}
        return original_chunks.get_chunk(chunk_id)

    repo = WorkspaceRepository(tmp_path / "app.db")
    gateway = AIProviderGateway(repo, LocalSecretStore(tmp_path / "secret.json"))
    project_id = repo.create_project("项目", "架构", "比较量化指标和适用条件。")["id"]
    node = repo.create_node(project_id, {"title": "分析主题", "body": "正文", "metadata": {"evidence": [
        {"chunk_id": "a", "references": ["第一个章节"]}, {"chunk_id": "a-second-anchor"},
        {"chunk_id": "b", "references": ["效率约束"]},
    ]}})
    hit = KnowledgeHit("a", "doc-a", "A", (), "摘要", 1, (), "same.md", 1, 2, None, ("搜索锚点",))
    planner = SimpleNamespace(gather=lambda *args, **kwargs: ([hit], {}))
    token = CancellationToken()
    telemetry = []
    token.on_telemetry = lambda detail, metrics, level: telemetry.append((detail, metrics, level))
    lock = Lock()
    barrier = Barrier(2)
    mapped_parts, thread_ids, main_prompt, progress = [], set(), [], []

    def complete_json(_system, prompt):
        data = json.loads(prompt)
        if "wiki_parts" not in data:
            return {"compliant": True, "violations": []}, {}
        assert current_token() is token
        assert gateway.context_window() == 16384
        assert data["focus"]["project_brief"] == "比较量化指标和适用条件。"
        assert data["focus"]["instruction"] == "比较两篇资料"
        assert json_tokens(data) < 16384 // 2
        with lock:
            synchronize = len(thread_ids) < 2
            thread_ids.add(get_ident())
            mapped_parts.extend(data["wiki_parts"])
        if synchronize:
            barrier.wait(3)
        return {"evidence": [
            {"part_id": part["part_id"], "facts": ["共同条件"], "quotes": [
                *[line for line in part["text"].splitlines() if "文末指标" in line],
                "这是未出现的摘录",
            ]} for part in data["wiki_parts"]
        ]}, {}

    def complete(_system, prompt):
        main_prompt.append(json.loads(prompt))
        return "供电指标比较", {}

    ai = SimpleNamespace(context_window=gateway.context_window, complete_json=complete_json, complete=complete)
    workflow = ContentWorkflowService(repo, SimpleNamespace(manifest=manifest), SimpleNamespace(get_chunk=get_chunk), ai, planner)
    with provider_scope({"extra": {"context_window": 16384}}), cancellation_scope(token):
        output, *_ = workflow.magic(project_id, [node["id"]], "比较两篇资料", "note", upstream_depth=0,
                                    progress=lambda *event: progress.append(event))
    assert len(thread_ids) >= 2
    for source, original in texts.items():
        parts = sorted([part for part in mapped_parts if part["source_id"] == source], key=lambda part: part["part_id"])
        assert len(parts) > 1
        assert "".join(part["text"] for part in parts) == original
    assert len(main_prompt) == 1
    final = {item["source_id"]: item for item in main_prompt[0]["wiki_evidence"]}
    assert final["a"]["text"].count("共同条件") == 1
    assert "800V" in final["a"]["text"] and "96%" in final["b"]["text"]
    assert "原文摘录：" in final["a"]["text"] and "这是未出现的摘录" not in final["a"]["text"]
    assert final["a"]["related_chunk_ids"] == ["a", "a-second-anchor"]
    assert final["a"]["referenced_by_node_ids"] == [node["id"]]
    assert final["a"]["references"] == ["第一个章节", "第二个章节", "搜索锚点"]
    assert {(item["chunk_id"], item["source_id"], item["path"]) for item in output["metadata"]["evidence"]} == {
        ("a", "a", "same.md"), ("a-second-anchor", "a", "same.md"), ("b", "b", "same.md"),
    }
    assert next(item for item in output["metadata"]["evidence"] if item["chunk_id"] == "a")["references"] == final["a"]["references"]
    assert {item["read_mode"] for item in output["metadata"]["wiki_original_documents"]} == {"map_reduce"}
    assert any("多线程并发提炼 2 篇" in event[2] for event in progress)
    assert any(metrics.get("stage") == "wiki_map_reduce" and metrics["threads"] >= 2 for _, metrics, _ in telemetry)


def test_wiki_map_threads_observe_parent_cancellation():
    token = CancellationToken()
    started = Event()
    seen = []
    original = {"source_id": "wiki", "chunk_id": "id", "path": "page.md", "title": "证据",
                "text": "超大原始文档。" * 4200, "references": ["章节"], "read_mode": "full_document"}

    def complete_json(*_args):
        seen.append(current_token())
        started.set()
        assert token.event.wait(3)
        check_cancelled()
        pytest.fail("A running map must not ignore cancellation")

    def cancel():
        if started.wait(3):
            token.cancel()

    ai = SimpleNamespace(context_window=lambda: 8192, complete_json=complete_json)
    canceller = Thread(target=cancel)
    canceller.start()
    try:
        with cancellation_scope(token), pytest.raises(OperationCancelled):
            prepare_wiki_evidence(ai, [original], {"instruction": "读完"})
    finally:
        canceller.join(4)
    assert seen and all(item is token for item in seen)


def test_failed_batch_splits_and_successful_children_survive_resume(monkeypatch):
    from app.services.knowledge import wiki_mapreduce

    parts = [{"part_id": index, "document_index": 0, "text": f"原文 {index}"} for index in range(1, 5)]
    monkeypatch.setattr(wiki_mapreduce, "_batches", lambda *_: [parts])
    wiki = [{"source_id": "wiki", "path": "article.md", "text": "长文章。" * 7000}]
    token = CancellationToken()
    calls = []
    broken = True

    def complete_json(system, prompt):
        ids = tuple(part["part_id"] for part in json.loads(prompt)["wiki_parts"])
        calls.append(ids)
        if len(ids) > 1:
            raise ProviderUnavailable("超时", reason="timeout")
        if ids == (4,) and broken:
            raise ProviderUnavailable("超时", reason="timeout")
        if ids == (2,) and "上次校验失败" not in system:
            raise json.JSONDecodeError("invalid", "", 0)
        return {"evidence": [{"part_id": ids[0], "facts": [f"Fact {ids[0]}"]}]}, {}

    gateway = SimpleNamespace(complete_json=complete_json, context_window=lambda: 8192)
    with cancellation_scope(token):
        with pytest.raises(ProviderUnavailable):
            prepare_wiki_evidence(gateway, wiki, {"instruction": "提炼"})
        assert len(token.context_snapshot["wiki_map_batches"]) == 3
        assert calls.count((2,)) == 2
        assert len(token.context_snapshot["wiki_map_splits"]) == 3
        broken = False
        calls.clear()
        evidence = prepare_wiki_evidence(gateway, wiki, {"instruction": "提炼"})
    assert calls == [(4,)]
    assert all(f"Fact {index}" in evidence[0]["text"] for index in range(1, 5))


def test_planning_nodes_keep_entities_and_references_without_repeated_excerpts():
    excerpt = "冗余原文" * 2000
    node = {"id": "n1", "type": "note", "title": "储能方案", "summary": "技术和市场边界",
            "body": "主体概念" * 500 + "\n## 北美电网并网规则\n" + "市场材料" * 600 + "尾部概念",
            "metadata": {"evidence": [
                {"title": "参考文档", "path": "vendor.md", "keywords": ["PCS", "TCO"],
                 "references": ["https://example.org/technology"], "excerpt": excerpt},
                {"title": "参考文档", "path": "vendor.md", "keywords": ["PCS"],
                 "heading": ["技术关系"], "text": excerpt},
            ]}}
    near = {**node, "id": "n2"}
    selected, upstream = ContentWorkflowService._planning_nodes([node], [near])
    assert selected["id"] == "n1" and upstream["id"] == "n2"
    assert len(selected["body"]) <= 3000 and len(upstream["body"]) <= 1200
    assert selected["body"].startswith("主体概念") and selected["body"].endswith("尾部概念")
    assert selected["summary"] == "技术和市场边界"
    assert selected["headings"] == ["北美电网并网规则"]
    assert selected["references"] == {
        "titles": ["参考文档"], "paths": ["vendor.md"], "keywords": ["PCS", "TCO", "https://example.org/technology", "技术关系"],
    }
    assert "冗余原文" not in json.dumps([selected, upstream], ensure_ascii=False)


def test_lineage_depth_uses_shortest_path_and_retains_selected_citations(tmp_path):
    repo = WorkspaceRepository(tmp_path / "app.db")
    project = repo.create_project("项目", "概念", "")
    pid = project["id"]

    def create(title, sources=(), inherited=()):
        return repo.create_node(pid, {"title": title, "metadata": {
            "evidence": [{"chunk_id": title}], "source_node_ids": list(sources),
            "inherited_upstream_ids": list(inherited), "inherited_upstream_depth": 6,
        }})

    root = create("深层")
    old = create("第二层", [root["id"]])
    nearest = create("第一层", [old["id"]])
    selected = create("所选", [nearest["id"]], [nearest["id"], old["id"], root["id"]])
    repo.create_edge(pid, root["id"], old["id"], "context")
    repo.create_edge(pid, selected["id"], old["id"], "context")
    workflow = ContentWorkflowService(repo, None, None, None, None)
    for depth, expected in enumerate([["所选"], ["所选", "第一层"], ["所选", "第一层", "第二层"]]):
        assert [item["chunk_id"] for item in workflow._lineage_references([selected], depth)] == expected


def test_oversized_agent_guides_are_bounded_and_reported(caplog):
    ai = SimpleNamespace(context_window=lambda: 8192)
    guides = {"overview.md": "总览段落\n\n" * 1900, "domain-map.md": "关系段落\n\n" * 1900}
    with caplog.at_level("INFO"):
        compact = with_agent_context(ai, {"question": "架构"}, guides)
    assert json_tokens(compact) < 8192 - 2048
    assert list(compact["agent_context"]) == list(guides)
    assert compact["agent_context"]["overview.md"].endswith("总览段落")
    assert compact["agent_context"]["domain-map.md"].endswith("关系段落")
    assert "shortened" in caplog.text
    small = {key: value[:24] for key, value in guides.items()}
    assert with_agent_context(ai, {"question": "架构"}, small)["agent_context"] == small
