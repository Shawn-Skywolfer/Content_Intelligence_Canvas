from __future__ import annotations

import threading
from asyncio import to_thread
from email import policy
from email.parser import BytesParser
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app.container import get_container
from app.services.ai.cancellation import CancellationToken, cancellation_scope
from app.services.ai.gateway import provider_task_scope
from app.services.ai.provider_health import MODEL_WAIT_STAGES, friendly_model_error, provider_name
from app.services.studio import ComposeRequest, MAX_FILE_BYTES, ReviewRequest, extract_document


from app.services.employee_auth import current_employee, employee_scope, require_owned, require_visible_sources

router = APIRouter(prefix="/api/studio", tags=["studio"], dependencies=[Depends(employee_scope)])
_tokens: dict[tuple[str, int], CancellationToken] = {}
_lock = threading.Lock()


class ProviderChoice(BaseModel):
    provider_id: str | None = None


class SaveToProject(BaseModel):
    project_id: str


def _public_job(job):
    return {key: value for key, value in job.items() if key not in {"request", "context_snapshot", "owner_id"}} | {
        "stage_completed": job.get("stage_completed") or job.get("context_snapshot", {}).get("stage_completed"),
    }


def _provider_view(provider):
    return {"id": provider["id"], "name": provider_name(provider), "model_name": provider["model_name"]}


def _provider(provider_id):
    container = get_container()
    try:
        provider = container.ai.select_provider(provider_id)
        if not provider:
            raise ValueError("尚无可用模型，请联系管理员配置")
        if container.workspace.get_setting("protect_internal_data", True) and provider["is_external"]:
            raise PermissionError("数据保护已开启，请选择内部模型")
    except (ValueError, PermissionError) as exc:
        raise HTTPException(422, str(exc)) from exc
    return provider


def _job(job_id, *, include_snapshot=False):
    job = get_container().workspace.get_studio_job(job_id, include_snapshot=include_snapshot)
    return require_owned(job, "任务不存在")


def _run(container, job, provider, token):
    job_id, attempt = job["job_id"], job["attempt"]
    snapshot = job["context_snapshot"]

    def update(**changes):
        return container.workspace.update_studio_job(job_id, attempt, **changes)

    def on_switch(replacement, message):
        token.check()
        update(provider=_provider_view(replacement), detail=message, failover_notice=message)

    def telemetry(_detail, metrics, _level):
        seconds = int(metrics.get("elapsed_seconds") or 0)
        if metrics.get("stage") in MODEL_WAIT_STAGES and seconds >= 45:
            update(wait_seconds=seconds)
        elif metrics.get("stage") == "connecting":
            update(wait_seconds=0)

    token.on_telemetry = telemetry
    token.context_snapshot = snapshot
    token.on_context = lambda state: update(context_snapshot=state)
    try:
        with cancellation_scope(token), provider_task_scope(provider, on_switch):
            result = container.studio.run(
                job["kind"], job["request"], snapshot,
                lambda state: update(context_snapshot=state),
                lambda progress, phase, detail: update(progress=progress, phase=phase, detail=detail, wait_seconds=0),
            )
            token.check()
            update(status="completed", progress=100, phase="任务完成",
                   detail=result.get("length_notice") or "结果已生成", result=result)
    except Exception as exc:
        if not token.event.is_set():
            message = friendly_model_error(
                exc, fallback=str(exc) if isinstance(exc, (ValueError, PermissionError)) else
                "模型任务未能完成。可换用其他模型并继承上下文继续。",
            )
            update(status="failed", phase="任务未完成", detail=message, error=message,
                   context_snapshot={**snapshot, "partial_body": token.partial_output})
    finally:
        with _lock:
            _tokens.pop((job_id, attempt), None)


def _launch(container, job, provider):
    token = CancellationToken()
    with _lock:
        current = container.workspace.get_studio_job(job["job_id"], include_snapshot=False)
        if current and current["status"] == "running" and current["attempt"] == job["attempt"]:
            _tokens[(job["job_id"], job["attempt"])] = token
            threading.Thread(target=_run, args=(container, job, provider, token),
                             name=f"studio-{job['job_id'][-8:]}", daemon=True).start()
    return _public_job(job)


def _start(kind, values):
    container = get_container()
    required = (values.purpose, values.audience, values.direction) if kind == "compose" else (values.content,)
    if not all(text.strip() for text in required):
        raise HTTPException(422, "请填写完整的撰写需求" if kind == "compose" else "请输入待审核文稿")
    try:
        require_visible_sources(values.source_ids)
        container.studio.validate_sources(values.source_ids)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    provider = _provider(values.provider_id)
    return _launch(container, container.workspace.create_studio_job(kind, values.model_dump(), _provider_view(provider), {}, owner_id=current_employee()), provider)


