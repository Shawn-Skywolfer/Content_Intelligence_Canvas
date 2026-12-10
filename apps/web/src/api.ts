import { t, getLocale, uiMessage } from "./i18n";

const DEV_API_BASE = import.meta.env.DEV ? "http://localhost:8000" : "";

export function resolveApiBase(
  pathname = typeof window === "undefined" ? "" : window.location.pathname,
  configuredBase: string | undefined = import.meta.env.VITE_API_BASE,
  dev = import.meta.env.DEV,
) {
  if (configuredBase) return configuredBase.replace(/\/+$/, "");
  if (dev && DEV_API_BASE) return DEV_API_BASE;
  const match = /^(.*?)\/static\/([A-Za-z]+)\//.exec(pathname);
  if (!match) return "";
  const parent = match[1] === "/static" ? "" : match[1];
  return `${parent}/${match[2]}`;
}

const API_BASE = resolveApiBase();

// 统一拼接部署前缀，下载链接也必须经过同一入口。
export const apiUrl = (path: string) => `${API_BASE}/${path.replace(/^\//, "")}`;

export type Source = {
  read_only?: boolean;
  id: string; name: string; connector_type: string; root_path: string; enabled: boolean;
  parse_status?: "pending" | "parsing" | "ready" | "failed";
  parse_error?: string; article_count?: number; ai_summary?: string; ai_domains?: string[];
  parsed_model?: string; last_parsed_at?: string;
};
export type KnowledgePolicy = { admin_managed_knowledge: boolean; server_mode: boolean };
export type SystemPolicy = KnowledgePolicy & { admin_managed_settings: boolean; auto_failover: boolean };
export type ModelHealth = {
  health_status: "healthy" | "degraded" | "cooldown"; consecutive_failures: number;
  cooldown_remaining_seconds: number; last_error_summary: string | null;
};
export type AvailableModel = ModelHealth & {
  id: string; display_name: string; model_name: string; is_default: boolean; is_external: boolean;
  context_window: number; reasoning_mode: string; description: string; priority: number;
};
export type StudioCitation = { index: number; source_id: string; chunk_id: string; path: string; title: string; quote: string; lines: number[] };
export type StudioDraft = { title: string; content: string; citations: StudioCitation[]; length_notice?: string };
export type StudioReview = {
  verdict: "passed" | "needs_revision" | "high_risk"; summary: string;
  findings: { severity: "high" | "medium" | "low"; category: string; original_excerpt: string; issue: string;
    wiki_basis: (Omit<StudioCitation, "index" | "quote"> & { excerpt: string })[]; suggestion: string }[];
};
export type StudioJob = {
  job_id: string; kind: "compose" | "review" | "revise";
  status: "running" | "completed" | "failed" | "paused" | "cancelled";
  phase: string; detail: string; progress: number; wait_seconds?: number;
  error?: string; failover_notice?: string; provider?: { id: string; name: string };
  result?: StudioDraft | StudioReview;
};
export type AdminSource = Source & { refresh_job: RefreshJob | null };
export type WikiBinding = { default_source_id?: string | null; source_ids?: string[] };
export type RefreshJob = {
  job_id: string; source_id: string; status: "running" | "completed" | "failed";
  phase: string; detail: string; current_path: string; processed: number; total: number;
  indexed: number; unchanged: number; warnings_count: number; elapsed_seconds: number;
  estimated_total_seconds: number | null; error: string | null;
  agent_context: { status: string; message?: string; summary?: string; model?: string } | null;
  report: { discovered: number; indexed: number; deleted: number; warnings: Array<{ path: string; error: string }> } | null;
};
export type Hit = {
  chunk_id: string; document_id: string; title: string; heading_path: string[]; excerpt: string;
  score: number; retrieval_reasons: string[]; source_path: string; start_line: number; end_line: number;
  declared_updated_at: string | null; original_references: string[]; debug: Record<string, unknown>;
};
export type ChunkDetail = {
  chunk_id: string; document_id: string; title: string; document_type: string; heading_path: string[];
  full_text: string; source_path: string; start_line: number; end_line: number; original_references: string[];
  context: Array<{ chunk_id: string; heading_path: string[]; text: string; start_line: number; end_line: number; is_current: boolean }>;
};
export type Project = WikiBinding & {
  id: string; name: string; idea: string; brief: string; status: string; created_at: string; updated_at: string;
};
export type Evidence = {
  chunk_id?: string; source_id?: string; title?: string; path?: string; heading?: string[]; excerpt?: string;
  start_line?: number; end_line?: number; references?: string[];
};
export type WikiOriginal = { source_id: string; path: string; title: string; text: string; content_chars: number; read_mode: "full_document" };
export type CanvasNode = {
  id: string; type: string; title: string; body: string; status: string; locked: boolean;
  summary?: string | null; summary_model?: string | null;
  x: number; y: number; width: number; height: number;
  metadata: Record<string, unknown> & { evidence?: Evidence[] }; created_by: string;
  parent_id?: string | null; project_id?: string; canvas_id?: string; created_at?: string; updated_at?: string;
};
export type CanvasEdge = {
  id: string; source_node_id: string; target_node_id: string; relation: string; metadata: Record<string, unknown>;
};
export type CanvasData = {
  id: string; project_id: string; viewport: Record<string, number>; updated_at: string;
  nodes: CanvasNode[]; edges: CanvasEdge[];
};
export type ContentAsset = {
  id: string; project_id: string; node_id?: string | null; format: string; title: string; body: string; evidence: Evidence[];
  status: string; version: number; created_at: string; updated_at: string;
};
export type ContentFormat = { id: string; name: string; positive_prompt: string; negative_prompt: string };
export type Provider = {
  id: string; name: string; protocol: string; base_url: string; model_name: string; enabled: boolean;
  is_external: boolean; temperature: number; max_tokens: number; context_window?: number; timeout_seconds: number;
  extra: Record<string, unknown>; has_api_key: boolean; has_proxy_password: boolean; created_at: string; updated_at: string;
};
export type ProviderTestJob = { job_id: string; provider_id: string; status: "running" | "completed"; phase: string; started_at: number; elapsed_seconds: number; result: Record<string, unknown> | null };
export type SearchOptions = {
  top_k: number; lexical_weight: number; semantic_weight: number; wikilink_enabled: boolean;
  wikilink_weight: number; max_per_document: number;
};

