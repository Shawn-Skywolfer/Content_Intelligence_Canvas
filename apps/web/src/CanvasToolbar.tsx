import { t } from "./i18n";
import { PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

type Dock = "top" | "bottom" | "left" | "right";
type Layout = "horizontal" | "vertical";
type IconName = "undo" | "redo" | "add" | "delete" | "group" | "connections" | "organize" | "grip" | "settings" | "help";
export type CanvasTool = { icon: IconName; label: string; shortcut?: string; disabled?: boolean; onClick: () => void };
const PATHS: Record<IconName, string> = {
  undo: "M9 4 4 9l5 5M4 9h10a6 6 0 0 1 0 12",
  redo: "m15 4 5 5-5 5M20 9H10a6 6 0 0 0 0 12",
  add: "M12 5v14M5 12h14",
  delete: "M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6",
  group: "M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5M8 8h8v8H8z",
  connections: "M3 5h5v5H3zM16 14h5v5h-5zM8 7h4v10h4m-3-3 3 3-3 3",
  organize: "M3 4h7v6H3zM14 4h7v6h-7zM3 14h7v6H3zM14 14h7v6h-7z",
  grip: "M8 5h.01M16 5h.01M8 12h.01M16 12h.01M8 19h.01M16 19h.01",
  settings: "M4 7h16M4 17h16M8 4v6M16 14v6",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 4 2.83c-.67.24-1 .67-1 1.67M12 17h.01",
};
function Icon({ name }: { name: IconName }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "grip" ? 3.5 : 1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}
function readPreferences(): { dock: Dock; layout: Layout } {
  try {
    const value = JSON.parse(localStorage.getItem("cic.canvas.toolbar") || "{}");
    return { dock: ["top", "bottom", "left", "right"].includes(value.dock) ? value.dock : "top", layout: value.layout === "vertical" ? "vertical" : "horizontal" };
  } catch { return { dock: "top", layout: "horizontal" }; }
}

export default function CanvasToolbar({ tools }: { tools: CanvasTool[] }) {
  const [preferences, setPreferences] = useState(readPreferences);
  const [panel, setPanel] = useState<"settings" | "help" | null>(null);
  const panelTrigger = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<Dock | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; dock: Dock; moved: boolean } | null>(null);
  useEffect(() => { try { localStorage.setItem("cic.canvas.toolbar", JSON.stringify(preferences)); } catch { /* 仍可在当前页面使用 */ } }, [preferences]);
  useEffect(() => {
    if (!panel) return;
    const closeOutside = (event: globalThis.PointerEvent) => {
      if (!toolbar.current?.contains(event.target as Node)) setPanel(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setPanel(null);
      panelTrigger.current?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [panel]);
  useLayoutEffect(() => {
    if (!panel || !toolbar.current?.parentElement || !popover.current) return;
    const parent = toolbar.current.parentElement;
    const element = popover.current;
    const keepInside = () => {
      element.style.translate = "0px 0px";
      const board = parent.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      const left = Math.max(board.left + 8, 8), top = Math.max(board.top + 8, 8);
      const right = Math.min(board.right - 8, window.innerWidth - 8), bottom = Math.min(board.bottom - 8, window.innerHeight - 8);
      const dx = Math.max(left - bounds.left, Math.min(0, right - bounds.right));
      const dy = Math.max(top - bounds.top, Math.min(0, bottom - bounds.bottom));
      element.style.translate = `${dx}px ${dy}px`;
    };
    keepInside();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(keepInside);
    observer?.observe(parent);
    window.addEventListener("resize", keepInside);
    return () => { observer?.disconnect(); window.removeEventListener("resize", keepInside); };
  }, [panel, preferences]);
  function begin(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    setPanel(null);
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, dock: preferences.dock, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    const bounds = toolbar.current?.parentElement?.getBoundingClientRect();
    if (!current || current.pointerId !== event.pointerId || !bounds) return;
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 5 && !current.moved) return;
    current.moved = true;
    const distances: [Dock, number][] = [["top", Math.abs(event.clientY - bounds.top)], ["bottom", Math.abs(event.clientY - bounds.bottom)], ["left", Math.abs(event.clientX - bounds.left)], ["right", Math.abs(event.clientX - bounds.right)]];
    current.dock = distances.sort((a, b) => a[1] - b[1])[0][0];
    setPreview(current.dock);
  }
  function end(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (current.moved && event.type === "pointerup") setPreferences((value) => ({ ...value, dock: current.dock, layout: current.dock === "left" || current.dock === "right" ? "vertical" : "horizontal" }));
    drag.current = null; setPreview(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  return <>
    {preview && <div className={`toolbar-dock-preview dock-${preview}`} aria-hidden="true" />}
    <div ref={toolbar} className={`canvas-toolbox dock-${preferences.dock} layout-${preferences.layout}`} data-dock={preferences.dock} data-layout={preferences.layout}>
      <div role="toolbar" aria-label={t("白板工具栏")} aria-orientation={preferences.layout} className="canvas-tool-strip">
        <button type="button" className="tool-grip" title={t("拖动到画布四边吸附；也可在工具栏设置中选择位置")} aria-label={t("拖动工具栏")} onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}><Icon name="grip" /></button>
        <span className="tool-separator" />
        {tools.map((tool) => <button type="button" key={tool.icon} className={`canvas-tool tool-${tool.icon}`} aria-label={tool.label} title={`${tool.label}${tool.shortcut ? `（${tool.shortcut}）` : ""}`} disabled={tool.disabled} onClick={tool.onClick}><Icon name={tool.icon} /><span className="tool-tooltip">{tool.label}</span></button>)}
        <span className="tool-separator" />
        <button type="button" className="canvas-tool" aria-label={t("工具栏设置")} title={t("工具栏设置")} aria-expanded={panel === "settings"} aria-controls="canvas-toolbar-settings" onClick={(event) => { panelTrigger.current = event.currentTarget; setPanel(panel === "settings" ? null : "settings"); }}><Icon name="settings" /></button>
        <button type="button" className="canvas-tool" aria-label={t("快捷键与操作说明")} title={t("快捷键与操作说明")} aria-expanded={panel === "help"} aria-controls="canvas-toolbar-help" onClick={(event) => { panelTrigger.current = event.currentTarget; setPanel(panel === "help" ? null : "help"); }}><Icon name="help" /></button>
      </div>
      {panel === "settings" && <div ref={popover} className="canvas-toolbar-popover canvas-toolbar-settings" id="canvas-toolbar-settings" role="group" aria-label={t("工具栏布局与停靠")}><strong>{t("工具栏")}</strong><p>{t("显示方向")}</p><div className="segmented-control" role="group" aria-label={t("显示方向")}>{([["horizontal", t("横向")], ["vertical", t("纵向")]] as const).map(([layout, label]) => <button type="button" key={layout} aria-pressed={preferences.layout === layout} onClick={() => setPreferences((value) => ({ ...value, layout }))}>{t(label)}</button>)}</div><p>{t("吸附位置")}</p><div className="segmented-control dock-options" role="group" aria-label={t("吸附位置")}>{([["top", t("上边缘")], ["bottom", t("下边缘")], ["left", t("左边缘")], ["right", t("右边缘")]] as const).map(([dock, label]) => <button type="button" key={dock} aria-pressed={preferences.dock === dock} onClick={() => setPreferences({ dock, layout: dock === "left" || dock === "right" ? "vertical" : "horizontal" })}>{t(label)}</button>)}</div><small>{t("拖动六点手柄可快速停靠，位置和方向会自动记住。")}</small></div>}
      {panel === "help" && <div ref={popover} className="canvas-toolbar-popover canvas-toolbar-help" id="canvas-toolbar-help" role="group" aria-label={t("快捷键与操作说明")}>
        <strong>{t("快捷键与操作说明")}</strong>
        <ul>
          <li>{t("卡片显示模型摘要，点击展开全文")}</li>
          <li>{t("双击正文编辑 Markdown")}</li>
          <li>{t("四向端口拖出有向连线")}</li>
          <li>{t("框选或 Ctrl 多选")}</li>
          <li>{t("Ctrl+Z 撤回")}</li>
          <li>{t("Delete 删除")}</li>
          <li>{t("N 新建节点")}</li>
        </ul>
      </div>}
    </div>
  </>;
}
