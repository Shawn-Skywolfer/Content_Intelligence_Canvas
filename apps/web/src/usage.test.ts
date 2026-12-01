// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installUsageTracker, localDateKey, syncUsageLocale } from "./usage";
import { setLocale } from "./i18n";

const fetchMock = vi.fn<typeof fetch>();
let dispose: () => void;
let visibility: DocumentVisibilityState;

function mount() {
  const onTotal = vi.fn();
  dispose = installUsageTracker(() => "research", onTotal);
  return onTotal;
}

function events() {
  return fetchMock.mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
}

function click() {
  document.querySelector("button span")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 4, 23, 59, 45));
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  fetchMock.mockReset().mockImplementation(async () => Response.json({ total_uses: 25 }));
  vi.stubGlobal("fetch", fetchMock);
  sessionStorage.clear();
  localStorage.clear();
  setLocale("zh-CN");
  history.replaceState(null, "", location.pathname);
  document.body.innerHTML = '<button data-usage-action="run_research"><span>Research</span></button>';
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("usage tracking", () => {
  it("counts the first enabled button click and deduplicates in flight and after refresh", async () => {
    const onTotal = mount();
    expect(fetchMock).not.toHaveBeenCalled();
    click();
    click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/usage\/track$/), expect.objectContaining({ method: "POST", keepalive: true }));
    expect(events()[0]).toMatchObject({
      trigger_kind: "button_click", trigger_action: "run_research", view_name: "research", locale: "zh-CN",
      visitor_id: expect.stringMatching(/^.{14}4/), tab_session_id: expect.stringMatching(/^.{14}4/),
    });
    expect(sessionStorage.getItem("cic.usage.activated")).toBe("1");
    expect(sessionStorage.getItem("cic.usage.last_date")).toBe("2026-11-04");
    expect(onTotal).toHaveBeenCalledWith(25);
    dispose();
    mount();
    click();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("counts a new tab on the same day while preserving the visitor ID", async () => {
    mount();
    click();
    await vi.advanceTimersByTimeAsync(0);
    dispose();
    sessionStorage.clear();
    mount();
    click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = events();
    expect(second.tab_session_id).not.toBe(first.tab_session_id);
    expect(second.visitor_id).toBe(first.visitor_id);
  });

  it("counts an activated visible tab once when the timer crosses local midnight", async () => {
    mount();
    click();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(localDateKey()).toBe("2026-11-05");
    expect(events()[1]).toMatchObject({ trigger_kind: "day_rollover_visible", trigger_action: "day_rollover", tab_session_id: events()[0].tab_session_id });
    click();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("defers a hidden rollover until the document returns to the foreground", async () => {
    mount();
    click();
    visibility = "hidden";
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(events().map((event) => event.trigger_kind)).toEqual(["button_click", "day_rollover_visible"]);
  });

  it("ignores disabled buttons, excluded ancestors, and admin routes", async () => {
    mount();
    const button = document.querySelector("button")!;
    button.disabled = true;
    click();
    button.disabled = false;
    document.body.dataset.usageIgnore = "1";
    click();
    delete document.body.dataset.usageIgnore;
    history.replaceState(null, "", "#/admin/records");
    click();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("cic.usage.activated")).toBeNull();
  });

  it("retries the pending event with its original ID and syncs locale without counting", async () => {
    vi.setSystemTime(new Date(2026, 10, 4, 12));
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    mount();
    click();
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionStorage.getItem("cic.usage.last_date")).toBeNull();
    expect(sessionStorage.getItem("cic.usage.pending_events")).toContain(events()[0].event_id);
    dispose();
    mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(events()[1]).toEqual(events()[0]);
    expect(sessionStorage.getItem("cic.usage.pending_events")).toBe("[]");
    setLocale("en");
    syncUsageLocale("en");
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/api\/usage\/locale$/), expect.objectContaining({ method: "POST" }));
    expect(events()[2]).toEqual({ tab_session_id: events()[0].tab_session_id, visitor_id: events()[0].visitor_id, locale: "en" });
  });
});
