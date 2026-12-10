from __future__ import annotations

import asyncio
import base64
import json
import tempfile
import os
import shutil
import subprocess
import threading
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi import Response

from app.container import get_container
from app.schemas.knowledge import (
    ChunkDetailResponse,
    ContextChunkResponse,
    CreateKnowledgeSourceRequest,
    KnowledgeSourceResponse,
    SearchHitResponse,
    SearchJobResponse,
    SearchRequest,
    SearchResponse,
)
from app.services.knowledge.indexer import source_id_for_path
from app.services.knowledge.originals import WikiOriginalReader
from pydantic import BaseModel, Field

from app.services.ai.cancellation import CancellationToken, OperationCancelled, cancellation_scope
from app.services.ai.gateway import provider_task_scope
from app.services.ai.provider_health import MODEL_WAIT_STAGES, friendly_model_error
from app.services.knowledge.source_path import clean_local_path, repair_source_path
from app.services.analytics_auth import require_analytics_admin

from app.services.employee_auth import current_employee, employee_scope, require_visible_sources, visible_source

router = APIRouter(prefix="/api", tags=["knowledge"], dependencies=[Depends(employee_scope)])
admin_only = [Depends(require_analytics_admin)]
_search_jobs: OrderedDict[str, dict[str, Any]] = OrderedDict()
_search_tokens: dict[str, CancellationToken] = {}
_search_lock = threading.Lock()
_MAX_SEARCH_JOBS = 64
_MAX_RUNNING_SEARCHES = 8
_INVALID_SEARCH_JSON = "大模型未返回有效的 JSON 格式检索结果，请重试或换用其他模型。"


@router.get("/knowledge/policy")
def knowledge_policy() -> dict[str, bool]:
    container = get_container()
    return {
        "admin_managed_knowledge": bool(container.workspace.get_setting(
            "admin_managed_knowledge", container.settings.admin_managed_knowledge,
        )),
        "server_mode": os.getenv("CIC_SERVER_MODE") in {"1", "cloud"},
    }


def require_knowledge_write() -> None:
    if knowledge_policy()["admin_managed_knowledge"]:
        raise HTTPException(403, "当前已开启管理员托管知识库模式，请前往 #/admin 知识库管理操作")


knowledge_write = [Depends(require_knowledge_write)]


class KnowledgeSettings(BaseModel):
    admin_managed_knowledge: bool


class KnowledgeSourcePatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    enabled: bool | None = None


class AdminKnowledgeSource(KnowledgeSourceResponse):
    refresh_job: dict | None = None


def _admin_source(source: dict) -> AdminKnowledgeSource:
    return AdminKnowledgeSource(
        **source, refresh_job=get_container().refresh_jobs.latest_for_source(source["id"]),
    )


@router.get("/knowledge-sources", response_model=list[KnowledgeSourceResponse])
def list_sources() -> list[KnowledgeSourceResponse]:
    manifest = get_container().manifest
    return [KnowledgeSourceResponse(**(repair_source_path(manifest, item) if item["owner_id"] else item), read_only=item["owner_id"] is None)
            for item in manifest.list_sources() if visible_source(item, current_employee())]


@router.post("/knowledge-sources", response_model=KnowledgeSourceResponse, dependencies=knowledge_write)
def create_source(request: CreateKnowledgeSourceRequest) -> KnowledgeSourceResponse:
    if knowledge_policy()["server_mode"]:
        raise HTTPException(422, "服务器模式请上传 Wiki ZIP")
    return save_personal_source(request, current_employee())


def save_personal_source(request: CreateKnowledgeSourceRequest, owner_id: str, *, uploaded: bool = False) -> KnowledgeSourceResponse:
    cleaned = clean_local_path(request.root_path)
    path = Path(cleaned).expanduser()
    if not cleaned or not path.is_absolute():
        raise HTTPException(422, "请填写完整的本地知识库目录，或点击“浏览文件夹”选择")
    path = path.resolve()
    if not path.is_dir():
        raise HTTPException(422, f"知识库目录不存在或无法访问：{path}。请检查路径，或点击“浏览文件夹”选择目录")
    container = get_container()
    manifest = container.manifest
    if not uploaded:
        upload_root = container.settings.uploaded_wikis_dir.resolve()
        if path.is_relative_to(upload_root) or upload_root.is_relative_to(path):
            raise HTTPException(403, "此目录不可用作个人知识源")
        for existing in manifest.list_sources():
            if not visible_source(existing, owner_id):
                other = Path(existing["root_path"]).resolve()
                if path.is_relative_to(other) or other.is_relative_to(path):
                    raise HTTPException(403, "此目录不可用作个人知识源")
    source_id = source_id_for_path(path) + "_" + owner_id
    manifest.upsert_source(source_id, request.name, str(path), owner_id=owner_id)
    return KnowledgeSourceResponse(**manifest.get_source(source_id))


