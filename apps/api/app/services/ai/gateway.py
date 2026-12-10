from __future__ import annotations

import json
import math
from hashlib import sha256
import logging
import os
import re
import ssl
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from typing import Any, Callable
from urllib.parse import urlsplit
from urllib.request import getproxies, proxy_bypass

import httpx
from app.services.ai.cancellation import ModelWait, check_cancelled, checkpoint_context, context_snapshot, current_token
from app.services.ai.context_budget import (
    MIN_OUTPUT_TOKENS, context_window, estimate_tokens, safety_margin,
)

from app.repositories.workspace import WorkspaceRepository
from app.services.ai.secret_store import LocalSecretStore
from app.services.ai.provider_health import (
    ProviderHealthTracker, ProviderHTTPError, ProviderUnavailable, failure_summary, provider_name, recoverable_batch_error,
)


JSON_BLOCK_RE = re.compile(r"```(?:json)?\s*(.*?)```", re.DOTALL | re.IGNORECASE)
logger = logging.getLogger(__name__)
_task_provider: ContextVar[dict[str, Any] | None] = ContextVar("task_provider", default=None)
_task_failover: ContextVar[TaskProvider | None] = ContextVar("task_failover", default=None)
_completion_policy: ContextVar[dict[str, Any]] = ContextVar("completion_policy", default={})
PLANNING_TIMEOUTS = {"wiki_plan": 150, "relation_plan": 120, "wiki_map": 150, "brief_review": 150}


class ModelRequestTimeout(ProviderUnavailable):
    """A bounded call failed; the parent task may recover using completed work."""

    def __init__(self, message: str) -> None:
        super().__init__(message, reason="timeout")


@contextmanager
def completion_scope(stage: str, *, timeout: float | None = None, max_tokens: int | None = None,
                     repair_json: bool = True):
    marker = _completion_policy.set({"stage": stage, "timeout": timeout, "max_tokens": max_tokens, "repair_json": repair_json})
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


class ProviderConnectionError(ProviderUnavailable):
    """A readable aggregate of the connection routes attempted for one provider request."""

class TaskProvider:
    """Share the current model and failed candidates with concurrent Wiki calls."""

    def __init__(self, provider, on_switch) -> None:
        self.provider = provider
        self.on_switch = on_switch
        self.failed: set[str] = set()
        self.lock = threading.Lock()

    def switch(self, gateway, failed, summary, *, input_tokens=0):
        with self.lock:
            self.failed.add(failed["id"])
            if self.provider and self.provider["id"] != failed["id"]:
                return self.provider if self.provider["id"] not in self.failed else None
            repository = gateway.repository
            if not repository.get_setting("auto_failover", gateway.auto_failover):
                return None
            replacement = gateway.health.alternative(
                (candidate for candidate in repository.list_providers()
                 if input_tokens + safety_margin(context_window(candidate))
                 + min(int(candidate.get("max_tokens", 3000)), MIN_OUTPUT_TOKENS) <= context_window(candidate)),
                self.failed,
                internal_only=repository.get_setting("protect_internal_data", True),
            )
            if replacement:
                self.provider = replacement
                self.on_switch(
                    replacement,
                    f"模型 {provider_name(failed)} 响应异常（{summary}），已自动热切换至备选模型 "
                    f"{provider_name(replacement)} 并继承已有上下文继续执行。",
                )
            return replacement


@contextmanager
def provider_task_scope(provider, on_switch):
    marker = _task_failover.set(TaskProvider(provider, on_switch))
    try:
        yield
    finally:
        _task_failover.reset(marker)


