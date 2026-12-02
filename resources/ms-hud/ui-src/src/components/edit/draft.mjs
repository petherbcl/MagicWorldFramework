// Pure draft logic of the edit mode (TASK-15). No DOM, no React, no runtime globals; tested by test/ui-edit.test.js.
//
// A "layout" is the validated payload of lib/layout.mjs. Every function here takes a layout and returns a NEW layout
// (never mutates the input); an operation that changes nothing returns the very same object.
//
// Geometry: everything is in viewport px. `ctx` is
//   { viewport: { width, height, rem? },          the window size and px per rem
//     sizes:    { [widgetId]: { width, height } }, measured UNSCALED boxes (offsetWidth/offsetHeight) of the widgets;
//                                                  a missing or empty one falls back to a typical size
//     panel:    { left, top, right, bottom } | null }   the edit panel, which no widget may overlap
// The scaled box of a widget comes from `placement` (lib/layout.mjs), the same function the HUD uses to place it, so
// what the editor shows is what the HUD will draw.

import {
  ANCHORS, CENTER_ANCHORS, FORCED_VISIBLE, MAX_OFFSET, SCALES, TOAST_DURATIONS, WIDGET_IDS, defaults, placement, safeArea,
} from "../../lib/layout.mjs";

export const WIDGET_NAMES = Object.freeze({
  identity: "Identidade", health: "Vida", clock: "Relógio", money: "Dinheiro", toasts: "Notificações",
});
// Why a switch is locked (handoff 4.6): written next to the control, never only a disabled look.
export const LOCKED_REASONS = Object.freeze({
  health: "Obrigatório: o HUD do jogo está escondido.",
  toasts: "Obrigatório: mostra erros do servidor.",
});
export const NO_FEED_REASON = "Sem economia ligada.";
export const NO_FEED_NOTE = "Sem economia ligada: não aparece";
export const HIDDEN_NOTE = "Oculto no jogo";
export const ANCHOR_LABELS = Object.freeze({
  tl: "canto superior esquerdo",
  tc: "centro superior",
  tr: "canto superior direito",
  bl: "canto inferior esquerdo",
  bc: "centro inferior",
  br: "canto inferior direito",
});

// Steps in rem so they follow the fluid root like the grid dots do (--hud-grid 0.5rem, --hud-grid-snap 2rem; 8 px and
// 32 px at a 16 px root).
export const ARROW_STEP_REM = 0.5;
export const SHIFT_STEP_REM = 2;
export const SNAP_REM = 2;
export const PANEL_GAP_PX = 8;

// Typical unscaled sizes (rem) when a widget is not in the DOM (hidden, no feed, empty toast column). Handoff 2.
export const FALLBACK_SIZE_REM = Object.freeze({
  identity: { width: 19, height: 4.5 },
  health: { width: 19, height: 4.25 },
  clock: { width: 9, height: 3.5 },
  money: { width: 13, height: 3.5 },
  toasts: { width: 22, height: 5 },
});

const round2 = value => Math.round(value * 100) / 100 + 0; // + 0 turns -0 into 0
const isWidgetId = id => typeof id === "string" && WIDGET_IDS.includes(id);

// ---------------------------------------------------------------------------------------------------------------------
// Layout copies and comparison
// ---------------------------------------------------------------------------------------------------------------------

export function cloneLayout(layout) {
  const widgets = {};
  for (const id of WIDGET_IDS) {
    const w = layout.widgets[id];
    widgets[id] = { anchor: w.anchor, dx: w.dx, dy: w.dy, scale: w.scale, visible: w.visible };
  }
  return { version: layout.version, widgets, toastDuration: layout.toastDuration };
}

/** Field by field equality of two layouts (the "dirty" test). */
export function layoutEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.toastDuration !== b.toastDuration) return false;
  for (const id of WIDGET_IDS) {
    const x = a.widgets[id];
    const y = b.widgets[id];
    if (x.anchor !== y.anchor || x.dx !== y.dx || x.dy !== y.dy || x.scale !== y.scale || x.visible !== y.visible) return false;
  }
  return true;
}

function withWidget(layout, id, patch) {
  const next = cloneLayout(layout);
  next.widgets[id] = { ...next.widgets[id], ...patch };
  return next;
}

// ---------------------------------------------------------------------------------------------------------------------
// Plain edits
// ---------------------------------------------------------------------------------------------------------------------

/** The predefined layout (a fresh copy). Reversible: the caller keeps the baseline. */
export const resetLayout = () => defaults();

/** health and toasts can never be hidden (handoff 4.2, 4.6); `unfed` ids (no data feeding them) cannot be toggled either. */
export function canToggle(id, unfed = []) {
  return isWidgetId(id) && !FORCED_VISIBLE.includes(id) && !unfed.includes(id);
}