async def _extract_wiki_zip(request: Request) -> tuple[Path, Path]:
    chunks = bytearray()
    async for chunk in request.stream():
        chunks.extend(chunk)
        if len(chunks) > 50 * 1024 * 1024:
            raise HTTPException(413, "Wiki ZIP 不能超过 50 MB")
    return await asyncio.to_thread(_extract_archive, chunks, get_container().settings.uploaded_wikis_dir)


def _extract_archive(chunks: bytearray, uploads: Path) -> tuple[Path, Path]:
    import io
    import stat
    import uuid
    import zipfile
    from pathlib import PurePosixPath

    target = uploads / uuid.uuid4().hex
    try:
        with zipfile.ZipFile(io.BytesIO(chunks)) as archive:
            entries = archive.infolist()
            if len(entries) > 10000 or sum(item.file_size for item in entries) > 200 * 1024 * 1024:
                raise HTTPException(413, "解压后不能超过 200 MB 或 10000 个条目")
            for item in entries:
                path = PurePosixPath(item.filename.replace("\\", "/"))
                if (path.is_absolute() or ".." in path.parts or ":" in str(path) or stat.S_ISLNK(item.external_attr >> 16)
                        or any(part.rstrip(" .") != part or part.split(".")[0].upper() in
                               {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
                               for part in path.parts)):
                    raise HTTPException(422, "ZIP 包含不安全的路径或符号链接")
            target.mkdir(parents=True)
            count = 0
            for item in entries:
                path = PurePosixPath(item.filename.replace("\\", "/"))
                if item.is_dir() or path.suffix.lower() != ".md":
                    continue
                output = target.joinpath(*path.parts)
                output.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(item) as source, output.open("wb") as dest:
                    shutil.copyfileobj(source, dest)
                count += 1
            if not count:
                raise HTTPException(422, "ZIP 内没有 Markdown 词条")
        children = list(target.iterdir())
        root = children[0] if len(children) == 1 and children[0].is_dir() and children[0].name != "_agent_context" else target
        return target, root
    except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
        shutil.rmtree(target, ignore_errors=True)
        raise HTTPException(422, "无法读取 Wiki ZIP，请检查文件是否损坏或加密") from exc
    except Exception:
        shutil.rmtree(target, ignore_errors=True)
        raise


@router.post("/knowledge-sources/upload-zip", response_model=KnowledgeSourceResponse, dependencies=knowledge_write)
async def upload_wiki_zip(request: Request, name: str = "上传的知识库") -> KnowledgeSourceResponse:
    target, root = await _extract_wiki_zip(request)
    try:
        return save_personal_source(CreateKnowledgeSourceRequest(name=name.strip()[:100] or "上传的知识库", root_path=str(root)), current_employee(), uploaded=True)
    except Exception:
        shutil.rmtree(target, ignore_errors=True)
        raise


def _require_source(source_id: str, *, write: bool = False) -> dict:
    source = get_container().manifest.get_source(source_id)
    employee_id = current_employee()
    if not source or (employee_id is not None and not visible_source(source, employee_id)):
        raise HTTPException(404, "知识源不存在")
    if write and source["owner_id"] != employee_id:
        raise HTTPException(403, "共享知识源只能由管理员修改")
    return source


def _clean_uploaded_directory(root_path: str) -> None:
    container = get_container()
    uploads = container.settings.uploaded_wikis_dir.resolve()
    root = Path(clean_local_path(root_path)).resolve()
    if root == uploads or not root.is_relative_to(uploads):
        return
    upload = uploads / root.relative_to(uploads).parts[0]
    target = upload if len(upload.name) == 32 and all(c in "0123456789abcdef" for c in upload.name) else root
    for source in container.manifest.list_sources():
        other = Path(clean_local_path(source["root_path"])).resolve()
        if other.is_relative_to(target) or target.is_relative_to(other):
            return
    if target.is_dir():
        shutil.rmtree(target)


@router.delete("/knowledge-sources/{source_id}", status_code=204, dependencies=knowledge_write)
def delete_source(source_id: str) -> Response:
    return _delete_source(source_id, clean_upload=False)


def _delete_source(source_id: str, *, clean_upload: bool) -> Response:
    container = get_container()
    try:
        with container.refresh_jobs.idle_source(source_id):
            source = _require_source(source_id, write=True)
            container.indexer.clear_source_index(source_id)
            container.manifest.delete_source(source_id)
            container.refresh_jobs.forget_source(source_id)
            if clean_upload:
                _clean_uploaded_directory(source["root_path"])
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return Response(status_code=204)


@router.get("/admin/knowledge-sources", response_model=list[AdminKnowledgeSource], dependencies=admin_only)
def list_admin_sources() -> list[AdminKnowledgeSource]:
    return [_admin_source(source) for source in get_container().manifest.list_sources() if source["owner_id"] is None]


@router.put("/admin/knowledge-settings", dependencies=admin_only)
def update_knowledge_settings(request: KnowledgeSettings) -> dict[str, bool]:
    get_container().workspace.set_setting("admin_managed_knowledge", request.admin_managed_knowledge)
    return knowledge_policy()


@router.post("/admin/knowledge-sources/upload-zip", response_model=AdminKnowledgeSource, dependencies=admin_only)
async def upload_admin_wiki_zip(
    request: Request, name: str | None = Query(default=None, min_length=1, max_length=120),
    replace_source_id: str | None = None, auto_parse: bool = True,
) -> AdminKnowledgeSource:
    if replace_source_id:
        _require_source(replace_source_id, write=True)
    target, root = await _extract_wiki_zip(request)
    return await asyncio.to_thread(_save_admin_upload, target, root, name, replace_source_id, auto_parse)


def _save_admin_upload(
    target: Path, root: Path, name: str | None, replace_source_id: str | None, auto_parse: bool,
) -> AdminKnowledgeSource:
    container = get_container()
    source_id = replace_source_id or source_id_for_path(root)
    saved = False
    try:
        with container.refresh_jobs.idle_source(source_id):
            if replace_source_id:
                previous = _require_source(source_id, write=True)
                container.indexer.clear_source_index(source_id)
                container.manifest.replace_source_location(
                    source_id, (name or "").strip() or previous["name"], str(root),
                )
                saved = True
                container.refresh_jobs.forget_source(source_id)
                _clean_uploaded_directory(previous["root_path"])
            else:
                container.manifest.upsert_source(source_id, (name or "").strip() or "上传的知识库", str(root))
                saved = True
            if auto_parse:
                container.refresh_jobs.start(source_id)
            return _admin_source(_require_source(source_id))
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    finally:
        if not saved:
            shutil.rmtree(target, ignore_errors=True)


@router.post("/admin/knowledge-sources/{source_id}/parse", dependencies=admin_only)
def parse_admin_source(source_id: str) -> dict:
    _require_source(source_id, write=True)
    return start_refresh(source_id)


@router.get("/admin/knowledge-sources/jobs/{job_id}", dependencies=admin_only)
def get_admin_refresh_job(job_id: str) -> dict:
    job = get_refresh_job(job_id)
    _require_source(job["source_id"], write=True)
    return job


@router.patch("/admin/knowledge-sources/{source_id}", response_model=AdminKnowledgeSource, dependencies=admin_only)
def patch_admin_source(source_id: str, request: KnowledgeSourcePatch) -> AdminKnowledgeSource:
    manifest = get_container().manifest
    _require_source(source_id, write=True)
    if request.name is not None:
        if not request.name.strip():
            raise HTTPException(422, "知识库名称不能为空")
        manifest.rename_source(source_id, request.name.strip())
    if request.enabled is not None:
        manifest.set_source_enabled(source_id, request.enabled)
    return _admin_source(_require_source(source_id))


@router.delete("/admin/knowledge-sources/{source_id}", status_code=204, dependencies=admin_only)
def delete_admin_source(source_id: str) -> Response:
    return _delete_source(source_id, clean_upload=True)


@router.post("/system/select-folder")
def select_folder() -> dict[str, str]:
    """Open a native Windows folder picker from the local portable application."""
    if os.getenv("CIC_SERVER_MODE") in {"1", "cloud"}:
        raise HTTPException(501, "服务器版不能浏览访问者电脑的文件夹，请上传 Wiki ZIP，或填写服务器上的知识库目录")
    if os.name != "nt":
        raise HTTPException(501, "文件夹浏览仅在 Windows 本地版中可用")
    return _pick_windows_folder()


def _pick_windows_folder() -> dict[str, str]:
    # Keep dialog output in a dedicated file: console warnings can never become a path.
    script = (
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; "
        "$d=New-Object System.Windows.Forms.FolderBrowserDialog; "
        "$d.Description='选择本地知识库文件夹'; $d.ShowNewFolderButton=$false; "
        "$selected=''; if($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){$selected=$d.SelectedPath}; "
        "$result=@{path=$selected}|ConvertTo-Json -Compress; "
        "[IO.File]::WriteAllText($env:CIC_FOLDER_PICKER_RESULT,$result,(New-Object Text.UTF8Encoding($false))); $d.Dispose()"
    )
    try:
        with tempfile.TemporaryDirectory(prefix="cic-folder-") as directory:
            result_path = Path(directory) / "selection.json"
            completed = subprocess.run(
                ["powershell.exe", "-NoProfile", "-STA", "-EncodedCommand", base64.b64encode(script.encode("utf-16-le")).decode("ascii")],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180,
                env={**os.environ, "CIC_FOLDER_PICKER_RESULT": str(result_path)},
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), check=False,
            )
            if completed.returncode != 0:
                raise HTTPException(500, completed.stderr.strip() or "无法打开文件夹选择器")
            if not result_path.is_file():
                raise HTTPException(500, "文件夹选择器未返回有效结果，请重试或手动粘贴目录")
            result = json.loads(result_path.read_text(encoding="utf-8-sig"))
            if not isinstance(result, dict) or not isinstance(result.get("path"), str):
                raise HTTPException(500, "文件夹选择器返回格式错误")
            return {"path": clean_local_path(result["path"])}
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        raise HTTPException(500, f"无法读取文件夹选择结果：{exc}") from exc


