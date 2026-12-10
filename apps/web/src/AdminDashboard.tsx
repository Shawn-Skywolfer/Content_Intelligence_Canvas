import { normalizeNumber } from "./numericInput";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  api, ApiError, type AnalyticsStats, type AnalyticsSettings, type AnalyticsStorage,
  type AnalyticsRecordPage, type AnalyticsRecordFilters,
} from "./api";
import { getLocale, t, uiMessage, useLocale, type Locale } from "./i18n";
import AdminKnowledge from "./AdminKnowledge";
import AdminSystem from "./AdminSystem";

const TOKEN_KEY = "cic.analytics.admin_token";
const PAGE_SIZE = 25;
const languages = { "zh-CN": "简体中文", en: "English" };
const triggers: Record<string, string> = { button_click: "按钮点击", day_rollover_visible: "跨天活跃留存" };
const views: Record<string, string> = { home: "项目", research: "快速研究", canvas: "内容白板", content: "内容资产", settings: "设置" };
const viewLabels: Record<string, string> = { ...views, compose: "内容撰写", review: "内容审核" };
const clients: Record<string, string> = { cloud: "云端", server: "服务器", desktop: "桌面端", web: "网页端" };
const actions: Record<string, string> = {
  day_rollover: "跨天活跃留存", nav_home: "项目", nav_research: "快速研究", nav_canvas: "内容白板",
  nav_content: "内容资产", nav_compose: "内容撰写", nav_review: "内容审核", nav_settings: "设置", create_project: "创建项目并开始探索", open_project: "打开项目",
  start_research: "开始快速研究", toggle_asset: "查看内容资产", open_task: "查看详情",
  select_model: "选择模型", add_available_model: "将当前模型加入可调用列表", remove_available_model: "移除",
};

function number(value: number) { return value.toLocaleString(getLocale()); }
function percent(value: number) { return value.toLocaleString(getLocale(), { style: "percent", maximumFractionDigits: 1 }); }
function localTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString(getLocale());
}
function message(error: unknown) { return error instanceof Error ? uiMessage(error.message) : t("请求失败"); }
function initialToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) ?? ""; }
  catch { return ""; }
}

