// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { type AnalyticsSettings, type AnalyticsStats } from "./api";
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

beforeEach(() => {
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
