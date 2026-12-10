import { normalizeNumber } from "./numericInput";
import { useEffect, useState, type FormEvent } from "react";
import { api, downloadUrl, type Project, type Source, type StudioCitation, type StudioDraft, type StudioJob, type StudioReview } from "./api";
import { getLocale, t, uiMessage } from "./i18n";
import MarkdownContent from "./MarkdownContent";
import { ModelWait, ResumeWithModel, TaskModelPicker, useTaskModels } from "./TaskModel";

const purposes = { brand_pr: "品牌公关稿", wechat: "微信深度文章", geo: "GEO 文章", video_script: "视频脚本", executive_brief: "高管观点 / 方案摘要", custom: "自定义" };
const presets = { fact_check: "事实与数据", claim_boundary: "主张与适用边界", de_ai_geo: "语言与 AI 套话", audience_fit: "受众适配度" };
const verdicts = { passed: "通过", needs_revision: "建议修订", high_risk: "高风险" };
const severities = { high: "高风险", medium: "中风险", low: "低风险" };

export default function StudioView({ kind, sources, project, transferred, onReview, beforeBoard, onBoard }: {
  kind: "compose" | "review"; sources: Source[]; project: Project | null;
  transferred?: { content: string; sourceIds: string[] };
  onReview: (value: { content: string; sourceIds: string[] }) => void;
  beforeBoard: () => Promise<void>;
  onBoard: (id: string) => Promise<void>;
}) {
  const [purpose, setPurpose] = useState<keyof typeof purposes>("wechat");
  const [customPurpose, setCustomPurpose] = useState("");
  const [audience, setAudience] = useState("");
  const [direction, setDirection] = useState("");
  const [tone, setTone] = useState("");
  const [limit, setLimit] = useState("");
  const [language, setLanguage] = useState(getLocale);
  const [deAi, setDeAi] = useState(true);
  const [inference, setInference] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [extra, setExtra] = useState("");
  const [content, setContent] = useState(transferred?.content ?? "");
  const [reviewPresets, setReviewPresets] = useState(Object.keys(presets));
  const [selection, setSelection] = useState<string[] | undefined>(transferred?.sourceIds);
  const [provider, setProvider] = useState("");
  const [job, setJob] = useState<StudioJob>();
  const [review, setReview] = useState<StudioJob>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [activeCitation, setActiveCitation] = useState<number>();
  const ready = sources.filter((source) => source.enabled && source.parse_status === "ready");
  const defaultSources = project?.source_ids?.length ? project.source_ids :
    project?.default_source_id ? [project.default_source_id] : ready.length === 1 ? [ready[0].id] : [];
  const sourceIds = (selection ?? defaultSources).filter(
    (id) => ready.some((source) => source.id === id),
  );
  const models = useTaskModels(job?.failover_notice || job?.status);
  const busy = pending || job?.status === "running";
  const storageKey = `cic.studio.${kind}.job`;

  useEffect(() => {
    if (transferred) return;
    let current = true;
    let id: string | null;
    try { id = sessionStorage.getItem(storageKey); }
    catch { return; }
    if (id) api.studioJob(id).then((saved) => { if (current) setJob((latest) => latest ?? saved); })
      .catch(() => {
        if (current) {
          try { sessionStorage.removeItem(storageKey); } catch { /* Session storage may be disabled. */ }
        }
      });
    return () => { current = false; };
  }, [storageKey, transferred]);

  const runningId = job?.status === "running" ? job.job_id : undefined;
  useEffect(() => {
    if (!runningId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(id: string) {
      try {
        const latest = await api.studioJob(id);
        if (!current) return;
        setJob(latest);
        if (latest.status !== "running") return;
      } catch (error) {
        if (!current) return;
        setMessage(error instanceof Error ? error.message : t("暂时无法读取进度"));
      }
      timer = setTimeout(() => void poll(id), 700);
    }
    timer = setTimeout(() => void poll(runningId), 400);
    return () => { current = false; clearTimeout(timer); };
  }, [runningId]);

  async function perform(action: () => Promise<StudioJob>) {
    setPending(true);
    setMessage("");
    try {
      const next = await action();
      setJob(next);
      setActiveCitation(undefined);
      try { sessionStorage.setItem(storageKey, next.job_id); } catch { /* The task remains usable in this view. */ }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t("请求失败"));
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const common = { source_ids: sourceIds, provider_id: provider || undefined, audience };
    const values = kind === "compose" ? {
      ...common, purpose: purpose === "custom" ? customPurpose : purpose, direction, tone, language,
      word_limit: limit ? Number(limit) : undefined, de_ai_style: deAi,
      strictness: inference ? "allow_inference" : "strict_wiki", web_search: webSearch, extra_requirements: extra,
    } : { ...common, content, review_presets: reviewPresets, prompt: extra };
    setReview(undefined);
    void perform(() => api.startStudio(kind, values));
  }

  async function upload(file?: File) {
    if (!file) return;
    setPending(true);
    setMessage("");
    try { setContent((await api.extractStudioFile(file)).content); }
    catch (error) { setMessage(error instanceof Error ? error.message : t("无法读取文稿")); }
    finally { setPending(false); }
  }

  const reviewed = job?.kind === "review" && job.status === "completed" ? job : review;
  const draft = job?.status === "completed" && job.kind !== "review" ? job.result as StudioDraft : undefined;
  const citation = draft?.citations.find((item) => item.index === activeCitation);
  function exportDraft(value: StudioDraft) {
    const references = value.citations.map((item) => `[${item.index}] ${item.title} · ${item.path} (L${item.lines.join("–")})\n> ${item.quote.replaceAll("\n", "\n> ")}`);
    const url = URL.createObjectURL(new Blob([`# ${value.title}\n\n${value.content}\n\n${references.join("\n\n")}`], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${value.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function moveToBoard() {
    if (!project || !job) return;
    setPending(true);
    try { await beforeBoard(); await onBoard((await api.saveStudioToProject(job.job_id, project.id)).id); }
    catch (error) { setMessage(error instanceof Error ? error.message : t("无法保存到白板")); }
    finally { setPending(false); }
  }

  return <>
    <header className="page-header"><h1>{t(kind === "compose" ? "内容撰写" : "内容审核")}</h1></header>
    <div className="studio-layout">
      <form className="card studio-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          <legend>{t(kind === "compose" ? "撰写需求" : "审核文稿")}</legend>
          {kind === "compose" ? <>
            <label>{t("用途 / 体裁")}<select value={purpose} onChange={(event) => setPurpose(event.target.value as keyof typeof purposes)}>
              {Object.entries(purposes).map(([id, label]) => <option key={id} value={id}>{t(label)}</option>)}
            </select></label>
            {purpose === "custom" && <label>{t("自定义体裁")}<input required value={customPurpose} onChange={(event) => setCustomPurpose(event.target.value)} /></label>}
            <label>{t("目标读者")}<input required value={audience} onChange={(event) => setAudience(event.target.value)} /></label>
            <label>{t("内容方向与核心观点")}<textarea required rows={4} value={direction} onChange={(event) => setDirection(event.target.value)} /></label>
            <div className="studio-pair">
              <label>{t("语气风格")}<input value={tone} onChange={(event) => setTone(event.target.value)} placeholder={t("专业克制")} /></label>
              <label>{t("字数上限")}<input type="number" min={1} max={100000} value={limit} onChange={(event) => setLimit(normalizeNumber(event.target.value))} /></label>
            </div>
            <label>{t("成稿语言")}<select value={language} onChange={(event) => setLanguage(event.target.value as typeof language)}><option value="zh-CN">简体中文</option><option value="en">English</option></select></label>
            <label className="check"><input type="checkbox" checked={deAi} onChange={(event) => setDeAi(event.target.checked)} />{t("去 AI 味")}</label>
            <label className="check"><input type="checkbox" checked={inference} onChange={(event) => setInference(event.target.checked)} />{t("允许基于 Wiki 的商业推演")}</label>
            <label className="check"><input type="checkbox" checked={webSearch} onChange={(event) => setWebSearch(event.target.checked)} />{t("使用内容方向搜索公开网页")}</label>
          </> : <>
            <label>{t("上传文稿（.md / .txt / .docx）")}<input type="file" accept=".md,.txt,.docx" onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} /></label>
            <label>{t("待审核文稿")}<textarea required rows={9} value={content} onChange={(event) => setContent(event.target.value)} /></label>
            <label>{t("目标读者（可选）")}<input value={audience} onChange={(event) => setAudience(event.target.value)} /></label>
            <fieldset><legend>{t("审核预设")}</legend>{Object.entries(presets).map(([id, label]) => <label className="check" key={id}>
              <input type="checkbox" checked={reviewPresets.includes(id)} onChange={(event) =>
                setReviewPresets(event.target.checked ? [...reviewPresets, id] : reviewPresets.filter((item) => item !== id))}
              />{t(label)}</label>)}</fieldset>
          </>}
          <fieldset><legend>{t("权威知识库")}</legend>
            {ready.length ? ready.map((source) => <label className="check" key={source.id}><input type="checkbox"
              checked={sourceIds.includes(source.id)} onChange={(event) => setSelection(
                event.target.checked ? [...sourceIds, source.id] : sourceIds.filter((id) => id !== source.id),
              )} />{source.name}</label>) : <small>{t("暂无已解析的知识库，请联系管理员。")}</small>}
          </fieldset>
          <TaskModelPicker value={provider} onChange={setProvider} models={models} />
          <label>{t(kind === "compose" ? "补充要求（可选）" : "审核要求（可选）")}<textarea rows={2} value={extra} onChange={(event) => setExtra(event.target.value)} /></label>
          <button className="primary" disabled={!sourceIds.length}>{t(kind === "compose" ? "开始撰写" : "开始审核")}</button>
        </fieldset>
      </form>
      <section className="card studio-result" aria-label={t("任务结果")}>
        <h2>{t(kind === "compose" ? "撰写结果" : "审核结果")}</h2>
        {draft?.length_notice && <p className="studio-length-notice" role="status">{uiMessage(draft.length_notice)}</p>}
        {message && <p role="alert">{uiMessage(message)}</p>}
        {!job && <p className="studio-empty">{t(kind === "compose" ? "成稿和 Wiki 引用将在此显示。" : "审核意见和对照依据将在此显示。")}</p>}
        {job && <div className="studio-progress">
          <div className="section-title"><strong>{uiMessage(job.phase)}</strong><span>{job.provider?.name} · {job.progress}%</span></div>
          <progress max={100} value={job.progress} aria-label={t("任务进度")} />
          {job.detail !== draft?.length_notice && <p role="status">{uiMessage(job.detail)}</p>}
          {job.failover_notice && job.failover_notice !== job.detail && <p role="status">{job.failover_notice}</p>}
          {job.status === "running" && <>
            <ModelWait seconds={job.wait_seconds} canPause />
            <div className="form-actions"><button className="secondary" disabled={pending} onClick={() => void perform(() => api.studioAction(job.job_id, "pause"))}>{t("暂停")}</button>
              <button className="text-button" disabled={pending} onClick={() => void perform(() => api.studioAction(job.job_id, "cancel"))}>{t("取消")}</button></div>
          </>}
          {(["paused", "failed", "cancelled"].includes(job.status) || (job.status === "running" && job.failover_notice)) &&
            <ResumeWithModel models={models} current={job.provider?.id} pending={pending} onResume={(id) => void perform(async () => {
              if (job.status === "running") setJob(await api.studioAction(job.job_id, "pause"));
              return api.studioAction(job.job_id, "resume", id);
            })} />}
          {["paused", "failed", "cancelled"].includes(job.status) && <>
            <button className="text-button" disabled={pending} onClick={() => void perform(() => api.studioAction(job.job_id, "resume"))}>{t("用默认模型继续")}</button>
          </>}
          <a href={downloadUrl(`/api/studio/jobs/${job.job_id}/logs/export`)} download>{t("导出任务日志")}</a>
        </div>}
        {reviewed?.result && <>
          <ReviewResults result={reviewed.result as StudioReview} />
          {!draft && <button className="primary" disabled={busy} onClick={() => {
            setReview(reviewed);
            void perform(() => api.studioAction(reviewed.job_id, "revise", provider || undefined));
          }}>{t("按意见修订全文")}</button>}
        </>}
        {draft && <>
          <h3>{draft.title}</h3>
          <MarkdownContent onCitation={setActiveCitation}>{draft.content.replace(/\[(\d+)\](?!\()/g, (match, index) =>
            draft.citations.some((item) => item.index === Number(index)) ? `[${index}](#studio-citation-${index})` : match,
          )}</MarkdownContent>
          {citation && <CitationPanel citation={citation} sources={sources} onClose={() => setActiveCitation(undefined)} />}
          <div className="form-actions studio-result-actions">
            <button className="secondary" onClick={() => exportDraft(draft)}>{t("导出 Markdown")}</button>
            {kind === "compose" && <button className="secondary" onClick={() => onReview({ content: draft.content, sourceIds: sourceIds.length ? sourceIds : [...new Set(draft.citations.map((item) => item.source_id))] })}>{t("转内容审核")}</button>}
            <button className="secondary" disabled={!project || pending} onClick={() => void moveToBoard()}>{t("保存到当前项目白板")}</button>
          </div>
        </>}
      </section>
    </div>
  </>;
}

function CitationPanel({ citation, sources, onClose }: { citation: StudioCitation; sources: Source[]; onClose: () => void }) {
  return <aside className="studio-citation-panel" aria-label={t("Wiki 原文对照")}>
    <div className="section-title"><h3>[{citation.index}] {citation.title}</h3><button type="button" className="text-button" onClick={onClose}>{t("关闭原文")}</button></div>
    <small>{sources.find((source) => source.id === citation.source_id)?.name ?? citation.source_id} · {citation.path} · L{citation.lines.join("–")}</small>
    <blockquote>{citation.quote}</blockquote>
  </aside>;
}

function ReviewResults({ result }: { result: StudioReview }) {
  return <>
    <h3>{t(verdicts[result.verdict])}</h3><p>{result.summary}</p>
    <div className="studio-findings">{result.findings.map((finding, index) => <article className={`studio-finding ${finding.severity}`} key={index}>
      <h4>{t(severities[finding.severity])} · {finding.category}</h4>
      {finding.original_excerpt && <blockquote>{finding.original_excerpt}</blockquote>}
      <p>{finding.issue}</p>
      {finding.wiki_basis.length > 0 && <details><summary>{t("Wiki 原文对照")}</summary>
        {finding.wiki_basis.map((basis, key) => <div key={key}><strong>{basis.title}</strong> <small>{basis.path}</small><blockquote>{basis.excerpt}</blockquote></div>)}
      </details>}
      {finding.suggestion && <p><strong>{t("建议改写")}</strong> {finding.suggestion}</p>}
    </article>)}</div>
  </>;
}