@router.post("/knowledge-sources/{source_id}/refresh", dependencies=knowledge_write)
async def refresh_source(source_id: str) -> dict:
    container = get_container()
    _require_source(source_id, write=True)
    try:
        job = await asyncio.to_thread(container.refresh_jobs.run, source_id)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    if job["status"] == "failed":
        raise HTTPException(422, job["error"])
    return {**job["report"], "agent_context": job["agent_context"]}


@router.post("/knowledge-sources/{source_id}/refresh/start", dependencies=knowledge_write)
def start_refresh(source_id: str) -> dict:
    _require_source(source_id, write=True)
    try:
        return get_container().refresh_jobs.start(source_id)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/knowledge-sources/{source_id}/refresh/latest")
def latest_refresh(source_id: str) -> dict | None:
    _require_source(source_id)
    return get_container().refresh_jobs.latest_for_source(source_id)


@router.get("/knowledge-sources/refresh/jobs/{job_id}")
def get_refresh_job(job_id: str) -> dict:
    job = get_container().refresh_jobs.get(job_id)
    if not job:
        raise HTTPException(404, "刷新任务不存在或应用已重启")
    _require_source(job["source_id"])
    return job


@router.post("/knowledge/search", response_model=SearchResponse)
def search(request: SearchRequest) -> SearchResponse:
    _require_enabled_search_source(request.source_id)
    try:
        answer, hits, trace = _search(get_container().wiki_reasoning, request)
    except PermissionError as exc:
        raise HTTPException(403, f"模型尚未获准读取内部 Wiki：{exc}。请在设置中确认数据保护选项") from exc
    except Exception as exc:
        if _invalid_model_json(exc):
            raise HTTPException(502, _INVALID_SEARCH_JSON) from exc
        if isinstance(exc, ValueError):
            raise HTTPException(422, str(exc)) from exc
        raise HTTPException(502, f"模型检索失败：{exc}") from exc
    return _search_response(request.query, answer, hits, trace)


