// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { type AdminSource, type AnalyticsSettings, type AnalyticsStats, type RefreshJob } from "./api";
import { setLocale } from "./i18n";

const fetchMock = vi.fn<typeof fetch>();
let base: number;
let loginLimited: boolean;
let updatedPassword: boolean;

function stats(): AnalyticsStats {
  return {
    totals: {
      total_uses: base + 24, counted_uses: 24, base_count: base, today_uses: 5, dau: 4, wau: 9,
      mau: 14, unique_visitors: 18, total_tab_sessions: 20, dau_mau_ratio: 4 / 14, generated_at: "2026-11-04T06:00:00Z",
    },
    periods: {
      today: { uses: 5, unique_visitors: 4, tab_sessions: 5, button_clicks: 3, day_rollovers: 2 },
      last_7_days: { uses: 12, unique_visitors: 9, tab_sessions: 10, button_clicks: 8, day_rollovers: 4 },
      last_30_days: { uses: 20, unique_visitors: 14, tab_sessions: 18, button_clicks: 15, day_rollovers: 5 },
    },
    daily: [{ date: "2026-11-04", uses: 5, dau: 4, tab_sessions: 5, button_clicks: 3, day_rollovers: 2 }],
    monthly: [{ month: "2026-11", uses: 20, mau: 14, tab_sessions: 18 }],
    distribution: {
      locale: { "zh-CN": 18, en: 6 }, visitor_locale: { "zh-CN": 15, en: 3 },
      browser_locale: {}, trigger_action: { nav_research: 3 }, view_name: { research: 8 },
      client_type: { cloud: 24 }, trigger_kind: { button_click: 19, day_rollover_visible: 5 },
    },
  };
}

function settings(): AnalyticsSettings {
  return {
    base_count: base, using_default_password: !updatedPassword, managed_by_env: false,
    recent_audit: base === 100 ? [] : [{ id: 1, key: "base_count", old_value: "100", new_value: String(base), reason: "合并历史计数", actor: "Admin", created_at: "2026-11-04T06:00:00Z" }],
  };
}

function requestsTo(suffix: string) {
  return fetchMock.mock.calls.filter(([input]) => new URL(String(input), location.origin).pathname.endsWith(suffix));
}

