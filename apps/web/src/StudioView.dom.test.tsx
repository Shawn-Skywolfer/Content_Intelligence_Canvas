// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, type AvailableModel, type Source, type StudioJob } from "./api";
import App from "./App";
import StudioView from "./StudioView";
import { setLocale } from "./i18n";

const wiki: Source = { id: "a", name: "供电 Wiki", connector_type: "local_vault", root_path: "/wiki", enabled: true, parse_status: "ready" };
const models: AvailableModel[] = ["first", "backup"].map((id, index) => ({
  id, display_name: index ? "备选模型" : "主模型", model_name: id, is_default: !index, is_external: false,
  description: "", priority: index, context_window: 262144, reasoning_mode: "default",
  health_status: index ? "healthy" : "degraded", consecutive_failures: index ? 0 : 1, cooldown_remaining_seconds: 0, last_error_summary: null,
}));
const common = { job_id: "studio_test", phase: "任务完成", detail: "结果已生成", progress: 100, status: "completed" } as const;
const draft: StudioJob = { ...common, kind: "compose", result: {
  title: "供电说明", content: "最大功率 70 W[1]。", citations: [{
    index: 1, source_id: "a", chunk_id: "k", path: "power.md", title: "功率限制", quote: "功率限制为 70 W。", lines: [3, 3],
  }],
} };
const onReview = vi.fn();
const props = { sources: [wiki], project: null, onReview, beforeBoard: async () => {}, onBoard: async () => {} };

beforeEach(() => {
  setLocale("zh-CN");
  history.replaceState(null, "", "/");
  sessionStorage.clear();
  onReview.mockClear();
  vi.spyOn(api, "availableModels").mockResolvedValue(models);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("提交任务级模型，查看可验证的正文角标并转审核", async () => {
  const start = vi.spyOn(api, "startStudio").mockResolvedValue(draft);
  render(<StudioView {...props} kind="compose" />);
  await screen.findByRole("option", { name: /主模型.*响应不稳/ });
  fireEvent.change(screen.getByLabelText("本次使用模型"), { target: { value: "first" } });
  fireEvent.change(screen.getByLabelText("目标读者"), { target: { value: "技术负责人" } });
  fireEvent.change(screen.getByLabelText("内容方向与核心观点"), { target: { value: "解释供电上限" } });
  fireEvent.click(screen.getByRole("button", { name: "开始撰写" }));
  expect(start).toHaveBeenCalledWith("compose", expect.objectContaining({ provider_id: "first", source_ids: ["a"], de_ai_style: true }));
  fireEvent.click(await screen.findByRole("button", { name: "[1]" }));
  expect(screen.getByText("功率限制为 70 W。")).toBeTruthy();
  expect(screen.getByText(/power.md · L3/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "转内容审核" }));
  expect(onReview).toHaveBeenCalledWith({ content: "最大功率 70 W[1]。", sourceIds: ["a"] });
});

it("读取 DOCX，展示分级审核意见，按意见修订", async () => {
  const extract = vi.spyOn(api, "extractStudioFile").mockResolvedValue({ filename: "文稿.docx", content: "支持 100 W。" });
  const start = vi.spyOn(api, "startStudio").mockResolvedValue({ ...common, kind: "review", result: {
    verdict: "high_risk", summary: "超出范围", findings: [{
      severity: "high", category: "事实冲突", original_excerpt: "支持 100 W。", issue: "超过功率上限", suggestion: "仅支持 70 W。",
      wiki_basis: [{ source_id: "a", chunk_id: "k", path: "power.md", title: "功率限制", excerpt: "功率限制为 70 W。", lines: [3, 3] }],
    }],
  } });
  const revise = vi.spyOn(api, "studioAction").mockResolvedValue({ ...draft, kind: "revise", job_id: "revision" });
  render(<StudioView {...props} kind="review" />);
  const file = new File(["docx"], "文稿.docx");
  fireEvent.change(screen.getByLabelText(/上传文稿/), { target: { files: [file] } });
  expect(extract).toHaveBeenCalledWith(file);
  await screen.findByDisplayValue("支持 100 W。");
  fireEvent.click(screen.getByRole("button", { name: "开始审核" }));
  expect(start).toHaveBeenCalledWith("review", expect.objectContaining({ content: "支持 100 W。", review_presets: expect.arrayContaining(["fact_check"]) }));
  expect(await screen.findByText("高风险 · 事实冲突")).toBeTruthy();
  fireEvent.click(screen.getByText("Wiki 原文对照"));
  expect(screen.getByText("功率限制为 70 W。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "按意见修订全文" }));
  expect(revise).toHaveBeenCalledWith("studio_test", "revise", undefined);
  expect(await screen.findByRole("heading", { name: "供电说明" })).toBeTruthy();
});

it("超过 45 秒显示友好提示，失败时可以换模型续跑同一任务", async () => {
  vi.spyOn(api, "startStudio").mockResolvedValue({
    ...common, kind: "compose", status: "running", progress: 65, wait_seconds: 47, provider: { id: "first", name: "主模型" },
  });
  vi.spyOn(api, "studioJob").mockResolvedValue({
    ...common, kind: "compose", status: "failed", progress: 65, detail: "模型响应超时。", provider: { id: "first", name: "主模型" },
  });
  const resume = vi.spyOn(api, "studioAction").mockResolvedValue(draft);
  render(<StudioView {...props} kind="compose" />);
  fireEvent.change(screen.getByLabelText("目标读者"), { target: { value: "读者" } });
  fireEvent.change(screen.getByLabelText("内容方向与核心观点"), { target: { value: "写作要求" } });
  fireEvent.click(screen.getByRole("button", { name: "开始撰写" }));
  expect(await screen.findByText(/已等待 47 秒/)).toBeTruthy();
  const select = await screen.findByLabelText("续跑使用的模型");
  fireEvent.change(select, { target: { value: "backup" } });
  fireEvent.click(screen.getByRole("button", { name: "换用该模型并继承上下文继续" }));
  expect(resume).toHaveBeenCalledWith("studio_test", "resume", "backup");
  expect(await screen.findByRole("heading", { name: "供电说明" })).toBeTruthy();
});

it("托管模式隐藏设置导航，直接访问设置时显示管理员入口", async () => {
  history.replaceState(null, "", "#/settings");
  vi.spyOn(api, "systemPolicy").mockResolvedValue({
    admin_managed_settings: true, auto_failover: true, admin_managed_knowledge: true, server_mode: true,
  });
  vi.spyOn(api, "knowledgePolicy").mockResolvedValue({ admin_managed_knowledge: true, server_mode: true });
  vi.spyOn(api, "listSources").mockResolvedValue([wiki]);
  vi.spyOn(api, "listProjects").mockResolvedValue([]);
  vi.spyOn(api, "health").mockResolvedValue({ status: "ok", phase: "test" });
  vi.spyOn(api, "usageSummary").mockResolvedValue({ total_uses: 0 } as Awaited<ReturnType<typeof api.usageSummary>>);
  const technicalSettings = vi.spyOn(api, "listProviders").mockResolvedValue([]);
  render(<App />);
  expect(await screen.findByText("系统配置已由管理员托管，请前往管理后台。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
  expect(screen.getByRole("button", { name: "内容撰写" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "内容审核" })).toBeTruthy();
  expect(screen.getByLabelText("Language / 界面语言")).toBeTruthy();
  expect(technicalSettings).not.toHaveBeenCalled();
});