export default function AdminDashboard({ onLocaleChange, onReturn }: { onLocaleChange: (locale: Locale) => void; onReturn: () => void }) {
  const locale = useLocale();
  const [token, setToken] = useState(initialToken);
  const [username, setUsername] = useState("Admin");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [notice, setNotice] = useState("");
  const [days, setDays] = useState(30);
  const [revision, setRevision] = useState(0);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [tab, setTab] = useState<"usage" | "knowledge" | "system">("usage");

  function authenticate(next: string, status = "") {
    setToken(next);
    setNotice(status);
    setPasswordOpen(false);
    if (!next) setTab("usage");
    try {
      if (next) sessionStorage.setItem(TOKEN_KEY, next);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch { /* The token stays in memory when browser storage is unavailable. */ }
  }

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setLoginError("");
    setNotice("");
    try {
      const result = await api.adminLogin(username.trim(), password);
      setPassword("");
      authenticate(result.token);
    } catch (error) {
      setLoginError(error instanceof ApiError && error.status === 429
        ? "登录尝试过多，请稍后重试"
        : error instanceof ApiError && error.status === 401 ? "用户名或密码错误" : message(error));
    } finally { setBusy(false); }
  }

  return <div className="admin-shell" data-usage-ignore="1">
    <header className="admin-header">
      <div className="admin-header-inner">
        <button className="admin-header-button" onClick={onReturn}><span aria-hidden="true">←</span>{t("返回工作台")}</button>
        <h1>{t("使用统计后台")}</h1>
        <div className="admin-toolbar">
          {token && <>
            {tab === "usage" && <select aria-label={t("统计时间窗口")} value={days} onChange={(event) => setDays(Number(event.target.value))}>
              {[7, 30, 90].map((day) => <option value={day} key={day}>{t("近 {0} 天", day)}</option>)}
            </select>}
            <button className="admin-header-button" onClick={() => setRevision((value) => value + 1)}>{t("刷新")}</button>
            <button className="admin-header-button" aria-expanded={tab === "usage" && passwordOpen} onClick={() => { setTab("usage"); setPasswordOpen(tab !== "usage" || !passwordOpen); }}>{t("修改密码")}</button>
            <button className="admin-header-button" onClick={() => authenticate("")}>{t("退出登录")}</button>
          </>}
          <select aria-label="Language / 界面语言" value={locale} onChange={(event) => onLocaleChange(event.target.value as Locale)}>
            <option value="zh-CN">简体中文</option><option value="en">English</option>
          </select>
        </div>
      </div>
    </header>
    <main className="admin-main">
      {token ? <>
        <nav className="settings-tabs admin-tabs" role="tablist" aria-label={t("后台功能")}>
          {([["usage", "使用统计"], ["knowledge", "知识库管理"], ["system", "模型与系统托管"]] as const).map(([id, label]) =>
            <button key={id} id={`admin-tab-${id}`} role="tab" aria-controls="admin-panel" aria-selected={tab === id}
              className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{t(label)}</button>)}
        </nav>
        <div id="admin-panel" role="tabpanel" aria-labelledby={`admin-tab-${tab}`}>
          {tab === "usage" ? <AdminContent key={token} token={token} days={days} revision={revision} passwordOpen={passwordOpen}
            onOpenPassword={() => setPasswordOpen(true)} onAuthenticate={authenticate} />
            : tab === "knowledge" ? <AdminKnowledge key={token} token={token} revision={revision} onExpired={() => authenticate("", "登录已过期，请重新登录")} />
            : <AdminSystem key={token} token={token} revision={revision} onExpired={() => authenticate("", "登录已过期，请重新登录")} />}
        </div>
      </>
        : <section className="card admin-card admin-login">
          <h2>{t("管理员登录")}</h2>
          <form className="admin-form" onSubmit={login}>
            <label>{t("用户名")}<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" maxLength={100} required /></label>
            <label>{t("密码")}<input value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" type="password" maxLength={256} required /></label>
            {notice && <p role="status" className="admin-status">{t(notice)}</p>}
            {loginError && <p role="alert" className="admin-error">{t(loginError)}</p>}
            <button className="primary" disabled={busy}>{t("登录")}</button>
          </form>
        </section>}
    </main>
  </div>;
}

