"use strict";

const { LIMITS } = require("./config");

// Input validation for the Hud export (plan section 4.1). Pure: no globals, no I/O. Every validator either returns the
// clean value or throws a HudError with the semantic code of section 4.1; none of them ever echoes the rejected value.

// Must match ms-character/server/validation.js (a test asserts the equality). ms-hud shares no code with it.
const HOUSES = Object.freeze(["Unaffiliated", "Gryffindor", "Hufflepuff", "Ravenclaw", "Slytherin"]);

const NOTIFY_TYPES = Object.freeze(["info", "success", "warning", "error"]);
// Limits come from config.js (single source of truth, plan section 4.1); only the widget names live here.
const { MAX_MONEY, TITLE_MAX, TEXT_MAX, TOAST_DURATION_MIN_MS: TOAST_MIN_MS, TOAST_DURATION_MAX_MS: TOAST_MAX_MS, TOAST_DEFAULT_MS } = LIMITS;
// Widgets a gameplay resource may hide (setWidgetHidden). health and toasts are locked (handoff 4.2, 4.6).
const HIDEABLE_WIDGETS = Object.freeze(["identity", "clock", "money"]);
const LOCKED_WIDGETS = Object.freeze(["health", "toasts"]);
const OWNER_PATTERN = /^[A-Za-z0-9:_.-]{1,64}$/;
// Work is bounded before normalising: a string longer than this can never fit once trimmed (NFC never grows a
// string by more than a factor of 3 for the limits above, and the limits are far below this).
const RAW_TEXT_LIMIT = 1024;

class HudError extends Error {
  constructor(code, message = code) { super(message); this.name = "HudError"; this.code = code; }
}
function check(condition, code) { if (!condition) throw new HudError(code); }

// Decimal-string identity (BIGINT) as in ms-character: a safe integer or a string "1".."9223372036854775807".
function publicId(value) {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  check(typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n, "INVALID_ID");
  return id;
}

// Plain object: created by `{}` / Object.create(null). Arrays, Date, Map and class instances are not.
function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Characters that must never reach a toast: C0 and C1 controls (newline and tab included), line/paragraph separators,
// zero-width characters, and bidi marks/overrides/isolates (Trojan Source style spoofing).
//   U+0000-001F, U+007F-009F   controls          U+2028-2029  line/paragraph separator
//   U+180E, U+200B-200D, U+2060-2064, U+FEFF     zero width / invisible
//   U+200E-200F, U+202A-202E, U+2066-2069        bidi marks, overrides, isolates
const FORBIDDEN_TEXT = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/u;

// Shared sanitiser: string, no lone surrogate, no forbidden character, NFC, trimmed, 1..max code points.
function sanitizeText(value, max, code) {
  check(typeof value === "string" && value.length <= RAW_TEXT_LIMIT, code);
  check(value.isWellFormed() && !FORBIDDEN_TEXT.test(value), code);
  const normalized = value.normalize("NFC").trim();
  const length = Array.from(normalized).length;
  check(length >= 1 && length <= max, code);
  return normalized;
}

function playerIdInput(value) {
  check(typeof value === "number" && Number.isSafeInteger(value) && value > 0, "INVALID_PLAYER");
  return value;
}

function typeInput(value) {
  check(typeof value === "string" && NOTIFY_TYPES.includes(value), "INVALID_TYPE");
  return value;
}

// Reads `input[key]` only when the key is an own property; absent and `undefined` both mean "not given".
function ownValue(input, key) {
  return Object.hasOwn(input, key) ? input[key] : undefined;
}

// input = { type, title?, text, durationMs? } (no other key). Returns { type, title: string | null, text, ms }.
function notifyInput(input) {
  check(isPlainObject(input), "INVALID_INPUT");
  let type, title, text, durationMs;
  try {
    // Unknown keys are rejected whole (no mass assignment). Reading can only throw for getters/proxies: also invalid.
    const keys = Object.keys(input);
    check(keys.every(key => key === "type" || key === "title" || key === "text" || key === "durationMs"), "INVALID_INPUT");
    type = ownValue(input, "type");
    title = ownValue(input, "title");
    text = ownValue(input, "text");
    durationMs = ownValue(input, "durationMs");
  } catch (error) {
    if (error instanceof HudError) throw error;
    throw new HudError("INVALID_INPUT");
  }
  typeInput(type);
  const cleanTitle = title === undefined ? null : sanitizeText(title, TITLE_MAX, "INVALID_TITLE");
  const cleanText = sanitizeText(text, TEXT_MAX, "INVALID_TEXT");
  let ms = TOAST_DEFAULT_MS[type];
  if (durationMs !== undefined) {
    check(typeof durationMs === "number" && Number.isInteger(durationMs) && durationMs >= TOAST_MIN_MS && durationMs <= TOAST_MAX_MS, "INVALID_DURATION");
    ms = durationMs;
  }
  return { type, title: cleanTitle, text: cleanText, ms };
}

// amount: integer 0..MAX_MONEY, or null (hides the widget). Numbers only: "5", 10n, NaN, Infinity are rejected.
function moneyInput(value) {
  if (value === null) return null;
  check(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_MONEY, "INVALID_AMOUNT");
  return value === 0 ? 0 : value; // -0 becomes 0
}

// setWidgetHidden: health and toasts are locked, anything else unknown is invalid.
function widgetInput(value) {
  check(typeof value === "string", "INVALID_WIDGET");
  check(!LOCKED_WIDGETS.includes(value), "WIDGET_LOCKED");
  check(HIDEABLE_WIDGETS.includes(value), "INVALID_WIDGET");
  return value;
}

function ownerInput(value) {
  check(typeof value === "string" && OWNER_PATTERN.test(value), "INVALID_OWNER");
  return value;
}

module.exports = {
  HudError, check, publicId, isPlainObject, sanitizeText,
  HOUSES, NOTIFY_TYPES, TOAST_DEFAULT_MS, TOAST_MIN_MS, TOAST_MAX_MS, TITLE_MAX, TEXT_MAX, MAX_MONEY, HIDEABLE_WIDGETS, LOCKED_WIDGETS,
  playerIdInput, typeInput, notifyInput, moneyInput, widgetInput, ownerInput,
};