def _require_enabled_search_source(source_id: str) -> None:
    source = _require_source(source_id)
    if not source["enabled"]:
        raise HTTPException(404, "Knowledge source not found")


def _invalid_model_json(exc: Exception) -> bool:
    return isinstance(exc, json.JSONDecodeError) or (
        isinstance(exc, RuntimeError) and str(exc) == "大模型没有返回有效 JSON"
    )


def _search(reasoning, request: SearchRequest, on_answer=None):
    hits, planning_trace = reasoning.gather(
        request.source_id,
        request.query,
        top_k=request.top_k,
        search_options={
            "lexical_weight": request.lexical_weight,
            "semantic_weight": request.semantic_weight,
            "wikilink_enabled": request.wikilink_enabled,
            "wikilink_weight": request.wikilink_weight,
            "max_per_document": request.max_per_document,
        },
    )
    if on_answer:
        on_answer("模型正在根据 Wiki 原始证据生成回答")
    answer_options = {"top_k": request.top_k, "agent_context": planning_trace.get("agent_context")}
    try:
        return reasoning.answer(request.query, hits, **answer_options)
    except (ValueError, RuntimeError) as exc:
        if not isinstance(exc, ValueError) and not _invalid_model_json(exc):
            raise
    if on_answer:
        on_answer("模型回答的格式或引用校验未通过，正在基于已有证据重试生成回答")
    return reasoning.answer(
        request.query, hits, **answer_options, retry=True,
    )