beforeEach(() => { localStorage.setItem("cic.employee_id", "10000001"); localStorage.setItem("cic.employee_token", "employee-fixture");
  history.replaceState(null, "", "#/admin");
  sessionStorage.clear();
  setLocale("zh-CN");
  base = 100;
  loginLimited = false;
  updatedPassword = false;
  fetchMock.mockReset().mockImplementation(async (input, options) => {
    const url = new URL(String(input), location.origin);
    const path = url.pathname;
    if (path.endsWith("/admin/login")) return loginLimited
      ? Response.json({ detail: "rate limited" }, { status: 429 })
      : Response.json({ token: "test-token" });
    if (path.endsWith("/admin/stats")) return Response.json(stats());
    if (path.endsWith("/admin/settings")) return Response.json(settings());
    if (path.endsWith("/admin/settings/base")) {
      base = JSON.parse(String(options?.body)).base_count;
      return Response.json({ ok: true, base_count: base, total_uses: base + 24 });
    }
    if (path.endsWith("/admin/password")) {
      updatedPassword = true;
      return Response.json({ ok: true });
    }
    if (path.endsWith("/admin/storage")) return Response.json({
      data_dir: "/data", database_path: "/data/usage_analytics.db", wal_mode: "wal", file_size_bytes: 4096, db_created_at: "2026-11-01T06:00:00Z",
    });
    if (path.endsWith("/admin/records")) return Response.json({
      page: Number(url.searchParams.get("page")), page_size: 25, total: 40, items: [{
        event_id: "example", visitor_id: "example-visitor", tab_session_id: "example-tab", bucket_date: "2026-11-04",
        trigger_kind: "button_click", trigger_action: "nav_research", view_name: "research", locale: "en",
        client_type: "cloud", created_at: "2026-11-04T06:00:00Z",
      }],
    });
    if (path.endsWith("/usage/summary")) return Response.json({ total_uses: base + 24 });
    if (path.endsWith("/health")) return Response.json({ status: "ok" });
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  history.replaceState(null, "", location.pathname);
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

async function signIn() {
  expect((screen.getByLabelText("用户名") as HTMLInputElement).value).toBe("Admin");
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "example-password" } });
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  return screen.findByRole("region", { name: "使用概览" });
}

describe("admin dashboard", () => {
  it("administers model pool settings and policy using authenticated endpoints", async () => {
    let providers: Record<string, unknown>[] = [];
    let policy = { admin_managed_settings: false, auto_failover: false, admin_managed_knowledge: false, server_mode: true };
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => {
      const path = new URL(String(input), location.origin).pathname;
      if (path.startsWith("/api/admin/")) {
        expect((options?.headers as Record<string, string>)["X-Admin-Token"]).toBe("test-token");
      }
      if (path.endsWith("/admin/settings/system-policy")) {
        if (options?.method === "PUT") policy = { ...policy, ...JSON.parse(String(options.body)) };
        return Response.json(policy);
      }
      if (path.endsWith("/admin/providers")) {
        if (options?.method !== "POST") return Response.json(providers);
        const values = JSON.parse(String(options.body));
        const provider = { ...values, id: "managed-id", has_api_key: true, has_proxy_password: false };
        providers = [provider];
        return Response.json(provider);
      }
      if (path.endsWith("/providers/active")) return Response.json({ provider_id: null });
      if (path.endsWith("/health/reset") || path.endsWith("/providers/health")) {
        const healthy = { health_status: "healthy", consecutive_failures: 0, cooldown_remaining_seconds: 0 };
        return Response.json(path.endsWith("/reset") ? healthy : { "managed-id": healthy });
      }
      if (path.endsWith("/activate")) return Response.json({ provider_id: "managed-id", model_name: "task" });
      if (path.endsWith("/test/start")) return Response.json({ job_id: "provider-job", phase: "开始测试" });
      if (path.endsWith("/test/jobs/provider-job")) return Response.json({
        job_id: "provider-job", status: "completed", phase: "测试通过", elapsed_seconds: 1, result: { capability_test: true },
      });
      if (path.endsWith("/providers/managed-id") && options?.method === "DELETE") {
        providers = [];
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/settings/security")) return Response.json({ protect_internal_data: true });
      return baseFetch(input, options);
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<App />);
      await signIn();
      fireEvent.click(screen.getByRole("tab", { name: "模型与系统托管" }));
      fireEvent.click(await screen.findByLabelText("开启全托管模式（前台隐藏技术设置）"));
      await screen.findByText("系统策略已保存");
      fireEvent.click(screen.getByLabelText("开启不可用模型自动热切换"));
      await waitFor(() => expect(policy).toMatchObject({ admin_managed_settings: true, auto_failover: true }));

      fireEvent.change(screen.getByLabelText("前台展示名"), { target: { value: "长文模型" } });
      fireEvent.change(screen.getByLabelText("接口基础地址"), { target: { value: "https://internal.example/v1" } });
      fireEvent.change(screen.getByLabelText("当前调用模型"), { target: { value: "task" } });
      fireEvent.click(screen.getByRole("button", { name: "保存并设为默认" }));
      await screen.findByText("已保存并设为默认调用模型");
      expect(providers[0].extra).toMatchObject({ display_name: "长文模型", failover_enabled: true });
      fireEvent.click(screen.getByLabelText("允许前台用户选择"));
      fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
      await waitFor(() => expect(providers[0].extra).toMatchObject({ user_selectable: false }));
      fireEvent.click(screen.getByText("短文本测试"));
      fireEvent.click(screen.getByRole("button", { name: "短文本实测" }));
      expect(await screen.findByText("通过：模型返回了文本")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "重置模型冷却" }));
      await waitFor(() => expect(requestsTo("/health/reset")).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: "删除配置" }));
      await waitFor(() => expect(providers).toEqual([]));
    } finally { confirm.mockRestore(); }
  });

  it("manages Wiki policy, multiple ZIPs, parse progress, replacement, status and deletion", async () => {
    let managed = false;
    let sources: AdminSource[] = [];
    let polls = 0;
    const baseFetch = fetchMock.getMockImplementation()!;
    const job: RefreshJob = {
      job_id: "wiki-job", source_id: "power", status: "running", phase: "处理词条", detail: "读取 Wiki",
      processed: 1, total: 2, current_path: "a.md", indexed: 1, unchanged: 0, warnings_count: 0,
      elapsed_seconds: 1, estimated_total_seconds: 2, error: null, agent_context: null, report: null,
    };
    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(String(input), location.origin);
      const path = url.pathname;
      if (path.endsWith("/knowledge/policy")) return Response.json({ admin_managed_knowledge: managed, server_mode: true });
      if (path.endsWith("/admin/knowledge-settings")) {
        managed = JSON.parse(String(options?.body)).admin_managed_knowledge;
        return Response.json({ admin_managed_knowledge: managed, server_mode: true });
      }
      if (path.endsWith("/admin/knowledge-sources/upload-zip")) {
        const id = url.searchParams.get("replace_source_id") || url.searchParams.get("name")!;
        const source: AdminSource = {
          id, name: id, enabled: true, connector_type: "local_vault", root_path: "/wiki",
          parse_status: id === "power" ? "parsing" : "ready",
          refresh_job: id === "power" ? job : null,
        };
        polls = 0;
        sources = [...sources.filter((item) => item.id !== id), source];
        return Response.json(source);
      }
      if (path.endsWith("/admin/knowledge-sources")) {
        if (++polls > 1) sources = sources.map((source) => source.id === "power" ? {
          ...source, parse_status: "ready", refresh_job: null, article_count: 2, ai_summary: "供电知识领域摘要",
          ai_domains: ["电能变换"], parsed_model: "wiki-model", last_parsed_at: "2026-12-09T02:00:00Z",
        } : source);
        return Response.json(sources);
      }
      if (path.endsWith("/power/parse")) {
        polls = 0;
        sources = sources.map((source) => source.id === "power" ? { ...source, parse_status: "parsing", refresh_job: job } : source);
        return Response.json(job);
      }
      if (path.endsWith("/power") && options?.method === "PATCH") {
        sources = sources.map((source) => source.id === "power" ? { ...source, ...JSON.parse(String(options.body)) } : source);
        return Response.json(sources.find((source) => source.id === "power"));
      }
      if (path.endsWith("/power") && options?.method === "DELETE") {
        sources = sources.filter((source) => source.id !== "power");
        return new Response(null, { status: 204 });
      }
      return baseFetch(input, options);
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<App />);
      await signIn();
      const tab = screen.getByRole("tab", { name: "知识库管理" });
      fireEvent.click(tab);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      const managedSwitch = await screen.findByLabelText<HTMLInputElement>("开启管理员托管知识库模式");
      await waitFor(() => expect(managedSwitch.disabled).toBe(false));
      fireEvent.click(managedSwitch);
      expect(await screen.findByText("托管设置已保存")).toBeTruthy();
      expect(managedSwitch.checked).toBe(true);
      expect(requestsTo("/admin/knowledge-settings")[0][1]?.headers).toMatchObject({ "X-Admin-Token": "test-token" });

      const input = screen.getByLabelText<HTMLInputElement>("选择 Wiki ZIP");
      expect(input.multiple).toBe(true);
      fireEvent.change(input, { target: { files: [new File(["zip"], "power.zip"), new File(["zip"], "cooling.zip")] } });
      fireEvent.click(screen.getByRole("button", { name: "上传知识库" }));
      await screen.findByText("已上传 2 / 2 个知识库");
      expect(requestsTo("/upload-zip").map(([url]) => new URL(String(url)).searchParams.get("name"))).toEqual(["power", "cooling"]);
      expect(screen.getByRole("progressbar", { name: "解析进度" })).toBeTruthy();
      const card = within((await screen.findByRole("heading", { name: "power" })).closest("article")!);
      expect(await card.findByText("供电知识领域摘要", {}, { timeout: 2000 })).toBeTruthy();
      expect(card.getByText("电能变换")).toBeTruthy();
      expect(card.getByText("已就绪")).toBeTruthy();
      expect(card.getByText(/wiki-model/)).toBeTruthy();
      fireEvent.click(card.getByRole("button", { name: "停用" }));
      expect(await card.findByText("已停用")).toBeTruthy();
      fireEvent.click(card.getByRole("button", { name: "启用" }));
      expect(await card.findByText("已启用")).toBeTruthy();
      fireEvent.click(card.getByRole("button", { name: "重新解析" }));
      expect(await screen.findByText("解析任务已启动")).toBeTruthy();
      await waitFor(() => expect((card.getByLabelText("覆盖更新 ZIP") as HTMLInputElement).disabled).toBe(false), { timeout: 2000 });
      fireEvent.change(card.getByLabelText("覆盖更新 ZIP"), { target: { files: [new File(["zip"], "replacement.zip")] } });
      expect(await screen.findByText("知识库已覆盖更新")).toBeTruthy();
      expect(String(requestsTo("/upload-zip").at(-1)?.[0])).toContain("replace_source_id=power");
      await waitFor(() => expect((card.getByRole("button", { name: "删除" }) as HTMLButtonElement).disabled).toBe(false), { timeout: 2000 });
      fireEvent.click(card.getByRole("button", { name: "删除" }));
      expect(await screen.findByText("知识库已删除")).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "power" })).toBeNull();
      expect(screen.getByRole("heading", { name: "cooling" })).toBeTruthy();
      fireEvent.click(screen.getByRole("tab", { name: "使用统计" }));
      expect(await screen.findByRole("region", { name: "使用概览" })).toBeTruthy();
    } finally { confirm.mockRestore(); }
  });

  it("signs in from #/admin, renders metrics and supports bilingual trends and filtered records", async () => {
    render(<App />);
    const kpis = within(await signIn());
    expect(kpis.getByText("124")).toBeTruthy();
    expect(kpis.getByText("今日日活 DAU 4")).toBeTruthy();
    expect(kpis.getByText("周活 WAU 9")).toBeTruthy();
    expect(kpis.getByText("月活 MAU 14")).toBeTruthy();
    expect(kpis.getByText(/累计独立访客 UV 18/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "用户语言分布" })).toBeTruthy();
    expect(screen.getByText("15 位独立访客 · 18 次使用")).toBeTruthy();
    expect(screen.getByText("3 位独立访客 · 6 次使用")).toBeTruthy();
    expect(await screen.findByText("/data/usage_analytics.db")).toBeTruthy();
    expect(requestsTo("/admin/stats")[0][1]?.headers).toMatchObject({ "X-Admin-Token": "test-token" });
    expect(requestsTo("/admin/stats")[0][1]?.headers).not.toHaveProperty("Authorization");
    expect(requestsTo("/usage/track")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "月度趋势" }));
    expect(screen.getByRole("img", { name: "月度趋势（使用量 & MAU）" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("统计时间窗口"), { target: { value: "90" } });
    expect(String(requestsTo("/admin/stats").at(-1)?.[0])).toContain("days=90");
    fireEvent.change(screen.getByLabelText("界面语言", { exact: true }), { target: { value: "en" } });
    expect(String(requestsTo("/admin/records").at(-1)?.[0])).toContain("locale=en");
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("第 2 / 2 页 · 共 40 条")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Language / 界面语言"), { target: { value: "en" } });
    expect(screen.getByRole("heading", { name: "User languages" })).toBeTruthy();
  });

  it("saves the baseline, updates the total and audit, and shows the workspace badge on return", async () => {
    render(<App />);
    await signIn();
    fireEvent.change(await screen.findByLabelText("前期用户使用基数"), { target: { value: "250" } });
    fireEvent.change(screen.getByLabelText("调整原因"), { target: { value: " 合并历史计数 " } });
    fireEvent.click(screen.getByRole("button", { name: "保存使用基数" }));
    expect(await screen.findByText("274")).toBeTruthy();
    expect(await screen.findByText("合并历史计数")).toBeTruthy();
    expect(JSON.parse(String(requestsTo("/admin/settings/base")[0][1]?.body))).toEqual({ base_count: 250, reason: "合并历史计数" });

    fireEvent.click(screen.getByRole("button", { name: "返回工作台" }));
    expect(await screen.findByText("累计使用 274")).toBeTruthy();
    expect(location.hash).toBe("");
    expect(screen.getByRole("link", { name: "使用统计后台" }).getAttribute("href")).toBe("#/admin");
    expect(requestsTo("/usage/track")).toHaveLength(0);
  });

  it("shows login rate limiting, then lets the administrator change the default password", async () => {
    loginLimited = true;
    render(<App />);
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "example-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "登录尝试过多，请稍后重试");
    loginLimited = false;
    await signIn();
    expect(await screen.findByText("当前正在使用默认管理员密码，请尽快修改。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "立即修改" }));
    fireEvent.change(screen.getByLabelText("当前密码"), { target: { value: "example-password" } });
    fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "updated-example-password" } });
    fireEvent.click(screen.getByRole("button", { name: "保存新密码" }));
    expect(await screen.findByText("密码已修改，请重新登录")).toBeTruthy();
    expect(JSON.parse(String(requestsTo("/admin/password")[0][1]?.body))).toEqual({ current_password: "example-password", new_password: "updated-example-password" });
    expect(sessionStorage.getItem("cic.analytics.admin_token")).toBeNull();
  });
});