export type SearchResult = { query: string; hits: Hit[]; answer: string; provider_name: string; model_name: string };
export type KnowledgeSearchJob = {
  job_id: string;
  source_id: string;
  query: string;
  status: "running" | "completed" | "failed";
  progress: number;
  phase: string;
  detail: string;
  wait_seconds: number;
  failover_notice: string | null;
  error: string | null;
  result: SearchResult | null;
};
export type WaitState = {
  awaiting_wait?: boolean; wait_deadline_at?: number | null; wait_seconds?: number; partial_output?: string;
};
export type ResearchJob = WaitState & {
  job_id: string; project_id: string; status: "running" | "completed" | "failed" | "paused" | "cancelled";
  progress: number; phase: string; detail: string; error?: string;
  failover_notice?: string; provider?: { id?: string; name?: string; model_name?: string };
  result?: { nodes: CanvasNode[]; run_id: string; used_llm: boolean; message: string };
};
export type ResearchRun = {
  id: string; project_id: string; action: string; prompt: string;
  input_node_ids: string[]; output_node_ids: string[];
  status: "running" | "completed" | "failed";
  provider_name: string | null; model_name: string | null; error: string | null;
  created_at: string; completed_at: string | null;
};
export type ContentJob = {
  job_id: string; project_id: string; status: "running" | "completed" | "failed";
  progress: number; phase: string; detail: string; error?: string;
  result?: { asset: ContentAsset | null; node: CanvasNode; run_id: string; used_llm: boolean; message: string };
};
export type MagicJob = WaitState & {
  job_id: string; project_id: string; node_ids: string[]; status: "running" | "completed" | "failed" | "cancelled" | "paused";
  progress: number; phase: string; detail: string; error?: string | null; created_at: string;
  updated_at?: string; attempt?: number; request?: Record<string, unknown>;
  provider?: { id?: string; name?: string; model_name?: string; base_url?: string; network_mode?: string; context_window?: number; reasoning_mode?: string };
  events?: Array<{ at: string; attempt: number; phase: string; detail: string; level?: string; metrics?: Record<string, unknown> }>;
  result?: { node?: CanvasNode; run_id?: string; used_llm?: boolean; message?: string; failure?: WebFailure } | null;
};
export type NetworkMode = "inherit" | "auto" | "direct" | "system_proxy" | "custom_proxy";
export type GlobalNetworkConfig = { network_mode: Exclude<NetworkMode, "inherit">; proxy_url: string; proxy_username: string; proxy_password?: string; has_proxy_password?: boolean; clear_proxy_password?: boolean };
export type WebFailure = { operation: string; http_status: number | null; reason: string; suggestion: string; endpoint: string; retryable: boolean };
export type DeepSeekWebConfig = {
  base_url: string; enabled: boolean; search_enabled?: boolean; fetch_enabled?: boolean; search_syntax?: string; localization?: string; count: number; need_content: boolean; fetch_top_k: number;
  max_content_chars: number; timeout_seconds: number; network_mode: NetworkMode;
  proxy_url: string; proxy_username: string; api_key?: string; proxy_password?: string; has_api_key?: boolean; has_proxy_password?: boolean;
};
export type WebTestJob = { failure?: WebFailure; job_id: string; status: "running" | "completed" | "failed"; phase: string; elapsed_seconds: number; events: { at: number; detail: string }[]; result: { context?: { page_count: number; content_chars: number; items: { title: string; url: string; content_chars: number; content_source: string; preview: string }[]; failed_pages: { url: string; error: string }[] }; search?: { http_status: number; latency_ms: number; route: string; query: string; result_count: number; items: { title: string; url: string; excerpt: string }[] }; fetch?: { http_status: number; latency_ms: number; route: string; content_chars: number; title: string; url: string; preview: string } }; error?: string | null };
export type McpSearchConfig = { name: string; url: string; tool_name: string; enabled: boolean; has_api_key: boolean; api_key?: string; network_mode: NetworkMode; proxy_url: string; proxy_username: string; proxy_password?: string; has_proxy_password: boolean };

