from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from pydantic import ValidationError

from app.config import Settings
from app.schemas.analytics import (
    AnalyticsLoginRequest,
    BaseCalibrationRequest,
    PasswordChangeRequest,
    UsageLocaleRequest,
    UsageTrackRequest,
)
from app.services import analytics as service
from app.services.analytics_auth import (
    AnalyticsPasswordManager,
    AnalyticsTokenManager,
    login_failures,
    require_analytics_admin,
    track_requests,
)


router = APIRouter(prefix="/api", tags=["usage-analytics"])


@router.get("/usage/summary")
def usage_summary() -> dict[str, Any]:
    return service.get_summary(Settings.from_env())


@router.post("/usage/track")
async def track_usage(request: Request) -> dict[str, Any]:
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit() and int(content_length) > 4096:
        raise HTTPException(status_code=413, detail="使用量上报请求体不能超过 4096 字节")
    body = await request.body()
    if len(body) > 4096:
        raise HTTPException(status_code=413, detail="使用量上报请求体不能超过 4096 字节")
    try:
        raw = json.loads(body)
        payload = UsageTrackRequest.model_validate(raw)
    except ValidationError as exc:
        raise RequestValidationError(exc.errors()) from exc
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=422, detail="使用量上报 JSON 无效") from exc
    settings = Settings.from_env()
    client_ip = request.client.host if request.client else "unknown"
    if not track_requests.allow(f"ip:{client_ip}", 600) or not track_requests.allow(f"tab:{payload.tab_session_id}", 60):
        raise HTTPException(status_code=429, detail="使用量上报过于频繁，请稍后重试", headers={"Retry-After": "600"})
    return service.track_usage(settings, payload)


@router.post("/usage/locale")
def usage_locale(payload: UsageLocaleRequest) -> dict[str, Any]:
    return service.sync_locale(Settings.from_env(), payload)


@router.post("/analytics/admin/login")
def analytics_login(payload: AnalyticsLoginRequest, request: Request) -> dict[str, Any]:
    settings = Settings.from_env()
    client_ip = request.client.host if request.client else "unknown"
    key = f"login:{client_ip}"
    if login_failures.blocked(key):
        raise HTTPException(status_code=429, detail="登录失败次数过多，请 10 分钟后重试", headers={"Retry-After": "600"})
    passwords = AnalyticsPasswordManager(settings)
    if not passwords.authenticate(payload.username, payload.password):
        login_failures.record_failure(key)
        raise HTTPException(status_code=401, detail="管理员用户名或密码不正确")
    login_failures.clear(key)
    token, expires_at = AnalyticsTokenManager(settings).issue(payload.username)
    return {
        "ok": True,
        "token": token,
        "access_token": token,
        "token_type": "Bearer",
        "expires_at": expires_at,
        "expires_in": settings.analytics_token_ttl_minutes * 60,
        "using_default_password": passwords.using_default_password,
        "managed_by_env": passwords.managed_by_env,
    }


@router.get("/analytics/admin/stats")
def analytics_stats(
    days: int = Query(default=30, ge=1, le=365),
    months: int = Query(default=12, ge=1, le=60),
    _: str = Depends(require_analytics_admin),
) -> dict[str, Any]:
    return service.get_stats(Settings.from_env(), days=days, months=months)


@router.get("/analytics/admin/records")
def analytics_records(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=200),
    locale: str | None = Query(default=None, max_length=64),
    trigger_kind: str | None = Query(default=None, max_length=32),
    view_name: str | None = Query(default=None, max_length=100),
    _: str = Depends(require_analytics_admin),
) -> dict[str, Any]:
    return service.get_records(Settings.from_env(), page, page_size, locale, trigger_kind, view_name)


@router.get("/analytics/admin/settings")
def analytics_settings(_: str = Depends(require_analytics_admin)) -> dict[str, Any]:
    settings = Settings.from_env()
    passwords = AnalyticsPasswordManager(settings)
    return service.get_admin_settings(settings, passwords.using_default_password, passwords.managed_by_env)


@router.put("/analytics/admin/settings/base")
def analytics_calibrate_base(
    payload: BaseCalibrationRequest,
    actor: str = Depends(require_analytics_admin),
) -> dict[str, Any]:
    return service.calibrate_base(Settings.from_env(), payload.base_count, payload.reason, actor)


@router.post("/analytics/admin/password")
def analytics_change_password(
    payload: PasswordChangeRequest,
    actor: str = Depends(require_analytics_admin),
) -> dict[str, Any]:
    settings = Settings.from_env()
    try:
        version = AnalyticsPasswordManager(settings).change_password(
            payload.current_password, payload.new_password, actor
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    return {"ok": True, "token_version": version, "message": "密码已修改，请重新登录"}


@router.get("/analytics/admin/storage")
def analytics_storage(_: str = Depends(require_analytics_admin)) -> dict[str, Any]:
    return service.storage_diagnostics(Settings.from_env())


@router.get("/analytics/admin/export/events.csv")
def analytics_export_csv(_: str = Depends(require_analytics_admin)) -> Response:
    content = service.export_events_csv(Settings.from_env())
    return Response(
        content=content.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="usage-events.csv"'},
    )


@router.get("/analytics/admin/export/backup.json")
def analytics_export_backup(_: str = Depends(require_analytics_admin)) -> dict[str, Any]:
    return service.export_backup_json(Settings.from_env())


@router.post("/analytics/admin/import/backup.json")
def analytics_import_backup(
    payload: dict[str, Any],
    apply_base: bool = Query(default=False),
    actor: str = Depends(require_analytics_admin),
) -> dict[str, Any]:
    try:
        return service.import_backup_json(Settings.from_env(), payload, apply_base, actor)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=f"备份导入失败：{exc}") from exc
