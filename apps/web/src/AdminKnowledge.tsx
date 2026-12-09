import { useEffect, useRef, useState } from "react";
import { api, ApiError, type AdminSource, type KnowledgePolicy } from "./api";
import { getLocale, t, uiMessage } from "./i18n";
import { wikiStatus } from "./WikiBinding";

const wikiFileName = (file: File) => file.name.replace(/\.zip$/i, "").slice(0, 120);

export default function AdminKnowledge({ token, revision, onExpired }: {
  token: string; revision: number; onExpired: () => void;
}) {
  const [policy, setPolicy] = useState<KnowledgePolicy>();
  const [sources, setSources] = useState<AdminSource[]>();
  const [files, setFiles] = useState<File[]>([]);
  const [name, setName] = useState("");
  const [autoParse, setAutoParse] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const uploadInput = useRef<HTMLInputElement>(null);

  function errorText(reason: unknown) {
    if (reason instanceof ApiError && reason.status === 401) {
      onExpired();
      return "";
    }
    return reason instanceof Error ? uiMessage(reason.message) : t("请求失败");
  }

  useEffect(() => {
    let active = true;
    api.knowledgePolicy().then((value) => { if (active) setPolicy(value); })
      .catch((reason) => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [token, revision]);

  useEffect(() => {
    if (busy) return;
    let active = true;
    let hasRunning = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const values = await api.adminKnowledgeSources(token);
        if (!active) return;
        setSources(values);
        hasRunning = values.some((item) => item.parse_status === "parsing" || item.refresh_job?.status === "running");
        if (hasRunning) timer = setTimeout(load, 800);
      } catch (reason) {
        if (!active) return;
        const message = errorText(reason);
        setError(message);
        if (hasRunning && message) timer = setTimeout(load, 800);
      }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [token, revision, busy]);

  async function mutate(operation: () => Promise<void>, success?: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await operation();
      if (success) setStatus(success);
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }

  function putSource(source: AdminSource) {
    setSources((current) => current?.some((item) => item.id === source.id)
      ? current.map((item) => item.id === source.id ? source : item)
      : [...(current ?? []), source]);
  }

  function upload() {
    void mutate(async () => {
      const failed: File[] = [];
      const errors: string[] = [];
      for (const [index, file] of files.entries()) {
        setStatus(t("正在上传 {0} / {1} · {2}", index + 1, files.length, file.name));
        try {
          putSource(await api.adminUploadWiki(token, file, autoParse, (files.length === 1 ? name.trim() : "") || wikiFileName(file)));
        } catch (reason) {
          if (reason instanceof ApiError && reason.status === 401) throw reason;
          failed.push(file);
          errors.push(`${file.name} · ${errorText(reason)}`);
        }
      }
      setFiles(failed);
      if (failed.length !== 1 || files.length !== 1) setName(failed.length === 1 ? wikiFileName(failed[0]) : "");
      if (uploadInput.current) uploadInput.current.value = "";
      if (errors.length) setError(errors.join(" · "));
      setStatus(t("已上传 {0} / {1} 个知识库", files.length - failed.length, files.length));
    });
  }

  return <div className="admin-content admin-knowledge">
    <section className="card admin-card">
      <h2>{t("管理员托管知识库")}</h2>
      <label className="admin-checkbox">
        <input type="checkbox" checked={policy?.admin_managed_knowledge ?? false} disabled={busy || !policy}
          onChange={(event) => { const enabled = event.target.checked; void mutate(async () => {
            setPolicy(await api.adminKnowledgeSettings(token, enabled));
          }, t("托管设置已保存")); }} />
        {t("开启管理员托管知识库模式")}
      </label>
      <p className="admin-muted">{t("开启后，工作台的知识源设置仅展示已就绪的知识库。")}</p>
    </section>
    <section className="card admin-card">
      <h2>{t("上传 Wiki ZIP")}</h2>
      <form className="admin-form" onSubmit={(event) => { event.preventDefault(); if (files.length) upload(); }}>
        <label>{t("选择 Wiki ZIP")}<input ref={uploadInput} type="file" accept=".zip" multiple disabled={busy} onChange={(event) => {
          const selected = Array.from(event.target.files ?? []);
          setFiles(selected);
          setName(selected.length === 1 ? wikiFileName(selected[0]) : "");
        }} /></label>
        {files.length === 1 && <label>{t("知识库名称")}<input value={name} maxLength={120} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>}
        {files.length > 1 && <p className="admin-muted">{t("已选 {0} 个 ZIP，知识库名称取自文件名。", files.length)}</p>}
        <label className="admin-checkbox"><input type="checkbox" checked={autoParse} disabled={busy} onChange={(event) => setAutoParse(event.target.checked)} />
          {t("上传后立即使用大模型解析并建索引")}
        </label>
        <button className="primary" disabled={busy || !files.length}>{t("上传知识库")}</button>
      </form>
    </section>
    {status && <p className="admin-status" role="status">{status}</p>}
    {error && <p className="admin-error" role="alert">{error}</p>}
    <section className="admin-wiki-list" aria-label={t("知识库列表")}>
      {sources?.map((source) => {
        const job = source.refresh_job;
        const parsing = job?.status === "running";
        return <article className="card admin-card admin-wiki-card" key={source.id}>
          <div className="admin-wiki-title">
            <h2>{source.name}</h2>
            <span className="wiki-badge">{source.enabled ? t("已启用") : t("已停用")}</span>
            <span className={`wiki-badge ${source.parse_status ?? "pending"}`}>{wikiStatus(source)}</span>
          </div>
          <p className="admin-muted">{t("{0} 个词条", source.article_count ?? 0)}
            {source.parsed_model && <> · {source.parsed_model}</>}
            {source.last_parsed_at && <> · <time dateTime={source.last_parsed_at}>{new Date(source.last_parsed_at).toLocaleString(getLocale())}</time></>}
          </p>
          {source.ai_summary && <p>{source.ai_summary}</p>}
          {!!source.ai_domains?.length && <ul className="wiki-domain-tags">{source.ai_domains.map((domain) => <li className="wiki-badge" key={domain}>{domain}</li>)}</ul>}
          {source.parse_error && <p className="admin-error">{uiMessage(source.parse_error)}</p>}
          {parsing && <div className="admin-wiki-progress" role="status">
            <span>{uiMessage(job.phase)} · {job.total ? t("{0} / {1} 个词条", job.processed, job.total) : uiMessage(job.detail)}</span>
            <progress aria-label={t("解析进度")} value={job.total ? job.processed : undefined} max={job.total || 1} />
          </div>}
          <div className="admin-wiki-actions">
            <button className="secondary" disabled={busy || parsing} onClick={() => void mutate(async () => {
              const refresh_job = await api.adminParseWiki(token, source.id);
              putSource({ ...source, parse_status: "parsing", parse_error: "", refresh_job });
            }, t("解析任务已启动"))}>{t("重新解析")}</button>
            <label className="wiki-replacement">{t("覆盖更新 ZIP")}<input aria-label={t("覆盖更新 ZIP")} type="file" accept=".zip" disabled={busy || parsing} onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void mutate(async () => { putSource(await api.adminUploadWiki(token, file, autoParse, undefined, source.id)); }, t("知识库已覆盖更新"));
            }} /></label>
            <button className="secondary" disabled={busy} onClick={() => void mutate(async () => {
              putSource(await api.adminUpdateWiki(token, source.id, { enabled: !source.enabled }));
            })}>{source.enabled ? t("停用") : t("启用")}</button>
            <button className="text-button danger" disabled={busy || parsing} onClick={() => {
              if (window.confirm(t("确定删除知识库“{0}”及其索引吗？", source.name))) void mutate(async () => {
                await api.adminDeleteWiki(token, source.id);
                setSources((current) => current?.filter((item) => item.id !== source.id));
              }, t("知识库已删除"));
            }}>{t("删除")}</button>
          </div>
        </article>;
      })}
      {sources?.length === 0 && <p className="admin-muted">{t("尚未添加知识源")}</p>}
    </section>
  </div>;
}
