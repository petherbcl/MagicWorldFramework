// Page mirror of server/layout.js (plan 3.4, TASK-12). Pure: no DOM, no React, no runtime globals.
// Same rules, same results, checked against the shared fixtures test/fixtures/layout-cases.json:
//
//   normalize(value)   lenient (stored row or server reply): never throws, a bad widget goes back to its default as a whole;
//                      `version` is ignored (the server does the same)
//   validate(value)    strict (a layout the editor is about to send): whole payload accepted or rejected, never throws
//   defaults()         a fresh mutable copy of DEFAULT_LAYOUT
//   placement(widget, viewport, size)  where the widget box ends up inside the centred 16:9 safe area
//
// Values are compared raw (before rounding): 60.004 is above the limit even though it would round to 60.

export const LAYOUT_VERSION = 1;
export const MAX_LAYOUT_BYTES = 2048;
export const MAX_OFFSET = 60;
export const INVALID_LAYOUT = "INVALID_LAYOUT";

export const WIDGET_IDS = Object.freeze(["identity", "health", "clock", "money", "toasts"]);
export const ANCHORS = Object.freeze(["tl", "tc", "tr", "bl", "bc", "br"]);
export const CENTER_ANCHORS = Object.freeze(["tc", "bc"]);
export const SCALES = Object.freeze(["sm", "md", "lg"]);
// 90 % / 100 % / 120 % (P9).
export const SCALE_FACTORS = Object.freeze({ sm: 0.9, md: 1, lg: 1.2 });
export const TOAST_DURATIONS = Object.freeze([1, 2]);
// Never hidden by the layout (handoff 4.2 and 4.6).
export const FORCED_VISIBLE = Object.freeze(["health", "toasts"]);

const WIDGET_KEYS = Object.freeze(["anchor", "dx", "dy", "scale", "visible"]);
const TOP_KEYS = Object.freeze(["version", "widgets", "toastDuration"]);

function deepFreeze(object) {
  for (const key of Object.keys(object)) {
    const child = object[key];
    if (child !== null && typeof child === "object") deepFreeze(child);
  }
  return Object.freeze(object);
}

// Same values as DEFAULT_LAYOUT in server/layout.js (money.dy 4.25, U33); the test compares both against the fixtures.
export const DEFAULT_LAYOUT = deepFreeze({
  version: LAYOUT_VERSION,
  widgets: {
    identity: { anchor: "bl", dx: 0, dy: 5.25, scale: "md", visible: true },
    health: { anchor: "bl", dx: 0, dy: 0, scale: "md", visible: true },
    clock: { anchor: "tr", dx: 0, dy: 0, scale: "md", visible: true },
    money: { anchor: "tr", dx: 0, dy: 4.25, scale: "md", visible: true },
    toasts: { anchor: "tc", dx: 14, dy: 0, scale: "md", visible: true },
  },
  toastDuration: 1,
});

const cloneWidget = widget => ({ anchor: widget.anchor, dx: widget.dx, dy: widget.dy, scale: widget.scale, visible: widget.visible });

/** A fresh, mutable copy of the default layout. */
export function defaults() {
  const widgets = {};
  for (const id of WIDGET_IDS) widgets[id] = cloneWidget(DEFAULT_LAYOUT.widgets[id]);
  return { version: LAYOUT_VERSION, widgets, toastDuration: DEFAULT_LAYOUT.toastDuration };
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Own data property or undefined: never walks the prototype chain and never runs a getter.
function readOwn(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

// True when `object` has exactly the expected own keys (enumerable data properties) and nothing else, symbols included.
function hasExactKeys(object, expected) {
  const own = Reflect.ownKeys(object);
  if (own.length !== expected.length) return false;
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return false;
  }
  return true;
}

function round2(value) {
  return Math.round(value * 100) / 100 + 0; // + 0 turns -0 into 0
}

function parseOffset(value, min) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < min || value > MAX_OFFSET) return null;
  return round2(value);
}

function buildWidget(id, anchor, dx, dy, scale, visible) {
  if (typeof anchor !== "string" || !ANCHORS.includes(anchor)) return null;
  if (typeof scale !== "string" || !SCALES.includes(scale)) return null;
  if (typeof visible !== "boolean") return null;
  const dxValue = parseOffset(dx, CENTER_ANCHORS.includes(anchor) ? -MAX_OFFSET : 0);
  const dyValue = parseOffset(dy, 0);
  if (dxValue === null || dyValue === null) return null;
  return { anchor, dx: dxValue, dy: dyValue, scale, visible: FORCED_VISIBLE.includes(id) ? true : visible };
}

