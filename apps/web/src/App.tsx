import { normalizeNumber } from "./numericInput";
import InfoTip from "./InfoTip";
import { t, useLocale, getLocale, setLocale, uiMessage, type Locale } from "./i18n";
import { Component, ErrorInfo, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import CanvasView from "./CanvasView";
import AssetView from "./AssetView";
import SettingsView from "./SettingsView";
import StudioView from "./StudioView";
import { ModelWait, ContinueWaitActions, ResumeWithModel, TaskModelPicker, useTaskModels } from "./TaskModel";
import AdminDashboard from "./AdminDashboard";
import { boundWikiIds, enabledWikis, WikiBindingFields, wikiLabel } from "./WikiBinding";
import { installUsageTracker, isAdminHash, syncUsageLocale } from "./usage";
import {
  api, ApiError, employeeIdKey, employeeTokenKey, CanvasData, ContentAsset,
  Project, ResearchJob, ResearchRun, Source, KnowledgePolicy, SystemPolicy, WikiBinding,
} from "./api";

type View = "home" | "research" | "canvas" | "content" | "compose" | "review" | "settings";

const SHOW_STUDIO_WORKBENCHES = false;
const isStudioView = (view: string): view is "compose" | "review" => view === "compose" || view === "review";
const studioViewFromHash = (hash: string) => hash.match(/^#\/?(compose|review)(?:[/?].*)?$/)?.[1];

const NAV: Array<{ id: View; label: string; icon: string }> = [
  { id: "home", label: "项目", icon: "M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" },
  { id: "research", label: "快速研究", icon: "M21 21l-5-5m2-5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z" },
  { id: "canvas", label: "内容白板", icon: "M3 4h18v16H3zM7 8h4v4H7zM14 12h3v4h-3zM11 10h3v2" },
  { id: "content", label: "内容资产", icon: "M3 4h18v5H3zM5 9v11h14V9M10 13h4" },
  { id: "compose", label: "内容撰写", icon: "m13 7 4 4M4 20l1-5L16 4a2.8 2.8 0 0 1 4 4L9 19z" },
  { id: "review", label: "内容审核", icon: "M8 4H5v17h14V4h-3M8 3h8v4H8zM8 13l3 3 5-5" },
  { id: "settings", label: "设置", icon: "M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4" },
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeCanvas(data: CanvasData): CanvasData {
  return {
    ...data,
    viewport: data.viewport && Number.isFinite(data.viewport.zoom) ? data.viewport : { x: 0, y: 0, zoom: 1 },
    nodes: (data.nodes ?? []).map((node, index) => ({
      ...node,
      title: node.title || t("未命名节点"),
      body: node.body || "",
      status: node.status || "exploring",
      locked: Boolean(node.locked),
      x: Number.isFinite(node.x) ? node.x : 120 + index * 30,
      y: Number.isFinite(node.y) ? node.y : 120 + index * 30,
      width: Number.isFinite(node.width) && node.width > 100 ? node.width : 360,
      height: Number.isFinite(node.height) && node.height > 80 ? node.height : 220,
      metadata: node.metadata && typeof node.metadata === "object" ? node.metadata : {},
    })),
    edges: (data.edges ?? []).filter((edge) => edge?.id && edge?.source_node_id && edge?.target_node_id).map((edge) => ({ ...edge, metadata: edge.metadata ?? {} })),
  };
}

class CanvasErrorBoundary extends Component<{ children: ReactNode; onRetry: () => Promise<void> }, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(error: Error) { return { error: error.message || t("白板渲染异常") }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error(t("白板渲染失败"), error, info); }
  render() {
    if (!this.state.error) return this.props.children;
    return <div className="canvas-recovery"><strong>{t("白板加载失败")}</strong><p>{this.state.error}</p><button className="primary" onClick={async () => { try { await this.props.onRetry(); this.setState({ error: "" }); } catch (error) { this.setState({ error: errorText(error) }); } }}>{t("重新读取白板")}</button></div>;
  }
}

export default function App() {
  const [admin, setAdmin] = useState(() => isAdminHash(window.location.hash));
  const [visitedWorkspace, setVisitedWorkspace] = useState(!admin);
  const [employeeId, setEmployeeId] = useState(() => localStorage.getItem(employeeTokenKey) ? localStorage.getItem(employeeIdKey) : null);
  const [loginId, setLoginId] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);
  const locale = useLocale();

  useEffect(() => {
    function updateRoute() {
      const next = isAdminHash(window.location.hash);
      setAdmin(next);
      if (!next) setVisitedWorkspace(true);
    }
    window.addEventListener("hashchange", updateRoute);
    return () => window.removeEventListener("hashchange", updateRoute);
  }, []);

  useEffect(() => {
    function syncEmployee(event: StorageEvent) {
      if (event.key === employeeTokenKey || event.key === employeeIdKey || event.key === null) {
        setEmployeeId(localStorage.getItem(employeeTokenKey) ? localStorage.getItem(employeeIdKey) : null);
      }
    }
    window.addEventListener("storage", syncEmployee);
    return () => window.removeEventListener("storage", syncEmployee);
  }, []);

  function changeLocale(next: Locale) {
    setLocale(next);
    syncUsageLocale(next);
  }

  function clearEmployee() {
    localStorage.removeItem(employeeTokenKey);
    localStorage.removeItem(employeeIdKey);
    setEmployeeId(null);
    setLoginId("");
  }

  useEffect(() => {
    if (!employeeId || admin) return;
    let active = true;
    void api.employeeMe().catch((error) => {
      if (active && error instanceof ApiError && error.status === 401) clearEmployee();
    });
    return () => { active = false; };
  }, [employeeId, admin]);

  async function login(event: React.FormEvent) {
    event.preventDefault();
    if (!/^[0-9]{8}$/.test(loginId)) {
      setLoginError(t("请输入 8 位数字工号"));
      return;
    }
    setLoggingIn(true);
    setLoginError("");
    try {
      const session = await api.employeeLogin(loginId);
      localStorage.setItem(employeeTokenKey, session.token);
      localStorage.setItem(employeeIdKey, session.employee_id);
      setEmployeeId(session.employee_id);
    } catch (error) {
      setLoginError(errorText(error));
    } finally {
      setLoggingIn(false);
    }
  }

  return <>
    {visitedWorkspace && employeeId && <div hidden={admin}><Workbench key={employeeId} employeeId={employeeId} visible={!admin}
      onLocaleChange={changeLocale} onSwitchEmployee={() => { void api.employeeLogout().catch(() => {}); clearEmployee(); }} /></div>}
    {!admin && !employeeId && <main className="employee-login">
      <form className="card employee-login-card" onSubmit={login}>
        <label className="language-switch"><select aria-label="Language / 界面语言" value={locale} onChange={(event) => changeLocale(event.target.value as Locale)}>
          <option value="zh-CN">简体中文</option><option value="en">English</option>
        </select></label>
        <h1>{t("内容智能工作台")}</h1>
        <p>{t("无需验证，首次输入自动创建个人空间；同一工号跨次登录可找回全部历史项目与生成内容。")}</p>
        <label>{t("请输入 8 位数字工号")}<input type="text" inputMode="numeric" autoComplete="username" maxLength={8} value={loginId}
          onChange={(event) => setLoginId(event.target.value.replace(/[^0-9]/g, ""))} /></label>
        {loginError && <p role="alert">{loginError}</p>}
        <button className="primary" disabled={loggingIn}>{t("登录")}</button>
        <a href="#/admin" onClick={(event) => { event.preventDefault(); window.location.hash = "/admin"; }}>{t("管理员后台")}</a>
      </form>
    </main>}
    {admin && <AdminDashboard onLocaleChange={changeLocale} onReturn={() => { window.location.hash = ""; }} />}
  </>;
}

function Workbench({ visible, onLocaleChange, employeeId, onSwitchEmployee }: {
  visible: boolean; onLocaleChange: (locale: Locale) => void; employeeId: string; onSwitchEmployee: () => void;
}) {
  const locale = useLocale();
  const [view, setView] = useState<View>(() => window.location.hash === "#/settings" ? "settings" : "home");
  const [transferred, setTransferred] = useState<{ content: string; sourceIds: string[] }>();
  const currentView = useRef(view);
  currentView.current = view;
  const healthPhase = useRef("");
  const [usageTotal, setUsageTotal] = useState<number | null>(null);
  const usageRevision = useRef(0);

  useEffect(() => installUsageTracker(() => currentView.current, (total) => {
    usageRevision.current += 1;
    setUsageTotal(total);
  }, () => healthPhase.current), []);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    const revision = usageRevision.current;
    api.usageSummary().then((summary) => {
      if (current && usageRevision.current === revision && typeof summary?.total_uses === "number") {
        setUsageTotal(summary.total_uses);
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [visible]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerTrigger = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLElement>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { const saved = window.localStorage.getItem("cic.sidebar.collapsed"); return saved === null ? window.innerWidth <= 930 : saved === "true"; }
    catch { return false; }
  });
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const readSequence = useRef(0);
  const [sources, setSources] = useState<Source[]>([]);
  const [knowledgePolicy, setKnowledgePolicy] = useState<KnowledgePolicy>();
  const [systemPolicy, setSystemPolicy] = useState<SystemPolicy>();
  const [systemPolicyReady, setSystemPolicyReady] = useState(false);
  const [canvas, setCanvas] = useState<CanvasData | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [assets, setAssets] = useState<ContentAsset[]>([]);
  const assetReadSequence = useRef(0);
  const refreshAssets = useCallback(async (id: string) => {
    const sequence = ++assetReadSequence.current;
    const items = await api.listAssets(id);
    if (projectRef.current === id && sequence === assetReadSequence.current) setAssets(items);
  }, []);
  const [status, setStatus] = useState(t("正在连接本地工作台…"));
  const [busy, setBusy] = useState(false);
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const canvasRef = useRef<CanvasData | null>(null);
  const editRevision = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function setDirty(value: boolean) { dirtyRef.current = value; setDirtyState(value); }
  function installCanvas(value: CanvasData | null) { canvasRef.current = value; setCanvas(value); }
  const [canvasError, setCanvasError] = useState("");
  const saveSequence = useRef(0);
  const saveInFlight = useRef<Promise<CanvasData> | null>(null);

  const activeProject = projects.find((item) => item.id === projectId) ?? null;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  useEffect(() => {
    function showLinkedView() {
      const hash = window.location.hash;
      const target = studioViewFromHash(hash);
      if (target && isStudioView(target)) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
        void navigateRef.current(target);
      } else if (hash === "#/settings") {
        void navigateRef.current("settings");
      }
    }
    showLinkedView();
    window.addEventListener("hashchange", showLinkedView);
    return () => window.removeEventListener("hashchange", showLinkedView);
  }, []);
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    requestAnimationFrame(() => drawerTrigger.current?.focus());
  }, []);
  useEffect(() => {
    if (!drawerOpen) return;
    drawer.current?.focus();
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeDrawer();
    };
    const onResize = () => {
      if (window.innerWidth > 768) setDrawerOpen(false);
    };
    document.addEventListener("keydown", onEscape, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("resize", onResize);
    };
  }, [drawerOpen, closeDrawer]);
  useEffect(() => { try { window.localStorage.setItem("cic.sidebar.collapsed", String(sidebarCollapsed)); } catch { /* 私密窗口仍可折叠 */ } }, [sidebarCollapsed]);

  useEffect(() => {
    Promise.all([api.health(), api.listProjects()])
      .then(([health, projectItems]) => {
        healthPhase.current = health.phase ?? "";
        setProjects(projectItems);
        const active = projectItems.find((item) => item.status !== "archived");
        if (active) setProjectId(active.id);
        setStatus(t("工作台已就绪"));
      })
      .catch((error) => setStatus(t("无法连接后端：{0}", errorText(error))));
  }, []);

  useEffect(() => {
    setSystemPolicyReady(false);
    if (!visible) return;
    let active = true;
    Promise.resolve(api.systemPolicy?.()).then((policy) => { if (active) setSystemPolicy(policy); })
      .catch(() => {}).finally(() => { if (active) setSystemPolicyReady(true); });
    return () => { active = false; };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    api.knowledgePolicy().then((policy) => { if (active) setKnowledgePolicy(policy); })
      .catch((error) => { if (active && view === "settings") setStatus(errorText(error)); });
    api.listSources().then((items) => { if (active) setSources(items); })
      .catch((error) => { if (active) setStatus(errorText(error)); });
    return () => { active = false; };
  }, [visible, view]);

  useEffect(() => {
    if (!projectId) { installCanvas(null); setAssets([]); return; }
    if (view !== "canvas") return;
    if (canvas?.project_id === projectId && !canvasError) return;
    let active = true;
    setCanvasError("");
    api.getCanvas(projectId)
      .then((canvasData) => { if (active) { installCanvas(normalizeCanvas(canvasData)); setSelectedIds([]); setCanvasError(""); } })
      .catch((error) => { if (active) { setCanvasError(errorText(error)); setStatus(t("白板加载失败：{0}", errorText(error))); } });
    return () => { active = false; };
  }, [projectId, view]);

  useEffect(() => {
    if (!visible || view !== "content" || !projectId) return;
    let active = true;
    void refreshAssets(projectId).catch((error) => { if (active) setStatus(errorText(error)); });
    return () => { active = false; };
  }, [visible, view, projectId, refreshAssets]);

  useEffect(() => {
    if (!dirty || !canvas || !projectId) return;
    saveTimer.current = setTimeout(() => {
      void flushCanvas().then(() => setStatus(t("白板已自动保存")))
        .catch((error) => setStatus(t("自动保存失败：{0}", errorText(error))));
    }, 700);
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
  }, [canvas, dirty, projectId]);

  function changeCanvas(next: CanvasData, applyToCurrent?: (current: CanvasData) => CanvasData) {
    // 离开项目后的迟到回调不能覆盖当前项目。
    if (projectRef.current !== next.project_id) return;
    if (applyToCurrent) {
      const current = canvasRef.current;
      if (current?.project_id !== next.project_id) return;
      next = applyToCurrent(current);
      if (next === current) return;
    }
    editRevision.current += 1;
    installCanvas(next); setDirty(true);
  }

  async function flushCanvas() {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    while (dirtyRef.current && canvasRef.current) {
      if (saveInFlight.current) { await saveInFlight.current; continue; }
      const snapshot = canvasRef.current;
      const revision = editRevision.current;
      const pending = api.saveCanvas(snapshot.project_id, snapshot);
      saveInFlight.current = pending;
      try {
        const saved = await pending;
        if (canvasRef.current?.project_id === snapshot.project_id && editRevision.current === revision) {
          // 服务端可能合入刚生成的节点和连线；必须安装返回的完整图及新版本号。
          installCanvas(normalizeCanvas(saved)); setDirty(false);
        }
      } finally { if (saveInFlight.current === pending) saveInFlight.current = null; }
    }
  }

  async function refreshCanvas() {
    if (!projectId || projectRef.current !== projectId) return;
    ++saveSequence.current;
    // 所有入口共用串行保存，再读取完整图，避免旧定时器在读取后回写。
    await flushCanvas();
    if (projectRef.current !== projectId) return;
    const revision = editRevision.current;
    const sequence = ++readSequence.current;
    const read = api.getCanvas(projectId).then(async (canvasData) => {
      if (projectRef.current !== projectId || sequence !== readSequence.current) return;
      if (revision !== editRevision.current) {
        // 保存返回的完整白板会合入服务端资产关联，并保留刚更新的摘要或本地编辑。
        await flushCanvas();
        return;
      }
      installCanvas(normalizeCanvas(canvasData)); setDirty(false); setCanvasError("");
    });
    await Promise.all([read, refreshAssets(projectId)]);
  }

  async function openCanvas(id: string) {
    if (id !== projectId) {
      try { await flushCanvas(); } catch (error) { setStatus(t("切换项目前保存失败：{0}", errorText(error))); return; }
      ++saveSequence.current; installCanvas(null); setAssets([]); setSelectedIds([]); setProjectId(id);
    }
    if (id === projectId) await refreshCanvas();
    setView("canvas");
    if (id === projectId && canvasError) {
      try { await refreshCanvas(); } catch (error) { setCanvasError(errorText(error)); setStatus(t("白板加载失败：{0}", errorText(error))); }
    }
  }

  async function switchProject(id: string) {
    if (id === projectId) return;
    try { await flushCanvas(); ++saveSequence.current; installCanvas(null); setAssets([]); setSelectedIds([]); setProjectId(id); }
    catch (error) { setStatus(t("切换项目前保存失败：{0}", errorText(error))); }
  }

  async function navigate(requested: View) {
    const target = !SHOW_STUDIO_WORKBENCHES && isStudioView(requested) ? "home" : requested;
    try {
      if (target === "canvas" && projectId) { await openCanvas(projectId); return; }
      if (target === "research") { await openResearch(); return; }
      if (!dirtyRef.current && !saveInFlight.current) { setView(target); return; }
      await flushCanvas(); setView(target);
    } catch (error) { setStatus(errorText(error)); }
  }

  async function openResearch() {
    try { await flushCanvas(); setProjects(await api.listProjects()); setView("research"); }
    catch (error) { setStatus(t("打开快速研究失败：{0}", errorText(error))); }
  }

  async function createProject(idea: string, name: string, brief: string, binding: WikiBinding) {
    setBusy(true);
    try {
      const project = await api.createProject(idea, name, brief, binding);
      setProjects((current) => [project, ...current]);
      setProjectId(project.id);
      setView("research");
      setStatus(t("项目已创建，可直接开始快速研究"));
    } catch (error) { setStatus(errorText(error)); }
    finally { setBusy(false); }
  }

  async function archiveProject(project: Project) {
    try {
      if (project.id === projectId) await flushCanvas();
      const updated = await api.updateProject(project.id, { status: project.status === "archived" ? "active" : "archived" });
      setProjects((current) => current.map((item) => item.id === updated.id ? updated : item));
      if (project.id === projectId && updated.status === "archived") { setProjectId(projects.find((item) => item.id !== project.id && item.status !== "archived")?.id ?? ""); installCanvas(null); setSelectedIds([]); setAssets([]); }
      setStatus(updated.status === "archived" ? t("项目“{0}”已归档", project.name) : t("项目“{0}”已恢复", project.name));
    } catch (error) { setStatus(errorText(error)); }
  }

  async function deleteProject(project: Project) {
    if (!window.confirm(t("确定永久删除项目“{0}”及其研究、白板和内容资产吗？此操作不能撤销。建议先导出项目备份。", project.name))) return;
    try {
      ++saveSequence.current;
      if (saveInFlight.current) await saveInFlight.current;
      await api.deleteProject(project.id);
      const remaining = projects.filter((item) => item.id !== project.id);
      setProjects(remaining);
      if (project.id === projectId) { setProjectId(remaining.find((item) => item.status !== "archived")?.id ?? ""); installCanvas(null); setSelectedIds([]); setAssets([]); setDirty(false); }
      setStatus(t("项目“{0}”已删除", project.name));
    } catch (error) { setStatus(errorText(error)); }
  }

  function updateProjectInList(updated: Project) {
    setProjects((current) => current.map((item) => item.id === updated.id ? updated : item));
  }

  const content = (() => {
    if (view === "home") return <HomeView projects={projects} sources={sources} activeId={projectId} busy={busy} onCreate={createProject} onOpen={openCanvas} onArchive={archiveProject} onDelete={deleteProject} />;
    if (view === "research") return <ResearchView key={projectId} onConfigureSources={() => { void navigate("settings"); }} sources={sources} project={activeProject} busy={busy} setBusy={setBusy} setStatus={setStatus} beforeRun={flushCanvas} onProjectChanged={updateProjectInList} onBriefChanged={(updated) => { updateProjectInList(updated); installCanvas(null); setDirty(false); }} onDone={async (nodeIds) => { await refreshCanvas(); setSelectedIds(nodeIds); setView("canvas"); }} />;
    if (view === "canvas") return canvasError ? <div className="canvas-recovery"><strong>{t("白板加载失败")}</strong><p>{uiMessage(canvasError)}</p><button className="primary" onClick={() => { void refreshCanvas().catch((error) => setCanvasError(errorText(error))); }}>{t("重新读取白板")}</button></div> : <CanvasErrorBoundary key={projectId} onRetry={refreshCanvas}><CanvasView project={activeProject} sources={sources} onProjectChanged={updateProjectInList} canvas={canvas} selectedIds={selectedIds} setSelectedIds={setSelectedIds} onChange={changeCanvas} onRefresh={refreshCanvas} beforeGenerate={flushCanvas} setStatus={setStatus} /></CanvasErrorBoundary>;
    if (view === "content") return <AssetView project={activeProject} assets={assets} onChanged={refreshCanvas} onOpenNode={(id) => { setSelectedIds([id]); void openCanvas(projectId); }} setStatus={setStatus} />;
    if (SHOW_STUDIO_WORKBENCHES && isStudioView(view)) return <StudioView key={view} kind={view} sources={sources} project={activeProject}
      transferred={view === "review" ? transferred : undefined}
      onReview={(value) => { setTransferred(value); void navigate("review"); }} beforeBoard={flushCanvas}
      onBoard={async (id) => { await openCanvas(projectId); setSelectedIds([id]); }} />;
    if (!visible) return null;
    if (!systemPolicyReady) return <><PageHeader title={t("设置")} /><p role="status">{t("正在确认系统托管策略…")}</p></>;
    if (systemPolicy?.admin_managed_settings) return <><PageHeader title={t("设置")} /><section className="card settings-card">
      <p>{t("系统配置已由管理员托管，请前往管理后台。")}</p><a href="#/admin" onClick={(event) => {
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          window.location.hash = "/admin";
        }
      }}>{t("打开管理后台")}</a>
    </section></>;
    return <SettingsView sources={sources} setSources={setSources} setStatus={setStatus} policy={knowledgePolicy} />;
  })();

  const projectOptions = <>
    <option value="">{t("尚未选择")}</option>
    {projects.filter((project) => project.status !== "archived").map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}
  </>;
  return <div className={`app-shell${sidebarCollapsed ? " sidebar-collapsed" : ""}${drawerOpen ? " drawer-open" : ""}`}>
    <header className="mobile-topbar" inert={drawerOpen}>
      <button type="button" ref={drawerTrigger} className="mobile-menu" aria-label={t("打开导航菜单")} aria-expanded={drawerOpen} aria-controls="global-sidebar" onClick={() => setDrawerOpen(true)}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
      </button>
      <strong>{t("内容智能工作台")}</strong>
      <select aria-label={t("当前项目")} value={projectId} onChange={(event) => { void switchProject(event.target.value); }}>{projectOptions}</select>
    </header>
    {drawerOpen && <div className="sidebar-scrim" aria-hidden="true" onClick={closeDrawer} />}
    <aside className="sidebar" id="global-sidebar" ref={drawer} tabIndex={-1}>
      <div className="sidebar-tools"><label className="language-switch"><select aria-label="Language / 界面语言" value={locale} onChange={(event) => onLocaleChange(event.target.value as Locale)}><option value="zh-CN">简体中文</option><option value="en">English</option></select></label><button type="button" className="mobile-menu sidebar-close" aria-label={t("关闭侧边栏")} onClick={closeDrawer}><span aria-hidden="true">×</span></button><button type="button" className="sidebar-toggle" aria-label={sidebarCollapsed ? t("展开侧边栏") : t("折叠侧边栏")} title={sidebarCollapsed ? t("展开侧边栏") : t("折叠侧边栏")} aria-expanded={!sidebarCollapsed} onClick={() => setSidebarCollapsed((value) => !value)}><span aria-hidden="true">{sidebarCollapsed ? "»" : "«"}</span></button></div>
      <div className="brand"><span className="brand-mark">{t("智")}</span><div><strong>{t("内容智能工作台")}</strong></div></div>
      <nav aria-label={t("主要导航")}>{NAV.filter(({ id }) => (SHOW_STUDIO_WORKBENCHES || !isStudioView(id)) && (id !== "settings" || !systemPolicy?.admin_managed_settings)).map((item) => <button data-usage-action={`nav_${item.id}`} aria-label={t(item.label)} title={t(item.label)} aria-current={view === item.id ? "page" : undefined} className={view === item.id ? "active" : ""} key={item.id} onClick={() => { if (drawerOpen) closeDrawer(); if (item.id === "review") setTransferred(undefined); void navigate(item.id); }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={item.icon} /></svg><b>{t(item.label)}</b>
      </button>)}</nav>
      <div className="sidebar-project">
        <label htmlFor="global-project">{t("当前项目")}</label>
        <select id="global-project" value={projectId} onChange={(event) => { void switchProject(event.target.value); }}>
          {projectOptions}
        </select>
      </div>
      <div className="system-status"><i className={status.includes(t("失败")) || status.includes(t("无法")) ? "bad" : ""} />{uiMessage(status)}</div>
      <div className="sidebar-employee"><span>{t("工号 {0}", employeeId)}</span>
        <button className="secondary" onClick={onSwitchEmployee}>{t("切换工号")}</button></div>
      <div className="sidebar-usage-bar" data-usage-ignore="1">
        <span className="sidebar-usage-badge">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19h16M7 15v-4m5 4V8m5 7V5" /></svg>
          <span>{t("累计使用 {0}", usageTotal?.toLocaleString(locale) ?? "-")}</span>
        </span>
        <a href="#/admin" className="sidebar-admin-link" data-usage-ignore="1" aria-label={t("使用统计后台")} title={t("使用统计后台")} onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          // A cloud build's base tag can otherwise reload the page when the entry URL has no trailing slash.
          event.preventDefault();
          window.location.hash = "/admin";
        }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-3 7-9V6l-7-3-7 3v6c0 6 7 9 7 9ZM9 13l2 2 4-5" /></svg>
        </a>
      </div>
    </aside>
    <main className={view === "canvas" ? "workspace workspace-canvas" : "workspace"} inert={drawerOpen}>{content}</main>
  </div>;
}