export function setVisible(layout, id, visible, unfed = []) {
  if (!canToggle(id, unfed) || typeof visible !== "boolean") return layout;
  if (layout.widgets[id].visible === visible) return layout;
  return withWidget(layout, id, { visible });
}

export function setToastDuration(layout, value) {
  if (!TOAST_DURATIONS.includes(value) || layout.toastDuration === value) return layout;
  const next = cloneLayout(layout);
  next.toastDuration = value;
  return next;
}

// ---------------------------------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------------------------------

const validSize = size => size && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;

/** Unscaled box of a widget in px: the measured one, else the fallback for its id. */
export function sizeOf(ctx, id) {
  const measured = ctx.sizes && ctx.sizes[id];
  if (validSize(measured)) return { width: measured.width, height: measured.height };
  const area = safeArea(ctx.viewport);
  const rem = area ? area.rem : 16;
  const fallback = FALLBACK_SIZE_REM[id];
  return { width: fallback.width * rem, height: fallback.height * rem };
}

/** Scaled box `{ x, y, width, height, ... }` of a widget of `layout` (placement result), or null for an unusable viewport. */
export function boxOf(layout, id, ctx) {
  return placement(layout.widgets[id], ctx.viewport, sizeOf(ctx, id));
}

const clampOffset = (anchor, value) => {
  const min = CENTER_ANCHORS.includes(anchor) ? -MAX_OFFSET : 0;
  return Math.min(MAX_OFFSET, Math.max(min, value));
};

// px the box has to move to the left to clear the panel (0 when it does not overlap it).
function panelShift(box, panel) {
  if (!panel) return 0;
  const overlapsY = box.y < panel.bottom && box.y + box.height > panel.top;
  const overlapsX = box.x + box.width > panel.left - PANEL_GAP_PX && box.x < panel.right;
  return overlapsY && overlapsX ? box.x + box.width - (panel.left - PANEL_GAP_PX) : 0;
}

// Final pass of every geometric edit: clamp into the safe area (placement), keep the offsets inside 0..60 rem and
// move the widget out of the panel by changing `dx`. A widget wider than the free space stays at the near edge.
function finalize(widget, id, ctx) {
  const size = sizeOf(ctx, id);
  let current = { ...widget };
  for (let pass = 0; pass < 2; pass += 1) {
    const box = placement(current, ctx.viewport, size);
    if (!box) return current;
    current = { ...current, dx: round2(clampOffset(current.anchor, box.dx)), dy: round2(clampOffset("tl", box.dy)) };
    const shift = panelShift(placement(current, ctx.viewport, size), ctx.panel);
    if (shift <= 0) break;
    const rem = safeArea(ctx.viewport).rem;
    // Left of the panel: tl/bl/tc/bc lose dx, tr/br gain it.
    const delta = current.anchor === "tr" || current.anchor === "br" ? shift / rem : -shift / rem;
    current = { ...current, dx: round2(clampOffset(current.anchor, current.dx + delta)) };
  }
  const box = placement(current, ctx.viewport, size);
  return box ? { ...current, dx: round2(clampOffset(current.anchor, box.dx)), dy: round2(clampOffset("tl", box.dy)) } : current;
}

function sameWidget(a, b) {
  return a.anchor === b.anchor && a.dx === b.dx && a.dy === b.dy && a.scale === b.scale && a.visible === b.visible;
}

function commit(layout, id, widget) {
  return sameWidget(layout.widgets[id], widget) ? layout : withWidget(layout, id, widget);
}

/**
 * The widget fields (anchor, dx, dy in rem) that put the scaled box `rect` (`{ x, y, width, height }` in px) where it
 * is, converted to the nearest anchor: column left / centre / right by the thirds of the frame, row top / bottom by
 * its middle. The box is first clamped into the safe area. `snap` rounds the offsets to the 2 rem grid.
 */
