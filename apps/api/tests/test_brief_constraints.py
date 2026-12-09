import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services.brief_constraints import enforce_brief, hard_rules


def test_no_brief_does_not_add_model_calls():
    ai = SimpleNamespace(complete_json=Mock())
    body, check = enforce_brief(ai, "正文", "", "润色", {})
    assert body == "正文" and check["status"] == "not_configured"
    ai.complete_json.assert_not_called()


def test_reviewer_cannot_waive_program_count_and_repair_receives_bounded_evidence():
    full = "完整词条" * 2000 + "末尾的必要适用条件"
    ai = SimpleNamespace(complete_json=Mock(return_value=({"compliant": True, "violations": []}, {})),
                         complete=Mock(return_value=("【简报】合规正文", {})))
    events = []
    original = {"text": full, "chunk_id": "aa", "source_id": "wiki", "path": "a.md",
                "references": ["适用条件"], "read_mode": "full_document"}
    body, check = enforce_brief(ai, "【简报】" + "过长文字" * 40, "必须以【简报】开头，不超过30字", "润色",
                                {"wiki_evidence": [original]}, events.append)
    assert body == "【简报】合规正文" and check["repaired"]
    assert ai.complete_json.call_count == 2
    repair = json.loads(ai.complete.call_args.args[1])
    compact = repair["wiki_evidence"][0]
    assert len(compact["text"]) < 1200
    assert "末尾的必要适用条件" in compact["text"]
    assert {key: value for key, value in compact.items() if key != "text"} == {
        key: value for key, value in original.items() if key != "text"
    }
    assert all(json.loads(call.args[1])["wiki_evidence"] == [compact] for call in ai.complete_json.call_args_list)
    assert "字数超限" in repair["violations"][0]
    assert any("自动修订" in event for event in events)


def test_semantic_violation_is_repaired_and_persistent_failure_is_rejected():
    ai = SimpleNamespace(complete_json=Mock(side_effect=[({"compliant": False, "violations": ["没有面向技术决策者"]}, {}), ({"compliant": False, "violations": ["仍然夸大可靠性"]}, {})]),
                         complete=Mock(return_value=("修改稿", {})))
    with pytest.raises(ValueError, match="草稿未通过内容简报核对.*仍然夸大可靠性"):
        enforce_brief(ai, "初稿", "面向技术决策者，不夸大可靠性", "润色", {})


def test_explicit_instruction_overrides_specific_brief_rule():
    assert hard_rules("不超过100字，以【简报】开头", "本次不超过200字") == {"max_characters": 200, "prefix": "【简报】"}
    assert hard_rules("不超过100字，以【简报】开头", "取消字数限制") == {"max_characters": None, "prefix": "【简报】"}
    assert hard_rules("不超过100字", "字数改为150字") == {"max_characters": 150, "prefix": None}
    assert hard_rules("不超过100字", "详细润色") == {"max_characters": 100, "prefix": None}


def test_failed_brief_review_does_not_create_output_node_or_asset(tmp_path):
    from app.repositories.workspace import WorkspaceRepository
    from app.services.workflow import ContentWorkflowService
    repo = WorkspaceRepository(tmp_path / "app.db")
    project = repo.create_project("项目", "主题", "不超过10字")
    node = repo.create_node(project["id"], {"title": "输入", "body": "有据可查的材料"})
    ai = SimpleNamespace(complete=Mock(return_value=("超长的初稿或修订稿" * 10, {})),
                         complete_json=Mock(return_value=({"compliant": True, "violations": []}, {})))
    workflow = ContentWorkflowService(repo, SimpleNamespace(manifest=SimpleNamespace(list_sources=lambda: [])), None, ai, None)
    original = repo.get_canvas(project["id"])
    with pytest.raises(ValueError, match="字数超限"):
        workflow.generate_content(project["id"], [node["id"]], "wechat", "草稿", 90, True)
    assert len(repo.get_canvas(project["id"])["nodes"]) == len(original["nodes"])
    assert not repo.list_assets(project["id"])
    assert repo.list_runs(project["id"])[0]["status"] == "failed"


def test_completed_draft_survives_failed_revision_in_persisted_task(tmp_path, monkeypatch):
    from app.api import workspace as routes
    from app.repositories.workspace import WorkspaceRepository
    from app.schemas.workspace import MagicRequest
    from app.services.workflow import ContentWorkflowService
    from app.services.ai.cancellation import CancellationToken
    repo = WorkspaceRepository(tmp_path / "app.db")
    project = repo.create_project("项目", "主题", "必须明确品牌名称")
    source = repo.create_node(project["id"], {"title": "输入", "body": "原始材料"})
    job = repo.create_magic_job(project["id"], [source["id"]])
    saved = []
    def review(*_args):
        saved.append(repo.get_magic_job(job["job_id"])["result"]["completed_draft"])
        return {"compliant": False, "violations": ["缺少品牌"]}, {}
    ai = SimpleNamespace(complete=Mock(side_effect=[("已完整收到的第一版正文", {}), RuntimeError("修订连接中断")]), complete_json=review)
    workflow = ContentWorkflowService(repo, SimpleNamespace(manifest=SimpleNamespace(list_sources=lambda: [])), None, ai, None)
    monkeypatch.setattr(routes, "get_container", lambda: SimpleNamespace(workspace=repo, workflow=workflow))
    routes._run_magic_job(job["job_id"], project["id"], MagicRequest(node_ids=[source["id"]], instruction="生成内容", output_type="output"), CancellationToken(), None, 1)
    result = repo.get_magic_job(job["job_id"])
    assert result["status"] == "failed"
    assert saved == ["已完整收到的第一版正文"]
    assert result["result"]["completed_draft"] == "已完整收到的第一版正文"
    assert result["result"]["draft_status"] == "简报核对未完成，不能视为定稿"
    assert not repo.list_assets(project["id"])
