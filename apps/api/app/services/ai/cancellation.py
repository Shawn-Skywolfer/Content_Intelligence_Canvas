from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
import math
import time
from threading import Event, Lock, Thread
from typing import Any, Iterator


class OperationCancelled(RuntimeError):
    pass


class ModelWait:
    def __init__(self, token: CancellationToken | None) -> None:
        self.token = token
        self.started = time.monotonic()
        self.extended_until = 0.0
        self.confirm_until = 0.0
        self.managed = token is not None and token.allow_continue_wait

    def expired(self, deadline: float, *, now: float | None = None) -> bool:
        now = time.monotonic() if now is None else now
        if not self.managed:
            return now >= deadline
        assert self.token is not None
        with self.token.wait_lock:
            if self.token.unlimited_wait or now < max(deadline, self.extended_until):
                self.confirm_until = 0
                return False
            if not self.confirm_until:
                self.confirm_until = now + self.token.wait_grace_seconds
                self.token.pending_waits.add(self)
            return now >= self.confirm_until

    def close(self) -> None:
        if self.managed:
            assert self.token is not None
            with self.token.wait_lock:
                self.token.pending_waits.discard(self)


class CancellationToken:
    def __init__(self) -> None:
        self.event = Event()
        self.lock = Lock()
        self.client: Any = None
        self.on_network: Any = None
        self.on_telemetry: Any = None
        self.on_draft: Any = None
        self.on_response: Any = None
        self.completed_draft = ""
        self.failure: str | None = None
        self.partial_output = ""
        self.partial_key: str | None = None
        self.context_snapshot: dict[str, Any] = {}
        self.on_context: Any = None
        self.allow_continue_wait = False
        self.unlimited_wait = False
        self.minimum_wait_seconds = 0
        self.wait_grace_seconds = 300
        self.wait_lock = Lock()
        self.pending_waits: set[ModelWait] = set()
        self.context_lock = Lock()

    def wait_state(self) -> dict[str, Any]:
        with self.wait_lock:
            waits = [wait for wait in self.pending_waits if wait.confirm_until]
            if not waits:
                return {"awaiting_wait": False, "wait_deadline_at": None}
            now = time.monotonic()
            return {
                "awaiting_wait": True,
                "wait_deadline_at": time.time() + min(wait.confirm_until for wait in waits) - now,
                "wait_seconds": int(now - min(wait.started for wait in waits)),
            }

    def continue_wait(self, seconds: int) -> bool:
        with self.wait_lock:
            active = [wait for wait in self.pending_waits if wait.confirm_until]
            if not active or self.event.is_set():
                return False
            if seconds == 0:
                self.unlimited_wait = True
            for wait in active:
                wait.extended_until = time.monotonic() + seconds if seconds else math.inf
                wait.confirm_until = 0
            return True

    def check(self) -> None:
        if self.failure:
            raise RuntimeError(self.failure)
        if self.event.is_set():
            raise OperationCancelled("任务已由用户取消")

    def bind(self, client: Any) -> None:
        with self.lock:
            self.check()
            self.client = client

    def unbind(self, client: Any) -> None:
        with self.lock:
            if self.client is client:
                self.client = None

    def cancel(self) -> None:
        self.event.set()
        with self.lock:
            client = self.client
        if client is not None:
            def close_connection() -> None:
                try:
                    client.close()
                except Exception:
                    pass
            Thread(target=close_connection, name="cancel-ai-connection", daemon=True).start()


_current_token: ContextVar[CancellationToken | None] = ContextVar("ai_cancel_token", default=None)


@contextmanager
def cancellation_scope(token: CancellationToken) -> Iterator[None]:
    reset = _current_token.set(token)
    try:
        yield
    finally:
        _current_token.reset(reset)


def check_cancelled() -> None:
    token = _current_token.get()
    if token:
        token.check()


def current_token() -> CancellationToken | None:
    return _current_token.get()


def checkpoint_draft(body: str) -> None:
    token = current_token()
    if token and body.strip():
        token.check()
        token.completed_draft = body
        if token.on_draft:
            token.on_draft(body)


def context_snapshot() -> dict[str, Any]:
    token = current_token()
    return token.context_snapshot if token else {}


def checkpoint_context(**updates: Any) -> None:
    token = current_token()
    if token:
        token.check()
        with token.context_lock:
            token.context_snapshot.update(updates)
            if token.on_context:
                token.on_context(token.context_snapshot)
