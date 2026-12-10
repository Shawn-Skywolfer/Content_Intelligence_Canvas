import { beforeEach as resetTestLanguage } from "vitest";
import { setLocale as setTestLocale } from "./i18n";
resetTestLanguage(() => { setTestLocale("zh-CN"); localStorage.setItem("cic.employee_id", "10000001"); localStorage.setItem("cic.employee_token", "employee-fixture"); });
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { api } from "./api";
import type { CanvasData, CanvasNode, ContentAsset, Project, ResearchRun, Provider, Source } from "./api";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const project: Project = {
  id: "historical", name: "AIDC 液冷研究", idea: "AIDC 一定要使用液冷吗？", brief: "",
  status: "active", created_at: "2026-09-23T00:00:00Z", updated_at: "2026-09-23T00:00:00Z",
};
const resultIds = Array.from({ length: 9 }, (_, index) => `result-${index}`);
const nodes: CanvasNode[] = resultIds.map((id, index) => ({
  id, type: "insight", title: `研究结果 ${index + 1}`, body: `第 ${index + 1} 条结论`,
  status: "exploring", locked: false, x: index % 3 * 350, y: Math.floor(index / 3) * 240,
  width: 310, height: 190, metadata: {}, created_by: "research",
}));
const canvas: CanvasData = {
  id: "canvas", project_id: project.id, nodes, edges: [],
  viewport: { x: 0, y: 0, zoom: 1 }, updated_at: "",
};
const run: ResearchRun = {
  id: "run-1", project_id: project.id, action: "quick_research", prompt: project.idea,
  input_node_ids: [], output_node_ids: resultIds, status: "completed",
  provider_name: null, model_name: null, error: null,
  created_at: "2026-09-23T00:00:00Z", completed_at: "2026-09-23T00:02:00Z",
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const wikiSources: Source[] = [
  { id: "cooling", name: "液冷 Wiki", connector_type: "local_vault", root_path: "/cooling", enabled: true, parse_status: "pending" },
  { id: "power", name: "供电 Wiki", connector_type: "local_vault", root_path: "/power", enabled: true, parse_status: "ready", article_count: 120, ai_summary: "供电与电能变换" },
  { id: "hidden", name: "已停用 Wiki", connector_type: "local_vault", root_path: "/hidden", enabled: false, parse_status: "ready" },
];

describe("项目知识库与托管设置", () => {
  it("仅展示核心导航与设置，并将旧撰写和审核链接返回项目", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "knowledgePolicy").mockResolvedValue({ admin_managed_knowledge: false, server_mode: true });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    window.history.replaceState(null, "", "/#/compose");
    const view = render(<App />);
    const nav = within(view.getByRole("navigation", { name: "主要导航" }));
    expect(nav.getAllByRole("button").map((button) => button.getAttribute("aria-label")))
      .toEqual(["项目", "快速研究", "内容白板", "内容资产", "设置"]);
    expect(await view.findByLabelText("研究主题")).toBeTruthy();
    expect(window.location.hash).toBe("");

    fireEvent.click(nav.getByRole("button", { name: "内容资产" }));
    expect(await view.findByText("请先选择项目")).toBeTruthy();
    window.history.replaceState(null, "", "/#review");
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(await view.findByLabelText("研究主题")).toBeTruthy();
    expect(window.location.hash).toBe("");
  });

  it("创建时绑定 Wiki，快速研究默认使用项目 Wiki 并允许切换绑定", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "knowledgePolicy").mockResolvedValue({ admin_managed_knowledge: true, server_mode: true });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue(wikiSources);
    vi.spyOn(api, "listRuns").mockResolvedValue([]);
    const create = vi.spyOn(api, "createProject").mockImplementation(async (idea, _name, _brief, binding) => ({ ...project, idea, ...binding }));
    const update = vi.spyOn(api, "updateProject").mockImplementation(async (_id, values) => ({ ...project, ...values }));
    const view = render(<App />);
    const selector = await view.findByLabelText("默认 Wiki") as HTMLSelectElement;
    expect([...selector.options].map((option) => option.value)).toEqual(["", "power", "cooling"]);
    fireEvent.change(selector, { target: { value: "cooling" } });
    fireEvent.change(view.getByLabelText("研究主题"), { target: { value: "冷却研究主题" } });
    fireEvent.click(view.getByRole("button", { name: "创建项目并开始探索" }));
    const research = await view.findByLabelText("内部知识源") as HTMLSelectElement;
    expect(create).toHaveBeenCalledWith("冷却研究主题", "", "", { default_source_id: "cooling", source_ids: ["cooling"] });
    expect(research.value).toBe("cooling");
    fireEvent.change(research, { target: { value: "power" } });
    fireEvent.click(view.getByRole("button", { name: "保存为项目默认 Wiki" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(project.id, { default_source_id: "power", source_ids: ["power"] }));
    expect(await view.findByText("项目知识库已保存")).toBeTruthy();
    expect(research.value).toBe("power");
  });

  it("托管模式的知识源设置只展示启用且就绪的 Wiki", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue(wikiSources);
    vi.spyOn(api, "knowledgePolicy").mockResolvedValue({ admin_managed_knowledge: true, server_mode: true });
    vi.spyOn(api, "listProviders").mockResolvedValue([]);
    vi.spyOn(api, "activeProvider").mockResolvedValue({ provider_id: null, model_name: null });
    vi.spyOn(api, "getSecurity").mockResolvedValue({ protect_internal_data: true });
    vi.spyOn(api, "listContentFormats").mockResolvedValue([]);
    const view = render(<App />);
    fireEvent.click(view.getByRole("button", { name: "设置" }));
    expect(await view.findByText("供电 Wiki（已就绪 · 120 词条）")).toBeTruthy();
    expect(view.getByText("供电与电能变换")).toBeTruthy();
    expect(view.getByRole("link", { name: "打开管理后台" }).getAttribute("href")).toBe("#/admin");
    expect(view.queryByText(/液冷 Wiki|已停用 Wiki/)).toBeNull();
    expect(view.queryByLabelText(/上传 Wiki ZIP|本地知识库文件夹路径/)).toBeNull();
    expect(view.queryByRole("button", { name: /移除|刷新知识库|添加知识源/ })).toBeNull();
  });
});