export function widgetFromRect(widget, id, rect, ctx, { snap = false } = {}) {
  const area = safeArea(ctx.viewport);
  if (!area) return widget;
  const { frame, safe, rem } = area;
  const w = rect.width;
  const h = rect.height;
  const clampAxis = (value, min, max) => (max < min ? min : Math.min(max, Math.max(min, value)));
  const x = clampAxis(rect.x, safe.left, safe.right - w);
  const y = clampAxis(rect.y, safe.top, safe.bottom - h);
  const centerX = frame.left + frame.width / 2;
  const cx = x + w / 2 - frame.left;
  const column = cx < frame.width * 0.33 ? "l" : cx > frame.width * 0.67 ? "r" : "c";
  const row = y + h / 2 < frame.top + frame.height / 2 ? "t" : "b";
  const anchor = row + column;
  let dxPx = column === "l" ? x - safe.left : column === "r" ? safe.right - (x + w) : x + w / 2 - centerX;
  let dyPx = row === "t" ? y - safe.top : safe.bottom - (y + h);
  if (snap) {
    const grid = SNAP_REM * rem;
    dxPx = Math.round(dxPx / grid) * grid;
    dyPx = Math.round(dyPx / grid) * grid;
  }
  if (column !== "c") dxPx = Math.max(0, dxPx);
  dyPx = Math.max(0, dyPx);
  const next = { ...widget, anchor, dx: round2(clampOffset(anchor, dxPx / rem)), dy: round2(clampOffset("tl", dyPx / rem)) };
  return finalize(next, id, ctx);
}

/**
 * Drag: the box that was at `start` (a `boxOf` result taken when the drag began) moved by (`deltaX`, `deltaY`) px.
 * Absolute from the start, so a missed pointer event never accumulates an error. `snap` is true unless Alt is held.
 */
export function dragTo(layout, id, start, deltaX, deltaY, ctx, { snap = true } = {}) {
  if (!isWidgetId(id) || !start) return layout;
  const rect = { x: start.x + deltaX, y: start.y + deltaY, width: start.width, height: start.height };
  return commit(layout, id, widgetFromRect(layout.widgets[id], id, rect, ctx, { snap }));
}

/** Arrow key: moves the box by one step (8 px, or 32 px with `shift`) in (`stepX`, `stepY`) in -1..1, without snapping. */
export function nudge(layout, id, stepX, stepY, ctx, { shift = false } = {}) {
  if (!isWidgetId(id)) return layout;
  const box = boxOf(layout, id, ctx);
  const area = safeArea(ctx.viewport);
  if (!box || !area) return layout;
  const step = (shift ? SHIFT_STEP_REM : ARROW_STEP_REM) * area.rem;
  const rect = { x: box.x + stepX * step, y: box.y + stepY * step, width: box.width, height: box.height };
  return commit(layout, id, widgetFromRect(layout.widgets[id], id, rect, ctx, { snap: false }));
}

/** Anchor button: the widget goes to that corner or centre with no offset (moved only as far as the panel needs). */
export function setAnchor(layout, id, anchor, ctx) {
  if (!isWidgetId(id) || typeof anchor !== "string" || !ANCHORS.includes(anchor)) return layout;
  return commit(layout, id, finalize({ ...layout.widgets[id], anchor, dx: 0, dy: 0 }, id, ctx));
}

/** Scale 90 / 100 / 120 %. The box grows from its anchor corner; it is pulled back inside the safe area if needed. */
export function setScale(layout, id, scale, ctx) {
  if (!isWidgetId(id) || typeof scale !== "string" || !SCALES.includes(scale)) return layout;
  if (layout.widgets[id].scale === scale) return layout;
  return commit(layout, id, finalize({ ...layout.widgets[id], scale }, id, ctx));
}

/** "Relógio movido para canto superior direito." (announced after every move). */
export function describeMove(id, widget) {
  return `${WIDGET_NAMES[id]} movido para ${ANCHOR_LABELS[widget.anchor]}.`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Keys (the page handles F6 and Escape itself while the editor has focus; `event.code` is empty in the game's CEF)
// ---------------------------------------------------------------------------------------------------------------------

export const DEFAULT_EDIT_KEY_LABEL = "F6";
const normalizeKey = text => text.toLowerCase().replace(/[\s_-]+/g, "");

/**
 * True when a keyboard event is the configured edit key. `label` is what `Key.getLabel` gave the script ("F6", "INSERT",
 * "PAGEUP", "NUMPAD0"); only `event.key` (and `location` 3 for the numeric keypad) is read, never `event.code`.
 */
export function isEditKey(event, label = DEFAULT_EDIT_KEY_LABEL) {
  if (!event || typeof event.key !== "string" || typeof label !== "string") return false;
  const key = normalizeKey(event.key);
  const wanted = normalizeKey(label);
  if (key === "" || wanted === "") return false;
  if (key === wanted) return true;
  return event.location === 3 && wanted === `numpad${key}`;
}

/** Arrow keys to a direction `[x, y]`, or null. */
export function arrowDirection(key) {
  switch (key) {
    case "ArrowLeft": return [-1, 0];
    case "ArrowRight": return [1, 0];
    case "ArrowUp": return [0, -1];
    case "ArrowDown": return [0, 1];
    default: return null;
  }
}