export type UsageSummary = {
  total_uses: number; base_count: number; counted_uses: number; generated_at: string;
};
type AnalyticsPeriod = {
  uses: number; unique_visitors: number; tab_sessions: number; button_clicks: number; day_rollovers: number;
};
type AnalyticsDistribution = Record<string, number>;
export type AnalyticsStats = {
  totals: UsageSummary & {
    today_uses: number; dau: number; wau: number; mau: number;
    unique_visitors: number; total_tab_sessions: number; dau_mau_ratio: number;
  };
  periods: Record<"today" | "last_7_days" | "last_30_days", AnalyticsPeriod>;
  daily: Array<{ date: string; uses: number; dau: number; tab_sessions: number; button_clicks: number; day_rollovers: number }>;
  monthly: Array<{ month: string; uses: number; mau: number; tab_sessions: number }>;
  distribution: Record<"locale" | "visitor_locale" | "browser_locale" | "trigger_action" | "view_name" | "client_type" | "trigger_kind", AnalyticsDistribution>;
};
export type UsageTrigger = "button_click" | "day_rollover_visible";
export type AnalyticsRecordFilters = { page?: number; page_size?: number; locale?: string; trigger_kind?: string; view_name?: string };
export type AnalyticsRecordPage = {
  page: number; page_size: number; total: number;
  items: Array<{
    event_id: string; visitor_id: string; tab_session_id: string; bucket_date: string;
    trigger_kind: UsageTrigger; trigger_action: string | null; view_name: string | null;
    locale: string | null; client_type: string | null; created_at: string;
  }>;
};
export type AnalyticsSettings = {
  base_count: number; using_default_password: boolean; managed_by_env: boolean;
  recent_audit: Array<{ id: number; key: string; old_value: string | null; new_value: string | null; reason: string; actor: string; created_at: string }>;
};
export type AnalyticsStorage = {
  data_dir: string; database_path: string; wal_mode: string; file_size_bytes: number; db_created_at: string | null;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export const employeeTokenKey = "cic.employee_token";
export const employeeIdKey = "cic.employee_id";

async function requestResponse(path: string, init?: RequestInit): Promise<Response> {
  const employeeToken = globalThis.localStorage?.getItem(employeeTokenKey);
  const response = await fetch(apiUrl(path), {
    ...init,
    headers: { "Accept-Language": getLocale(), "Content-Type": "application/json", ...(employeeToken && { "X-Employee-Token": employeeToken }), ...init?.headers },
  });
  if (!response.ok) {
    const raw = await response.text();
    let message = raw || t("请求失败（{0}）", response.status);
    try { const data = JSON.parse(raw); message = formatApiError(data.error ?? data.detail ?? data.message ?? data); } catch { /* 保留原始错误 */ }
    throw new ApiError(message, response.status);
  }
  return response;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await requestResponse(path, init);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function formatApiError(value: unknown): string {
  const labels: Record<string, string> = { name: t("配置名称"), base_url: t("接口地址"), api_key: "API Key", model_name: t("模型 ID"), protocol: t("接口协议"), temperature: t("温度"), max_tokens: t("最大输出 token"), context_window: t("模型上下文窗口（token）"), timeout_seconds: t("请求超时") };
  if (typeof value === "string") return uiMessage(value);
  if (Array.isArray(value)) return value.map((item) => {
    if (item && typeof item === "object" && "msg" in item) {
      const error = item as { loc?: (string | number)[]; msg: string; type?: string; ctx?: Record<string, unknown> };
      const field = error.loc?.filter((part) => part !== "body").map((part) => labels[String(part)] ?? String(part)).join(" / ");
      const messages: Record<string, string> = { greater_than_equal: t("不得小于 {0}", error.ctx?.ge), less_than_equal: t("不得大于 {0}", error.ctx?.le), int_parsing: t("请输入整数"), float_parsing: t("请输入数字"), missing: t("此项不能为空"), string_too_short: t("至少输入 {0} 个字符", error.ctx?.min_length), string_too_long: t("最多输入 {0} 个字符", error.ctx?.max_length), literal_error: t("选项无效，请重新选择") };
      return `${field ? `${field}：` : ""}${messages[error.type ?? ""] ?? error.msg}`;
    }
    return formatApiError(item);
  }).join("；");
  if (value && typeof value === "object" && "reason" in value) {
    const failure = value as WebFailure;
    return `${failure.http_status != null ? `HTTP ${failure.http_status}` : t("未收到 HTTP 响应")} · ${failure.reason}${failure.suggestion ? t("。建议：{0}", failure.suggestion) : ""}`;
  }
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value ?? t("请求失败"));
}

export function downloadUrl(path: string): string {
  const url = apiUrl(path);
  const token = globalThis.localStorage?.getItem(employeeTokenKey);
  return token ? `${url}${url.includes("?") ? "&" : "?"}employee_token=${encodeURIComponent(token)}` : url;
}

const ADMIN_API = "/api/analytics/admin";
const adminHeaders = (token: string) => ({ "X-Admin-Token": token });

function adminRequest<T>(path: string, token: string, method = "GET", payload?: unknown) {
  return request<T>(`${ADMIN_API}${path}`, {
    method, headers: adminHeaders(token), body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function adminDownload(path: string, token: string) {
  const response = await requestResponse(`${ADMIN_API}${path}`, { headers: adminHeaders(token) });
  return response.blob();
}


export function settingsApi(token?: string) {
  function send<T>(path: string, init?: RequestInit) {
    return request<T>(token ? `/api/admin${path}` : `/api${path}`, {
      ...init, ...(token ? { headers: adminHeaders(token) } : {}),
    });
  }
  return {
    getGlobalNetwork: () => send<GlobalNetworkConfig>("/settings/network"),
    saveGlobalNetwork: (config: GlobalNetworkConfig) => send<GlobalNetworkConfig>("/settings/network", { method: "PUT", body: JSON.stringify(config) }),
    testGlobalNetwork: () => send<{ http_status: number | null; reachable: boolean; route?: string; latency_ms: number; message: string }>("/settings/network/test", { method: "POST" }),
    listContentFormats: () => send<ContentFormat[]>("/content-formats"),
    saveContentFormats: (formats: ContentFormat[]) => send<ContentFormat[]>("/content-formats", {
      method: "PUT", body: JSON.stringify({ formats }),
    }),
    listProviders: () => send<Provider[]>("/providers"),
    activeProvider: () => send<{ provider_id: string | null; model_name: string | null; name?: string; network_mode?: string }>("/providers/active"),
    activateProvider: (id: string) => send<{ provider_id: string; model_name: string }>(`/providers/${id}/activate`, { method: "POST" }),
    saveProvider: (provider: Record<string, unknown>) => send<Provider>("/providers", {
      method: "POST", body: JSON.stringify(provider),
    }),
    testProvider: (providerId: string) => send<Record<string, unknown>>(`/providers/${providerId}/test`, { method: "POST" }),
    startProviderTest: (providerId: string) => send<ProviderTestJob>(`/providers/${providerId}/test/start`, { method: "POST" }),
    providerTestJob: (jobId: string) => send<ProviderTestJob>(`/providers/test/jobs/${jobId}`),
    deleteProvider: (providerId: string) => send<void>(`/providers/${providerId}`, { method: "DELETE" }),
    queryProviderQuota: (providerId: string) => send<{ value: string | number; unit: string; route: string }>(`/providers/${providerId}/quota`),
    exportSettings: () => send<Record<string, unknown>>("/settings/export"),
    importSettings: (backup: Record<string, unknown>) => send<{ message: string; missing_paths: string[] }>("/settings/import", { method: "POST", body: JSON.stringify(backup) }),
    discoverModels: (values: { provider_id?: string; base_url: string; api_key?: string | null; timeout_seconds: number; network_mode: string; proxy_url?: string | null; proxy_username?: string | null; proxy_password?: string | null }) =>
      send<{ models: string[]; count: number; latency_ms: number; message: string }>("/providers/discover-models", {
        method: "POST", body: JSON.stringify(values),
      }),
    getSecurity: () => send<{ protect_internal_data: boolean }>("/settings/security"),
    getWebSearch: () => send<{ provider: "mcp" | "deepseek" | null; message: string; deepseek_ready: boolean; mcp_ready: boolean }>("/settings/web-search"),
    getDeepSeekWeb: () => send<DeepSeekWebConfig>("/settings/deepseek-web"),
    saveDeepSeekWeb: (config: DeepSeekWebConfig) => send<DeepSeekWebConfig>("/settings/deepseek-web", { method: "PUT", body: JSON.stringify(config) }),
    startDeepSeekWebTest: (operation: "search" | "fetch" | "both" | "context", query: string, url: string) => send<WebTestJob>("/settings/deepseek-web/test/start", { method: "POST", body: JSON.stringify({ operation, query, url }) }),
    deepSeekWebTestJob: (jobId: string) => send<WebTestJob>(`/settings/deepseek-web/test/jobs/${jobId}`),
    getMcpSearch: () => send<McpSearchConfig>("/settings/mcp-search"),
    saveMcpSearch: (config: McpSearchConfig) => send<McpSearchConfig>("/settings/mcp-search", { method: "PUT", body: JSON.stringify(config) }),
    testMcpSearch: () => send<{ tools: string[]; message: string; latency_ms: number; endpoint: string; search_tool: string; search_tool_available: boolean; network_mode: string }>("/settings/mcp-search/test", { method: "POST" }),
    saveSecurity: (protect_internal_data: boolean) => send<{ protect_internal_data: boolean }>("/settings/security", {
      method: "PUT", body: JSON.stringify({ protect_internal_data }),
    }),
    systemPolicy: () => send<SystemPolicy>("/settings/system-policy"),
    saveSystemPolicy: (policy: Pick<SystemPolicy, "admin_managed_settings" | "auto_failover">) =>
      send<SystemPolicy>("/settings/system-policy", { method: "PUT", body: JSON.stringify(policy) }),
    providerHealth: () => send<Record<string, ModelHealth>>("/providers/health"),
    resetProviderHealth: (id: string) => send<ModelHealth>(`/providers/${id}/health/reset`, { method: "POST" }),
  };
}

export const api = {
  employeeLogin: (employeeId: string) => request<{ employee_id: string; token: string }>("/api/auth/employee/login", {
    method: "POST", body: JSON.stringify({ employee_id: employeeId }),
  }),
  employeeMe: () => request<{ employee_id: string }>("/api/auth/employee/me"),
  employeeLogout: () => request<{ ok: boolean }>("/api/auth/employee/logout", { method: "POST" }),
  ...settingsApi(),
  health: () => request<{ status: string; phase: string }>("/api/health"),
  systemPolicy: () => request<SystemPolicy>("/api/system/policy"),
  availableModels: () => request<AvailableModel[]>("/api/providers/available"),
  startStudio: (kind: "compose" | "review", values: Record<string, unknown>) =>
    request<StudioJob>(`/api/studio/${kind}/start`, { method: "POST", body: JSON.stringify(values) }),
  studioJob: (id: string) => request<StudioJob>(`/api/studio/jobs/${id}`),
  studioAction: (id: string, action: "pause" | "cancel" | "resume" | "revise", provider_id?: string) =>
    request<StudioJob>(`/api/studio/jobs/${id}/${action}`, { method: "POST", body: JSON.stringify({ provider_id }) }),
  extractStudioFile: (file: File) => request<{ filename: string; content: string }>(
    `/api/studio/review/extract-file?filename=${encodeURIComponent(file.name)}`,
    { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } },
  ),
  saveStudioToProject: (id: string, project_id: string) => request<CanvasNode>(
    `/api/studio/compose/${id}/save-to-project`, { method: "POST", body: JSON.stringify({ project_id }) },
  ),
  usageSummary: () => request<UsageSummary>("/api/usage/summary"),
  adminLogin: (username: string, password: string) =>
    request<{ token: string }>(`${ADMIN_API}/login`, { method: "POST", body: JSON.stringify({ username, password }) }),
  adminStats: (token: string, days: number, months: number) =>
    adminRequest<AnalyticsStats>(`/stats?days=${days}&months=${months}`, token),
  adminRecords: (token: string, params: AnalyticsRecordFilters) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return adminRequest<AnalyticsRecordPage>(`/records?${query}`, token);
  },
  adminSettings: (token: string) => adminRequest<AnalyticsSettings>("/settings", token),
  adminUpdateBase: (token: string, base_count: number, reason: string) =>
    adminRequest<{ ok: boolean; base_count: number; total_uses: number }>("/settings/base", token, "PUT", { base_count, reason }),
  adminChangePassword: (token: string, old_password: string, new_password: string) =>
    adminRequest<{ ok: boolean; token?: string }>("/password", token, "POST", { current_password: old_password, new_password }),
  adminStorage: (token: string) => adminRequest<AnalyticsStorage>("/storage", token),
  adminExportCsv: (token: string) => adminDownload("/export/events.csv", token),
  adminExportBackup: (token: string) => adminDownload("/export/backup.json", token),
  adminImportBackup: (token: string, payload: unknown, applyBase: boolean) =>
    adminRequest<{ ok: boolean }>(`/import/backup.json?apply_base=${applyBase ? "1" : "0"}`, token, "POST", payload),
  wikiOriginal: (ref: Evidence) => request<WikiOriginal>("/api/knowledge/original", { method: "POST", body: JSON.stringify({ chunk_id: ref.chunk_id || "", source_id: ref.source_id || null, path: ref.path || "" }) }),
  knowledgePolicy: () => request<KnowledgePolicy>("/api/knowledge/policy"),
  adminKnowledgeSources: (token: string) => request<AdminSource[]>("/api/admin/knowledge-sources", { headers: adminHeaders(token) }),
  adminKnowledgeSettings: (token: string, managed: boolean) => request<KnowledgePolicy>("/api/admin/knowledge-settings", {
    method: "PUT", headers: adminHeaders(token), body: JSON.stringify({ admin_managed_knowledge: managed }),
  }),
  adminUploadWiki: (token: string, file: File, autoParse: boolean, name?: string, replaceId?: string) => {
    const params = new URLSearchParams({ auto_parse: String(autoParse) });
    if (name) params.set("name", name);
    if (replaceId) params.set("replace_source_id", replaceId);
    return request<AdminSource>(`/api/admin/knowledge-sources/upload-zip?${params}`, {
      method: "POST", headers: { ...adminHeaders(token), "Content-Type": "application/zip" }, body: file,
    });
  },
  adminParseWiki: (token: string, id: string) => request<RefreshJob>(`/api/admin/knowledge-sources/${encodeURIComponent(id)}/parse`, {
    method: "POST", headers: adminHeaders(token),
  }),
  adminUpdateWiki: (token: string, id: string, values: Partial<Pick<Source, "name" | "enabled">>) =>
    request<AdminSource>(`/api/admin/knowledge-sources/${encodeURIComponent(id)}`, {
      method: "PATCH", headers: adminHeaders(token), body: JSON.stringify(values),
    }),
  adminDeleteWiki: (token: string, id: string) => request<void>(`/api/admin/knowledge-sources/${encodeURIComponent(id)}`, {
    method: "DELETE", headers: adminHeaders(token),
  }),
  listSources: () => request<Source[]>("/api/knowledge-sources"),
  createSource: (name: string, root_path: string) => request<Source>("/api/knowledge-sources", {
    method: "POST", body: JSON.stringify({ name, root_path }),
  }),
  deleteSource: (sourceId: string) => request<void>(`/api/knowledge-sources/${sourceId}`, { method: "DELETE" }),
  uploadWikiZip: (file: File, name: string) => request<Source>(`/api/knowledge-sources/upload-zip?name=${encodeURIComponent(name)}`, { method: "POST", body: file, headers: { "Content-Type": "application/zip" } }),
  selectFolder: () => request<{ path: string }>("/api/system/select-folder", { method: "POST" }),
  refresh: (sourceId: string) => request<Record<string, unknown>>(`/api/knowledge-sources/${sourceId}/refresh`, { method: "POST" }),
  startRefresh: (sourceId: string) => request<RefreshJob>(`/api/knowledge-sources/${sourceId}/refresh/start`, { method: "POST" }),
  getRefreshJob: (jobId: string) => request<RefreshJob>(`/api/knowledge-sources/refresh/jobs/${jobId}`),
  latestRefresh: (sourceId: string) => request<RefreshJob | null>(`/api/knowledge-sources/${sourceId}/refresh/latest`),
  search: (sourceId: string, query: string, options: SearchOptions) => request<SearchResult>("/api/knowledge/search", {
    method: "POST", body: JSON.stringify({ source_id: sourceId, query, ...options }),
  }),
  startKnowledgeSearch: (sourceId: string, query: string, options: SearchOptions, providerId?: string) =>
    request<KnowledgeSearchJob>(`/api/knowledge/search/start${providerId ? `?provider_id=${encodeURIComponent(providerId)}` : ""}`, {
      method: "POST", body: JSON.stringify({ source_id: sourceId, query, ...options }),
    }),
  getKnowledgeSearchJob: (jobId: string) => request<KnowledgeSearchJob>(`/api/knowledge/search/jobs/${encodeURIComponent(jobId)}`),
  chunkDetail: (chunkId: string) => request<ChunkDetail>(`/api/knowledge/chunks/${chunkId}`),

  listProjects: () => request<Project[]>("/api/projects"),
  createProject: (idea: string, name = "", brief = "", binding?: WikiBinding) => request<Project>("/api/projects", {
    method: "POST", body: JSON.stringify({ idea, name, brief, ...binding }),
  }),
  updateProject: (projectId: string, values: Partial<Project>) => request<Project>(`/api/projects/${projectId}`, {
    method: "PATCH", body: JSON.stringify(values),
  }),
  deleteProject: (projectId: string) => request<void>(`/api/projects/${projectId}`, { method: "DELETE" }),
  getCanvas: (projectId: string) => request<CanvasData>(`/api/projects/${projectId}/canvas`),
  saveCanvas: (projectId: string, canvas: CanvasData) => request<CanvasData>(`/api/projects/${projectId}/canvas`, {
    method: "PUT", body: JSON.stringify({ nodes: canvas.nodes, edges: canvas.edges, viewport: canvas.viewport, base_updated_at: canvas.updated_at }),
  }),
  createNode: (projectId: string, node: Partial<CanvasNode>) => request<CanvasNode>(`/api/projects/${projectId}/nodes`, {
    method: "POST", body: JSON.stringify(node),
  }),
  updateNode: (projectId: string, nodeId: string, values: Partial<CanvasNode>) => request<CanvasNode>(`/api/projects/${projectId}/nodes/${nodeId}`, {
    method: "PATCH", body: JSON.stringify(values),
  }),
  summarizeNode: (projectId: string, nodeId: string, force = false) => request<CanvasNode>(`/api/projects/${projectId}/nodes/${nodeId}/summary`, {
    method: "POST", body: JSON.stringify({ force }),
  }),
  deleteNode: (projectId: string, nodeId: string) => request<void>(`/api/projects/${projectId}/nodes/${nodeId}`, { method: "DELETE" }),
  quickResearch: (projectId: string, sourceId: string | undefined, query: string, findingCount: number, useLlm: boolean) =>
    request<{ nodes: CanvasNode[]; run_id: string; used_llm: boolean; message: string }>(`/api/projects/${projectId}/research/quick`, {
      method: "POST", body: JSON.stringify({ source_id: sourceId, query, finding_count: findingCount, use_llm: useLlm }),
    }),
  startQuickResearch: (projectId: string, sourceId: string | undefined, query: string, findingCount: number, useLlm: boolean, provider_id?: string) =>
    request<ResearchJob>(`/api/projects/${projectId}/research/quick/start`, {
      method: "POST", body: JSON.stringify({ source_id: sourceId, query, finding_count: findingCount, use_llm: useLlm, provider_id }),
    }),
  researchJob: (jobId: string) => request<ResearchJob>(`/api/research/jobs/${jobId}`),
  pauseResearchJob: (id: string) => request<ResearchJob>(`/api/research/jobs/${id}/pause`, { method: "POST" }),
  continueResearchWait: (jobId: string, extend_seconds: number) => request<ResearchJob>(`/api/research/jobs/${jobId}/continue-wait`, {
    method: "POST", body: JSON.stringify({ extend_seconds }),
  }),
  cancelResearchJob: (jobId: string) => request<ResearchJob>(`/api/research/jobs/${jobId}/cancel`, { method: "POST" }),
  resumeResearchJob: (id: string, provider_id: string) => request<ResearchJob>(
    `/api/research/jobs/${id}/resume`, { method: "POST", body: JSON.stringify({ provider_id }) },
  ),
  listRuns: (projectId: string) => request<ResearchRun[]>(`/api/projects/${projectId}/runs`),
  deleteResearchRun: (projectId: string, runId: string) =>
    request<void>(`/api/projects/${projectId}/research/runs/${runId}`, { method: "DELETE" }),
  magic: (projectId: string, nodeIds: string[], instruction: string, outputType = "insight", negativePrompt = "") =>
    request<{ nodes: CanvasNode[]; run_id: string; used_llm: boolean; message: string }>(`/api/projects/${projectId}/magic`, {
      method: "POST", body: JSON.stringify({ node_ids: nodeIds, instruction, output_type: outputType, negative_prompt: negativePrompt }),
    }),
  startMagic: (projectId: string, nodeIds: string[], instruction: string, outputType: string, negativePrompt: string, webSearch: boolean, format: string, durationSeconds: number, upstreamDepth = 6, provider_id?: string) =>
    request<MagicJob>(`/api/projects/${projectId}/magic/start`, {
      method: "POST", body: JSON.stringify({ node_ids: nodeIds, instruction, output_type: outputType, negative_prompt: negativePrompt, web_search: webSearch, format, duration_seconds: durationSeconds, upstream_depth: upstreamDepth, provider_id }),
    }),
  listMagicJobs: (projectId: string) => request<MagicJob[]>(`/api/projects/${projectId}/magic/jobs`),
  deleteMagicJob: (jobId: string) => request<void>(`/api/magic/jobs/${jobId}`, { method: "DELETE" }),
  cancelMagicJob: (jobId: string) => request<MagicJob>(`/api/magic/jobs/${jobId}/cancel`, { method: "POST" }),
  pauseMagicJob: (jobId: string) => request<MagicJob>(`/api/magic/jobs/${jobId}/pause`, { method: "POST" }),
  continueMagicWait: (jobId: string, extend_seconds: number) => request<MagicJob>(`/api/magic/jobs/${jobId}/continue-wait`, {
    method: "POST", body: JSON.stringify({ extend_seconds }),
  }),
  resumeMagicJob: (jobId: string, values?: Record<string, unknown>) => request<MagicJob>(`/api/magic/jobs/${jobId}/resume`, { method: "POST", ...(values ? { body: JSON.stringify(values) } : {}) }),
  generateIntoNode: (projectId: string, nodeId: string, instruction: string, useLlm = true) =>
    request<{ nodes: CanvasNode[]; run_id: string; used_llm: boolean; message: string }>(`/api/projects/${projectId}/nodes/${nodeId}/generate`, {
      method: "POST", body: JSON.stringify({ instruction, use_llm: useLlm }),
    }),
  createConcept: (projectId: string, nodeIds: string[], title = "", useLlm = true) =>
    request<{ nodes: CanvasNode[]; run_id: string; used_llm: boolean; message: string }>(`/api/projects/${projectId}/concept`, {
      method: "POST", body: JSON.stringify({ node_ids: nodeIds, title, use_llm: useLlm }),
    }),
  listAssets: (projectId: string) => request<ContentAsset[]>(`/api/projects/${projectId}/assets`),
  updateAsset: (projectId: string, assetId: string, title: string, body: string) => request<ContentAsset>(`/api/projects/${projectId}/assets/${assetId}`, {
    method: "PATCH", body: JSON.stringify({ title, body }),
  }),
  deleteAsset: (projectId: string, assetId: string) => request<void>(`/api/projects/${projectId}/assets/${assetId}`, { method: "DELETE" }),
  generateContent: (projectId: string, nodeIds: string[], format: string, title = "", durationSeconds = 90, useLlm = true, instruction = "", saveAsAsset = true, negativePrompt = "") =>
    request<{ asset: ContentAsset | null; node: CanvasNode; run_id: string; used_llm: boolean; message: string }>(`/api/projects/${projectId}/content/generate`, {
      method: "POST", body: JSON.stringify({ node_ids: nodeIds, format, title, duration_seconds: durationSeconds, use_llm: useLlm, instruction, negative_prompt: negativePrompt, save_as_asset: saveAsAsset }),
    }),
  startContentGeneration: (projectId: string, nodeIds: string[], format: string, title = "", durationSeconds = 90, useLlm = true, instruction = "", saveAsAsset = false, negativePrompt = "") =>
    request<ContentJob>(`/api/projects/${projectId}/content/generate/start`, {
      method: "POST", body: JSON.stringify({ node_ids: nodeIds, format, title, duration_seconds: durationSeconds, use_llm: useLlm, instruction, negative_prompt: negativePrompt, save_as_asset: saveAsAsset }),
    }),
  contentJob: (jobId: string) => request<ContentJob>(`/api/content/jobs/${jobId}`),
  saveNodeAsAsset: (projectId: string, nodeId: string) =>
    request<{ asset: ContentAsset; node: CanvasNode; message: string }>(`/api/projects/${projectId}/nodes/${nodeId}/save-asset`, { method: "POST" }),


};