function PageHeader({ title, actions }: { title: string; actions?: React.ReactNode }) {
  return <header className="page-header"><div><h1>{title}</h1></div>{actions && <div className="header-actions">{actions}</div>}</header>;
}

function EmptyProject() {
  return <div className="empty-state"><strong>{t("请先创建或选择一个项目")}</strong><p>{t("项目会保存想法、研究、白板节点和最终内容资产。")}</p></div>;
}

function HomeView({ projects, sources, activeId, busy, onCreate, onOpen, onArchive, onDelete }: {
  projects: Project[]; sources: Source[]; activeId: string; busy: boolean;
  onCreate: (idea: string, name: string, brief: string, binding: WikiBinding) => void; onOpen: (id: string) => void;
  onArchive: (project: Project) => void; onDelete: (project: Project) => void;
}) {
  const [idea, setIdea] = useState(""); const [name, setName] = useState(""); const [brief, setBrief] = useState("");
  const [binding, setBinding] = useState<WikiBinding>({});
  return <>
    <PageHeader title={t("项目")} />
    <section className="hero-create card">
      <textarea aria-label={t("研究主题")} value={idea} onChange={(event) => setIdea(event.target.value)} placeholder={t("例如：人工智能数据中心的电力问题，正在带来哪些新的内容机会？")} />
      <div className="create-details"><input aria-label={t("项目名称（可选）")} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("项目名称（可选）")} /><input aria-label={t("内容简报")} value={brief} onChange={(event) => setBrief(event.target.value)} placeholder={t("受众、目标或限制条件（可选）")} /></div>
      {enabledWikis(sources).length > 0 && <WikiBindingFields sources={sources} value={binding} disabled={busy} onChange={setBinding} />}
      <button data-usage-action="create_project" className="primary large" disabled={busy || idea.trim().length < 2} onClick={() => onCreate(idea, name, brief, binding)}>{t("创建项目并开始探索")}</button>
    </section>
    <section className="section-block"><div className="section-title"><h2>{t("最近项目")}</h2><span>{projects.filter((item) => item.status !== "archived").length}  {t("个进行中 ·")} {projects.filter((item) => item.status === "archived").length}  {t("个已归档")}</span></div>
      <div className="project-grid">{projects.filter((item) => item.status !== "archived").map((project) => <article className={`project-card ${activeId === project.id ? "current" : ""}`} key={project.id}>
        <button data-usage-action="open_project" className="project-card-main" onClick={() => onOpen(project.id)}><span className="project-state">{t("进行中")}</span><h3>{project.name}</h3>{project.idea !== project.name && <p>{project.idea}</p>}<small>{t("更新于")} {new Date(project.updated_at).toLocaleString(getLocale())}</small></button>
        <div className="project-card-actions"><button className="secondary" onClick={() => onArchive(project)}>{t("归档")}</button><button className="text-button danger" onClick={() => onDelete(project)}>{t("删除")}</button></div>
      </article>)}{!projects.length && <div className="empty-state"><strong>{t("还没有项目")}</strong><p>{t("上方输入一句想法即可创建。")}</p></div>}</div>
      {projects.some((item) => item.status === "archived") && <details className="archived-projects"><summary>{t("已归档项目（")}{projects.filter((item) => item.status === "archived").length}）</summary><div className="project-grid">{projects.filter((item) => item.status === "archived").map((project) => <article className="project-card" key={project.id}><span className="project-state">{t("已归档")}</span><h3>{project.name}</h3><p>{project.idea}</p><div className="project-card-actions"><button className="secondary" onClick={() => onArchive(project)}>{t("恢复项目")}</button><button className="text-button danger" onClick={() => onDelete(project)}>{t("删除")}</button></div></article>)}</div></details>}
    </section>
  </>;
}

