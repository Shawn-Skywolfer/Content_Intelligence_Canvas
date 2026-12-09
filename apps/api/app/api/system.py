from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app.api.knowledge import knowledge_policy
from app.container import get_container
from app.services.analytics_auth import require_analytics_admin


router = APIRouter(prefix="/api")
admin_only = [Depends(require_analytics_admin)]


def settings_are_managed(container) -> bool:
    defaults = getattr(container, "settings", None)
    return bool(container.workspace.get_setting("admin_managed_settings", getattr(defaults, "admin_managed_settings", False)))


def require_settings_admin(request: Request) -> None:
    if settings_are_managed(get_container()):
        try:
            require_analytics_admin(request)
        except HTTPException as exc:
            raise HTTPException(403, "系统配置已由管理员托管，请前往 #/admin") from exc


managed_only = [Depends(require_settings_admin)]


@router.get("/system/policy")
@router.get("/admin/settings/system-policy", dependencies=admin_only)
def system_policy() -> dict[str, bool]:
    container = get_container()
    values = container.workspace.get_setting
    return {
        **knowledge_policy(),
        "admin_managed_settings": settings_are_managed(container),
        "auto_failover": bool(values("auto_failover", container.settings.auto_failover)),
    }


class SystemPolicyUpdate(BaseModel):
    admin_managed_settings: bool
    auto_failover: bool


@router.put("/admin/settings/system-policy", dependencies=admin_only)
def update_policy(update: SystemPolicyUpdate) -> dict[str, bool]:
    get_container().workspace.set_settings(update.model_dump())
    return system_policy()