function widgetFrom(id, raw) {
  return buildWidget(id, readOwn(raw, "anchor"), readOwn(raw, "dx"), readOwn(raw, "dy"), readOwn(raw, "scale"), readOwn(raw, "visible"));
}

const parseToastDuration = value => (TOAST_DURATIONS.includes(value) ? value : null);

// UTF-8 size of a string (what Buffer.byteLength gives on the server). A JSON.stringify result has no lone surrogates.
function utf8Length(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Lenient normalisation. Never throws, whatever the input. A bad or missing widget falls back to its own default as
 * a whole, unknown keys are ignored, forced fields are re-forced. The result is always a fresh, valid layout.
 */
export function normalize(value) {
  const result = defaults();
  try {
    if (!isPlainObject(value)) return result;
    const widgets = readOwn(value, "widgets");
    if (isPlainObject(widgets)) {
      for (const id of WIDGET_IDS) {
        const raw = readOwn(widgets, id);
        if (!isPlainObject(raw)) continue;
        const widget = widgetFrom(id, raw);
        if (widget !== null) result.widgets[id] = widget;
      }
    }
    const toastDuration = parseToastDuration(readOwn(value, "toastDuration"));
    if (toastDuration !== null) result.toastDuration = toastDuration;
    return result;
  } catch {
    return defaults();
  }
}

/**
 * Strict validation. Returns `{ ok: true, layout }` (offsets rounded to 2 decimals, health and toasts forced visible)
 * or `{ ok: false, code: "INVALID_LAYOUT" }`. Never throws. `options.maxBytes` exists for tests.
 */
export function validate(value, options = {}) {
  const reject = { ok: false, code: INVALID_LAYOUT };
  try {
    if (!isPlainObject(value) || !hasExactKeys(value, TOP_KEYS)) return reject;
    if (readOwn(value, "version") !== LAYOUT_VERSION) return reject;
    const toastDuration = parseToastDuration(readOwn(value, "toastDuration"));
    if (toastDuration === null) return reject;
    const widgets = readOwn(value, "widgets");
    if (!isPlainObject(widgets) || !hasExactKeys(widgets, WIDGET_IDS)) return reject;

    const layout = { version: LAYOUT_VERSION, widgets: {}, toastDuration };
    for (const id of WIDGET_IDS) {
      const raw = readOwn(widgets, id);
      if (!isPlainObject(raw) || !hasExactKeys(raw, WIDGET_KEYS)) return reject;
      const widget = widgetFrom(id, raw);
      if (widget === null) return reject;
      layout.widgets[id] = widget;
    }

    const maxBytes = Number.isSafeInteger(options.maxBytes) ? options.maxBytes : MAX_LAYOUT_BYTES;
    if (utf8Length(JSON.stringify(value)) > maxBytes) return reject;
    if (utf8Length(JSON.stringify(layout)) > maxBytes) return reject;
    return { ok: true, layout };
  } catch {
    return reject;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Placement inside the safe area (handoff 2, plan 5.1). Geometry only; the component feeds the result to cssvars.js.
// ---------------------------------------------------------------------------------------------------------------------

export const FRAME_ASPECT = 16 / 9;

/** `--font-root` of the design tokens: clamp(16px, 0.625vw + 4px, 20px). */
export function rootFontPx(viewportWidth) {
  return Math.min(20, Math.max(16, (0.625 * viewportWidth) / 100 + 4));
}

const isSize = value => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * Frame and safe area, in px, for a viewport `{ width, height, rem? }` (`rem` = px per rem, default `--font-root`).
 * The frame is the centred 16:9 box `min(100vw, 177.78vh)`; the margin is `--hud-safe: clamp(1rem, 1.5vw, 2.5rem)`.
 * Returns `null` for an unusable viewport.
 */
export function safeArea(viewport) {
  if (viewport === null || typeof viewport !== "object") return null;
  const { width, height } = viewport;
  if (!isSize(width) || !isSize(height) || width === 0 || height === 0) return null;
  const rem = isSize(viewport.rem) && viewport.rem > 0 ? viewport.rem : rootFontPx(width);
  const frameWidth = Math.min(width, height * FRAME_ASPECT);
  const frameHeight = frameWidth / FRAME_ASPECT;
  const frame = { left: (width - frameWidth) / 2, top: (height - frameHeight) / 2, width: frameWidth, height: frameHeight };
  const margin = Math.min(2.5 * rem, Math.max(rem, (1.5 * width) / 100));
  const safe = {
    left: frame.left + margin,
    top: frame.top + margin,
    right: frame.left + frame.width - margin,
    bottom: frame.top + frame.height - margin,
  };
  return { frame, safe, margin, rem };
}

/**
 * Where a widget ends up. `widget` is `{ anchor, dx, dy, scale }` (a normalised layout entry), `viewport` is
 * `{ width, height, rem? }` in px and `size` is the measured unscaled box `{ width, height }` in px (default 0 x 0:
 * only the anchor point is kept inside).
 *
 * Mirrors hud.css: tl/tr/bl/br anchor to the safe-area corner with an inward offset, tc/bc centre on the frame
 * centre plus `dx` (negative moves left), the box is scaled from the anchor (90/100/120 %).
 * The box is then clamped into the safe area (a valid `dy` of 60 rem can exceed a 1080p frame), so no stored layout
 * can put a widget off screen.
 *
 * Returns `{ x, y, width, height, scale, dx, dy, clamped, overflow }` or `null` for unusable input:
 *   x, y        top-left corner of the scaled box in viewport px (always inside the safe area unless `overflow`)
 *   width, height  size of the scaled box
 *   dx, dy      the effective offsets in rem after clamping (hand these to cssvars.js; they equal the input when not clamped)
 *   clamped     { x, y } true when that axis had to move
 *   overflow    true when the scaled box is larger than the safe area on some axis (it then sits at the near edge)
 */
export function placement(widget, viewport, size = { width: 0, height: 0 }) {
  if (widget === null || typeof widget !== "object") return null;
  const { anchor, dx, dy, scale } = widget;
  if (typeof anchor !== "string" || !ANCHORS.includes(anchor)) return null;
  if (typeof scale !== "string" || !SCALES.includes(scale)) return null;
  if (typeof dx !== "number" || !Number.isFinite(dx) || typeof dy !== "number" || !Number.isFinite(dy)) return null;
  if (size === null || typeof size !== "object" || !isSize(size.width) || !isSize(size.height)) return null;
  const area = safeArea(viewport);
  if (area === null) return null;

  const { frame, safe, rem } = area;
  const factor = SCALE_FACTORS[scale];
  const width = size.width * factor;
  const height = size.height * factor;
  const dxPx = dx * rem;
  const dyPx = dy * rem;
  const centerX = frame.left + frame.width / 2;

  let x;
  if (anchor === "tl" || anchor === "bl") x = safe.left + dxPx;
  else if (anchor === "tr" || anchor === "br") x = safe.right - dxPx - width;
  else x = centerX + dxPx - width / 2;
  const y = anchor[0] === "t" ? safe.top + dyPx : safe.bottom - dyPx - height;

  const maxX = safe.right - width;
  const maxY = safe.bottom - height;
  const clampAxis = (value, min, max) => (max < min ? min : Math.min(max, Math.max(min, value)));
  const clampedX = clampAxis(x, safe.left, maxX);
  const clampedY = clampAxis(y, safe.top, maxY);
  const movedX = clampedX !== x;
  const movedY = clampedY !== y;

  // Back to inward offsets in rem for the moved axes, so the page can use the same CSS variables.
  let outDx = dx;
  if (movedX) {
    if (anchor === "tl" || anchor === "bl") outDx = (clampedX - safe.left) / rem;
    else if (anchor === "tr" || anchor === "br") outDx = (safe.right - width - clampedX) / rem;
    else outDx = (clampedX + width / 2 - centerX) / rem;
  }
  let outDy = dy;
  if (movedY) outDy = anchor[0] === "t" ? (clampedY - safe.top) / rem : (safe.bottom - height - clampedY) / rem;

  return {
    x: clampedX,
    y: clampedY,
    width,
    height,
    scale: factor,
    dx: outDx,
    dy: outDy,
    clamped: { x: movedX, y: movedY },
    overflow: maxX < safe.left || maxY < safe.top,
  };
}