function ResearchView({ onConfigureSources, sources, project, busy, setBusy, setStatus, beforeRun, onProjectChanged, onBriefChanged, onDone }: { onConfigureSources: () => void; sources: Source[]; project: Project | null; busy: boolean; setBusy: (value: boolean) => void; setStatus: (value: string) => void; beforeRun: () => Promise<void>; onProjectChanged: (project: Project) => void; onBriefChanged: (project: Project) => void; onDone: (nodeIds: string[]) => Promise<void> }) {
  const [selectedSource, setSelectedSource] = useState<string>(); const [query, setQuery] = useState(project?.idea ?? ""); const [count, setCount] = useState("20");
  const [brief, setBrief] = useState(project?.brief ?? "");
  const [savingBrief, setSavingBrief] = useState(false);
  const [briefMessage, setBriefMessage] = useState("");
  const [job, setJob] = useState<ResearchJob | null>(null);
  const followSequence = useRef(0);
  const [modelId, setModelId] = useState("");
  const models = useTaskModels(job?.failover_notice || job?.status);
  const [history, setHistory] = useState<ResearchRun[]>([]);
  const wikis = enabledWikis(sources);
  const bound = boundWikiIds(project);
  const sourceId = selectedSource ?? (project?.default_source_id || bound[0] || wikis[0]?.id || "");
  const sourceAvailable = wikis.some((source) => source.id === sourceId);
  useEffect(() => { if (project) { setQuery(project.idea); setBrief(project.brief); setBriefMessage(""); } }, [project?.id]);
  useEffect(() => {
    if (!project?.id) { setHistory([]); return; }
    let active = true;
    api.listRuns(project.id).then((runs) => {
      if (active) setHistory(runs.filter((run) => run.action === "quick_research"));
    }).catch((error) => { if (active) setStatus(t("读取研究历史失败：{0}", errorText(error))); });
    return () => { active = false; };
  }, [project?.id, setStatus]);
  if (!project) return <><PageHeader title={t("快速研究")} /><EmptyProject /></>;
  const activeProject = project;
  async function persistBrief(flush = true) {
    if (flush) await beforeRun();
    const text = brief.trim();
    if (text !== activeProject.brief) {
      const updated = await api.updateProject(activeProject.id, { brief: text });
      onBriefChanged(updated); setBrief(updated.brief);
    }
    setBriefMessage(text ? t("简报已保存并同步到白板，研究将使用这些创作要求") : t("简报留空，将直接围绕研究问题展开"));
  }
  async function saveBrief() {
    setSavingBrief(true); setBriefMessage(t("正在保存简报…"));
    try { await persistBrief(); } catch (error) { setBriefMessage(t("简报保存失败：{0}", errorText(error))); }
    finally { setSavingBrief(false); }
  }
  async function deleteHistory(item: ResearchRun) {
    if (!window.confirm(t("仅删除这条研究历史记录？已生成的白板节点和证据会保留。"))) return;
    try { await api.deleteResearchRun(activeProject.id, item.id); setHistory((current) => current.filter((run) => run.id !== item.id)); setStatus(t("已删除研究记录，白板节点保留")); }
    catch (error) { setStatus(t("删除研究记录失败：{0}", errorText(error))); }
  }
  async function saveWiki() {
    setBusy(true);
    try {
      const updated = await api.updateProject(activeProject.id, {
        default_source_id: sourceId, source_ids: bound.length > 1 ? [...new Set([...bound, sourceId])] : [sourceId],
      });
      onProjectChanged(updated);
      setSelectedSource(undefined);
      setStatus(t("项目知识库已保存"));
    } catch (error) { setStatus(errorText(error)); }
    finally { setBusy(false); }
  }
  async function run() { if (!sourceAvailable || !query.trim()) return; setBusy(true); setStatus(t("研究任务已启动，可在进度框查看当前阶段"));
    const sequence = ++followSequence.current;
    try {
      if (!count.trim() || !Number.isInteger(Number(count)) || Number(count) < 3 || Number(count) > 20) throw new Error(t("研究发现数量请输入 3–20 的整数"));
      await beforeRun();
      await persistBrief(false);
      await follow(await (modelId
        ? api.startQuickResearch(activeProject.id, sourceId, query, Number(count), true, modelId)
        : api.startQuickResearch(activeProject.id, sourceId, query, Number(count), true)), sequence);
    }
    catch (error) { if (sequence === followSequence.current) setStatus(errorText(error)); }
    finally { if (sequence === followSequence.current) setBusy(false); }
  }
  async function follow(current: ResearchJob, sequence: number) {
    if (sequence !== followSequence.current) return;
    setJob(current);
    while (current.status === "running") {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
      current = await api.researchJob(current.job_id);
      if (sequence !== followSequence.current) return;
      setJob(current);
    }
    if (current.status === "paused" || current.status === "cancelled") return;
    if (current.status === "failed") throw new Error(current.error || current.detail || t("研究任务失败"));
    setStatus(current.result?.message || t("研究完成"));
    api.listRuns(activeProject.id)
      .then((runs) => setHistory(runs.filter((item) => item.action === "quick_research")))
      .catch((error) => setStatus(t("读取研究历史失败：{0}", errorText(error))));
    await onDone(current.result?.nodes.map((node) => node.id) ?? []);
  }
  async function resume(id: string) {
    if (!job) return;
    const sequence = ++followSequence.current;
    setBusy(true);
    try {
      if (job.status === "running") setJob(await api.pauseResearchJob(job.job_id));
      await follow(await api.resumeResearchJob(job.job_id, id), sequence);
    }
    catch (error) { setStatus(errorText(error)); }
    finally { setBusy(false); }
  }
  async function continueWaiting(seconds: number) {
    if (!job) return;
    const wasRunning = job.status === "running";
    try {
      const updated = await api.continueResearchWait(job.job_id, seconds);
      if (wasRunning) setJob(updated);
      else {
        setBusy(true);
        await follow(updated, ++followSequence.current);
      }
    } catch (error) { setStatus(errorText(error)); }
    finally { if (!wasRunning) setBusy(false); }
  }
  return <><PageHeader title={t("快速研究")} />
    <section className="research-layout"><div className="card research-form"><div className="field"><label htmlFor="research-question">{t("研究问题")}</label><textarea id="research-question" value={query} onChange={(e) => setQuery(e.target.value)} /></div>
      <div className="research-brief"><div className="section-title"><div className="heading-with-info"><h3>{t("内容简报")}</h3><InfoTip>{t("保存后会显示在白板「01 输入与简报」的「内容简报」节点；开始研究时自动保存，并作为研究与后续内容创作的要求。")}</InfoTip></div><button type="button" className="text-button" disabled={busy || savingBrief || !!brief.trim()} onClick={() => setBrief(t("目标受众：\n传播目标：\n输出形式：\n核心关注：\n语气与限制："))}>{t("插入简报模板")}</button></div><label>{t("受众、目标与创作要求（可选）")}<textarea value={brief} maxLength={5000} rows={6} disabled={busy || savingBrief} onChange={(event) => { setBrief(event.target.value); setBriefMessage(t("简报有修改，开始研究时会自动保存，也可单独保存")); }} /></label><button type="button" className="secondary" disabled={busy || savingBrief} onClick={saveBrief}>{savingBrief ? t("正在保存…") : t("保存简报")}</button>{briefMessage && <p role="status" className="brief-feedback">{briefMessage}</p>}</div>
      <div className="field"><label htmlFor="research-source">{t("内部知识源")}</label>
        <select id="research-source" disabled={!wikis.length || busy} value={sourceId} onChange={(event) => setSelectedSource(event.target.value)}>
          {!sourceAvailable && <option value={sourceId} disabled>{sourceId ? t("所选知识库不存在或已停用，请重新选择") : t("尚未添加知识源")}</option>}
          {wikis.map((source) => <option value={source.id} key={source.id}>{wikiLabel(source)}</option>)}
        </select>
        {wikis.length > 0 ? <button type="button" className="secondary" disabled={busy || savingBrief || !sourceAvailable || sourceId === project.default_source_id} onClick={saveWiki}>{t("保存为项目默认 Wiki")}</button>
          : <button type="button" className="secondary" onClick={onConfigureSources}>{t("查看知识源")}</button>}
      </div>
      <div className="inline-fields"><label>{t("研究发现数量")} (3–20)<input type="number" min="3" max="20" aria-label={t("研究发现数量")} value={count} onChange={(e) => setCount(normalizeNumber(e.target.value))} /></label><InfoTip>{t("可填 3–20 条，默认 20 条。数量越多，研究耗时越长；证据不足时会少于目标数量，不凑数。另生成三条内容方向。")}</InfoTip></div>
      <TaskModelPicker models={models} value={modelId} onChange={setModelId} disabled={busy} />
      <button data-usage-action="start_research" className="primary large" disabled={busy || savingBrief || !sourceAvailable || !query.trim() || !count.trim() || !Number.isInteger(Number(count)) || Number(count) < 3 || Number(count) > 20} onClick={run}>{busy ? t("正在研究…") : t("开始快速研究")}</button>
      {job && <div className={`research-progress ${job.status}`} aria-live="polite"><div className="progress-heading"><div><small>{job.status === "failed" ? t("任务失败") : job.status === "completed" ? t("任务完成") : t("实时研究进度")}</small><strong>{uiMessage(job.phase)}</strong></div><b>{Math.round(job.progress)}%</b></div><div className="progress-track"><i style={{ width: `${Math.max(2, job.progress)}%` }} /></div><p>{uiMessage(job.detail)}</p>
        {job.failover_notice && <p>{job.failover_notice}</p>}
        {job.status === "running" && <><ModelWait seconds={job.wait_seconds} canPause />
          {job.awaiting_wait && <ContinueWaitActions job={job} onContinue={continueWaiting} />}
          {(job.progress < 72 || job.awaiting_wait) && <button className="secondary" onClick={() => { void api.pauseResearchJob(job.job_id).then(setJob).catch((error) => setStatus(errorText(error))); }}>{t(job.awaiting_wait ? "暂停并换模型" : "暂停")}</button>}
          <button className="secondary" onClick={() => { void api.cancelResearchJob(job.job_id).then(setJob).catch((error) => setStatus(errorText(error))); }}>{t("取消")}</button></>}
        {(job.status === "paused" || job.status === "failed") && <button className="secondary" onClick={() => void continueWaiting(300)}>{t("从断点继续")}</button>}
        {(job.status === "failed" || job.status === "paused"
          || (job.status === "running" && job.progress < 72 && job.failover_notice)) &&
          <ResumeWithModel models={models} current={job.provider?.id} pending={busy && job.status !== "running"} onResume={(id) => void resume(id)} />}
      </div>}</div>
    </section>
    <section className="research-history" aria-label={t("历史研究")}><div className="section-title"><h2>{t("历史研究")}</h2><span>{t("当前项目 ·")} {history.length}  {t("次")}</span></div>
      {history.length ? <div className="research-history-list">{history.map((item) => <article className="research-history-item" key={item.id}>
        <div className="research-history-main"><div className="research-history-meta"><span className={`run-status ${item.status}`}>{item.status === "completed" ? t("已完成") : item.status === "failed" ? t("失败") : t("进行中")}</span><time dateTime={item.created_at}>{new Date(item.completed_at || item.created_at).toLocaleString(getLocale())}</time></div>
          <h3>{item.prompt || t("未命名研究")}</h3><p>{item.status === "failed" ? item.error || t("研究失败") : t("已生成 {0} 个白板节点{1}", item.output_node_ids?.length ?? 0, item.model_name ? ` · ${item.model_name}` : "")}</p></div>
        <div className="research-history-actions"><button className="secondary" disabled={item.status !== "completed" || !item.output_node_ids?.length} onClick={() => onDone(item.output_node_ids)}>{t("查看白板节点")}</button><button className="secondary danger" disabled={item.status === "running"} onClick={() => deleteHistory(item)}>{t("删除记录")}</button></div>
      </article>)}</div> : <div className="empty-state"><strong>{t("还没有历史研究")}</strong><p>{t("完成一次快速研究后，可在这里返回查看生成的白板节点。")}</p></div>}
    </section></>;
}
