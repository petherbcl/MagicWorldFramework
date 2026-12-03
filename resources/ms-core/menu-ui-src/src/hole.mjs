// Pure avatar-hole protocol of the menu page (handoff 3 and 6). No DOM, no React, no runtime globals: the rect
// source, the sender and the timers are injected, so the deduplication and the entry/exit protocol are testable.
//
// Rules:
//   - `ms-menu:hole` is sent only when the reported value changes (`force` resends it: ms-menu:refresh).
//   - `visible: true` is never reported before `settleMs` after `start()` (panel fade + stagger), and never after `hide()`
//     (exit): `visible: false` goes out first, then the page fades.
//   - Coordinates are integers in CSS px of the view.

export const DEFAULT_SETTLE_MS = 360;
const MAX_SETTLE_MS = 2000;

/** Reads `--menu-hole-settle-ms` (a bare number of ms) from computed style; falls back to 360 on anything unusable. */
export function readSettleMs(raw, fallback = DEFAULT_SETTLE_MS) {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(value) && value >= 0 && value <= MAX_SETTLE_MS ? Math.round(value) : fallback;
}

/** `{ x, y, w, h }` as integers from a DOMRect-like object, or `null` when it is not usable. */
export function measure(rect) {
  if (rect === null || typeof rect !== "object") return null;
  const { left, top, width, height } = rect;
  if (![left, top, width, height].every(Number.isFinite)) return null;
  return { x: Math.round(left), y: Math.round(top), w: Math.round(width), h: Math.round(height) };
}

export function createHoleReporter({ getRect, send, settleMs = DEFAULT_SETTLE_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let settled = false;
  let hidden = false;
  let disposed = false;
  let started = false;
  let timer = null;
  let last = null;

  function report(force = false) {
    if (disposed) return null;
    const box = measure(getRect());
    if (box === null) return null;
    const visible = settled && !hidden && box.w > 0 && box.h > 0;
    const message = { ...box, visible };
    const key = `${message.x},${message.y},${message.w},${message.h},${message.visible}`;
    if (!force && key === last) return null;
    last = key;
    send(message);
    return message;
  }

  return {
    /** Mount: reports the hole hidden at once, then visible once `settleMs` has passed. */
    start() {
      if (disposed || started) return;
      started = true;
      report(true);
      if (hidden) return;
      timer = setTimer(() => { timer = null; settled = true; report(); }, settleMs);
    },
    /** Layout changed (ResizeObserver, resize). Deduplicated. */
    report: () => report(false),
    /** ms-menu:refresh: the client lost the anchor, report again whatever the value. */
    refresh: () => report(true),
    /** Exit: visible false first. Permanent for this reporter. */
    hide() {
      if (disposed || hidden) return;
      hidden = true;
      if (timer !== null) { clearTimer(timer); timer = null; }
      report();
    },
    dispose() {
      disposed = true;
      if (timer !== null) { clearTimer(timer); timer = null; }
    },
    get settled() { return settled; },
  };
}

/** Text of the unavailable-preview placeholder for a `ms-menu:preview` payload (unknown reasons read as REFUSED). */
export function previewReasonText(reason) {
  return reason === "HDR"
    ? "O ecrã está em HDR. A personagem aparece no resto do menu."
    : "O jogo não a pôde mostrar agora. A personagem aparece no resto do menu.";
}

/** Whether a `ms-menu:preview` payload means "no preview". Anything but `status: "unavailable"` keeps the preview on. */
export function isPreviewOff(payload) {
  return payload !== null && typeof payload === "object" && payload.status === "unavailable";
}

/** Cover value from `amp:hole:cover`: a bounded string, or "" (remove) for null and anything else. */
export function coverValue(payload) {
  const cover = payload !== null && typeof payload === "object" ? payload.cover : null;
  return typeof cover === "string" && cover.length <= 512 ? cover : "";
}