function AdminContent({ token, days, revision, passwordOpen, onOpenPassword, onAuthenticate }: {
  token: string; days: number; revision: number; passwordOpen: boolean;
  onOpenPassword: () => void; onAuthenticate: (token: string, notice?: string) => void;
}) {
  const [stats, setStats] = useState<AnalyticsStats>();
  const [settings, setSettings] = useState<AnalyticsSettings>();
  const [storage, setStorage] = useState<AnalyticsStorage>();
  const [records, setRecords] = useState<AnalyticsRecordPage>();
  const [filters, setFilters] = useState<AnalyticsRecordFilters>({ page: 1, page_size: PAGE_SIZE });
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState({ error: "", status: "" });
  const [monthly, setMonthly] = useState(false);
  const dashboardReads = useRef<Partial<Record<"settings" | "stats" | "records", Promise<unknown>>>>({});

  function handleError(error: unknown) {
    if (error instanceof ApiError && error.status === 401) {
      onAuthenticate("", "登录已过期，请重新登录");
      return "";
    }
    return message(error);
  }

  useEffect(() => {
    let active = true;
    const request = api.adminSettings(token);
    dashboardReads.current.settings = request;
    request.then((data) => {
      if (!active) return;
      setSettings(data);
      setLoadErrors((current) => ({ ...current, settings: "" }));
    }).catch((error) => {
      if (!active) return;
      const detail = handleError(error);
      setLoadErrors((current) => ({ ...current, settings: detail }));
    });
    return () => { active = false; };
  }, [token, revision, refresh]);

  useEffect(() => {
    let active = true;
    const request = api.adminStats(token, days, 12);
    dashboardReads.current.stats = request;
    request.then((data) => {
      if (!active) return;
      setStats(data);
      setLoadErrors((current) => ({ ...current, stats: "" }));
    }).catch((error) => {
      if (!active) return;
      const detail = handleError(error);
      setLoadErrors((current) => ({ ...current, stats: detail }));
    });
    return () => { active = false; };
  }, [token, days, revision, refresh]);

  useEffect(() => {
    let active = true;
    const request = api.adminRecords(token, filters);
    dashboardReads.current.records = request;
    request.then((data) => {
      if (!active) return;
      setRecords(data);
      setLoadErrors((current) => ({ ...current, records: "" }));
    }).catch((error) => {
      if (!active) return;
      const detail = handleError(error);
      setLoadErrors((current) => ({ ...current, records: detail }));
    });
    return () => { active = false; };
  }, [token, filters, revision, refresh]);

  useEffect(() => {
    let active = true;
    // Start storage diagnostics after the dashboard's SQLite readers finish.
    void Promise.allSettled(Object.values(dashboardReads.current)).then(async () => {
      if (!active) return;
      try {
        const data = await api.adminStorage(token);
        if (!active) return;
        setStorage(data);
        setLoadErrors((current) => ({ ...current, storage: "" }));
      } catch (error) {
        if (!active) return;
        const detail = handleError(error);
        setLoadErrors((current) => ({ ...current, storage: detail }));
      }
    });
    return () => { active = false; };
  }, [token, revision, refresh]);

  async function mutate(operation: () => Promise<void>, status = "") {
    setBusy(true);
    setFeedback({ error: "", status: "" });
    try {
      await operation();
      setFeedback({ error: "", status });
    } catch (error) {
      setFeedback({ error: handleError(error), status: "" });
    } finally { setBusy(false); }
  }

  const reload = () => setRefresh((value) => value + 1);
  function updateBase(base: number, reason: string) {
    void mutate(async () => {
      const saved = await api.adminUpdateBase(token, base, reason);
      setStats((current) => current && { ...current, totals: {
        ...current.totals, base_count: saved.base_count, total_uses: saved.total_uses,
        counted_uses: saved.total_uses - saved.base_count,
      } });
      reload();
    }, "使用基数已保存");
  }

  function changePassword(oldPassword: string, newPassword: string) {
    void mutate(async () => {
      const result = await api.adminChangePassword(token, oldPassword, newPassword);
      onAuthenticate(result?.token ?? "", result?.token ? "" : "密码已修改，请重新登录");
    });
  }

  function download(kind: "csv" | "json") {
    void mutate(async () => {
      const blob = kind === "csv" ? await api.adminExportCsv(token) : await api.adminExportBackup(token);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = kind === "csv" ? "usage-events.csv" : "usage-backup.json";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  function importBackup(file: File, applyBase: boolean) {
    void mutate(async () => {
      let contents: unknown;
      try { contents = JSON.parse(await file.text()); }
      catch { throw new Error(t("无法读取 JSON 备份文件")); }
      await api.adminImportBackup(token, contents, applyBase);
      reload();
    }, "统计备份已导入");
  }

  const errors = [...new Set(Object.values(loadErrors).filter(Boolean))];
  return <div className="admin-content">
    {settings?.using_default_password && !settings.managed_by_env && <div className="admin-warning" role="status">
      <strong>{t("当前正在使用默认管理员密码，请尽快修改。")}</strong>
      <button className="secondary" onClick={onOpenPassword}>{t("立即修改")}</button>
    </div>}
    {passwordOpen && <PasswordPanel busy={busy} managed={settings?.managed_by_env} onSubmit={changePassword} />}
    {(errors.length > 0 || feedback.error) && <div className="admin-error" role="alert">{[...errors, feedback.error].filter(Boolean).join(" · ")}</div>}
    {feedback.status && <p className="admin-status" role="status">{t(feedback.status)}</p>}
    {stats ? <>
      <KpiCards stats={stats} />
      <Trend stats={stats} monthly={monthly} onChange={setMonthly} days={days} />
      <Distributions stats={stats} />
    </> : !loadErrors.stats && <p role="status" className="admin-status">{t("正在加载使用统计…")}</p>}
    <div className="admin-grid admin-grid-two">
      {settings && <BasePanel key={settings.base_count} settings={settings} busy={busy} onSubmit={updateBase} />}
      <StoragePanel storage={storage} busy={busy} onDownload={download} onImport={importBackup} />
    </div>
    <RecordsTable records={records} filters={filters} onChange={setFilters} stats={stats} />
  </div>;
}

function KpiCards({ stats }: { stats: AnalyticsStats }) {
  const { totals, periods } = stats;
  const cards = [
    { label: t("累计总使用量"), value: totals.total_uses, detail: t("实际计数 {0} · 前期用户使用基数 {1}", number(totals.counted_uses), number(totals.base_count)) },
    { label: t("今日使用量"), value: totals.today_uses, detail: t("今日日活 DAU {0}", number(totals.dau)) },
    { label: t("近 7 日使用量"), value: periods.last_7_days.uses, detail: t("周活 WAU {0}", number(totals.wau)) },
    { label: t("近 30 日使用量"), value: periods.last_30_days.uses, detail: t("月活 MAU {0}", number(totals.mau)), secondary: t("累计独立访客 UV {0} · DAU/MAU {1}", number(totals.unique_visitors), percent(totals.dau_mau_ratio)) },
  ];
  return <section className="admin-grid admin-kpis" aria-label={t("使用概览")}>
    {cards.map((card) => <article className="card admin-card admin-kpi" key={card.label}>
      <h2>{card.label}</h2><strong>{number(card.value)}</strong>
      <p>{card.detail}</p>{card.secondary && <p>{card.secondary}</p>}
    </article>)}
  </section>;
}

function Trend({ stats, monthly, onChange, days }: {
  stats: AnalyticsStats; monthly: boolean; onChange: (value: boolean) => void; days: number;
}) {
  const series = monthly
    ? stats.monthly.map((item) => ({ date: item.month, uses: item.uses, active: item.mau }))
    : stats.daily.map((item) => ({ date: item.date, uses: item.uses, active: item.dau }));
  const activeLabel = monthly ? "MAU" : "DAU";
  const maximum = Math.max(4, ...series.flatMap((item) => [item.uses, item.active]));
  const step = Math.ceil(maximum / 4);
  const hasSeries = series.length > 0;
  const chart = useRef<SVGSVGElement>(null);
  const [chartWidth, setChartWidth] = useState(900);
  useEffect(() => {
    const element = chart.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth) setChartWidth(element.clientWidth);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [hasSeries]);
  const left = Math.max(45, number(4 * step).length * 8 + 12);
  const right = chartWidth - 24;
  const plotWidth = Math.max(1, right - left);
  const spacing = plotWidth / Math.max(1, series.length);
  const x = (index: number) => left + (index + 0.5) * spacing;
  const y = (value: number) => 200 - 174 * (value / (4 * step));
  const labelEvery = Math.max(1, Math.ceil(series.length / Math.max(1, Math.min(6, Math.floor(plotWidth / 68)))));
  const title = monthly ? t("月度趋势（使用量 & MAU）") : t("每日趋势（使用量 & DAU）");
  return <section className="card admin-card">
    <div className="admin-section-heading">
      <div><h2>{t("使用趋势")}</h2><p>{monthly ? t("近 12 个月") : t("近 {0} 天", days)}</p></div>
      <div className="segmented-control">
        <button aria-pressed={!monthly} onClick={() => onChange(false)}>{t("每日趋势")}</button>
        <button aria-pressed={monthly} onClick={() => onChange(true)}>{t("月度趋势")}</button>
      </div>
    </div>
    {hasSeries ? <>
      <div className="admin-chart-legend">
        <span><i />{t("使用量")}</span><span><i />{activeLabel}</span>
      </div>
      <svg ref={chart} className="admin-chart" viewBox={"0 0 " + chartWidth + " 235"} role="img" aria-label={title}>
        {[0, 1, 2, 3, 4].map((tick) => <g key={tick}>
          <line x1={left} x2={right} y1={y(tick * step)} y2={y(tick * step)} className="admin-chart-grid" />
          <text x={left - 8} y={y(tick * step) + 4} textAnchor="end">{number(tick * step)}</text>
        </g>)}
        {series.map((point, index) => {
          const barWidth = Math.min(42, spacing * 0.65);
          return <g key={point.date}>
            <rect x={x(index) - barWidth / 2} y={y(point.uses)} width={barWidth} height={200 - y(point.uses)} rx="2" className="admin-chart-bar" />
            {index % labelEvery === 0 && <text x={x(index)} y="224" textAnchor="middle">{point.date.slice(monthly ? 0 : 5)}</text>}
          </g>;
        })}
        <polyline points={series.map((point, index) => `${x(index)},${y(point.active)}`).join(" ")} className="admin-chart-line" />
        {series.map((point, index) => <g key={point.date}>
          {series.length <= 31 && <circle cx={x(index)} cy={y(point.active)} r="3" className="admin-chart-dot" />}
          <rect x={x(index) - spacing / 2} y="26" width={spacing} height="174" fill="transparent">
            <title>{`${point.date} · ${t("使用量")} ${number(point.uses)} · ${activeLabel} ${number(point.active)}`}</title>
          </rect>
        </g>)}
      </svg>
    </> : <p className="admin-muted">{t("暂无统计数据")}</p>}
  </section>;
}

function Distributions({ stats: { distribution } }: { stats: AnalyticsStats }) {
  const counts = distribution.locale;
  const visitors = distribution.visitor_locale;
  const allUses = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const share = (locale: string) => allUses ? (counts[locale] ?? 0) / allUses : 0;
  return <section className="admin-grid admin-grid-three" aria-label={t("分布分析")}>
    <article className="card admin-card">
      <h2>{t("用户语言分布")}</h2>
      <div className="admin-language-stack" aria-hidden="true">
        {Object.keys(languages).map((locale) => <span key={locale} style={{ width: `${share(locale) * 100}%` }} />)}
      </div>
      <ul className="admin-language-list">{Object.entries(languages).map(([locale, label]) => <li key={locale}>
        <div><i /><strong>{t(label)}</strong><span>{percent(share(locale))}</span></div>
        <p>{t("{0} 位独立访客 · {1} 次使用", number(visitors[locale] ?? 0), number(counts[locale] ?? 0))}</p>
      </li>)}</ul>
    </article>
    <article className="card admin-card">
      <h2>{t("核心功能与视图热度")}</h2>
      <DistributionList title={t("核心功能")} values={distribution.trigger_action} labels={actions} />
      <DistributionList title={t("视图")} values={distribution.view_name} labels={views} />
    </article>
    <article className="card admin-card">
      <h2>{t("触发方式与终端来源")}</h2>
      <DistributionList title={t("触发方式")} values={distribution.trigger_kind} labels={triggers} />
      <DistributionList title={t("终端来源")} values={distribution.client_type} labels={clients} />
    </article>
  </section>;
}

function DistributionList({ title, values, labels }: {
  title: string; values: Record<string, number>; labels: Record<string, string>;
}) {
  const top = Object.entries(values).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const maximum = Math.max(1, ...top.map(([, count]) => count));
  return <div className="admin-distribution">
    <h3>{title}</h3>
    {top.length ? <ul>{top.map(([value, count]) => <li key={value}>
      <div><span title={t(labels[value] ?? value)}>{t(labels[value] ?? value)}</span><strong>{number(count)}</strong></div>
      <div className="admin-distribution-track" aria-hidden="true"><span style={{ width: `${count / maximum * 100}%` }} /></div>
    </li>)}</ul> : <p className="admin-muted">{t("暂无统计数据")}</p>}
  </div>;
}

function BasePanel({ settings, busy, onSubmit }: {
  settings: AnalyticsSettings; busy: boolean; onSubmit: (base: number, reason: string) => void;
}) {
  const [value, setValue] = useState(String(settings.base_count));
  const [reason, setReason] = useState("");
  const base = Number(value);
  const valid = /^\d+$/.test(value) && base <= 10_000_000 && !!reason.trim();
  const audit = settings.recent_audit.filter((item) => item.key === "base_count");
  return <section className="card admin-card">
    <h2>{t("前期用户使用基数")}</h2>
    <form className="admin-form" onSubmit={(event) => { event.preventDefault(); if (valid) onSubmit(base, reason.trim()); }}>
      <label>{t("前期用户使用基数")}<input type="number" min="0" max="10000000" step="1" value={value} onChange={(event) => setValue(normalizeNumber(event.target.value))} required /></label>
      <label>{t("调整原因")}<input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} required /></label>
      <button className="primary" disabled={!valid || busy}>{t("保存使用基数")}</button>
    </form>
    <div className="admin-audit">
      <h3>{t("近期基数调整记录")}</h3>
      {audit.length > 0 ? <ul>{audit.map((item) => <li key={item.id}>
        <strong>{item.old_value} → {item.new_value}</strong><span>{item.reason}</span><small>{item.actor} · {localTime(item.created_at)}</small>
      </li>)}</ul> : <p className="admin-muted">{t("暂无调整记录")}</p>}
    </div>
  </section>;
}

function PasswordPanel({ busy, managed, onSubmit }: {
  busy: boolean; managed?: boolean; onSubmit: (oldPassword: string, newPassword: string) => void;
}) {
  const [oldPassword, setOld] = useState("");
  const [newPassword, setNew] = useState("");
  return <section className="card admin-card">
    <h2>{t("修改管理员密码")}</h2>
    {managed ? <p className="admin-muted">{t("管理员密码由部署环境变量管理")}</p>
      : <form className="admin-form admin-form-inline" onSubmit={(event) => { event.preventDefault(); onSubmit(oldPassword, newPassword); }}>
        <label>{t("当前密码")}<input type="password" autoComplete="current-password" value={oldPassword} onChange={(event) => setOld(event.target.value)} maxLength={256} required /></label>
        <label>{t("新密码")}<input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNew(event.target.value)} minLength={10} maxLength={256} required /></label>
        <button className="primary" disabled={busy}>{t("保存新密码")}</button>
      </form>}
  </section>;
}

function StoragePanel({ storage, busy, onDownload, onImport }: {
  storage?: AnalyticsStorage; busy: boolean; onDownload: (kind: "csv" | "json") => void;
  onImport: (file: File, applyBase: boolean) => void;
}) {
  const [file, setFile] = useState<File>();
  const [applyBase, setApplyBase] = useState(false);
  return <section className="card admin-card">
    <h2>{t("持久化与备份")}</h2>
    {storage && <dl className="admin-storage">
      <dt>DATA_DIR</dt><dd>{storage.data_dir}</dd>
      <dt>{t("数据库路径")}</dt><dd>{storage.database_path}</dd>
      <dt>{t("WAL 模式")}</dt><dd>{storage.wal_mode.toUpperCase()}</dd>
      <dt>{t("数据库大小")}</dt><dd>{t("{0} 字节", number(storage.file_size_bytes))}</dd>
      <dt>{t("建库时间")}</dt><dd>{storage.db_created_at ? localTime(storage.db_created_at) : "-"}</dd>
    </dl>}
    <div className="admin-exports">
      <button className="secondary" disabled={busy} onClick={() => onDownload("csv")}>{t("导出 CSV")}</button>
      <button className="secondary" disabled={busy} onClick={() => onDownload("json")}>{t("导出 JSON 备份")}</button>
    </div>
    <form className="admin-form" onSubmit={(event) => { event.preventDefault(); if (file) onImport(file, applyBase); }}>
      <label>{t("JSON 备份文件")}<input type="file" accept=".json,application/json" onChange={(event) => setFile(event.target.files?.[0])} required /></label>
      <label className="admin-checkbox"><input type="checkbox" checked={applyBase} onChange={(event) => setApplyBase(event.target.checked)} />{t("覆盖前期用户使用基数")}</label>
      <button className="secondary" disabled={!file || busy}>{t("导入 JSON 备份")}</button>
    </form>
  </section>;
}

function RecordsTable({ records, filters, onChange, stats }: {
  records?: AnalyticsRecordPage; filters: AnalyticsRecordFilters;
  onChange: (filters: AnalyticsRecordFilters) => void; stats?: AnalyticsStats;
}) {
  const page = filters.page ?? 1;
  const totalPages = Math.max(1, Math.ceil((records?.total ?? 0) / (records?.page_size || PAGE_SIZE)));
  const current = records?.page === page;
  const viewOptions = new Set([...Object.keys(views), ...Object.keys(stats?.distribution.view_name ?? {}).filter((view) => view !== "unknown")]);
  const fields = [
    { name: "locale", label: "界面语言", options: Object.entries(languages) },
    { name: "trigger_kind", label: "触发方式", options: Object.entries(triggers) },
    { name: "view_name", label: "视图", options: Array.from(viewOptions, (value) => [value, viewLabels[value] ?? value]) },
  ] as const;

  return <section className="card admin-card">
    <h2>{t("访问明细")}</h2>
    <div className="admin-record-filters">
      {fields.map(({ name, label, options }) => <label key={name}>{t(label)}
        <select value={filters[name] ?? ""} onChange={(event) => onChange({ ...filters, [name]: event.target.value, page: 1 })}>
          <option value="">{t("全部")}</option>
          {options.map(([value, label]) => <option value={value} key={value}>{t(label)}</option>)}
        </select>
      </label>)}
    </div>
    <div className="admin-table-scroll" tabIndex={0} role="region" aria-label={t("访问明细")}>
      <table className="admin-table">
        <thead><tr>{["统计日期", "上报时间", "触发方式", "功能动作", "视图", "界面语言", "终端来源", "访客 ID"].map((column) => <th scope="col" key={column}>{t(column)}</th>)}</tr></thead>
        <tbody>{current && records?.items.map((item) => <tr key={item.event_id}>
          <td>{item.bucket_date}</td><td>{localTime(item.created_at)}</td><td>{t(triggers[item.trigger_kind] ?? item.trigger_kind)}</td>
          <td>{item.trigger_action ? t(actions[item.trigger_action] ?? item.trigger_action) : "-"}</td>
          <td>{item.view_name ? t(viewLabels[item.view_name] ?? item.view_name) : "-"}</td>
          <td>{item.locale ? t(languages[item.locale as keyof typeof languages] ?? item.locale) : "-"}</td>
          <td>{item.client_type ? t(clients[item.client_type] ?? item.client_type) : "-"}</td>
          <td><code title={item.visitor_id}>{item.visitor_id.slice(0, 8)}</code></td>
        </tr>)}
        {current && !records?.items.length && <tr><td colSpan={8}>{t("暂无访问记录")}</td></tr>}
        </tbody>
      </table>
    </div>
    <div className="admin-pagination">
      <span>{t("第 {0} / {1} 页 · 共 {2} 条", page, totalPages, number(records?.total ?? 0))}</span>
      <button className="secondary" onClick={() => onChange({ ...filters, page: page - 1 })} disabled={!current || page <= 1}>{t("上一页")}</button>
      <button className="secondary" onClick={() => onChange({ ...filters, page: page + 1 })} disabled={!current || page >= totalPages}>{t("下一页")}</button>
    </div>
  </section>;
}
