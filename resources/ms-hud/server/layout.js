"use strict";

// Pure HUD layout module (plan section 3.4, TASK-04). No runtime globals, no I/O.
//
//   normalize(value)  lenient, for loading a stored row: never throws, bad widgets fall back to their default.
//   validate(value)   strict, for saving a client request: whole payload accepted or rejected, never throws.
//   serialize(layout) canonical JSON for storage, capped at MAX_LAYOUT_BYTES.
//
// There is no generic recursion: only the explicit keys of the schema are ever read, so the cost does not depend
// on the size or depth of the input. Mirrored by ui-src/src/lib/layout.mjs with test/fixtures/layout-cases.json.

const LAYOUT_VERSION = 1;
const MAX_LAYOUT_BYTES = 2048;
const MAX_OFFSET = 60;
const INVALID_LAYOUT = "INVALID_LAYOUT";

const WIDGET_IDS = Object.freeze(["identity", "health", "clock", "money", "toasts"]);
const ANCHORS = Object.freeze(["tl", "tc", "tr", "bl", "bc", "br"]);
const CENTER_ANCHORS = Object.freeze(["tc", "bc"]);
const SCALES = Object.freeze(["sm", "md", "lg"]);
// Visual factor per scale step (P9): 90 % / 100 % / 120 %.
const SCALE_FACTORS = Object.freeze({ sm: 0.9, md: 1, lg: 1.2 });
const TOAST_DURATIONS = Object.freeze([1, 2]);
// Widgets that can never be hidden (handoff 4.2 and 4.6).
const FORCED_VISIBLE = Object.freeze(["health", "toasts"]);

const WIDGET_KEYS = Object.freeze(["anchor", "dx", "dy", "scale", "visible"]);
const TOP_KEYS = Object.freeze(["version", "widgets", "toastDuration"]);

function deepFreeze(object) {
  for (const key of Object.keys(object)) {
    const child = object[key];
    if (child !== null && typeof child === "object") deepFreeze(child);
  }
  return Object.freeze(object);
}

// Copied from DEFAULT_LAYOUT in docs/design/mockups/hud-common.js; money.dy is 4.25 (U33).
const DEFAULT_LAYOUT = deepFreeze({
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

class LayoutError extends Error {
  constructor(code = INVALID_LAYOUT) {
    super(code);
    this.name = "LayoutError";
    this.code = code;
  }
}

function cloneWidget(widget) {
  return { anchor: widget.anchor, dx: widget.dx, dy: widget.dy, scale: widget.scale, visible: widget.visible };
}

/** A fresh, mutable copy of the default layout. */
function defaults() {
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

// True when `object` has exactly the expected own keys (all enumerable data properties) and nothing else
// (symbols and non-enumerable properties included). Reflect.ownKeys is linear but native: a 10 000-key input
// costs about a millisecond and is rejected on the length check alone.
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
  const rounded = Math.round(value * 100) / 100;
  return rounded + 0; // turns -0 into 0
}

function parseOffset(value, min) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < min || value > MAX_OFFSET) return null;
  return round2(value);
}

// Validates the five widget fields and returns a fresh widget (forced fields applied) or null.
function buildWidget(id, anchor, dx, dy, scale, visible) {
  if (typeof anchor !== "string" || !ANCHORS.includes(anchor)) return null;
  if (typeof scale !== "string" || !SCALES.includes(scale)) return null;
  if (typeof visible !== "boolean") return null;
  const dxValue = parseOffset(dx, CENTER_ANCHORS.includes(anchor) ? -MAX_OFFSET : 0);
  const dyValue = parseOffset(dy, 0);
  if (dxValue === null || dyValue === null) return null;
  return {
    anchor,
    dx: dxValue,
    dy: dyValue,
    scale,
    visible: FORCED_VISIBLE.includes(id) ? true : visible,
  };
}

function widgetFrom(id, raw) {
  return buildWidget(
    id,
    readOwn(raw, "anchor"),
    readOwn(raw, "dx"),
    readOwn(raw, "dy"),
    readOwn(raw, "scale"),
    readOwn(raw, "visible"),
  );
}

function parseToastDuration(value) {
  return TOAST_DURATIONS.includes(value) ? value : null;
}

/**
 * Lenient normalisation for a stored row. Never throws, whatever the input (string, array, null, hostile
 * objects). A bad or missing widget falls back to its own default, unknown keys are ignored, forced fields are
 * re-forced. The result is always a fresh, valid layout.
 */
function normalize(value) {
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

/** Canonical storage form (the layout is normalised first). Throws LayoutError over the size cap. */
function serialize(layout, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) ? options.maxBytes : MAX_LAYOUT_BYTES;
  const json = JSON.stringify(normalize(layout));
  if (Buffer.byteLength(json, "utf8") > maxBytes) throw new LayoutError(INVALID_LAYOUT);
  return json;
}

/**
 * Strict validation for a client save. Returns `{ ok: true, layout }` with the normalised layout (offsets
 * rounded to 2 decimals, health and toasts forced visible) or `{ ok: false, code: "INVALID_LAYOUT" }`.
 * The payload is accepted or rejected whole; it never throws. `options.maxBytes` exists for tests.
 */
function validate(value, options = {}) {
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

    // The structure is bounded here, so measuring the raw payload is cheap. Unrounded numbers are the only
    // way it can grow; the cap also guards the stored form.
    const maxBytes = Number.isSafeInteger(options.maxBytes) ? options.maxBytes : MAX_LAYOUT_BYTES;
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > maxBytes) return reject;
    if (Buffer.byteLength(JSON.stringify(layout), "utf8") > maxBytes) return reject;
    return { ok: true, layout };
  } catch {
    return reject;
  }
}

module.exports = Object.freeze({
  LAYOUT_VERSION,
  MAX_LAYOUT_BYTES,
  MAX_OFFSET,
  INVALID_LAYOUT,
  WIDGET_IDS,
  ANCHORS,
  CENTER_ANCHORS,
  SCALES,
  SCALE_FACTORS,
  TOAST_DURATIONS,
  FORCED_VISIBLE,
  DEFAULT_LAYOUT,
  LayoutError,
  defaults,
  normalize,
  validate,
  serialize,
});
