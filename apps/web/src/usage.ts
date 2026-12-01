import { apiUrl } from "./api";
import { getLocale, type Locale } from "./i18n";
import type { UsageTrigger } from "./api";

const VISITOR = "cic.usage.visitor_id";
const TAB = "cic.usage.tab_session_id";
const ACTIVATED = "cic.usage.activated";
const LAST_DATE = "cic.usage.last_date";
const PENDING = "cic.usage.pending_events";
const memory = new Map<string, string>();
const unwritable = new Set<string>();
const activeDates = new Set<string>();

function read(key: string, persistent = false) {
  if (unwritable.has(key)) return memory.get(key) ?? null;
  try { return window[persistent ? "localStorage" : "sessionStorage"].getItem(key); }
  catch { return memory.get(key) ?? null; }
}

function write(key: string, value: string, persistent = false) {
  memory.set(key, value);
  try {
    window[persistent ? "localStorage" : "sessionStorage"].setItem(key, value);
    unwritable.delete(key);
  } catch { unwritable.add(key); }
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // getRandomValues is also available on plain HTTP workbench deployments.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function id(key: string, persistent = false) {
  const saved = read(key, persistent);
  if (saved && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(saved)) return saved;
  const value = uuid();
  write(key, value, persistent);
  return value;
}

function identity() {
  return { visitor_id: id(VISITOR, true), tab_session_id: id(TAB) };
}

export function localDateKey(now = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function isAdminHash(hash: string) {
  return /^#\/?admin/.test(hash);
}

function buttonAction(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest('[data-usage-ignore="1"]')) return null;
  const button = target.closest('button, [role="button"], a.button');
  if (!button || button.matches(':disabled, [disabled], [aria-disabled="true"]')) return null;
  const label = button.getAttribute("data-usage-action")?.trim()
    || button.getAttribute("aria-label")?.trim()
    || button.textContent?.trim();
  return label?.normalize("NFKC").replace(/\s+/g, " ").slice(0, 100) || "button";
}

type UsageEvent = ReturnType<typeof identity> & {
  event_id: string; trigger_kind: UsageTrigger; trigger_action: string; view_name: string;
  locale: Locale; browser_locale: string; client_ts: string; tz_offset_min: number;
  client_type: "cloud" | "server" | "desktop" | "web"; app_version?: string;
};
type PendingEvent = { date: string; event: UsageEvent };

function pendingEvents(): PendingEvent[] {
  try {
    const value: PendingEvent[] = JSON.parse(read(PENDING) ?? "[]");
    return Array.isArray(value) ? value.filter((entry) => typeof entry?.date === "string" && !!entry.event?.event_id) : [];
  } catch { return []; }
}

async function postUsage(path: string, payload: unknown) {
  return fetch(apiUrl(path), {
    method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
}

export function syncUsageLocale(locale: Locale) {
  if (read(ACTIVATED) !== "1" || read(LAST_DATE) !== localDateKey()) return;
  void postUsage("/api/usage/locale", { ...identity(), locale }).catch(() => {});
}

export function installUsageTracker(getCurrentView: () => string, onTotal: (total: number) => void, getHealthPhase = () => "") {
  let installed = true;
  const trackPath = "/api/usage/track";
  const apiPath = new URL(apiUrl(trackPath), window.location.href).pathname;
  const cloud = apiPath !== trackPath;

  async function report(trigger_kind: UsageTrigger, trigger_action: string) {
    const now = new Date();
    const date = localDateKey(now);
    if (read(LAST_DATE) === date) return;
    const ids = identity();
    const activeKey = `${ids.tab_session_id}/${date}`;
    if (activeDates.has(activeKey)) return;
    activeDates.add(activeKey);

    // The server assigns the bucket at receipt. A stale offline event would occupy today's bucket.
    const pending = pendingEvents().find((item) => item.date === date && item.event.tab_session_id === ids.tab_session_id);
    const phase = getHealthPhase();
    const client_type = cloud ? "cloud" : phase.includes("-server") ? "server" : phase.includes("-portable") ? "desktop" : "web";
    const event = pending?.event ?? {
      ...ids, event_id: uuid(), trigger_kind, trigger_action, view_name: getCurrentView(),
      locale: getLocale(), browser_locale: navigator.language, client_ts: now.toISOString(),
      tz_offset_min: -now.getTimezoneOffset(), client_type, app_version: phase || undefined,
    };
    write(PENDING, JSON.stringify([{ date, event }]));
    try {
      const response = await postUsage(trackPath, event);
      if (!response.ok) return;
      const result: { total_uses?: number } = await response.json();
      if (read(TAB) !== ids.tab_session_id) return;
      const lastDate = read(LAST_DATE);
      if (!lastDate || lastDate < date) write(LAST_DATE, date);
      write(PENDING, JSON.stringify(pendingEvents().filter((item) => item.event.event_id !== event.event_id)));
      if (getLocale() !== event.locale) syncUsageLocale(getLocale());
      if (installed && read(LAST_DATE) === date && typeof result.total_uses === "number") onTotal(result.total_uses);
    } catch { /* Keep the event ID so a retry is idempotent after a lost response. */ }
    finally { activeDates.delete(activeKey); }
  }

  function checkVisibleDay() {
    if (isAdminHash(window.location.hash) || document.visibilityState !== "visible" || read(ACTIVATED) !== "1") return;
    void report("day_rollover_visible", "day_rollover");
  }

  function onClick(event: MouseEvent) {
    if (isAdminHash(window.location.hash)) return;
    const action = buttonAction(event.target);
    if (!action) return;
    write(ACTIVATED, "1");
    void report("button_click", action);
  }

  document.addEventListener("click", onClick, true);
  document.addEventListener("visibilitychange", checkVisibleDay);
  window.addEventListener("focus", checkVisibleDay);
  window.addEventListener("hashchange", checkVisibleDay);
  const interval = window.setInterval(checkVisibleDay, 30_000);
  checkVisibleDay();
  return () => {
    installed = false;
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("visibilitychange", checkVisibleDay);
    window.removeEventListener("focus", checkVisibleDay);
    window.removeEventListener("hashchange", checkVisibleDay);
    window.clearInterval(interval);
  };
}
