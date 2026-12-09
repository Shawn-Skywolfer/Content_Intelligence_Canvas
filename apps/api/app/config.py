from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True, slots=True)
class RetrievalConfig:
    lexical_top_k: int = 20
    vector_top_k: int = 20
    fusion_candidates: int = 30
    output_top_k: int = 10
    rrf_k: int = 60
    link_seed_documents: int = 1
    link_pages_per_seed: int = 12
    link_score_weight: float = 0.75
    embedding_dimensions: int = 768
    max_chunk_chars: int = 1800
    min_chunk_chars: int = 80


from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


logger = logging.getLogger(__name__)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore", populate_by_name=True)
    data_dir: Path = Field(default=Path("data"), validation_alias=AliasChoices("DATA_DIR", "CIC_DATA_DIR"))
    web_origin: str = Field(default="http://localhost:5173,https://digitalpower.beta.huawei.com,https://chn.threecloud.mirror.huawei.com", validation_alias=AliasChoices("CORS_ORIGINS", "CIC_WEB_ORIGIN"))
    service_prefix: str = Field(default="", validation_alias=AliasChoices("SERVICE_PREFIX", "API_BASE", "SERVER_SERVICE_NAME"))
    initial_usage_base: str = Field(default="0", validation_alias=AliasChoices("CIC_INITIAL_USAGE_BASE", "INITIAL_USAGE_BASE"))
    analytics_admin_username: str = Field(default="Admin", validation_alias=AliasChoices("CIC_ANALYTICS_ADMIN_USER"))
    analytics_admin_password: str | None = Field(default=None, validation_alias=AliasChoices("CIC_ANALYTICS_ADMIN_PASS"))
    analytics_token_secret: str | None = Field(default=None, validation_alias=AliasChoices("CIC_ANALYTICS_TOKEN_SECRET"))
    analytics_token_ttl_minutes: int = Field(default=480, validation_alias=AliasChoices("CIC_ANALYTICS_TOKEN_TTL_MINUTES"), gt=0, le=10080)
    stats_tz_offset_minutes: int = Field(default=480, validation_alias=AliasChoices("CIC_STATS_TZ_OFFSET_MINUTES"), ge=-840, le=840)
    admin_managed_knowledge: bool = Field(default=False, validation_alias="CIC_ADMIN_MANAGED_KNOWLEDGE")
    admin_managed_settings: bool = Field(default=False, validation_alias="CIC_ADMIN_MANAGED_SETTINGS")
    auto_failover: bool = Field(default=False, validation_alias="CIC_AUTO_FAILOVER")
    provider_failure_threshold: int = Field(default=2, ge=1, validation_alias="CIC_PROVIDER_FAILURE_THRESHOLD")
    provider_cooldown_seconds: int = Field(default=120, ge=0, validation_alias="CIC_PROVIDER_COOLDOWN_SECONDS")
    retrieval: RetrievalConfig = Field(default_factory=RetrievalConfig)

    @field_validator("data_dir")
    @classmethod
    def resolve_data(cls, value: Path) -> Path:
        return value.expanduser().resolve()

    @field_validator("service_prefix")
    @classmethod
    def check_prefix(cls, value: str) -> str:
        import re
        prefix = value.strip("/")
        if prefix and not re.fullmatch(r"[A-Za-z0-9_-]+", prefix):
            logger.warning("忽略非法服务前缀 %r：仅允许字母、数字、下划线和短横线", value)
            return ""
        return "/" + prefix if prefix else ""

    @property
    def web_origins(self) -> list[str]:
        return [item.strip().rstrip("/") for item in self.web_origin.split(",") if item.strip()]

    @property
    def uploaded_wikis_dir(self) -> Path:
        return self.data_dir / "uploads" / "wiki"

    @property
    def analytics_db_path(self) -> Path:
        return self.data_dir / "usage_analytics.db"

    @property
    def analytics_token_secret_path(self) -> Path:
        return self.data_dir / "run" / "analytics_token_secret"

    @property
    def parsed_initial_usage_base(self) -> int:
        try:
            value = int(self.initial_usage_base.strip())
        except (TypeError, ValueError):
            return 0
        return value if 0 <= value <= 10_000_000 else 0

    def ensure_dirs(self) -> None:
        for child in ("", "uploads", "logs", "run"):
            (self.data_dir / child).mkdir(parents=True, exist_ok=True)

    @classmethod
    def from_env(cls) -> "Settings":
        return cls()
