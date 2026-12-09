from __future__ import annotations

import json
import logging
import os
import re
import ssl
import time
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from typing import Any, Callable
from urllib.parse import urlsplit
from urllib.request import getproxies, proxy_bypass

import httpx
from app.services.ai.cancellation import check_cancelled, current_token
from app.services.ai.context_budget import (
    MIN_OUTPUT_TOKENS, context_window, estimate_tokens, safety_margin,
)

from app.repositories.workspace import WorkspaceRepository
from app.services.ai.secret_store import LocalSecretStore


JSON_BLOCK_RE = re.compile(r"```(?:json)?\s*(.*?)```", re.DOTALL | re.IGNORECASE)
logger = logging.getLogger(__name__)
_task_provider: ContextVar[dict[str, Any] | None] = ContextVar("task_provider", default=None)
_completion_policy: ContextVar[dict[str, Any]] = ContextVar("completion_policy", default={})
PLANNING_TIMEOUTS = {"wiki_plan": 150, "relation_plan": 120, "wiki_map": 150, "brief_review": 150}


class ModelRequestTimeout(RuntimeError):
    """A bounded call failed; the parent task may recover using completed work."""


@contextmanager
def completion_scope(stage: str, *, timeout: float | None = None, max_tokens: int | None = None):
    marker = _completion_policy.set({"stage": stage, "timeout": timeout, "max_tokens": max_tokens})
    try:
        yield
    finally:
        _completion_policy.reset(marker)


@contextmanager
def provider_scope(provider: dict[str, Any] | None):
    marker = _task_provider.set(provider)
    try:
        yield
    finally:
        _task_provider.reset(marker)


class ProviderConnectionError(RuntimeError):
    """A readable aggregate of the connection routes attempted for one provider request."""


