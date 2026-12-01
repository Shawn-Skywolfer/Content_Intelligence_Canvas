from __future__ import annotations

import uuid
from typing import Literal

from pydantic import BaseModel, Field, field_validator


class UsageTrackRequest(BaseModel):
    event_id: str = Field(default_factory=lambda: str(uuid.uuid4()), min_length=1, max_length=100)
    tab_session_id: str = Field(min_length=1, max_length=100)
    visitor_id: str = Field(min_length=1, max_length=100)
    trigger_kind: Literal["button_click", "day_rollover_visible"] = "button_click"
    trigger_action: str | None = Field(default=None, max_length=200)
    view_name: str | None = Field(default=None, max_length=100)
    locale: str | None = Field(default=None, max_length=64)
    browser_locale: str | None = Field(default=None, max_length=64)
    client_type: str | None = Field(default=None, max_length=32)
    app_version: str | None = Field(default=None, max_length=64)
    client_ts: str | None = Field(default=None, max_length=64)
    tz_offset_min: int | None = Field(default=None, ge=-840, le=840)

    @field_validator("event_id", "tab_session_id", "visitor_id")
    @classmethod
    def non_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("标识不能为空")
        return value


class UsageLocaleRequest(BaseModel):
    tab_session_id: str = Field(min_length=1, max_length=100)
    visitor_id: str = Field(min_length=1, max_length=100)
    locale: str = Field(min_length=1, max_length=64)
    browser_locale: str | None = Field(default=None, max_length=64)
    client_type: str | None = Field(default=None, max_length=32)
    app_version: str | None = Field(default=None, max_length=64)


class AnalyticsLoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=100)
    password: str = Field(min_length=1, max_length=256)


class BaseCalibrationRequest(BaseModel):
    base_count: int = Field(ge=0, le=10_000_000)
    reason: str = Field(min_length=1, max_length=500)


class PasswordChangeRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=256)
    new_password: str = Field(min_length=10, max_length=256)
