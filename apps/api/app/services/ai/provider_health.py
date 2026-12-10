from __future__ import annotations

import math
import threading
import time
from typing import Any

import httpx


class ProviderUnavailable(RuntimeError):
    def __init__(self, message: str, *, reason: str = "connection") -> None:
        super().__init__(message)
        self.reason = reason


class ProviderHTTPError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


TRANSIENT_HTTP = {
    402: "模型额度不足", 408: "模型响应超时", 429: "模型请求过多或额度不足",
    500: "模型服务暂时异常", 502: "暂时无法连接模型服务",
    503: "模型服务暂时不可用", 504: "模型响应超时",
}
REASONS = {
    "connection": "暂时无法连接模型服务",
    "timeout": "模型响应超时",
    "empty": "模型未返回正文",
    "budget": "模型输出额度已耗尽",
    "cooldown": "模型正在冷却",
}
MODEL_WAIT_STAGES = frozenset({"connecting", "waiting", "reasoning", "output"})


def recoverable_batch_error(exc: Exception) -> bool:
    if isinstance(exc, (ValueError, TimeoutError, httpx.TimeoutException)):
        return True
    if isinstance(exc, ProviderUnavailable):
        return exc.reason in {"budget", "timeout", "empty"}
    if isinstance(exc, ProviderHTTPError):
        return exc.status in {408, 413, 504} or (
            exc.status in {400, 422}
            and any(term in str(exc).lower() for term in ("context", "token", "length", "上下文"))
        )
    return False


def failure_summary(exc: Exception) -> str | None:
    if isinstance(exc, ProviderHTTPError):
        return TRANSIENT_HTTP.get(exc.status)
    if isinstance(exc, httpx.HTTPStatusError):
        return TRANSIENT_HTTP.get(exc.response.status_code)
    if isinstance(exc, ProviderUnavailable):
        return REASONS[exc.reason]
    if isinstance(exc, httpx.TimeoutException):
        return REASONS["timeout"]
    if isinstance(exc, httpx.TransportError):
        return REASONS["connection"]
    return None


def friendly_model_error(exc: Exception, *, fallback: str | None = None) -> str:
    summary = failure_summary(exc)
    if summary:
        return f"{summary}。可换用其他模型并继承上下文继续，或稍后重试。"
    if str(exc).startswith("模型上下文超限"):
        return "资料超出模型的处理容量。请换用上下文窗口更大的模型继续，或缩短输入。"
    return fallback if fallback is not None else str(exc)


def provider_name(provider: dict[str, Any]) -> str:
    name = (provider.get("extra") or {}).get("display_name")
    return name.strip()[:100] if isinstance(name, str) and name.strip() else provider["model_name"]


def provider_priority(provider: dict[str, Any]) -> int:
    try:
        return int((provider.get("extra") or {}).get("priority", 100))
    except (ValueError, TypeError, OverflowError):
        return 100


class ProviderHealthTracker:
    def __init__(self, threshold: int = 2, cooldown_seconds: float = 120, *, clock=time.monotonic) -> None:
        self.threshold = max(1, threshold)
        self.cooldown_seconds = max(0, cooldown_seconds)
        self.clock = clock
        self._lock = threading.Lock()
        self._states: dict[str, tuple[int, float, str | None]] = {}

    def reset(self, provider_id: str) -> None:
        with self._lock:
            self._states.pop(provider_id, None)

    def failure(self, provider_id: str, summary: str) -> None:
        with self._lock:
            count, until, _ = self._states.get(provider_id, (0, 0, None))
            count += 1
            if count >= self.threshold:
                until = self.clock() + self.cooldown_seconds
            self._states[provider_id] = count, until, summary

    def status(self, provider_id: str) -> dict[str, Any]:
        with self._lock:
            count, until, summary = self._states.get(provider_id, (0, 0, None))
            remaining = max(0, math.ceil(until - self.clock()))
        return {
            "health_status": "cooldown" if remaining else "degraded" if count else "healthy",
            "consecutive_failures": count,
            "cooldown_remaining_seconds": remaining,
            "last_error_summary": summary,
        }

    def alternative(self, providers, excluded: set[str], *, internal_only: bool) -> dict | None:
        candidates = []
        for provider in providers:
            if (not provider["enabled"] or provider["id"] in excluded
                    or not (provider.get("extra") or {}).get("failover_enabled", True)
                    or (internal_only and provider["is_external"])):
                continue
            state = self.status(provider["id"])["health_status"]
            if state != "cooldown":
                candidates.append((state != "healthy", provider_priority(provider), provider["id"], provider))
        return min(candidates)[-1] if candidates else None