class AIProviderGateway:
    def __init__(self, repository: WorkspaceRepository, secrets: LocalSecretStore) -> None:
        self.repository = repository
        self.secrets = secrets
        self.health = ProviderHealthTracker()
        self.auto_failover = False

    def select_provider(self, provider_id: str | None) -> dict[str, Any] | None:
        if not provider_id:
            return self.repository.active_provider()
        provider = self.repository.get_provider(provider_id)
        if not provider or not provider["enabled"] or not (provider.get("extra") or {}).get("user_selectable", True):
            raise ValueError("所选模型不可用，请重新选择")
        if self.repository.get_setting("protect_internal_data", True) and provider["is_external"]:
            raise PermissionError("数据保护已开启，请选择内部模型")
        return provider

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
        request_timeout = httpx.Timeout(route_timeout if math.isfinite(route_timeout) else None, connect=min(route_timeout, 12.0))
        for index, (label, proxy) in enumerate(routes):
            check_cancelled()
            if token and token.on_network:
                token.on_network(f"正在通过{label}连接模型接口：{url}")
            if token and token.on_telemetry:
                token.on_telemetry(f"连接线路：{label}", {"route": label, "route_timeout_seconds": route_timeout if math.isfinite(route_timeout) else None,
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
                timeout=math.inf if (provider.get("extra") or {}).get("unlimited_timeout") is True else provider.get("timeout_seconds", 60),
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
            if provider.get("id"):
                if content and finish_reason != "length":
                    self.health.reset(provider["id"])
                else:
                    self.health.failure(provider["id"], "模型输出额度已耗尽" if finish_reason == "length" or reasoning_only else "模型未返回正文")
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
            if provider.get("id") and (summary := failure_summary(exc)):
                self.health.failure(provider["id"], summary)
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
            if provider.get("id") and (summary := failure_summary(exc)):
                self.health.failure(provider["id"], summary)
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
        task = _task_failover.get() if provider is None else None
        provider = provider or (task.provider if task else None) or _task_provider.get() or self.repository.active_provider()
        if not provider:
            raise RuntimeError("尚未配置可用的大模型")
        input_tokens = estimate_tokens(system) + estimate_tokens(user) + 24
        wiki_batch = _completion_policy.get().get("stage") == "wiki_map"
        if task and not wiki_batch and provider.get("id") and self.health.status(provider["id"])["health_status"] == "cooldown":
            replacement = task.switch(self, provider, "模型正在冷却", input_tokens=input_tokens)
            if replacement is None:
                raise ProviderUnavailable("模型正在冷却，可换用其他模型继续或稍后重试", reason="cooldown")
            provider = replacement
        attempted: set[str] = set()
        while True:
            check_cancelled()
            provider_id = provider.get("id")
            if provider_id:
                attempted.add(provider_id)
            try:
                result = self._complete_for_provider(system, user, provider)
            except Exception as exc:
                check_cancelled()
                if wiki_batch and recoverable_batch_error(exc):
                    raise
                summary = failure_summary(exc)
                if not summary or not provider_id:
                    raise
                self.health.failure(provider_id, summary)
                replacement = task.switch(self, provider, summary, input_tokens=input_tokens) if task else None
                if not replacement or replacement["id"] in attempted:
                    raise
                provider = replacement
            else:
                if provider_id:
                    self.health.reset(provider_id)
                return result

    def _complete_for_provider(self, system: str, user: str, provider: dict[str, Any]) -> tuple[str, dict[str, str]]:
        if self.repository.get_setting("protect_internal_data", True) and provider.get("is_external"):
            raise PermissionError("数据保护已开启，不能把内部知识发送给外部模型")
        check_cancelled()
        policy = _completion_policy.get()
        stage = policy.get("stage", "generation")
        extra = provider.get("extra") or {}
        configured_timeout = float(provider.get("timeout_seconds", 60))
        timeout = math.inf if extra.get("unlimited_timeout") is True else configured_timeout
        token = current_token()
        if token:
            timeout = max(timeout, token.minimum_wait_seconds)
        requested_tokens = int(provider.get("max_tokens", 3000))
        if policy:
            timeout = max(timeout, policy["timeout"] or PLANNING_TIMEOUTS.get(stage, 0 if stage == "json" else 150))
            requested_tokens = max(requested_tokens, policy["max_tokens"] or 0)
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
        stream = bool(token and token.on_telemetry and (provider.get("extra") or {}).get("stream_output"))
        if stream:
            from app.services.ai.streaming import ThinkingUnsupported, request_stream, StreamUnsupported
        def send():
            nonlocal stream
            metrics = {**budget, "max_tokens": payload["max_tokens"]}
            while stream:
                try:
                    return request_stream(
                        self, self._chat_url(provider["base_url"]), headers=self._headers(provider), payload=payload,
                        timeout=timeout, deadline=timeout if policy or (token and token.allow_continue_wait) else max(timeout, 1800),
                        metrics=metrics, network_mode=network_mode,
                        proxy_url=proxy_url, proxy_username=proxy_username, proxy_password=proxy_password,
                        continuation_key=key if stage == "generation" else None, prefix=body,
                    )
                except ThinkingUnsupported:
                    payload.pop("thinking", None)
                except StreamUnsupported:
                    stream = False
            return self._complete_response(provider, payload, network_mode, proxy_url,
                                           proxy_username, proxy_password, timeout, metrics, bool(policy))

        trace = {"provider": provider["name"], "model": provider["model_name"]}
        key = sha256(f"{system}\0{user}".encode()).hexdigest()
        saved = context_snapshot().get("continuation") or {}
        body = saved.get("text", "") if saved.get("key") == key and stage == "generation" else ""
        if token and stage == "generation":
            token.partial_key, token.partial_output = key, body
        rounds = 0
        while True:
            check_cancelled()
            if body:
                tail_limit = max(1, min(4000, (available - MIN_OUTPUT_TOKENS) // 3))
                tail = body[-tail_limit:]
                continuation = (
                    "从给定正文末尾无缝续写，只输出后续正文，不要重复前文。保持结构、语气与引用编号。"
                    f"\n\n已生成正文末尾：\n{tail}"
                )
                payload["messages"] = [{"role": "system", "content": system},
                                       {"role": "user", "content": user + "\n\n" + continuation}]
            room = available - (estimate_tokens(continuation) + 16 if body else 0)
            if room < min(requested_tokens, MIN_OUTPUT_TOKENS):
                raise ProviderUnavailable("续写可用上下文不足，请扩大模型上下文窗口后继续", reason="budget")
            payload["max_tokens"] = min(requested_tokens, room)
            effort = payload.get("reasoning_effort", "high")
            lower = ["medium", "low", "off"] if effort == "high" else ["low", "off"] if effort == "medium" else ["off"]
            if "reasoning_effort" not in payload:
                lower = ["off"]
            if payload.get("thinking") == {"type": "disabled"}:
                lower = []
            response = send()
            text = self._extract_content(response)
            reason = (response.get("choices") or [{}])[0].get("finish_reason")
            for recovery in [None, *lower]:
                if text.strip() or (reason != "length" and not self._has_reasoning(response)):
                    break
                if recovery is None and payload["max_tokens"] == room:
                    continue
                payload["max_tokens"] = room
                if recovery == "off":
                    payload.pop("reasoning_effort", None)
                    payload["thinking"] = {"type": "disabled"}
                elif recovery:
                    payload["reasoning_effort"] = recovery
                response = send()
                text = self._extract_content(response)
                reason = (response.get("choices") or [{}])[0].get("finish_reason")
            if not text.strip():
                exhausted = reason == "length" or self._has_reasoning(response)
                raise ProviderUnavailable("模型输出额度耗尽，尚未返回正文（思考过程占用了输出预算）" if exhausted else "大模型返回了空内容",
                                          reason="budget" if exhausted else "empty")
            if stage == "generation":
                body = self._append_continuation(body, text)
                if reason == "length":
                    if token:
                        token.partial_output = body
                    checkpoint_context(continuation={"key": key, "text": body}, partial_output=body)
                    rounds += 1
                    if rounds <= 6:
                        continue
                else:
                    if token:
                        token.partial_key, token.partial_output = None, ""
                    checkpoint_context(continuation=None, partial_output=None)
                    return body, trace
            elif reason != "length":
                return text, trace
            raise ProviderUnavailable("模型达到输出或上下文长度上限，结果不完整。可从已保存进度继续", reason="budget")

    @staticmethod
    def _append_continuation(prefix: str, part: str) -> str:
        if not prefix:
            return part
        start = part.lstrip()
        for width in range(min(len(prefix), len(start), 4000), 5, -1):
            if prefix.endswith(start[:width]):
                return prefix + start[width:]
        return prefix + part

    def active_provider(self) -> dict[str, Any] | None:
        task = _task_failover.get()
        return (task.provider if task else None) or _task_provider.get() or self.repository.active_provider()

    def context_window(self) -> int:
        return context_window(self.active_provider())

    def wiki_map_concurrency(self) -> int:
        provider = self.active_provider() or {}
        default = 6 if provider.get("is_external") else 3
        try:
            return min(8, max(1, int((provider.get("extra") or {}).get("wiki_map_concurrency", default))))
        except (ValueError, TypeError):
            return default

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
        deadline = timeout if scoped or (parent and parent.allow_continue_wait) else max(30, timeout + 30)
        wait = ModelWait(parent)
        call_id = uuid.uuid4().hex[:12]
        state = {**budget, "call_id": call_id, "app_version": "0.3.32",
                 "deadline_seconds": deadline if math.isfinite(deadline) else None, "model": payload["model"],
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
                emit(f"等待模型完整结果 · 已用 {int(time.monotonic() - started)} 秒", {"stage": "waiting"})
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
                    raise ProviderHTTPError(response.status_code, self._http_error_message("模型请求失败", response))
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
                                                      headers=self._headers(provider), timeout=math.inf if wait.managed else timeout,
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
                    if wait.expired(started + deadline):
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
            wait.close()
            # Flush normally, but never let SQLite/log persistence hold the task.
            try:
                logs.put_nowait(None)
            except Full:
                pass
            drained.wait(.25)
            stop.set()
            token.cancel()

    def complete_json(self, system: str, user: str) -> tuple[Any, dict[str, str]]:
        policy = _completion_policy.get()
        with completion_scope(policy.get("stage", "json"), timeout=policy.get("timeout"),
                              max_tokens=policy.get("max_tokens")):
            content, trace = self.complete(system, user)
            try:
                return self._extract_json(content), trace
            except ValueError as error:
                if not policy.get("repair_json", True):
                    raise
                repair = f"上次响应无法解析为 JSON（{error}）。重新执行原任务，只返回一个符合要求的 JSON 对象或数组。"
                repaired, trace = self.complete(system + "\n" + repair, user)
                return self._extract_json(repaired), trace

    @staticmethod
    def _extract_json(content: str) -> Any:
        match = JSON_BLOCK_RE.search(content)
        candidate = match.group(1).strip() if match else content.strip()
        if candidate.startswith(("{", "[")):
            return json.JSONDecoder().raw_decode(candidate)[0]
        first_object = re.search(r"[{\\[]", candidate)
        if first_object:
            return json.JSONDecoder().raw_decode(candidate[first_object.start():])[0]
        raise json.JSONDecodeError("大模型没有返回有效 JSON", candidate, 0)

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