class AIProviderGateway:
    def __init__(self, repository: WorkspaceRepository, secrets: LocalSecretStore) -> None:
        self.repository = repository
        self.secrets = secrets

    @staticmethod
    def _chat_url(base_url: str) -> str:
        clean = base_url.rstrip("/")
        if clean.endswith("/chat/completions"):
            return clean
        return f"{clean}/chat/completions"

    @staticmethod
    def _models_url(base_url: str) -> str:
        clean = base_url.rstrip("/")
        if clean.endswith("/chat/completions"):
            clean = clean[: -len("/chat/completions")]
        if clean.endswith("/models"):
            return clean
        return f"{clean}/models"

    @staticmethod
    def _proxy_url(value: str | None) -> str | None:
        if not value or not value.strip():
            return None
        candidate = value.strip()
        if "://" not in candidate:
            candidate = f"http://{candidate}"
        try:
            parsed = urlsplit(candidate)
            _ = parsed.port
        except ValueError:
            return None
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return None
        return candidate

    @classmethod
    def _windows_proxy_candidates(cls, scheme: str) -> list[str]:
        if os.name != "nt":
            return []
        try:
            import winreg

            key_path = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
                enabled = int(winreg.QueryValueEx(key, "ProxyEnable")[0])
                raw = str(winreg.QueryValueEx(key, "ProxyServer")[0]).strip()
            if not enabled or not raw:
                return []
            if "=" not in raw:
                return [raw]
            values: dict[str, str] = {}
            for item in raw.split(";"):
                key_name, separator, value = item.partition("=")
                if separator and value.strip():
                    values[key_name.strip().lower()] = value.strip()
            return [value for value in (values.get(scheme), values.get("https"), values.get("http")) if value]
        except (OSError, ValueError):
            return []

    @classmethod
    def _system_proxy(cls, target_url: str) -> str | None:
        parsed = urlsplit(target_url)
        try:
            if parsed.hostname and proxy_bypass(parsed.hostname):
                return None
        except (OSError, ValueError):
            pass
        discovered = getproxies()
        candidates = [
            discovered.get(parsed.scheme),
            discovered.get("all"),
            *cls._windows_proxy_candidates(parsed.scheme),
        ]
        for candidate in candidates:
            proxy = cls._proxy_url(candidate)
            if proxy:
                return proxy
        return None

    @classmethod
    def _network_routes(
        cls,
        target_url: str,
        network_mode: str,
        proxy_url: str | None,
        proxy_username: str | None = None,
        proxy_password: str | None = None,
    ) -> list[tuple[str, str | httpx.Proxy | None]]:
        if network_mode == "direct":
            return [("直连", None)]
        if network_mode == "custom_proxy":
            proxy = cls._proxy_url(proxy_url)
            if not proxy:
                raise ProviderConnectionError("自定义代理地址无效，请填写 http://主机:端口")
            proxy_config: str | httpx.Proxy = proxy
            if proxy_username:
                proxy_config = httpx.Proxy(proxy, auth=(proxy_username, proxy_password or ""))
            return [("企业代理", proxy_config)]
        system_proxy = cls._system_proxy(target_url)
        if network_mode == "system_proxy":
            if not system_proxy:
                raise ProviderConnectionError("未检测到可用的 Windows 系统代理，请改用自动、直连或自定义代理")
            return [("系统代理", system_proxy)]
        routes: list[tuple[str, str | httpx.Proxy | None]] = []
        if system_proxy:
            routes.append(("系统代理", system_proxy))
        routes.append(("直连", None))
        return routes

    @staticmethod
    def _connection_error(exc: Exception) -> str:
        message = str(exc).strip()
        if isinstance(exc, httpx.ReadTimeout):
            return "模型生成或思考超过读取时限，请开启流式接收或调大模型超时秒数"
        if isinstance(exc, httpx.ConnectTimeout) or "WinError 10060" in message:
            return "连接超时，请检查网络或代理"
        if isinstance(exc, httpx.TimeoutException):
            return f"模型请求传输超时：{message or type(exc).__name__}"
        if isinstance(exc, httpx.ProxyError):
            return f"代理不可用：{message or type(exc).__name__}"
        if isinstance(exc, httpx.ConnectError):
            return f"无法建立连接：{message or type(exc).__name__}"
        return message or type(exc).__name__

    def _network_settings(
        self,
        provider: dict[str, Any],
    ) -> tuple[str, str | None, str | None, str | None]:
        extra = provider.get("extra") if isinstance(provider.get("extra"), dict) else {}
        from app.services.network_settings import NetworkSettings
        resolved = NetworkSettings(self.repository, self.secrets).resolve(extra)
        return tuple(resolved[key] for key in ("network_mode", "proxy_url", "proxy_username", "proxy_password"))

    @staticmethod
    def _ssl_verification() -> ssl.SSLContext | bool:
        try:
            import truststore

            return truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        except ImportError:
            return True

    @staticmethod
    def _route_label(response: httpx.Response) -> str:
        extensions = getattr(response, "extensions", {}) or {}
        return str(extensions.get("cic_network_route") or "自动网络")

    @classmethod
    def _request(
        cls,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        timeout: int | float,
        json_payload: dict[str, Any] | None = None,
        network_mode: str = "auto",
        proxy_url: str | None = None,
        proxy_username: str | None = None,
        proxy_password: str | None = None,
        progress: Callable[[str], None] | None = None,
    ) -> httpx.Response:
        errors: list[str] = []
        token = current_token()
        routes = cls._network_routes(url, network_mode, proxy_url, proxy_username, proxy_password)
        route_timeout = float(timeout)
        request_timeout = httpx.Timeout(route_timeout, connect=min(route_timeout, 12.0))
        for index, (label, proxy) in enumerate(routes):
            check_cancelled()
            if token and token.on_network:
                token.on_network(f"正在通过{label}连接模型接口：{url}")
            if token and token.on_telemetry:
                token.on_telemetry(f"连接线路：{label}", {"route": label, "route_timeout_seconds": route_timeout,
                                   "route_index": index + 1, "route_count": len(routes)}, "info")
            if progress:
                progress(f"正在通过{label}连接并等待模型响应（第 {index + 1}/{len(routes)} 条线路）")
            try:
                with httpx.Client(
                    trust_env=False,
                    proxy=proxy,
                    timeout=request_timeout,
                    follow_redirects=True,
                    verify=cls._ssl_verification(),
                ) as client:
                    if token:
                        token.bind(client)
                    try:
                        response = client.request(method, url, headers=headers, json=json_payload)
                        # Publish a fully received body before TLS/client teardown, which
                        # can itself stall on Windows. Parsing remains supervised.
                        if token and token.on_response and (response.status_code not in {407, 502, 503, 504} or index + 1 == len(routes)):
                            token.on_response(response)
                    finally:
                        if token:
                            token.unbind(client)
                check_cancelled()
                if token and token.on_network:
                    token.on_network(f"{label}已返回 HTTP {response.status_code}")
                if progress:
                    progress(f"收到 HTTP {response.status_code}，正在解析模型结果")
                if response.status_code in {407, 502, 503, 504} and index + 1 < len(routes):
                    errors.append(f"{label}：HTTP {response.status_code}")
                    continue
                response.extensions["cic_network_route"] = label
                return response
            except httpx.ReadTimeout as exc:
                check_cancelled()
                raise ModelRequestTimeout(f"{label}：{cls._connection_error(exc)}") from exc
            except (httpx.TransportError, ValueError, OSError) as exc:
                check_cancelled()
                errors.append(f"{label}：{cls._connection_error(exc)}")
        check_cancelled()
        detail = "；".join(errors) or "没有可用连接方式"
        raise ProviderConnectionError(
            f"自动网络连接失败：{detail}。请在模型配置中切换网络连接方式或填写代理地址"
        )

    @staticmethod
    def _http_error_message(prefix: str, response: httpx.Response) -> str:
        detail = ""
        try:
            payload = response.json()
            error = payload.get("error") if isinstance(payload, dict) else None
            if isinstance(error, dict):
                detail = str(error.get("message") or error.get("code") or "")
            elif error:
                detail = str(error)
            elif isinstance(payload, dict):
                detail = str(payload.get("message") or payload.get("detail") or "")
        except (ValueError, TypeError):
            detail = response.text.strip()[:240]
        suffix = f"：{detail}" if detail else ""
        return f"{prefix}：HTTP {response.status_code}{suffix}"

    @staticmethod
    def rejects_thinking(response: httpx.Response, payload: dict[str, Any]) -> bool:
        if response.status_code not in {400, 422} or payload.get("thinking") != {"type": "disabled"}:
            return False
        detail = response.text.lower()
        return "thinking" in detail and any(word in detail for word in (
            "unknown", "unexpected", "unsupported", "not support", "not permitted", "not allowed",
            "unrecognized", "extra_forbidden", "extra inputs", "invalid parameter", "未知", "不支持",
        ))

    def _request_chat(self, url: str, payload: dict[str, Any], **options: Any) -> httpx.Response:
        token = current_token()
        publish = token.on_response if token else None
        if publish:
            # A rejected optional parameter is provisional, even if the full body
            # arrived before the transport finished closing.
            token.on_response = lambda response: None if self.rejects_thinking(response, payload) else publish(response)
        try:
            response = self._request("POST", url, json_payload=payload, **options)
        finally:
            if publish:
                token.on_response = publish
        if self.rejects_thinking(response, payload):
            check_cancelled()
            if token and token.on_telemetry:
                token.on_telemetry("供应商拒绝关闭思考的参数，移除该参数后重试", {}, "warning")
            payload = {key: value for key, value in payload.items() if key != "thinking"}
            response = self._request("POST", url, json_payload=payload, **options)
        return response

    def _headers(self, provider: dict[str, Any]) -> dict[str, str]:
        key = provider.get("api_key") or self.secrets.get(provider.get("secret_ref"))
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        return headers

    def list_models(self, provider: dict[str, Any]) -> dict[str, Any]:
        started = time.perf_counter()
        try:
            network_mode, proxy_url, proxy_username, proxy_password = self._network_settings(provider)
            response = self._request(
                "GET",
                self._models_url(provider["base_url"]),
                headers=self._headers(provider),
                timeout=provider.get("timeout_seconds", 60),
                network_mode=network_mode,
                proxy_url=proxy_url,
                proxy_username=proxy_username,
                proxy_password=proxy_password,
            )
            response.raise_for_status()
            payload = response.json()
            raw_models = payload.get("data", payload.get("models", []))
            models = sorted(
                {
                    str(item.get("id") or item.get("name"))
                    for item in raw_models
                    if isinstance(item, dict) and (item.get("id") or item.get("name"))
                }
            )
            return {
                "models": models,
                "count": len(models),
                "latency_ms": int((time.perf_counter() - started) * 1000),
                "message": (
                    f"已获取 {len(models)} 个模型（{self._route_label(response)}）"
                    if models
                    else f"接口可达，但没有返回模型列表（{self._route_label(response)}）"
                ),
            }
        except httpx.HTTPStatusError as exc:
            raise RuntimeError(self._http_error_message("获取模型失败", exc.response)) from exc
        except Exception as exc:
            raise RuntimeError(f"获取模型失败：{exc}") from exc

    def health_check(self, provider: dict[str, Any], progress: Callable[[str], None] | None = None) -> dict[str, Any]:
        started = time.perf_counter()
        extra = provider.get("extra") or {}
        test_model = str(extra.get("test_model") or provider["model_name"])
        test_timeout = max(5, min(30, int(extra.get("test_timeout_seconds") or 15)))
        test_tokens = max(64, min(512, int(extra.get("test_max_tokens") or 256)))
        endpoint = self._chat_url(provider["base_url"])
        try:
            network_mode, proxy_url, proxy_username, proxy_password = self._network_settings(provider)
            if progress:
                progress(f"已准备测试文本“请只回复 OK”；模型 {test_model}，每条线路最多等待 {test_timeout} 秒")
            response = self._request_chat(
                endpoint,
                headers=self._headers(provider),
                payload={
                    "model": test_model,
                    "messages": [{"role": "user", "content": "请只回复 OK"}],
                    "max_tokens": test_tokens,
                    **self._reasoning_payload(provider),
                },
                timeout=test_timeout,
                network_mode=network_mode,
                proxy_url=proxy_url,
                proxy_username=proxy_username,
                proxy_password=proxy_password,
                progress=progress,
            )
            latency = int((time.perf_counter() - started) * 1000)
            response.raise_for_status()
            payload = response.json()
            content = self._extract_content(payload)
            choice = (payload.get("choices") or [{}])[0] if isinstance(payload, dict) else {}
            finish_reason = choice.get("finish_reason")
            reasoning_only = self._has_reasoning(payload) and not content
            usage = payload.get("usage") if isinstance(payload, dict) else None
            detail = "模型已返回文本" if content else ("输出额度耗尽，只有思考内容；可提高测试输出 token 或换用非推理测试模型" if reasoning_only or finish_reason == "length" else "接口返回 HTTP 200，但未返回文本；请核对模型 ID 与响应格式")
            return {
                "reachable": True,
                "authenticated": True,
                "capability_test": bool(content),
                "status": "success" if content else "failed",
                "http_status": response.status_code,
                "route": self._route_label(response),
                "tested_model": test_model,
                "endpoint": endpoint,
                "latency_ms": latency,
                "finish_reason": finish_reason,
                "usage": usage,
                "response_excerpt": content[:200] if content else "",
                "sent_prompt": "请只回复 OK",
                "test_max_tokens": test_tokens,
                "checked_at": datetime.utcnow().isoformat() + "Z",
                "message": detail,
            }
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            return {
                "reachable": True,
                "authenticated": status not in {401, 403},
                "capability_test": False,
                "status": "failed",
                "http_status": status,
                "route": self._route_label(exc.response),
                "tested_model": test_model,
                "endpoint": endpoint,
                "latency_ms": int((time.perf_counter() - started) * 1000),
                "checked_at": datetime.utcnow().isoformat() + "Z",
                "message": self._http_error_message("模型调用失败", exc.response),
            }
        except Exception as exc:  # Provider error must not crash the workspace.
            return {
                "reachable": False,
                "authenticated": False,
                "capability_test": False,
                "status": "failed",
                "http_status": None,
                "tested_model": test_model,
                "endpoint": endpoint,
                "latency_ms": int((time.perf_counter() - started) * 1000),
                "checked_at": datetime.utcnow().isoformat() + "Z",
                "message": f"连接失败：{exc}",
            }

    @staticmethod
    def _reasoning_payload(provider: dict[str, Any]) -> dict[str, Any]:
        extra = provider.get("extra") or {}
        mode = extra.get("reasoning_mode")
        if mode == "off" or (mode is None and urlsplit(str(provider.get("base_url") or "")).hostname == "api.deepseek.com"):
            return {"thinking": {"type": "disabled"}}
        if mode == "effort":
            effort = extra.get("reasoning_effort", "medium")
            return {"reasoning_effort": effort if effort in ("low", "medium", "high") else "medium"}
        if mode == "thinking":
            return {"thinking": {"type": "enabled"}}
        return {}

    def query_quota(self, provider: dict[str, Any]) -> dict[str, Any]:
        extra = provider.get("extra") or {}
        url = str(extra.get("quota_url") or "").strip()
        field = str(extra.get("quota_json_path") or "").strip()
        if not url.startswith(("https://", "http://")) or not field:
            raise ValueError("请先配置供应商的额度查询地址及 JSON 字段路径")
        mode, proxy_url, username, password = self._network_settings(provider)
        response = self._request("GET", url, headers=self._headers(provider), timeout=10,
                                 network_mode=mode, proxy_url=proxy_url, proxy_username=username, proxy_password=password)
        if response.status_code >= 400:
            raise RuntimeError(self._http_error_message("额度查询失败", response))
        value: Any = response.json()
        for part in field.split("."):
            if not isinstance(value, dict) or part not in value:
                raise ValueError(f"额度响应中没有字段 {field}，请检查 JSON 路径")
            value = value[part]
        if not isinstance(value, (int, float, str, bool)):
            raise ValueError("额度字段应为数字或文本")
        return {"value": value, "unit": str(extra.get("quota_unit") or ""), "route": self._route_label(response)}

    def complete(
        self,
        system: str,
        user: str,
        *,
        provider: dict[str, Any] | None = None,
    ) -> tuple[str, dict[str, str]]:
        provider = provider or _task_provider.get() or self.repository.active_provider()
        if not provider:
            raise RuntimeError("尚未配置可用的大模型")
        if self.repository.get_setting("protect_internal_data", True) and provider.get("is_external"):
            raise PermissionError("数据保护已开启，不能把内部知识发送给外部模型")
        check_cancelled()
        policy = _completion_policy.get()
        stage = policy.get("stage", "generation")
        timeout = float(provider.get("timeout_seconds", 60))
        requested_tokens = int(provider.get("max_tokens", 3000))
        if policy:
            timeout = policy["timeout"] if policy["timeout"] is not None else max(
                PLANNING_TIMEOUTS.get(stage, 150), min(timeout, 240),
            )
            requested_tokens = policy["max_tokens"] or max(8192, min(requested_tokens, 16384))
        window = context_window(provider)
        input_tokens = estimate_tokens(system) + estimate_tokens(user) + 24
        available = window - input_tokens - safety_margin(window)
        if available < min(requested_tokens, MIN_OUTPUT_TOKENS):
            raise ValueError(f"模型上下文超限：估算输入 {input_tokens} token，上下文窗口 {window} token，"
                             "预留的输出空间不足。请缩小输入上下文或按模型能力调整上下文窗口")
        output_tokens = min(requested_tokens, available)
        budget = {"requested_max_tokens": requested_tokens, "max_tokens": output_tokens,
                  "estimated_input_tokens": input_tokens, "context_window": window,
                  "reasoning_mode": (provider.get("extra") or {}).get("reasoning_mode") or "default",
                  "call_stage": stage}
        if output_tokens < requested_tokens:
            logger.info("Model output budget capped for %s: %s", stage, budget)
        network_mode, proxy_url, proxy_username, proxy_password = self._network_settings(provider)
        payload = {
            "model": provider["model_name"],
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "temperature": provider.get("temperature", 0.3),
            "max_tokens": output_tokens,
            **self._reasoning_payload(provider),
        }
        token = current_token()
        stream = bool(token and token.on_telemetry and (provider.get("extra") or {}).get("stream_output"))
        if stream:
            from app.services.ai.streaming import ThinkingUnsupported, request_stream, StreamUnsupported
        while stream:
            try:
                response_payload = request_stream(
                    self, self._chat_url(provider["base_url"]), headers=self._headers(provider), payload=payload,
                    timeout=timeout, deadline=timeout if policy else 1800, metrics=budget, network_mode=network_mode,
                    proxy_url=proxy_url, proxy_username=proxy_username, proxy_password=proxy_password,
                )
                break
            except ThinkingUnsupported:
                payload.pop("thinking")
            except StreamUnsupported:
                stream = False
        else:
            response_payload = self._complete_response(provider, payload, network_mode, proxy_url,
                                                       proxy_username, proxy_password, timeout, budget, bool(policy))
        choice = (response_payload.get("choices") or [{}])[0]
        text = self._extract_content(response_payload)
        if not text.strip():
            if choice.get("finish_reason") == "length" or self._has_reasoning(response_payload):
                raise RuntimeError("模型输出额度耗尽，尚未返回正文（思考过程占用了输出预算）。请提高最大输出 token，或关闭思考模式后重试")
            raise RuntimeError("大模型返回了空内容")
        if choice.get("finish_reason") == "length":
            raise RuntimeError("模型达到输出或上下文长度上限，结果不完整。请提高最大输出 token 或缩小上下文后重试")
        return text, {"provider": provider["name"], "model": provider["model_name"]}

    def context_window(self) -> int:
        return context_window(_task_provider.get() or self.repository.active_provider())

    def _complete_response(self, provider: dict[str, Any], payload: dict[str, Any], network_mode: str,
                           proxy_url: str | None, username: str | None, password: str | None,
                           timeout: float, budget: dict[str, Any], scoped: bool) -> dict[str, Any]:
        from threading import Event, Thread
        from contextvars import copy_context
        from queue import Queue, Empty, Full
        import sys
        import traceback
        import uuid
        from app.services.ai.cancellation import CancellationToken, cancellation_scope
        parent = current_token()
        token = CancellationToken()
        stop = Event()
        started = time.monotonic()
        deadline = timeout if scoped else max(30, timeout + 30)
        call_id = uuid.uuid4().hex[:12]
        state = {**budget, "call_id": call_id, "app_version": "0.3.32",
                 "deadline_seconds": deadline, "model": payload["model"],
                 "input_chars": sum(len(message["content"]) for message in payload["messages"]), "stage": "connecting"}
        logs: Queue = Queue(maxsize=128)
        drained = Event()
        def emit(detail: str, metrics: dict[str, Any], level: str = "info") -> None:
            if not stop.is_set():
                try:
                    logs.put_nowait((detail, {**state, "elapsed_seconds": round(time.monotonic() - started, 1), **metrics}, level))
                except Full:
                    pass  # A slow diagnostic store must never block receiving a response.
        def persist() -> None:
            try:
                while not stop.is_set():
                    try:
                        item = logs.get(timeout=.1)
                    except Empty:
                        continue
                    if item is None:
                        return
                    if parent and parent.on_telemetry and not parent.event.is_set():
                        try:
                            parent.on_telemetry(*item)
                        except Exception:
                            pass
            finally:
                drained.set()
        token.on_network = lambda detail: emit(detail, {})
        token.on_telemetry = emit
        def waiting() -> None:
            while not stop.wait(5):
                emit(f"等待模型完整结果 · 已用 {int(time.monotonic() - started)} 秒 · 本次时限 {int(deadline)} 秒", {"stage": "waiting"})
        writer = Thread(target=persist, name="ai-nonstream-log", daemon=True)
        writer.start()
        Thread(target=waiting, name="ai-nonstream-progress", daemon=True).start()
        emit("开始模型调用", {})
        try:
            outcome: Queue = Queue(maxsize=1)
            captured = Event()
            def deliver(ok: bool, value: Any) -> None:
                if not stop.is_set():
                    try:
                        outcome.put_nowait((ok, value))
                    except Full:
                        pass
            def capture(response: httpx.Response) -> None:
                if captured.is_set() or stop.is_set():
                    return
                captured.set()
                state.update(stage="parsing", http_status=response.status_code)
                if response.status_code >= 400:
                    raise RuntimeError(self._http_error_message("模型请求失败", response))
                result = response.json()
                if not isinstance(result, dict):
                    raise RuntimeError("模型返回了无效的 JSON 对象")
                state["stage"] = "complete"
                emit("已接收非流式模型完整结果", {"stage": "complete", "content_chars": len(self._extract_content(result)),
                     "usage": result.get("usage"),
                     "provider_reasoning": str(self._reasoning_content(result) or ""),
                     "reasoning_source": "供应商 API 的 reasoning_content / reasoning 字段"})
                deliver(True, result)
            def publish(response: httpx.Response) -> None:
                try:
                    capture(response)
                except BaseException as exc:
                    deliver(False, exc)
            token.on_response = publish
            def receive() -> None:
                try:
                    with cancellation_scope(token):
                        response = self._request_chat(self._chat_url(provider["base_url"]), payload,
                                                      headers=self._headers(provider), timeout=timeout,
                                                      network_mode=network_mode, proxy_url=proxy_url,
                                                      proxy_username=username, proxy_password=password)
                        if outcome.empty() and not stop.is_set():
                            capture(response)  # Also supports injected/custom transports.
                except BaseException as exc:
                    deliver(False, exc)
                finally:
                    try:
                        logs.put_nowait(None)
                    except Full:
                        pass
            context = copy_context()
            reader = Thread(target=lambda: context.run(receive), name="ai-complete-response", daemon=True)
            reader.start()
            while True:
                check_cancelled()
                try:
                    ok, response = outcome.get(timeout=.2)
                    break
                except Empty:
                    if time.monotonic() - started >= deadline:
                        frames = sys._current_frames()
                        locations = []
                        for thread in (reader, writer):
                            stack = traceback.extract_stack(frames[thread.ident])[-5:] if thread.ident in frames else []
                            locations.append(thread.name + ": " + " > ".join(f"{entry.filename.replace(chr(92), '/').rsplit('/', 1)[-1]}:{entry.lineno}({entry.name})" for entry in stack))
                        message = f"模型调用 {call_id}（{state['call_stage']}）超过 {int(deadline)} 秒总时限，已结束等待；线程诊断：" + "；".join(locations)
                        emit(message, {"stage": "timeout"}, "error")
                        raise ModelRequestTimeout(message)
            check_cancelled()
            if not ok:
                raise response
            return response
        finally:
            # Flush normally, but never let SQLite/log persistence hold the task.
            try:
                logs.put_nowait(None)
            except Full:
                pass
            drained.wait(.25)
            stop.set()
            token.cancel()

    def complete_json(self, system: str, user: str) -> tuple[Any, dict[str, str]]:
        content, trace = self.complete(system, user)
        match = JSON_BLOCK_RE.search(content)
        candidate = match.group(1).strip() if match else content.strip()
        first_object = min(
            (index for index in (candidate.find("["), candidate.find("{")) if index >= 0),
            default=0,
        )
        candidate = candidate[first_object:]
        try:
            return json.loads(candidate), trace
        except json.JSONDecodeError:
            end = max(candidate.rfind("]"), candidate.rfind("}"))
            if end >= 0:
                return json.loads(candidate[: end + 1]), trace
            raise RuntimeError("大模型没有返回有效 JSON")

    @staticmethod
    def _reasoning_content(payload: dict[str, Any]) -> Any:
        message = (payload.get("choices") or [{}])[0].get("message") or {}
        return message.get("reasoning_content") or message.get("reasoning")

    @classmethod
    def _has_reasoning(cls, payload: dict[str, Any]) -> bool:
        usage = payload.get("usage") or {}
        details = usage.get("completion_tokens_details") or {} if isinstance(usage, dict) else {}
        tokens = details.get("reasoning_tokens") if isinstance(details, dict) else None
        return bool(cls._reasoning_content(payload) or payload.get("reasoning_chars")
                    or (isinstance(tokens, (int, float)) and tokens > 0))

    @staticmethod
    def _extract_content(payload: dict[str, Any]) -> str:
        choices = payload.get("choices") or []
        if choices:
            message = choices[0].get("message") or {}
            content = message.get("content")
            if isinstance(content, str):
                return content
            if isinstance(content, list):
                return "".join(
                    str(item.get("text", "")) for item in content if isinstance(item, dict)
                )
        output = payload.get("output_text")
        return str(output) if output else ""