def _search_response(query, answer, hits, trace) -> SearchResponse:
    return SearchResponse(
        query=query,
        answer=answer,
        provider_name=trace["provider"],
        model_name=trace["model"],
        hits=[SearchHitResponse(**{
            "chunk_id": hit.chunk_id,
            "document_id": hit.document_id,
            "title": hit.title,
            "heading_path": list(hit.heading_path),
            "excerpt": hit.excerpt,
            "score": hit.score,
            "retrieval_reasons": list(hit.retrieval_reasons),
            "source_path": hit.source_path,
            "start_line": hit.start_line,
            "end_line": hit.end_line,
            "declared_updated_at": hit.declared_updated_at,
            "original_references": list(hit.original_references),
            "debug": hit.debug,
        }) for hit in hits],
    )


def _run_search_job(job_id, reasoning, request, provider, token) -> None:
    def update(**changes):
        with _search_lock:
            job = _search_jobs.get(job_id)
            if job and job["status"] == "running":
                job.update(changes)

    def on_answer(detail):
        token.check()
        update(progress=65, phase="生成回答", detail=detail, wait_seconds=0)

    def on_switch(_replacement, notice):
        update(failover_notice=notice, wait_seconds=0)

    def telemetry(_detail, metrics, _level):
        if metrics.get("stage") in MODEL_WAIT_STAGES:
            update(wait_seconds=int(metrics.get("elapsed_seconds") or 0))

    token.on_telemetry = telemetry
    try:
        with cancellation_scope(token), provider_task_scope(provider, on_switch):
            token.check()
            answer, hits, trace = _search(reasoning, request, on_answer)
        result = _search_response(request.query, answer, hits, trace)
        with _search_lock:
            token.check()
            _search_jobs[job_id].update(status="completed", progress=100, phase="检索完成",
                                        detail="已生成回答与引用证据", result=result, wait_seconds=0)
    except Exception as exc:
        if isinstance(exc, PermissionError):
            message = "模型尚未获准读取内部 Wiki，请选择获准处理内部数据的模型"
        elif _invalid_model_json(exc):
            message = _INVALID_SEARCH_JSON
        elif isinstance(exc, (OperationCancelled, ValueError)):
            message = str(exc)
        else:
            message = friendly_model_error(exc, fallback="知识检索未完成，请稍后重试或选择其他模型。")
        update(status="failed", phase="检索失败", detail=message, error=message, wait_seconds=0)
    finally:
        with _search_lock:
            _search_tokens.pop(job_id, None)
            _search_jobs.move_to_end(job_id)


