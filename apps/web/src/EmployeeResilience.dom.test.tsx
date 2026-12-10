// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
import { api } from "./api";
import { setLocale } from "./i18n";
import { ProviderRuntimeSettings } from "./ProviderRuntimeSettings";
import { ContinueWaitActions } from "./TaskModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("keeps an empty timeout editable and removes a leading zero after typing", () => {
  setLocale("zh-CN");
  const initial = {
    reasoning_mode: "default", reasoning_effort: "medium", stream_output: false, context_window: "262144",
    max_tokens: "3000", timeout_seconds: "60", temperature: "0.3", test_model: "", test_timeout_seconds: "15",
    test_max_tokens: "256", quota_url: "", quota_json_path: "", quota_unit: "",
  };
  function Form() {
    const [settings, setSettings] = useState(initial);
    return <ProviderRuntimeSettings settings={settings} onChange={(changes) => setSettings({ ...settings, ...changes })}
      onTest={() => {}} onQueryQuota={() => {}} canTest={false} canQueryQuota={false} quotaResult="" />;
  }
  render(<Form />);
  const input = screen.getByLabelText("超时秒数") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "" } });
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { value: "0" } });
  expect(input.value).toBe("0");
  fireEvent.change(input, { target: { value: "0180" } });
  expect(input.value).toBe("180");
  const temperature = screen.getByLabelText("温度") as HTMLInputElement;
  fireEvent.change(temperature, { target: { value: "0." } });
  expect(temperature.value).toBe("0.");
});

it("shows the waited time and sends both supported wait extensions", async () => {
  setLocale("zh-CN");
  const extend = vi.fn(async (_seconds: number) => {});
  render(<ContinueWaitActions job={{ wait_seconds: 175, provider: { name: "内部慢模型" } }} onContinue={extend} />);
  expect(screen.getByRole("status").textContent).toContain("内部慢模型 响应已达 175 秒");
  fireEvent.click(screen.getByRole("button", { name: "继续等待（+300 秒）" }));
  await waitFor(() => expect(extend).toHaveBeenCalledWith(300));
  const unlimited = screen.getByRole("button", { name: "不限超时继续等" }) as HTMLButtonElement;
  await waitFor(() => expect(unlimited.disabled).toBe(false));
  fireEvent.click(unlimited);
  await waitFor(() => expect(extend).toHaveBeenCalledWith(0));
});

it("switches employee workspaces without retaining the previous project list", async () => {
  setLocale("zh-CN");
  localStorage.clear();
  vi.spyOn(api, "employeeLogin").mockImplementation(async (employee_id) => ({ employee_id, token: employee_id }));
  vi.spyOn(api, "employeeMe").mockImplementation(async () => ({ employee_id: localStorage.getItem("cic.employee_id")! }));
  vi.spyOn(api, "employeeLogout").mockResolvedValue({ ok: true });
  vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
  vi.spyOn(api, "listSources").mockResolvedValue([]);
  vi.spyOn(api, "listProjects").mockImplementation(async () => localStorage.getItem("cic.employee_id") === "10000001"
    ? [{ id: "project-one", name: "第一位员工的项目", idea: "独立工作区", brief: "", status: "active",
      created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" }]
    : []);
  render(<App />);
  async function login(employee: string) {
    fireEvent.change(screen.getByLabelText("请输入 8 位数字工号"), { target: { value: employee } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByText(`工号 ${employee}`);
  }
  await login("10000001");
  await screen.findByRole("heading", { name: "第一位员工的项目" });
  fireEvent.click(screen.getByRole("button", { name: "切换工号" }));
  expect(localStorage.getItem("cic.employee_token")).toBeNull();
  await login("10000002");
  expect(screen.queryByRole("heading", { name: "第一位员工的项目" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "切换工号" }));
  await login("10000001");
  await screen.findByRole("heading", { name: "第一位员工的项目" });
});
