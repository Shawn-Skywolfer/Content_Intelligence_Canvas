import { normalizeNumber, validInteger } from "./numericInput";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { t, uiMessage } from "./i18n";
import { api, settingsApi, type Provider, type ContentFormat, type Source, type McpSearchConfig, type RefreshJob, type KnowledgePolicy, type ModelHealth } from "./api";
import { cleanSourcePath } from "./sourcePath";
import InfoTip from "./InfoTip";
import GlobalNetworkSettings from "./GlobalNetworkSettings";
import DeepSeekWebSettings from "./DeepSeekWebSettings";
import { ProviderRuntimeSettings } from "./ProviderRuntimeSettings";
import { wikiLabel } from "./WikiBinding";
import { modelHealthLabel } from "./TaskModel";

const PROVIDER_PRESETS = {
  deepseek: { name: "DeepSeek", base_url: "https://api.deepseek.com", model_name: "deepseek-flash" },
  aihubmix: { name: "AIHubMix", base_url: "https://aihubmix.com/v1", model_name: "" },
  custom: { name: "自定义模型", base_url: "", model_name: "" },
};

function newProviderForm() {
  return {
    name: t("自定义模型"), protocol: "openai_compatible", base_url: "", api_key: "", model_name: "",
    enabled: true, is_external: true, temperature: "0.3", max_tokens: "3000", context_window: "262144", timeout_seconds: "60", unlimited_timeout: false,
    network_mode: "inherit", proxy_url: "", proxy_username: "", proxy_password: "",
    stream_output: false, reasoning_mode: "default", reasoning_effort: "medium",
    test_model: "", test_timeout_seconds: "15", test_max_tokens: "256",
    quota_url: "", quota_json_path: "", quota_unit: "",
    display_name: "", description: "", user_selectable: true, failover_enabled: true, priority: "100",
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatSeconds(seconds: number): string {
  return t("{0} 分 {1} 秒", Math.floor(seconds / 60), String(seconds % 60).padStart(2, "0"));
}

function PageHeader({ title, actions }: { title: string; actions?: React.ReactNode }) {
  return <header className="page-header"><div><h1>{title}</h1></div>{actions && <div className="header-actions">{actions}</div>}</header>;
}

export default function SettingsView({ sources = [], setSources = () => {}, setStatus, policy, adminToken }: {
  sources?: Source[]; setSources?: (sources: Source[]) => void; setStatus: (value: string) => void; policy?: KnowledgePolicy; adminToken?: string;
}) {
  const config = useMemo(() => adminToken ? settingsApi(adminToken) : api, [adminToken]);
  const [providerHealth, setProviderHealth] = useState<Record<string, ModelHealth>>({});
  const [tab, setTab] = useState<"sources" | "models" | "mcp" | "formats" | "security" | "network">(adminToken ? "models" : "sources");
  const [mcpRevision, setMcpRevision] = useState(0);
  const [mcp, setMcp] = useState<McpSearchConfig>({ name: "Tavily", url: "https://mcp.tavily.com/mcp/", tool_name: "tavily_search", enabled: false, has_api_key: false, api_key: "", network_mode: "inherit", proxy_url: "", proxy_username: "", has_proxy_password: false });
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpActivity, setMcpActivity] = useState<{ phase: string; started: number; error?: string; result?: Record<string, unknown> } | null>(null);
  const [modelActivity, writeModelActivity] = useState<{ phase: string; started: number; finished?: number; error?: string; result?: Record<string, unknown> } | null>(null);
  function setModelActivity(value: { phase: string; started: number; error?: string; result?: Record<string, unknown> } | null) { writeModelActivity(value ? { ...value, ...((value.error || value.result) ? { finished: Date.now() } : {}) } : null); }
  const [providerTestJobId, setProviderTestJobId] = useState<string | null>(null);
  const [settingsMessage, setSettingsMessage] = useState("");
  const [settingsImportRevision, setSettingsImportRevision] = useState(0);
  const [quotaResult, setQuotaResult] = useState("");
  const [refreshJobs, setRefreshJobs] = useState<Record<string, RefreshJob>>({});
  const [sourceMessage, setSourceMessage] = useState("");
  const [activeProviderId, setActiveProviderId] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState("");
  const [, setTick] = useState(0);
  const [providers, setProviders] = useState<Provider[]>([]); const [selectedProvider, setSelectedProvider] = useState(""); const [protect, setProtect] = useState(true); const [sourceName, setSourceName] = useState(t("本地知识库")); const [sourcePath, setSourcePath] = useState(""); const [busy, setBusy] = useState(false); const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [formats, setFormats] = useState<ContentFormat[]>([]);
  const [form, setForm] = useState(newProviderForm);
  useEffect(() => {
    if (!adminToken || tab !== "models") return;
    let active = true;
    async function readHealth() {
      try {
        const result = await config.providerHealth();
        if (active) setProviderHealth(result);
      } catch { /* Configuration remains available during a health polling failure. */ }
    }
    void readHealth();
    const timer = setInterval(readHealth, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [adminToken, config, tab]);
  async function resetHealth(id: string) {
    try {
      const reset = await config.resetProviderHealth(id);
      setProviderHealth((current) => ({ ...current, [id]: reset }));
    } catch (error) { setStatus(errorText(error)); }
  }
  const savedQuota = providers.find((provider) => provider.id === selectedProvider)?.extra;
  const canQueryQuota = !busy && !!form.quota_url.trim() && !!form.quota_json_path.trim()
    && form.quota_url === savedQuota?.quota_url && form.quota_json_path === savedQuota?.quota_json_path
    && form.quota_unit === String(savedQuota?.quota_unit ?? "");
  useEffect(() => { Promise.all([config.listProviders(), config.getSecurity(), config.activeProvider()]).then(([items, security, active]) => { setProviders(items); setProtect(security.protect_internal_data); setActiveProviderId(active.provider_id); const first = items.find((item) => item.id === active.provider_id) ?? items[0]; if (first) { setSelectedProvider(first.id); setFormFromProvider(first); } }).catch((error) => setModelActivity({ phase: t("加载配置失败"), started: Date.now(), error: errorText(error) })); }, []);
  useEffect(() => { const timer = setInterval(() => setTick((value) => value + 1), 1000); return () => clearInterval(timer); }, []);
  const sourceWritable = policy?.admin_managed_knowledge === false;
  useEffect(() => { if (!sourceWritable) return; let alive = true; Promise.all(sources.map((source) => api.latestRefresh(source.id).then((job) => [source.id, job] as const).catch(() => [source.id, null] as const))).then((items) => { if (alive) { const found: Record<string, RefreshJob> = {}; for (const [id, job] of items) if (job) found[id] = job; setRefreshJobs((current) => ({ ...current, ...found })); } }); return () => { alive = false; }; }, [sources, sourceWritable]);
  const runningRefreshIds = sourceWritable ? Object.values(refreshJobs).filter((job) => job.status === "running").map((job) => job.job_id).join("|") : "";
  useEffect(() => { if (!runningRefreshIds) return; let alive = true; const poll = () => { runningRefreshIds.split("|").forEach((id) => { api.getRefreshJob(id).then((job) => { if (alive) setRefreshJobs((current) => ({ ...current, [job.source_id]: job })); }).catch((error) => { if (alive) setSourceMessage(t("读取刷新进度失败：{0}", errorText(error))); }); }); }; const timer = setInterval(poll, 700); return () => { alive = false; clearInterval(timer); }; }, [runningRefreshIds]);
  useEffect(() => { config.listContentFormats().then(setFormats).catch((error) => setStatus(errorText(error))); }, []);
  useEffect(() => { config.getMcpSearch().then(setMcp).catch((error) => setStatus(errorText(error))); }, []);
  useEffect(() => { if (!providerTestJobId) return; let alive = true; const poll = async () => { try { const job = await config.providerTestJob(providerTestJobId); if (!alive) return; setModelActivity({ phase: job.phase, started: job.started_at ? Number(job.started_at) * 1000 : Date.now() - job.elapsed_seconds * 1000, result: job.result ?? undefined }); if (job.status === "completed") { setProviderTestJobId(null); setBusy(false); } } catch (error) { if (alive) { setModelActivity({ phase: t("测试进度读取失败"), started: Date.now(), error: errorText(error) }); setProviderTestJobId(null); setBusy(false); } } }; void poll(); const timer = setInterval(poll, 800); return () => { alive = false; clearInterval(timer); }; }, [providerTestJobId]);
  async function saveMcp() { setMcpBusy(true); const started = Date.now(); setMcpActivity({ phase: t("正在保存搜索服务配置"), started }); try { setMcp(await config.saveMcpSearch(mcp)); setMcpRevision((value) => value + 1); setMcpActivity({ phase: t("配置已保存"), started, result: { message: t("可点击测试连接与工具列表") } }); } catch (error) { setMcpActivity({ phase: t("保存失败"), started, error: errorText(error) }); } finally { setMcpBusy(false); } }
  async function testMcp() { setMcpBusy(true); const started = Date.now(); setMcpActivity({ phase: t("正在连接 MCP 并读取工具列表"), started }); try { const result = await config.testMcpSearch(); setMcpActivity({ phase: result.search_tool_available ? t("连接及工具验证成功") : t("连接成功，但搜索工具不可用"), started, result }); } catch (error) { setMcpActivity({ phase: t("连接失败"), started, error: errorText(error) }); } finally { setMcpBusy(false); } }
  function changeFormat(id: string, values: Partial<ContentFormat>) { setFormats((current) => current.map((item) => item.id === id ? { ...item, ...values } : item)); }
  async function saveFormats() { setBusy(true); try { setFormats(await config.saveContentFormats(formats)); setStatus(t("输出形态与 Prompt 已保存，后续生成将使用新配置")); } catch (error) { setStatus(errorText(error)); } finally { setBusy(false); } }
  function setFormFromProvider(provider: Provider) { setAvailableModels([]); setModelOptions(Array.isArray(provider.extra.model_options) ? provider.extra.model_options.filter((item): item is string => typeof item === "string") : [provider.model_name]); const extra = provider.extra; setForm({ name: provider.name, protocol: provider.protocol, base_url: provider.base_url, api_key: "", model_name: provider.model_name, enabled: provider.enabled, is_external: provider.is_external, temperature: String(provider.temperature), max_tokens: String(provider.max_tokens), context_window: String(provider.context_window ?? extra.context_window ?? 262144), timeout_seconds: String(provider.timeout_seconds), unlimited_timeout: extra.unlimited_timeout === true, network_mode: String(extra.network_mode ?? "inherit"), proxy_url: String(extra.proxy_url ?? ""), proxy_username: String(extra.proxy_username ?? ""), proxy_password: "", stream_output: Boolean(extra.stream_output), reasoning_mode: String(extra.reasoning_mode ?? "default"), reasoning_effort: String(extra.reasoning_effort ?? "medium"), test_model: String(extra.test_model ?? ""), test_timeout_seconds: String(extra.test_timeout_seconds ?? 15), test_max_tokens: String(extra.test_max_tokens ?? 256), quota_url: String(extra.quota_url ?? ""), quota_json_path: String(extra.quota_json_path ?? ""), quota_unit: String(extra.quota_unit ?? ""),
    display_name: String(extra.display_name ?? ""), description: String(extra.description ?? ""),
    user_selectable: extra.user_selectable !== false, failover_enabled: extra.failover_enabled !== false,
    priority: String(extra.priority ?? 100),
  }); }
  function applyProviderPreset(key: keyof typeof PROVIDER_PRESETS) {
    const preset = PROVIDER_PRESETS[key];
    setSelectedProvider("");
    setAvailableModels([]);
    setModelFilter("");
    setModelOptions(preset.model_name ? [preset.model_name] : []);
    setForm({ ...newProviderForm(), ...preset, name: key === "custom" ? t(preset.name) : preset.name });
    setQuotaResult("");
    setModelActivity(null);
  }
  async function saveProvider(event?: FormEvent, makeDefault = false) {
    event?.preventDefault();
    setBusy(true);
    const started = Date.now();
    setModelActivity({ phase: t("正在保存模型配置"), started });
    try {
      const maxTokens = Number(form.max_tokens);
      const contextWindow = Number(form.context_window);
      if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 393216) {
        throw new Error(t("最大输出 token：请输入 1–393216 范围内的整数"));
      }
      if (!Number.isInteger(contextWindow) || contextWindow < 8192 || contextWindow > 2097152) {
        throw new Error(t("模型上下文窗口须为 8192–2097152 范围内的整数"));
      }
      if (!validInteger(form.timeout_seconds, 5)) throw new Error(t("请求超时须为不小于 5 秒的整数"));
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(form.temperature) || Number(form.temperature) > 2)
        throw new Error(t("温度须为 0–2 范围内的数字"));
      if (!validInteger(form.test_timeout_seconds, 5, 30)) throw new Error(t("短文本测试超时须为 5–30 秒的整数"));
      if (!validInteger(form.test_max_tokens, 64, 512)) throw new Error(t("测试输出上限须为 64–512 范围内的整数"));
      if (!validInteger(form.priority, Number.MIN_SAFE_INTEGER)) throw new Error(t("热切换优先级须为整数"));
      const { network_mode, proxy_url, proxy_username, proxy_password, stream_output, reasoning_mode,
        reasoning_effort, test_model, test_timeout_seconds, test_max_tokens, quota_url, quota_json_path, quota_unit, unlimited_timeout,
        display_name, description, user_selectable, failover_enabled, priority,
        ...providerForm } = form;
      const saved = await config.saveProvider({
        ...(selectedProvider ? { id: selectedProvider } : {}),
        ...providerForm,
        max_tokens: maxTokens,
        temperature: Number(form.temperature), timeout_seconds: Number(form.timeout_seconds),
        context_window: contextWindow,
        api_key: form.api_key || null,
        extra: {
          network_mode, proxy_url: proxy_url || null, proxy_username: proxy_username || null,
          proxy_password: proxy_password || null, stream_output, reasoning_mode, reasoning_effort, unlimited_timeout,
          test_model, test_timeout_seconds: Number(test_timeout_seconds), test_max_tokens: Number(test_max_tokens), quota_url, quota_json_path, quota_unit,
          display_name, description, user_selectable, failover_enabled, priority: Number(priority),
          model_options: [...new Set([...modelOptions, form.model_name])].filter(Boolean),
        },
      });
      setProviders(await config.listProviders());
      setSelectedProvider(saved.id);
      setFormFromProvider(saved);
      if (makeDefault || !activeProviderId) {
        await config.activateProvider(saved.id);
        setActiveProviderId(saved.id);
      }
      setModelActivity({
        phase: makeDefault ? t("已保存并设为默认调用模型") : t("配置已保存"),
        started,
        result: {
          message: makeDefault
            ? t("后续研究和共创将使用本配置的模型及代理。已有失败任务请点击重试。")
            : t("配置已保存；如需用于生成任务，请点击设为默认调用模型。"),
          model: saved.model_name,
        },
      });
    } catch (error) {
      setModelActivity({ phase: t("保存失败"), started, error: errorText(error) });
    } finally {
      setBusy(false);
    }
  }
  async function activateModel() { if (!selectedProvider) return; const started = Date.now(); setModelActivity({ phase: t("正在切换默认调用模型"), started }); try { const result = await config.activateProvider(selectedProvider); setActiveProviderId(result.provider_id); setModelActivity({ phase: t("默认模型已切换"), started, result: { message: t("{0} 将用于后续研究与共创", result.model_name) } }); } catch (error) { setModelActivity({ phase: t("切换失败"), started, error: errorText(error) }); } }
  async function testProvider() { if (!selectedProvider) return; setBusy(true); const started = Date.now(); setModelActivity({ phase: t("正在创建短文本测试任务"), started }); try { const job = await config.startProviderTest(selectedProvider); setProviderTestJobId(job.job_id); setModelActivity({ phase: job.phase, started }); } catch (error) { setModelActivity({ phase: t("模型测试失败"), started, error: errorText(error) }); setBusy(false); } }
  async function deleteSelectedProvider() { if (!selectedProvider || !window.confirm(t("删除这项模型配置及其本地密钥？此操作不会删除项目内容。"))) return; const id = selectedProvider; setBusy(true); try { await config.deleteProvider(id); const items = await config.listProviders(); const active = await config.activeProvider(); setProviders(items); setActiveProviderId(active.provider_id); setSelectedProvider(""); applyProviderPreset("custom"); setModelActivity({ phase: t("模型配置已删除"), started: Date.now(), result: { message: t("已移除配置及本地密钥") } }); } catch (error) { setModelActivity({ phase: t("删除失败"), started: Date.now(), error: errorText(error) }); } finally { setBusy(false); } }
  async function queryQuota() { if (!selectedProvider) return; setQuotaResult(t("正在查询供应商额度…")); try { const result = await config.queryProviderQuota(selectedProvider); setQuotaResult(t("当前额度：{0} {1}（{2}）", result.value, result.unit, result.route)); } catch (error) { setQuotaResult(t("查询失败：{0}", errorText(error))); } }
  async function exportSettings() { setSettingsMessage(t("正在整理配置…")); try { const backup = await config.exportSettings(); const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }); const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = t("内容智能白板-配置-{0}.json", new Date().toISOString().slice(0, 10)); document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); setSettingsMessage(t("配置已导出。文件包含明文 API Key 与代理密码，请仅在可信设备保存。")); } catch (error) { setSettingsMessage(t("导出失败：{0}", errorText(error))); } }
  async function importSettings(file: File | undefined) { if (!file) return; setSettingsMessage(t("正在校验和导入配置…")); try { if (file.size > 2_000_000) throw new Error(t("配置文件超过 2 MB")); const backup = JSON.parse(await file.text()) as Record<string, unknown>; const result = await config.importSettings(backup); const [items, active, security, mcpConfig, sourceItems, contentFormats] = await Promise.all([config.listProviders(), config.activeProvider(), config.getSecurity(), config.getMcpSearch(), api.listSources(), config.listContentFormats()]); setProviders(items); setActiveProviderId(active.provider_id); setProtect(security.protect_internal_data); setMcp(mcpConfig); setSettingsImportRevision((value) => value + 1); setSources(sourceItems); setFormats(contentFormats); const selected = items.find((item) => item.id === active.provider_id) ?? items[0]; if (selected) { setSelectedProvider(selected.id); setFormFromProvider(selected); } setSettingsMessage(`${result.message}${result.missing_paths.length ? t("；请重新选择路径：{0}", result.missing_paths.join("、")) : ""}`); } catch (error) { setSettingsMessage(t("导入失败：{0}", errorText(error))); } }
  async function discoverModels() { if (!form.base_url) return; setBusy(true); const started = Date.now(); setModelActivity({ phase: t("正在访问供应商模型列表"), started }); try { if (!validInteger(form.timeout_seconds, 5)) throw new Error(t("请求超时须为不小于 5 秒的整数")); const result = await config.discoverModels({ ...(selectedProvider ? { provider_id: selectedProvider } : {}), base_url: form.base_url, api_key: form.api_key || null, timeout_seconds: Number(form.timeout_seconds), network_mode: form.network_mode, proxy_url: form.proxy_url || null, proxy_username: form.proxy_username || null, proxy_password: form.proxy_password || null }); setAvailableModels(result.models); setModelActivity({ phase: result.models.length ? t("已获取模型列表") : t("供应商未返回模型"), started, result: { ...result, endpoint: form.base_url, network_mode: form.network_mode } }); } catch (error) { setModelActivity({ phase: t("获取模型失败"), started, error: errorText(error) }); } finally { setBusy(false); } }
  async function uploadWiki(file: File | undefined) { if (!file) return; setBusy(true); setSourceMessage(t("正在上传 Wiki ZIP…")); try { const source = await api.uploadWikiZip(file, sourceName); setSources(await api.listSources()); setSourceMessage(t("知识源“{0}”已上传，请点击刷新知识库", source.name)); } catch (error) { setSourceMessage(t("上传失败：{0}", errorText(error))); } finally { setBusy(false); } }
  async function addSource(event: FormEvent) { event.preventDefault(); setBusy(true); const path = cleanSourcePath(sourcePath); setSourcePath(path); setSourceMessage(path !== sourcePath ? t("已移除粘贴文本中的非路径提示，识别到目录：{0}", path) : t("正在添加知识库…")); try { const source = await api.createSource(sourceName, path); const items = await api.listSources(); setSources(items); setSourcePath(""); setSourceMessage(t("知识源“{0}”已添加，请点击刷新知识库", source.name)); } catch (error) { setSourceMessage(t("添加失败：{0}", errorText(error))); } finally { setBusy(false); } }
  async function browseSource() { setBusy(true); try { const result = await api.selectFolder(); if (result.path) { setSourcePath(cleanSourcePath(result.path)); setSourceMessage(t("已选择本地知识库文件夹")); } } catch (error) { setSourceMessage(errorText(error)); } finally { setBusy(false); } }
  async function removeSource(source: Source) { if (!window.confirm(t("确定移除知识源“{0}”及其本地索引吗？源文件不会被删除。", source.name))) return; setBusy(true); try { await api.deleteSource(source.id); setSources(await api.listSources()); setSourceMessage(t("已移除知识源“{0}”，源文件未被修改", source.name)); } catch (error) { setSourceMessage(errorText(error)); } finally { setBusy(false); } }
  async function refreshSource(id: string) { setSourceMessage(""); try { const job = await api.startRefresh(id); setRefreshJobs((current) => ({ ...current, [id]: job })); } catch (error) { setSourceMessage(t("刷新启动失败：{0}", errorText(error))); } }
  async function saveProtect(value: boolean) { setProtect(value); try { await config.saveSecurity(value); setStatus(value ? t("内部数据保护已开启") : t("内部数据保护已关闭，请确认模型服务的数据边界")); } catch (error) { setStatus(errorText(error)); } }
  return <>{!adminToken && <PageHeader title={t("设置")} />}
    <div className="settings-backup-bar"><div><strong>{t("配置备份")}</strong><span>{t("导出文件包含明文密钥，请妥善保管。")}</span></div><div className="form-actions"><button type="button" className="secondary" onClick={exportSettings}>{t("一键导出")}</button><label className="secondary file-import-button">{t("一键导入")}<input type="file" accept=".json,application/json" onChange={(event) => { void importSettings(event.target.files?.[0]); event.target.value = ""; }} /></label></div></div>
    {settingsMessage && <p className="settings-backup-message" role="status">{settingsMessage}</p>}
    <nav className="settings-tabs" aria-label={t("设置功能")} role="tablist">{([ ["sources", t("知识源")], ["models", t("大模型与代理")], ["network", t("全局网络与代理")], ["mcp", t("MCP 与网页搜索")], ["formats", t("内容形态")], ["security", t("数据保护")] ] as const).filter(([id]) => !adminToken || id !== "sources").map(([id, label]) => <button key={id} role="tab" id={`settings-tab-${id}`} aria-controls="settings-panel" tabIndex={tab === id ? 0 : -1} aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)} onKeyDown={(event) => {
      const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      const tabs = Array.from(event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const index = tabs.indexOf(event.currentTarget);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].click(); tabs[next].focus();
    }}>{t(label)}</button>)}</nav>
    <div id="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`} className="settings-grid settings-tab-body">{tab === "sources" && !policy && <p role="status">{t("正在确认知识库管理权限…")}</p>}
    {tab === "sources" && policy?.admin_managed_knowledge && <section className="card settings-card">
      <h2>{t("管理员托管知识库")}</h2>
      <p>{t("当前知识库由管理员统一维护。需要上传、刷新或删除时，请联系管理员。")} <a href="#/admin">{t("打开管理后台")}</a></p>
      <div className="source-list">
        {sources.filter((source) => source.enabled && source.parse_status === "ready").map((source) => <article className="source-entry" key={source.id}>
          <strong>{wikiLabel(source)}</strong>{source.ai_summary && <p>{source.ai_summary}</p>}
        </article>)}
        {!sources.some((source) => source.enabled && source.parse_status === "ready") && <p>{t("暂无已就绪的知识库")}</p>}
      </div>
    </section>}
    {tab === "sources" && policy && !policy.admin_managed_knowledge && <section className="card settings-card"><div className="section-title"><div className="heading-with-info"><h2>{t("本地知识源")}</h2><InfoTip>{t("粘贴内容若含工具警告，会自动提取其中的本地目录。桌面版可选择本机文件夹；服务器版请上传包含 _agent_context 的 Wiki ZIP。ZIP 导入 Markdown 文件，其他附件不导入；原始 ZIP 不会被修改。") + " " + t("刷新时模型先阅读 _agent_context/overview.md 和 domain-map.md；研究时按需再读 relations.md，并从原始词条获取证据。")}</InfoTip></div><span>{t("只读，不修改源文件")}</span></div><form onSubmit={addSource}><label>{t("上传 Wiki ZIP（支持服务器版）")}<input type="file" accept=".zip" disabled={busy} onChange={(e) => { void uploadWiki(e.target.files?.[0]); e.target.value = ""; }} /></label><label>{t("知识源名称")}<input value={sourceName} onChange={(e) => setSourceName(e.target.value)} /></label>{!policy.server_mode && <><label>{t("本地知识库文件夹路径")}<div className="folder-picker"><input value={sourcePath} onChange={(e) => setSourcePath(e.target.value)} onBlur={() => setSourcePath(cleanSourcePath(sourcePath))} onPaste={(e) => { const pasted = e.clipboardData.getData("text"); if (pasted) { e.preventDefault(); setSourcePath(cleanSourcePath(pasted)); } }} placeholder={t("例如：D:\\LLM-Wiki\\wiki")} /><button type="button" className="secondary" disabled={busy} onClick={browseSource}>{t("浏览文件夹")}</button></div></label><button className="primary" disabled={busy || !sourcePath.trim()}>{t("添加知识源")}</button></>}</form>{sourceMessage && <div className="settings-feedback" role="status">{sourceMessage}</div>}<div className="source-list">{sources.map((source) => { const job = refreshJobs[source.id]; return <div className="source-entry" key={source.id}><div className="source-entry-top"><div><strong>{source.name}</strong><small>{source.root_path}</small></div><div className="source-actions">{!source.read_only && <><button className="secondary" disabled={busy || job?.status === "running"} onClick={() => refreshSource(source.id)}>{job?.status === "running" ? t("刷新中…") : t("刷新知识库")}</button><button className="text-button danger" disabled={busy || job?.status === "running"} onClick={() => removeSource(source)}>{t("移除")}</button></>}</div></div>{job && <div className={`settings-progress ${job.status}`} role="status"><div className="settings-progress-head"><strong>{uiMessage(job.phase)}</strong><span>{job.total ? t("{0} / {1} 个词条", job.processed, job.total) : t("正在准备")}</span></div><div className="settings-progress-track"><i style={{ width: `${job.total ? Math.round(job.processed / job.total * 100) : 0}%` }} /></div><p>{uiMessage(job.detail)}</p>{job.current_path && <p>{t("当前词条：")}<code>{job.current_path}</code></p>}<p>{t("已用")} {formatSeconds(job.elapsed_seconds)} · {job.estimated_total_seconds == null ? t("预计总时长计算中") : t("预计总时长 {0}", formatSeconds(job.estimated_total_seconds))}  {t("· 已更新")} {job.indexed}  {t("· 未变更")} {job.unchanged}  {t("· 警告")} {job.warnings_count}</p>{job.agent_context && <p>{t("模型阅读：")}{job.agent_context.status === "read" ? t("成功{0}，{1}", job.agent_context.model ? `（${job.agent_context.model}）` : "", job.agent_context.summary ?? t("已理解领域图")) : job.agent_context.message ?? t("未读取")}</p>}{job.error && <p className="settings-error">{t("错误：")}{uiMessage(job.error)}</p>}{job.report?.warnings?.length ? <details><summary>{t("查看")} {job.report.warnings.length}  {t("条索引警告")}</summary>{job.report.warnings.map((warning, index) => <p key={index}>{warning.path}：{warning.error}</p>)}</details> : null}</div>}</div>; })}</div></section>}
      {tab === "network" && <GlobalNetworkSettings client={config} key={settingsImportRevision} />}
    {tab === "models" && <section className="card settings-card">
        <p className="model-default-notice">{t("默认模型")} · {providers.find((item) => item.id === activeProviderId)?.name ?? t("未配置")} · {providers.find((item) => item.id === activeProviderId)?.model_name ?? t("无模型")}<InfoTip>{t("测试其他配置成功不会自动切换默认模型。")}</InfoTip></p>
        <div className="section-title"><h2>{t("自定义大模型")}</h2><button className="text-button" onClick={() => applyProviderPreset("custom")}>{t("新建配置")}</button></div>
        <div className="provider-presets"><button type="button" onClick={() => applyProviderPreset("deepseek")}><strong>DeepSeek</strong></button><button type="button" onClick={() => applyProviderPreset("aihubmix")}><strong>AIHubMix</strong></button><button type="button" onClick={() => applyProviderPreset("custom")}><strong>{t("其他供应商")}</strong></button></div>
        {providers.length > 0 && <div className="provider-selection"><label>{t("已保存的供应商与模型")}<select value={selectedProvider} onChange={(e) => { setSelectedProvider(e.target.value); setQuotaResult(""); const provider = providers.find((item) => item.id === e.target.value); if (provider) { setFormFromProvider(provider); setModelActivity(null); } else { applyProviderPreset("custom"); } }}><option value="">{t("新建配置")}</option>{providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.id === activeProviderId ? t("当前调用 · ") : ""}{provider.name} · {provider.model_name} · {provider.is_external ? t("外部") : t("内部")}{providerHealth[provider.id] ? " · " + modelHealthLabel(providerHealth[provider.id].health_status) : ""}</option>)}</select></label><button type="button" className="secondary danger" disabled={busy || !selectedProvider} onClick={deleteSelectedProvider}>{t("删除配置")}</button></div>}
        <form onSubmit={saveProvider} className="provider-form" noValidate>
          <label>{t("配置名称")}<input required maxLength={100} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          {adminToken && <>
            <div className="studio-pair">
              <label>{t("前台展示名")}<input maxLength={100} value={form.display_name} onChange={(event) => setForm({ ...form, display_name: event.target.value })} /></label>
              <label>{t("热切换优先级")}<input type="number" step={1} value={form.priority} onChange={(event) => setForm({ ...form, priority: normalizeNumber(event.target.value) })} /></label>
            </div>
            <label>{t("适用场景说明")}<input maxLength={280} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></label>
            <label className="check"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />{t("启用模型")}</label>
            <label className="check"><input type="checkbox" checked={form.user_selectable} onChange={(event) => setForm({ ...form, user_selectable: event.target.checked })} />{t("允许前台用户选择")}</label>
            <label className="check"><input type="checkbox" checked={form.failover_enabled} onChange={(event) => setForm({ ...form, failover_enabled: event.target.checked })} />{t("参与自动热切换")}</label>
            {selectedProvider && providerHealth[selectedProvider] && <div className="form-actions">
              <span>{modelHealthLabel(providerHealth[selectedProvider].health_status)} · {t("连续失败 {0} 次", providerHealth[selectedProvider].consecutive_failures)} {providerHealth[selectedProvider].last_error_summary}</span>
              <button type="button" className="secondary" onClick={() => void resetHealth(selectedProvider)}>{t("重置模型冷却")}</button>
            </div>}
          </>}
          <label>{t("接口协议")}<select value={form.protocol} onChange={(e) => setForm({ ...form, protocol: e.target.value })}><option value="openai_compatible">{t("OpenAI 兼容接口")}</option><option value="custom">{t("自定义兼容接口")}</option></select></label>
          <label>{t("接口基础地址")}<input value={form.base_url} onChange={(e) => { setAvailableModels([]); setForm({ ...form, base_url: e.target.value }); }} placeholder={t("例如 https://api.deepseek.com 或 https://aihubmix.com/v1")} /></label>
          <label>{t("接口密钥")}<input type="password" value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} placeholder={selectedProvider ? t("留空则使用已保存密钥") : t("输入供应商 API Key")} /></label>
          <div className="network-settings"><div className="heading-with-info"><label htmlFor="model-network">{t("网络连接方式")}</label><InfoTip>{t("自动模式会优先使用有效的 Windows 系统代理，失败后再尝试直连；企业代理支持地址及账号密码，并使用 Windows 系统证书库验证 HTTPS。")}</InfoTip></div><select id="model-network" value={form.network_mode} onChange={(e) => setForm({ ...form, network_mode: e.target.value })}><option value="inherit">{t("继承全局网络设置")}</option><option value="auto">{t("单独自动检测")}</option><option value="direct">{t("直接连接")}</option><option value="system_proxy">{t("Windows 系统代理")}</option><option value="custom_proxy">{t("企业代理手动设置")}</option></select>{form.network_mode === "custom_proxy" && <div className="proxy-fields"><label>{t("企业代理地址")}<input value={form.proxy_url} onChange={(e) => setForm({ ...form, proxy_url: e.target.value })} placeholder={t("例如 http://proxy.company.com:8080")} /></label><label>{t("代理用户名（可选）")}<input value={form.proxy_username} onChange={(e) => setForm({ ...form, proxy_username: e.target.value })} placeholder={t("域账号或代理账号")} /></label><label>{t("代理密码（可选）")}<input type="password" value={form.proxy_password} onChange={(e) => setForm({ ...form, proxy_password: e.target.value })} placeholder={selectedProvider ? t("留空则使用已保存密码") : t("输入代理密码")} /></label></div>}</div>
          <div className="model-discovery"><label>{t("当前调用模型")}<input list="provider-model-options" value={form.model_name} onChange={(e) => setForm({ ...form, model_name: e.target.value })} placeholder={t("手动输入模型 ID，或从下方选择")} /><datalist id="provider-model-options">{availableModels.map((model) => <option key={model} value={model} />)}</datalist></label><button type="button" className="secondary" disabled={busy || !form.base_url || (!form.api_key && !selectedProvider)} onClick={discoverModels}>{busy ? t("获取中…") : t("刷新模型")}</button></div>
          <div className="form-actions"><button type="button" className="secondary" disabled={!form.model_name.trim()} onClick={() => setModelOptions((items) => [...new Set([...items, form.model_name.trim()])])}>{t("将当前模型加入可调用列表")}</button></div>
          {!!modelOptions.length && <div className="model-chips" aria-label={t("可调用模型")}>{modelOptions.map((model) => <span className="model-option" key={model}><button type="button" data-usage-action="select_model" className={form.model_name === model ? "active" : ""} onClick={() => setForm({ ...form, model_name: model })}>{model}</button><button type="button" data-usage-action="remove_available_model" className="text-button danger" aria-label={t("移除 {0}", model)} onClick={() => setModelOptions((items) => items.filter((item) => item !== model))}>{t("移除")}</button></span>)}</div>}
          {!!availableModels.length && <details className="source-panel"><summary>{t("供应商返回")} {availableModels.length}  {t("个模型，点击加入可调用列表")}</summary><label>{t("筛选模型")}<input value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} placeholder={t("输入模型名称筛选")} /></label><div className="model-chips">{availableModels.filter((model) => model.toLowerCase().includes(modelFilter.toLowerCase())).slice(0, 100).map((model) => <button type="button" data-usage-action="add_available_model" key={model} className={modelOptions.includes(model) ? "active" : ""} onClick={() => { setModelOptions((items) => [...new Set([...items, model])]); setForm((current) => ({ ...current, model_name: model })); }}>{modelOptions.includes(model) ? t("已加入 · ") : "+ "}{model}</button>)}</div></details>}
          <div className="provider-field provider-data-boundary">
            <label htmlFor="provider-data-boundary">{t("模型数据边界")}</label>
            <select id="provider-data-boundary" aria-describedby="provider-data-help" value={form.is_external ? "external" : "internal"}
              onChange={(event) => setForm({ ...form, is_external: event.target.value === "external" })}>
              <option value="external">{t("外部供应商")}</option>
              <option value="internal">{t("内部模型")}</option>
            </select>
            <p id="provider-data-help" className="provider-field-help">
              {form.is_external
                ? t("内部数据保护开启时，外部供应商无法接收内部资料。")
                : t("仅当模型受企业控制且获准处理内部资料时选择此项。")}
            </p>
          </div>
          <ProviderRuntimeSettings key={selectedProvider || "new"} settings={form} onChange={(changes) => setForm((current) => ({ ...current, ...changes }))}
            onTest={testProvider} onQueryQuota={queryQuota} canTest={!busy && !!selectedProvider}
            canQueryQuota={canQueryQuota}
            quotaResult={quotaResult} />
          <div className="form-actions provider-save-actions">
            <button className="secondary" disabled={busy || !form.name.trim() || !form.base_url || !form.model_name}>{t("保存配置")}</button>
            <button type="button" className="primary" disabled={busy || !form.name.trim() || !form.base_url || !form.model_name || !form.enabled}
              onClick={() => void saveProvider(undefined, true)}>{t("保存并设为默认")}</button>
            <button type="button" className="secondary" disabled={busy || !selectedProvider || selectedProvider === activeProviderId}
              onClick={activateModel}>{t("设为默认调用模型")}</button>
          </div>
        </form>
        {modelActivity && <div className={`settings-progress ${modelActivity.error || modelActivity.result?.status === "failed" ? "failed" : modelActivity.finished ? "completed" : "running"}`} role="status">
          <div className="settings-progress-head"><strong>{uiMessage(modelActivity.phase)}</strong><span>{t("已用")} {formatSeconds(Math.floor(((modelActivity.finished ?? Date.now()) - modelActivity.started) / 1000))}</span></div>
          {(providerTestJobId || typeof modelActivity.result?.capability_test === "boolean") && <><p>{t("测试文本：请只回复 OK · 模型：")}{String(modelActivity.result?.tested_model ?? (form.test_model || form.model_name))}  {t("· 网络：")}{String(modelActivity.result?.route ?? form.network_mode)}</p><p>{t("请求地址：")}{String(modelActivity.result?.endpoint ?? form.base_url)}</p></>}
          {typeof modelActivity.result?.capability_test === "boolean" ? <><p><strong>{modelActivity.result.capability_test ? t("通过：模型返回了文本") : t("失败：模型未返回可用文本")}</strong>。{uiMessage(String(modelActivity.result.message ?? ""))} · HTTP {String(modelActivity.result.http_status ?? t("未返回"))}  {t("· 耗时")} {String(modelActivity.result.latency_ms ?? t("待测"))} ms</p><p>{t("结束原因：")}{String(modelActivity.result.finish_reason ?? t("未提供"))}  {t("· 输出上限：")}{String(modelActivity.result.test_max_tokens ?? t("未提供"))} token</p>{Boolean(modelActivity.result.response_excerpt) && <p>{t("返回文本：")}{String(modelActivity.result.response_excerpt)}</p>}{Boolean(modelActivity.result.usage) && <p>{t("本次用量：")}{JSON.stringify(modelActivity.result.usage)}</p>}</> : modelActivity.result && <p>{uiMessage(String(modelActivity.result.message ?? ""))}</p>}
          {modelActivity.error && <p className="settings-error">{uiMessage(modelActivity.error)}</p>}
        </div>}
      </section>}
      {tab === "mcp" && <><section className="card settings-card"><div className="section-title"><div className="heading-with-info"><h2>{t("搜索 MCP")}</h2><InfoTip>{t("通过 Streamable HTTP 连接 Tavily 或其他搜索 MCP；洞察、质疑、创意模式和笔记节点可综合网络与 Wiki 资料。")}</InfoTip></div></div>
        <label>{t("服务名称")}<input value={mcp.name} onChange={(e) => setMcp({ ...mcp, name: e.target.value })} /></label>
        <label>{t("MCP 服务地址")}<input value={mcp.url} onChange={(e) => setMcp({ ...mcp, url: e.target.value })} placeholder="https://mcp.tavily.com/mcp/" /></label>
        <label>{t("搜索工具名称")}<input value={mcp.tool_name} onChange={(e) => setMcp({ ...mcp, tool_name: e.target.value })} placeholder="tavily_search" /></label>
        <label>API Key / Bearer Token<input type="password" value={mcp.api_key || ""} onChange={(e) => setMcp({ ...mcp, api_key: e.target.value })} placeholder={mcp.has_api_key ? t("已保存密钥；留空沿用") : t("输入密钥")} /></label>
        <label>{t("网络连接方式")}<select value={mcp.network_mode} onChange={(e) => setMcp({ ...mcp, network_mode: e.target.value as McpSearchConfig["network_mode"] })}><option value="inherit">{t("继承全局网络设置")}</option><option value="auto">{t("单独自动检测")}</option><option value="direct">{t("直接连接")}</option><option value="system_proxy">{t("Windows 系统代理")}</option><option value="custom_proxy">{t("企业代理手动设置")}</option></select></label>
        {mcp.network_mode === "custom_proxy" && <div className="proxy-fields"><label>{t("企业代理地址")}<input value={mcp.proxy_url} onChange={(e) => setMcp({ ...mcp, proxy_url: e.target.value })} placeholder="http://proxy.company.com:8080" /></label><label>{t("代理用户名")}<input value={mcp.proxy_username} onChange={(e) => setMcp({ ...mcp, proxy_username: e.target.value })} /></label><label>{t("代理密码")}<input type="password" value={mcp.proxy_password || ""} onChange={(e) => setMcp({ ...mcp, proxy_password: e.target.value })} placeholder={mcp.has_proxy_password ? t("已保存代理密码；留空沿用") : t("可选")} /></label></div>}
        <label className="check"><input type="checkbox" checked={mcp.enabled} onChange={(e) => setMcp({ ...mcp, enabled: e.target.checked })} />{t("启用搜索 MCP")}</label>

        <div className="form-actions"><button className="primary" disabled={mcpBusy || !mcp.url.trim() || !mcp.tool_name.trim()} onClick={saveMcp}>{t("保存 MCP")}</button><button className="secondary" disabled={mcpBusy || !mcp.enabled} onClick={testMcp}>{t("测试连接")}</button></div>
        {mcpActivity && <div className={`settings-progress ${mcpActivity.error ? "failed" : ""}`} role="status"><div className="settings-progress-head"><strong>{uiMessage(mcpActivity.phase)}</strong><span>{t("已用")} {formatSeconds(Math.floor((Date.now() - mcpActivity.started) / 1000))}</span></div><p>{t("服务：")}{mcp.name}  {t("· 地址：")}{String(mcpActivity.result?.endpoint ?? mcp.url)}  {t("· 网络：")}{String(mcpActivity.result?.network_mode ?? mcp.network_mode)}</p>{mcpActivity.result && <p>{uiMessage(String(mcpActivity.result.message ?? ""))}  {t("· 耗时")} {String(mcpActivity.result.latency_ms ?? t("待测"))}  {t("ms · 搜索工具")} {String(mcpActivity.result.search_tool ?? mcp.tool_name)}  {t("· 可用性")} {mcpActivity.result.search_tool_available === true ? t("通过") : t("待确认/未找到")}</p>}{Array.isArray(mcpActivity.result?.tools) && <p>{t("发现工具：")}{(mcpActivity.result.tools as string[]).join("、") || t("无")}</p>}{mcpActivity.error && <p className="settings-error">{uiMessage(mcpActivity.error)}{t("。请检查 MCP 地址、密钥、代理与工具名称。")}</p>}</div>}
      </section><DeepSeekWebSettings client={config} key={settingsImportRevision} revision={mcpRevision} /></>}
      {tab === "formats" && <section className="card settings-card format-settings"><div className="section-title"><div className="heading-with-info"><h2>{t("内容输出形态与 Prompt")}</h2><InfoTip>{t("这些要求会自动用于白板 AI 共创和内容工坊；节点中仍可填写本次特有的正向与负向 Prompt。")}</InfoTip></div><button className="secondary" disabled={busy || formats.length >= 20} onClick={() => setFormats([...formats, { id: `custom_${Date.now().toString(36)}`, name: t("新内容形态"), positive_prompt: "", negative_prompt: "" }])}>{t("添加形态")}</button></div>
        {formats.map((item) => <div className="format-setting-item" key={item.id}><div><label>{t("形态标识")}<input value={item.id} disabled title={t("保存后的形态标识不可更改")} /></label><label>{t("显示名称")}<input value={item.name} maxLength={60} onChange={(event) => changeFormat(item.id, { name: event.target.value })} /></label><button className="text-button danger" disabled={busy || formats.length === 1} onClick={() => setFormats(formats.filter((format) => format.id !== item.id))}>{t("移除")}</button></div><div className="format-prompts"><label>{t("默认正向 Prompt")}<textarea value={item.positive_prompt} maxLength={3000} onChange={(event) => changeFormat(item.id, { positive_prompt: event.target.value })} /></label><label>{t("默认负向 Prompt")}<textarea value={item.negative_prompt} maxLength={3000} onChange={(event) => changeFormat(item.id, { negative_prompt: event.target.value })} /></label></div></div>)}
        <div className="form-actions"><button className="primary" disabled={busy || !formats.length || formats.some((item) => !item.name.trim())} onClick={saveFormats}>{t("保存内容形态")}</button></div>
      </section>}
      {tab === "security" && <section className="card settings-card security-card"><div><h2>{t("内部数据保护")}</h2><p>{t("开启后，禁止向外部模型发送内部资料；标记为内部的模型仍可调用。")}</p></div><label className="big-switch"><input type="checkbox" checked={protect} onChange={(e) => saveProtect(e.target.checked)} /><span>{protect ? t("已开启") : t("已关闭")}</span></label></section>}
    </div></>;
}
