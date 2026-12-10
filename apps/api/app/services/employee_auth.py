from __future__ import annotations

import hmac
import re
from contextvars import ContextVar

from fastapi import HTTPException, Request

from app.container import get_container


EMPLOYEE_ID = re.compile(r"[0-9]{8}")
_identity: ContextVar[str | None] = ContextVar("employee_identity", default=None)


def issue_token(employee_id: str) -> str:
    secret = get_container().workspace.employee_signing_key()
    signature = hmac.digest(secret.encode(), f"employee:{employee_id}".encode(), "sha256").hex()
    return f"{employee_id}.{signature}"


def authenticate(request: Request) -> str:
    scheme, _, bearer = request.headers.get("Authorization", "").partition(" ")
    token = request.headers.get("X-Employee-Token") or (bearer if scheme.lower() == "bearer" else "")
    if not token and request.method == "GET":
        token = request.query_params.get("employee_token", "")
    employee_id, _, signature = token.partition(".")
    if (EMPLOYEE_ID.fullmatch(employee_id) and re.fullmatch(r"[0-9a-f]{64}", signature)
            and hmac.compare_digest(token, issue_token(employee_id))
            and get_container().workspace.employee_exists(employee_id)):
        return employee_id
    raise HTTPException(401, "请先使用 8 位数字工号登录")


async def employee_scope(request: Request):
    path = request.scope["route"].path
    if path.startswith("/api/admin/") or path in {"/api/content-formats", "/api/knowledge/policy"}:
        yield
        return
    marker = _identity.set(authenticate(request))
    try:
        yield
    finally:
        _identity.reset(marker)


def current_employee() -> str | None:
    return _identity.get()


def require_owned(record: dict | None, message: str) -> dict:
    if not record or record.get("owner_id") != current_employee():
        raise HTTPException(404, message)
    return record


def visible_source(source: dict, employee_id: str | None) -> bool:
    return source.get("owner_id") in {None, employee_id}


def require_visible_sources(source_ids) -> None:
    manifest = get_container().manifest
    for source_id in source_ids:
        if source_id and (not (source := manifest.get_source(source_id))
                          or not visible_source(source, current_employee())):
            raise HTTPException(404, "知识源不存在")
