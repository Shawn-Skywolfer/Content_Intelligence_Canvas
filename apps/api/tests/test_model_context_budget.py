import json

import httpx
import pytest

from app.api.settings import _provider_response
from app.schemas.workspace import ProviderConfigRequest
from app.services.ai.cancellation import cancellation_scope
from app.services.ai.context_budget import estimate_tokens, safety_margin
from app.services.ai.gateway import AIProviderGateway, ModelRequestTimeout, completion_scope
from test_task_logs_streaming import chunk, setup_gateway, sse


@pytest.mark.parametrize("stage,deadline", [("wiki_plan", 150), ("relation_plan", 120), ("brief_review", 150)])
@pytest.mark.parametrize("mode,wire_param", [
    ("thinking", {"thinking": {"type": "enabled"}}),
    ("effort", {"reasoning_effort": "high"}),
    ("default", {}),
])
def test_reasoning_and_valid_json_survive_scoped_completion(tmp_path, monkeypatch, stage, deadline, mode, wire_param):
    def handler(request):
        payload = json.loads(request.content)
        assert payload["max_tokens"] == 3000
        assert {key: payload[key] for key in ("thinking", "reasoning_effort") if key in payload} == wire_param
        if payload.get("stream"):
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, text=sse(
                chunk(reasoning="分析" * 3100),
                {"choices": [], "usage": {"completion_tokens_details": {"reasoning_tokens": 6100}}},
                chunk(content='{"queries":["主题"]}', finish="stop"),
            ))
        return httpx.Response(200, json={
            "choices": [{"message": {"content": '{"queries":["主题"]}', "reasoning": "分析" * 3100},
                         "finish_reason": "stop"}],
            "usage": {"completion_tokens_details": {"reasoning_tokens": 6100}},
        })

    gateway, provider, token, events = setup_gateway(tmp_path, monkeypatch, handler)
    provider = {**provider, "max_tokens": 3000, "timeout_seconds": 60}
    provider["extra"].update(reasoning_mode=mode, reasoning_effort="high")
    gateway.repository.upsert_provider(provider)
    with completion_scope(stage), cancellation_scope(token):
        assert gateway.complete_json("检索规划", "原始问题")[0] == {"queries": ["主题"]}
    assert events[-1]["metrics"]["call_stage"] == stage
    assert events[-1]["metrics"]["deadline_seconds"] == deadline
    assert events[-1]["metrics"]["usage"]["completion_tokens_details"]["reasoning_tokens"] == 6100
    with completion_scope(stage):  # No task telemetry: keep the normal request path.
        assert gateway.complete_json("检索规划", "原始问题")[0] == {"queries": ["主题"]}


@pytest.mark.parametrize("status", [400, 422, None])
@pytest.mark.parametrize("stream", [True, False])
def test_explicit_off_on_ascend_and_compatibility_retry(tmp_path, monkeypatch, status, stream):
    calls = []

    def handler(request):
        payload = json.loads(request.content)
        assert bool(payload.get("stream")) == stream
        calls.append(payload)
        if status and len(calls) == 1:
            return httpx.Response(status, json={"detail": [{"loc": ["body", "thinking"], "type": "extra_forbidden"}]})
        return httpx.Response(200, json={"choices": [{"message": {"content": "正文"}}]})

    gateway, provider, token, events = setup_gateway(tmp_path, monkeypatch, handler)
    provider["base_url"] = "http://models.ascend.huawei.com/v1"
    provider["extra"].update(reasoning_mode="off", stream_output=stream)
    with cancellation_scope(token):
        assert gateway.complete("系统", "问题", provider=provider)[0] == "正文"
    assert calls[0]["thinking"] == {"type": "disabled"}
    if status:
        assert len(calls) == 2 and "thinking" not in calls[1]
        assert any("供应商拒绝关闭思考" in event["detail"] for event in events)
    else:
        assert len(calls) == 1


@pytest.mark.parametrize("message,finish,usage,error", [
    ({"content": "", "reasoning_content": "分析"}, "length", {}, "思考过程占用了输出预算"),
    ({"content": " ", "reasoning": "分析"}, "stop", {}, "思考过程占用了输出预算"),
    ({"content": None}, "stop", {"completion_tokens_details": {"reasoning_tokens": 2048}}, "思考过程占用了输出预算"),
    ({"content": ""}, "length", {}, "思考过程占用了输出预算"),
    ({"content": ""}, "stop", {}, "大模型返回了空内容"),
    ({"content": "草稿"}, "length", {}, "模型达到输出或上下文长度上限"),
])
def test_blank_and_truncated_responses_are_distinguished(tmp_path, monkeypatch, message, finish, usage, error):
    def handler(_request):
        return httpx.Response(200, json={"choices": [{"message": message, "finish_reason": finish}], "usage": usage})

    gateway, provider, _, _ = setup_gateway(tmp_path, monkeypatch, handler)
    with pytest.raises(RuntimeError, match=error):
        gateway.complete("系统", "问题", provider=provider)


def test_context_window_is_persisted_and_caps_requested_output(tmp_path, monkeypatch):
    captured = []

    def handler(request):
        captured.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "正文"}}]})

    gateway, _, token, events = setup_gateway(tmp_path, monkeypatch, handler)
    config = ProviderConfigRequest(
        name="内网模型", model_name="glm-5.3-flash", base_url="http://models.ascend.huawei.com/v1",
        max_tokens=384000, context_window=262144, timeout_seconds=1800, is_external=False,
        extra={"network_mode": "direct"},
    )
    stored = gateway.repository.upsert_provider(config.model_dump())
    assert stored["extra"]["context_window"] == _provider_response(stored).context_window == 262144
    assert stored["timeout_seconds"] == 1800 and stored["max_tokens"] == 384000
    system = "根据材料写作"
    user = "规划内容" * 2000 + '{"metric":"800V DC","title":"测量结果"}' * 2000
    with cancellation_scope(token):
        assert gateway.complete(system, user, provider=stored)[0] == "正文"
        with pytest.raises(ValueError, match="模型上下文超限"):
            gateway.complete(system, "材料" * 135000, provider=stored)
    assert len(captured) == 1
    assert captured[0]["max_tokens"] == 262144 - safety_margin(262144) - estimate_tokens(system) - estimate_tokens(user) - 24
    budget = events[-1]["metrics"]
    assert budget["requested_max_tokens"] == 384000
    assert budget["context_window"] == 262144
    assert budget["max_tokens"] == captured[0]["max_tokens"]


def test_read_timeout_is_reported_as_model_generation_not_proxy_connection(tmp_path, monkeypatch):
    def handler(request):
        raise httpx.ReadTimeout("[WinError 10060]", request=request)

    gateway, provider, _, _ = setup_gateway(tmp_path, monkeypatch, handler)
    assert "连接超时" in AIProviderGateway._connection_error(httpx.ConnectTimeout("[WinError 10060]"))
    with pytest.raises(ModelRequestTimeout, match="模型生成或思考超过读取时限") as failure:
        gateway.complete("系统", "问题", provider=provider)
    assert "WinError" not in str(failure.value)