@router.post("/compose/start")
def start_compose(values: ComposeRequest):
    return _start("compose", values)


@router.post("/review/start")
def start_review(values: ReviewRequest):
    return _start("review", values)


@router.post("/review/extract-file")
async def extract_file(request: Request, filename: str = ""):
    data = bytearray()
    content_type = request.headers.get("content-type", "")
    multipart = content_type.lower().startswith("multipart/form-data;")
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_FILE_BYTES + (65536 if multipart else 0):
            raise HTTPException(413, "文件超过 10 MB")
        data.extend(chunk)
    if multipart:
        header = content_type.encode("latin-1")
        if b"\r" in header or b"\n" in header:
            raise HTTPException(422, "上传格式无效")
        message = BytesParser(policy=policy.default).parsebytes(b"Content-Type: " + header + b"\r\n\r\n" + data)
        files = [part for part in message.iter_parts() if part.get_param("name", header="content-disposition") == "file"]
        if len(files) != 1:
            raise HTTPException(422, "请选择一个文稿文件")
        filename = files[0].get_filename() or ""
        data = files[0].get_payload(decode=True) or b""
    else:
        filename = filename or unquote(request.headers.get("x-filename", ""))
    try:
        content = await to_thread(extract_document, filename, bytes(data))
    except (ValueError, UnicodeError) as exc:
        message = str(exc) if not isinstance(exc, UnicodeError) else "无法识别文稿编码，请以 UTF-8 保存后重试"
        raise HTTPException(422, message) from exc
    if not content.strip():
        raise HTTPException(422, "文稿没有可审核的文字")
    return {"filename": filename, "content": content}


@router.get("/jobs/{job_id}")
def get_job(job_id: str):
    return _public_job(_job(job_id))


@router.get("/jobs/{job_id}/logs/export")
def export_logs(job_id: str):
    return {"job_id": job_id, "events": _job(job_id)["events"]}


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    return _stop(job_id, "cancelled", "已取消")


@router.post("/jobs/{job_id}/pause")
def pause_job(job_id: str):
    return _stop(job_id, "paused", "已暂停")


def _stop(job_id, status, label):
    job = _job(job_id)
    with _lock:
        token = _tokens.get((job_id, job["attempt"]))
        changed = get_container().workspace.update_studio_job(
            job_id, job["attempt"], status=status, phase=label, detail=f"任务{label}",
            partial_body=token.partial_output if token else "",
        )
        if changed and token:
            token.cancel()
    if not changed:
        raise HTTPException(409, "只有运行中的任务可暂停或取消")
    return _public_job(changed)


@router.post("/jobs/{job_id}/resume")
def resume_job(job_id: str, choice: ProviderChoice | None = None):
    job = _job(job_id)
    provider = _provider(choice.provider_id if choice else None)
    container = get_container()
    try:
        require_visible_sources(job["request"]["source_ids"])
        container.studio.validate_sources(job["request"]["source_ids"])
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    changed = container.workspace.update_studio_job(
        job_id, job["attempt"], allowed=("failed", "paused", "cancelled"), restart=True,
        status="running", provider=_provider_view(provider), phase="继续任务", detail="正在继承已保存的上下文",
        error=None, wait_seconds=0, failover_notice=None,
    )
    if not changed:
        raise HTTPException(409, "只有失败、暂停或取消的任务可继续")
    return _launch(container, changed, provider)


@router.post("/jobs/{job_id}/revise")
def revise_job(job_id: str, choice: ProviderChoice | None = None):
    job = _job(job_id, include_snapshot=True)
    if job["kind"] != "review" or job["status"] != "completed":
        raise HTTPException(409, "请先完成内容审核")
    provider = _provider(choice.provider_id if choice else None)
    container = get_container()
    try:
        require_visible_sources(job["request"]["source_ids"])
        container.studio.validate_sources(job["request"]["source_ids"])
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return _launch(container, container.workspace.create_studio_job(
        "revise", job["request"], _provider_view(provider), job["context_snapshot"], owner_id=current_employee(),
    ), provider)


@router.post("/compose/{job_id}/save-to-project")
def save_to_project(job_id: str, request: SaveToProject):
    job = _job(job_id)
    if job["kind"] not in {"compose", "revise"} or job["status"] != "completed":
        raise HTTPException(409, "请先生成完整文稿")
    repository = get_container().workspace
    require_owned(repository.get_project(request.project_id), "项目不存在")
    result = job["result"]
    evidence = [
        {**ref, "excerpt": ref["quote"], "start_line": ref["lines"][0], "end_line": ref["lines"][-1]}
        for ref in result["citations"]
    ]
    return repository.create_node(request.project_id, {
        "type": "output", "title": result["title"], "body": result["content"], "created_by": "ai",
        "status": "candidate", "metadata": {"evidence": evidence, "studio_job_id": job_id},
    })