describe("历史研究与项目入口", () => {
  it("全局侧边栏可折叠、跨页面保留并在重新打开后记住状态", async () => {
    window.localStorage.setItem("cic.sidebar.collapsed", "false");
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    let view = render(<App />);
    fireEvent.click(view.getByRole("button", { name: "折叠侧边栏" }));
    expect(view.container.querySelector(".app-shell.sidebar-collapsed")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "快速研究" }));
    await waitFor(() => expect(view.getByText("请先创建或选择一个项目")).toBeTruthy());
    expect(view.container.querySelector(".app-shell.sidebar-collapsed")).toBeTruthy();
    view.unmount();
    view = render(<App />);
    expect(view.getByRole("button", { name: "展开侧边栏" })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "展开侧边栏" }));
    expect(view.container.querySelector(".app-shell.sidebar-collapsed")).toBeNull();
    view.unmount(); window.localStorage.removeItem("cic.sidebar.collapsed");
  });
  it("快速研究提供简报保存入口，开始研究前保存最新要求并在白板中显示", async () => {
    const source = { id: "wiki", name: "本地 Wiki", root_path: "D:\\Wiki", connector_type: "local_vault", enabled: true };
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([project]);
    vi.spyOn(api, "listSources").mockResolvedValue([source]);
    vi.spyOn(api, "listRuns").mockResolvedValue([]);
    vi.spyOn(api, "listAssets").mockResolvedValue([]);
    vi.spyOn(api, "listMagicJobs").mockResolvedValue([]);
    const update = vi.spyOn(api, "updateProject").mockImplementation(async (_id, values) => ({ ...project, ...values }));
    const start = vi.spyOn(api, "startQuickResearch").mockImplementation(async () => {
      expect(update).toHaveBeenLastCalledWith(project.id, { brief: "面向技术决策者，比较 TCO" });
      return { job_id: "research", project_id: project.id, status: "completed", progress: 100, phase: "完成", detail: "研究已完成", result: { nodes: [], run_id: "r", used_llm: true, message: "研究完成" } };
    });
    vi.spyOn(api, "getCanvas").mockResolvedValue({ ...canvas, nodes: [{ ...nodes[0], id: "brief", type: "brief", title: "内容简报", body: "面向技术决策者，比较 TCO", summary: "面向技术决策者，比较 TCO" }] });
    const view = render(<App />);
    await waitFor(() => expect(view.getByRole("button", { name: /AIDC 液冷研究/ })).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: "快速研究" }));
    await waitFor(() => expect(view.getByLabelText("受众、目标与创作要求（可选）")).toBeTruthy());
    const count = view.getByLabelText("研究发现数量") as HTMLInputElement;
    expect(count.value).toBe("20");
    expect(count.max).toBe("20");
    expect(view.queryByText(/数量越多，研究耗时越长/)).toBeNull();
    const countHelp = count.closest(".inline-fields")!.querySelector("button")!;
    fireEvent.focus(countHelp);
    expect(view.getByRole("tooltip").textContent).toContain("数量越多，研究耗时越长");
    fireEvent.keyDown(countHelp, { key: "Escape" });
    fireEvent.blur(countHelp);
    fireEvent.change(count, { target: { value: "21" } });
    expect((view.getByRole("button", { name: "开始快速研究" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(count, { target: { value: "" } });
    expect(count.value).toBe("");
    fireEvent.change(count, { target: { value: "20" } });
    const brief = view.getByLabelText("受众、目标与创作要求（可选）");
    fireEvent.change(brief, { target: { value: "第一版创作要求" } });
    fireEvent.click(view.getByRole("button", { name: "保存简报" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(project.id, { brief: "第一版创作要求" }));
    await waitFor(() => expect(view.getByText(/简报已保存并同步到白板/)).toBeTruthy());
    fireEvent.change(brief, { target: { value: "面向技术决策者，比较 TCO" } });
    fireEvent.click(view.getByRole("button", { name: "开始快速研究" }));
    await waitFor(() => expect(start).toHaveBeenCalledWith(project.id, "wiki", project.idea, 20, true));
    await waitFor(() => expect(view.container.querySelector(".flow-card-expand")).toBeTruthy());
    fireEvent.click(view.container.querySelector(".flow-card-expand")!);
    expect(view.getByRole("dialog", { name: "内容简报的完整内容" }).textContent).toContain("面向技术决策者，比较 TCO");
    view.unmount();
  });
  it("调用设置保持可见，低频工具独立折叠，修改后保留已有配置字段", async () => {
    const provider: Provider = { id: "p1", name: "DeepSeek", protocol: "openai_compatible", base_url: "https://example.org/v1", model_name: "deepseek-flash", enabled: true, is_external: true, temperature: .3, max_tokens: 3000, timeout_seconds: 60, extra: {}, has_api_key: true, has_proxy_password: false, created_at: "", updated_at: "" };
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "listProviders").mockResolvedValue([provider]);
    vi.spyOn(api, "activeProvider").mockResolvedValue({ provider_id: "p1", model_name: provider.model_name });
    vi.spyOn(api, "getSecurity").mockResolvedValue({ protect_internal_data: true });
    vi.spyOn(api, "listContentFormats").mockResolvedValue([]);
    vi.spyOn(api, "getMcpSearch").mockResolvedValue({ name: "Tavily", url: "https://example.org/mcp", tool_name: "search", enabled: false, has_api_key: false, network_mode: "auto", proxy_url: "", proxy_username: "", has_proxy_password: false });
    const save = vi.spyOn(api, "saveProvider").mockResolvedValue({ ...provider, max_tokens: 393216 });
    const view = render(<App />);
    fireEvent.click(view.getByRole("button", { name: "设置" }));
    fireEvent.click(await view.findByRole("tab", { name: "大模型与代理" }));
    // 初始表单也有 3000，必须等待已有模型载入后再编辑，避免测试与异步初始化竞争。
    await waitFor(() => expect((view.getByLabelText("当前调用模型") as HTMLInputElement).value).toBe(provider.model_name));
    await waitFor(() => expect(view.getByDisplayValue("3000")).toBeTruthy());
    const input = view.getByLabelText("最大输出 token") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "393216" } });
    expect(input.value).toBe("393216");
    const context = view.getByLabelText("模型上下文窗口（token）") as HTMLInputElement;
    expect(context.value).toBe("262144");
    fireEvent.change(context, { target: { value: "393216" } });
    const testDetails = view.getByText("短文本测试").closest("details")!;
    const quotaDetails = view.getByText("供应商额度").closest("details")!;
    expect(testDetails.open).toBe(false);
    expect(quotaDetails.open).toBe(false);
    fireEvent.click(view.getByText("供应商额度"));
    expect(quotaDetails.open).toBe(true);
    expect(testDetails.open).toBe(false);
    fireEvent.change(view.getByLabelText("额度查询接口（可选）"), { target: { value: "https://example.org/balance" } });
    fireEvent.change(view.getByLabelText("额度字段路径"), { target: { value: "data.balance" } });
    expect((view.getByRole("button", { name: "刷新额度" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.queryByLabelText("思考强度")).toBeNull();
    fireEvent.change(view.getByLabelText("思考模式"), { target: { value: "effort" } });
    fireEvent.change(view.getByLabelText("思考强度"), { target: { value: "high" } });
    const stream = view.getByRole("checkbox", { name: "实时显示模型输出" }) as HTMLInputElement;
    fireEvent.click(stream);
    expect(stream.checked).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      max_tokens: 393216, context_window: 393216,
      extra: expect.objectContaining({
        reasoning_mode: "effort", reasoning_effort: "high", stream_output: true,
        quota_url: "https://example.org/balance", quota_json_path: "data.balance",
      }),
    })));
    await waitFor(() => expect(view.getByText("配置已保存")).toBeTruthy());
    view.unmount();
  });
  it("模型配置可删除，真实测试的空文本被明确判为失败", async () => {
    const provider: Provider = { id: "p1", name: "DeepSeek", protocol: "openai_compatible", base_url: "https://example.org/v1", model_name: "reasoner", enabled: true, is_external: true, temperature: .3, max_tokens: 3000, timeout_seconds: 60, extra: {}, has_api_key: true, has_proxy_password: false, created_at: "", updated_at: "" };
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "listProviders").mockResolvedValueOnce([provider]).mockResolvedValueOnce([]);
    vi.spyOn(api, "activeProvider").mockResolvedValueOnce({ provider_id: provider.id, model_name: provider.model_name }).mockResolvedValueOnce({ provider_id: null, model_name: null });
    vi.spyOn(api, "getSecurity").mockResolvedValue({ protect_internal_data: true });
    vi.spyOn(api, "listContentFormats").mockResolvedValue([]);
    vi.spyOn(api, "getMcpSearch").mockResolvedValue({ name: "Tavily", url: "https://example.org/mcp", tool_name: "search", enabled: false, has_api_key: false, network_mode: "auto", proxy_url: "", proxy_username: "", has_proxy_password: false });
    vi.spyOn(api, "startProviderTest").mockResolvedValue({ job_id: "job", provider_id: "p1", status: "running", phase: "正在连接", started_at: Date.now() / 1000, elapsed_seconds: 0, result: null });
    vi.spyOn(api, "providerTestJob").mockResolvedValue({ job_id: "job", provider_id: "p1", status: "completed", phase: "真实模型测试失败", started_at: Date.now() / 1000, elapsed_seconds: 1, result: { status: "failed", capability_test: false, reachable: true, http_status: 200, message: "只有思考内容", finish_reason: "length" } });
    const deleted = vi.spyOn(api, "deleteProvider").mockResolvedValue();
    vi.stubGlobal("confirm", () => true);
    const view = render(<App />);
    fireEvent.click(view.getByRole("button", { name: "设置" }));
    fireEvent.click(await view.findByRole("tab", { name: "大模型与代理" }));
    fireEvent.click(view.getByText("短文本测试"));
    // 按钮在配置加载前已存在，但尚不可操作；等待已有模型完成初始化。
    await waitFor(() => expect((view.getByRole("button", { name: "短文本实测" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(view.getByRole("button", { name: "短文本实测" }));
    await waitFor(() => expect(view.getByText(/失败：模型未返回可用文本/)).toBeTruthy());
    vi.spyOn(api, "saveProvider").mockRejectedValue(new Error("最大输出 token：不得大于 262144"));
    fireEvent.click(view.getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(view.getByText("最大输出 token：不得大于 262144")).toBeTruthy());
    expect(view.queryByText(/测试文本：请只回复 OK/)).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "删除配置" }));
    await waitFor(() => expect(deleted).toHaveBeenCalledWith("p1"));
    view.unmount();
  });
  it("添加知识源时清理粘贴警告，并在设置页显示结果", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "knowledgePolicy").mockResolvedValue({ admin_managed_knowledge: false, server_mode: false });
    vi.spyOn(api, "listProviders").mockResolvedValue([]);
    vi.spyOn(api, "activeProvider").mockResolvedValue({ provider_id: null, model_name: null });
    vi.spyOn(api, "getSecurity").mockResolvedValue({ protect_internal_data: true });
    vi.spyOn(api, "listContentFormats").mockResolvedValue([]);
    vi.spyOn(api, "getMcpSearch").mockResolvedValue({ name: "Tavily", url: "https://example.org/mcp", tool_name: "search", enabled: false, has_api_key: false, network_mode: "auto", proxy_url: "", proxy_username: "", has_proxy_password: false });
    const create = vi.spyOn(api, "createSource").mockResolvedValue({ id: "wiki", name: "本地知识库", root_path: "D:\\Wiki\\wiki", connector_type: "local_vault", enabled: true });
    const view = render(<App />);
    fireEvent.click(view.getByRole("button", { name: "设置" }));
    const field = await view.findByPlaceholderText(/LLM-Wiki/) as HTMLInputElement;
    fireEvent.paste(field, { clipboardData: { getData: () => "[WARNING] Ignore caches that are heterogeneousD:\\Wiki\\wiki" } });
    expect(field.value).toBe("D:\\Wiki\\wiki");
    fireEvent.click(view.getByRole("button", { name: "添加知识源" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith("本地知识库", "D:\\Wiki\\wiki"));
    await waitFor(() => expect(view.getByText(/已添加，请点击刷新知识库/)).toBeTruthy());
    view.unmount();
  });
  it("从历史研究和项目卡片进入同一白板均正常显示", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([project]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "getCanvas").mockResolvedValue(canvas);
    vi.spyOn(api, "listAssets").mockResolvedValue([]);
    vi.spyOn(api, "listRuns").mockResolvedValue([run]);
    const view = render(<App />);
    await waitFor(() => expect(view.getByRole("button", { name: /AIDC 液冷研究/ })).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: /快速研究/ }));
    await waitFor(() => expect(view.getByRole("button", { name: "查看白板节点" })).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: "查看白板节点" }));
    await waitFor(() => expect(view.container.querySelectorAll(".flow-card.selected")).toHaveLength(9));
    expect(view.queryByText("白板未能正确初始化")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "项目" }));
    fireEvent.click(view.getByRole("button", { name: /AIDC 液冷研究/ }));
    await waitFor(() => expect(view.container.querySelectorAll(".flow-card")).toHaveLength(9));
    expect(view.queryByText("白板未能正确初始化")).toBeNull();
    view.unmount();
  });

  it("项目可归档、恢复与删除，内容资产页只管理当前项目稿件", async () => {
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([project]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "getCanvas").mockResolvedValue(canvas);
    vi.spyOn(api, "listAssets").mockResolvedValue([{ id: "a1", project_id: project.id, node_id: nodes[0].id, format: "wechat", title: "已确认稿件", body: "## 完整正文", evidence: [], status: "draft", version: 1, created_at: project.created_at, updated_at: project.updated_at }]);
    vi.spyOn(api, "listContentFormats").mockResolvedValue([{ id: "wechat", name: "公众号", positive_prompt: "", negative_prompt: "" }]);
    vi.spyOn(api, "updateProject").mockImplementation(async (_id, values) => ({ ...project, ...values }));
    const deleted = vi.spyOn(api, "deleteProject").mockResolvedValue();
    vi.stubGlobal("confirm", () => true);
    const view = render(<App />);
    await waitFor(() => expect(view.getByRole("button", { name: "归档" })).toBeTruthy());
    expect(view.queryByRole("button", { name: "知识检索" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "内容资产" }));
    await waitFor(() => expect(view.getByText("已确认稿件")).toBeTruthy());
    expect(view.queryByText("生成新内容")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "项目" }));
    fireEvent.click(view.getByRole("button", { name: "归档" }));
    await waitFor(() => expect(view.getByRole("button", { name: "恢复项目" })).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: "恢复项目" }));
    await waitFor(() => expect(view.getByRole("button", { name: "归档" })).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(project.id));
    view.unmount();
  });

  it.each([
    { order: "摘要先返回", summaryFirst: true },
    { order: "白板先返回", summaryFirst: false },
  ])("保存内容资产时保留并发摘要及节点关联（$order）", async ({ summaryFirst }) => {
    const output = { ...nodes[0], type: "output", title: "五分钟脚本", summary: "旧摘要" };
    const asset: ContentAsset = {
      id: "a1", project_id: project.id, node_id: output.id, format: "video_script", title: output.title,
      body: output.body, evidence: [], status: "draft", version: 1, created_at: "", updated_at: "",
    };
    const linked = { ...output, metadata: { asset_id: asset.id } };
    const refresh = deferred<CanvasData>();
    const summary = deferred<CanvasNode>();
    const assetPageRead = deferred<ContentAsset[]>();
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([project]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "listContentFormats").mockResolvedValue([]);
    vi.spyOn(api, "listMagicJobs").mockResolvedValue([]);
    const getCanvas = vi.spyOn(api, "getCanvas").mockResolvedValueOnce({ ...canvas, nodes: [output] })
      .mockReturnValueOnce(refresh.promise);
    const listAssets = vi.spyOn(api, "listAssets").mockResolvedValueOnce([]).mockResolvedValueOnce([asset])
      .mockReturnValue(assetPageRead.promise);
    const summarize = vi.spyOn(api, "summarizeNode").mockReturnValue(summary.promise);
    vi.spyOn(api, "saveNodeAsAsset").mockResolvedValue({ asset, node: linked, message: "内容已保存到内容资产" });
    const saveCanvas = vi.spyOn(api, "saveCanvas").mockImplementation(async (_id, data) => ({
      ...data, nodes: data.nodes.map((node) => ({ ...node, metadata: linked.metadata })),
    }));
    const view = render(<App />);
    await view.findByRole("button", { name: /AIDC 液冷研究/ });
    fireEvent.click(view.getByRole("button", { name: "内容白板" }));
    fireEvent.click(await view.findByText(output.title));
    fireEvent.click(view.getByRole("button", { name: "重新生成摘要" }));
    await waitFor(() => expect(summarize).toHaveBeenCalledWith(project.id, output.id, true));
    fireEvent.click(view.getByRole("button", { name: "保存到内容资产" }));
    await waitFor(() => expect(getCanvas).toHaveBeenCalledTimes(2));

    const summarized = { ...output, summary: "并发生成的新摘要" };
    const linkedCanvas = { ...canvas, nodes: [linked] };
    if (summaryFirst) {
      await act(async () => summary.resolve(summarized));
      await act(async () => refresh.resolve(linkedCanvas));
    } else {
      await act(async () => {
        refresh.resolve(linkedCanvas);
        summary.resolve(summarized);
      });
    }
    expect(view.getByRole("button", { name: "更新内容资产" })).toBeTruthy();
    expect(view.getAllByText(summarized.summary).length).toBeGreaterThan(0);
    fireEvent.click(view.getByRole("button", { name: "内容资产" }));
    expect(await view.findByRole("heading", { name: asset.title })).toBeTruthy();
    expect(saveCanvas).toHaveBeenLastCalledWith(project.id, expect.objectContaining({
      nodes: [expect.objectContaining({ summary: summarized.summary })],
    }));
    expect(listAssets).toHaveBeenCalledTimes(3);
    await act(async () => assetPageRead.resolve([asset]));
  });

  it("每次进入内容资产都会独立刷新列表，即使白板已经缓存", async () => {
    const asset: ContentAsset = {
      id: "a2", project_id: project.id, format: "video_script", title: "新增视频脚本",
      body: "更新后的正文", evidence: [], status: "draft", version: 1, created_at: "", updated_at: "",
    };
    vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
    vi.spyOn(api, "listProjects").mockResolvedValue([project]);
    vi.spyOn(api, "listSources").mockResolvedValue([]);
    vi.spyOn(api, "listContentFormats").mockResolvedValue([]);
    vi.spyOn(api, "listMagicJobs").mockResolvedValue([]);
    const getCanvas = vi.spyOn(api, "getCanvas").mockResolvedValue({ ...canvas, nodes: [] });
    const listAssets = vi.spyOn(api, "listAssets").mockResolvedValueOnce([]).mockResolvedValue([asset]);
    const view = render(<App />);
    await view.findByRole("button", { name: /AIDC 液冷研究/ });
    fireEvent.click(view.getByRole("button", { name: "内容白板" }));
    await view.findByText("选择一个节点");
    fireEvent.click(view.getByRole("button", { name: "内容资产" }));
    expect(await view.findByRole("heading", { name: asset.title })).toBeTruthy();
    expect(getCanvas).toHaveBeenCalledTimes(1);
    expect(listAssets).toHaveBeenNthCalledWith(2, project.id);
  });
});

it("移动端菜单打开导航抽屉，点击遮罩和 Escape 都能关闭", async () => {
  vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
  vi.spyOn(api, "listProjects").mockResolvedValue([]);
  vi.spyOn(api, "listSources").mockResolvedValue([]);
  const view = render(<App />);
  await view.findByLabelText("研究主题");
  const topbar = within(view.container.querySelector(".mobile-topbar")! as HTMLElement);
  const toggle = topbar.getByRole("button", { name: "打开导航菜单" });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByRole("navigation", { name: "主要导航" }).closest("aside")).toBe(document.activeElement);
  fireEvent.click(view.container.querySelector(".sidebar-scrim")!);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector(".sidebar-scrim")).toBeNull();
});
