from __future__ import annotations

import atexit
import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.auth import router as auth_router
from app.api.analytics import router as analytics_router
from app.api.knowledge import router as knowledge_router
from app.api.settings import router as settings_router
from app.api.system import router as system_router
from app.api.studio import router as studio_router
from app.api.workspace import router as workspace_router
from app.config import Settings
from app.cloud_deployment import CloudJSONResponse
from app.repositories.analytics import checkpoint

settings = Settings.from_env()
app = FastAPI(title="Content Intelligence Canvas API", version="0.3.32", default_response_class=CloudJSONResponse)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.web_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)
app.include_router(auth_router)
app.include_router(knowledge_router)
app.include_router(workspace_router)
app.include_router(settings_router)
app.include_router(system_router)
app.include_router(studio_router)
app.include_router(analytics_router)
atexit.register(checkpoint, settings)


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "phase": "v0.3.32-server.1" if os.getenv("CIC_SERVER_MODE") == "1" else "v0.3.32-portable"}