@router.post("/knowledge/search/start", response_model=SearchJobResponse)
def start_search(request: SearchRequest, provider_id: str | None = None) -> dict:
    _require_enabled_search_source(request.source_id)
    container = get_container()
    try:
        provider = container.ai.select_provider(provider_id)
    except (ValueError, PermissionError) as exc:
        raise HTTPException(422, str(exc)) from exc
    token = CancellationToken()
    job_id = f"search_{uuid.uuid4().hex}"
    started = {
        "job_id": job_id, "source_id": request.source_id, "query": request.query, "status": "running",
        "owner_id": current_employee(),
        "progress": 5, "phase": "检索 Wiki", "detail": "模型正在规划检索并读取 Wiki 证据",
    }
    with _search_lock:
        if len(_search_tokens) >= _MAX_RUNNING_SEARCHES:
            raise HTTPException(429, "知识检索任务较多，请稍后重试")
        if len(_search_jobs) >= _MAX_SEARCH_JOBS:
            oldest_finished = next(key for key in _search_jobs if key not in _search_tokens)
            del _search_jobs[oldest_finished]
        _search_jobs[job_id] = dict(started)
        _search_tokens[job_id] = token
    try:
        threading.Thread(target=_run_search_job, args=(job_id, container.wiki_reasoning, request, provider, token),
                         name=f"wiki-search-{job_id[-8:]}", daemon=True).start()
    except RuntimeError as exc:
        with _search_lock:
            del _search_jobs[job_id]
            del _search_tokens[job_id]
        raise HTTPException(503, "暂时无法启动知识检索，请稍后重试") from exc
    return started


@router.get("/knowledge/search/jobs/{job_id}", response_model=SearchJobResponse)
def get_search_job(job_id: str) -> dict:
    with _search_lock:
        if job_id not in _search_jobs or _search_jobs[job_id]["owner_id"] != current_employee():
            raise HTTPException(404, "检索任务不存在或应用已重启")
        return dict(_search_jobs[job_id])


@router.post("/knowledge/search/jobs/{job_id}/cancel", response_model=SearchJobResponse)
def cancel_search_job(job_id: str) -> dict:
    with _search_lock:
        if job_id not in _search_jobs or _search_jobs[job_id]["owner_id"] != current_employee():
            raise HTTPException(404, "检索任务不存在或应用已重启")
        job = _search_jobs[job_id]
        if job["status"] == "running":
            _search_tokens[job_id].cancel()
            job.update(phase="正在取消", detail="已请求取消知识检索")
        return dict(job)


class WikiOriginalRequest(BaseModel):
    chunk_id: str = Field(default="", max_length=200)
    source_id: str | None = Field(default=None, max_length=200)
    path: str = Field(default="", max_length=4096)


@router.post("/knowledge/original")
def wiki_original(request: WikiOriginalRequest) -> dict:
    container = get_container()
    allowed = {source["id"] for source in container.manifest.list_sources()
               if visible_source(source, current_employee())}
    try:
        rows = WikiOriginalReader(container.manifest, container.chunk_store).read(
            [request.model_dump()], allowed_source_ids=allowed,
        )
        if not rows:
            raise HTTPException(404, "知识源不存在")
        return rows[0]
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/knowledge/chunks/{chunk_id}", response_model=ChunkDetailResponse)
def chunk_detail(chunk_id: str) -> ChunkDetailResponse:
    store = get_container().chunk_store
    row = store.get_chunk(chunk_id)
    if not row:
        raise HTTPException(404, "Knowledge chunk not found")
    require_visible_sources([row["source_id"]])
    context = store.adjacent_chunks(row["document_id"], int(row["chunk_index"]), radius=1)
    return ChunkDetailResponse(
        chunk_id=row["chunk_id"],
        document_id=row["document_id"],
        title=row["title"],
        document_type=row["document_type"],
        heading_path=list(row["heading_path"]),
        full_text=row["text"],
        source_path=row["source_path"],
        start_line=int(row["start_line"]),
        end_line=int(row["end_line"]),
        original_references=list(row["references"]),
        context=[
            ContextChunkResponse(
                chunk_id=item["chunk_id"],
                heading_path=list(item["heading_path"]),
                text=item["text"],
                start_line=int(item["start_line"]),
                end_line=int(item["end_line"]),
                is_current=item["chunk_id"] == row["chunk_id"],
            )
            for item in context
        ],
    )
