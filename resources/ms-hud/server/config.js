"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

// Configuration error with a stable code. The message never carries configuration values.
class HudConfigError extends Error {
  constructor(code, detail = "") { super(detail ? `${code}: ${detail}` : code); this.name = "HudConfigError"; this.code = code; }
}
const fail = (code, detail) => { throw new HudConfigError(code, detail); };

// P5: shortcut keys come from an allow-list (letters, digits, arrows, space, enter, tab collide with gameplay and chat).
const KEY_PATTERN = /^(f[5-8]|(?:numpad|num)[0-9]|insert|delete|home|end|pageup|pagedown)$/;
// f1..f4: spell sets. f9: ArcaneMP settings shortcut, f10: game settings menu, f11: window/fullscreen toggle, f12: Steam screenshot (in-game spike 2026-12-02).
const RESERVED_KEY_PATTERN = /^f(?:[1-4]|9|1[0-2])$/;
const DEFAULT_EDIT_KEY = "f6";
const DEFAULT_TOGGLE_KEY = "f7";

const NATIVE_HIDE_MAX_ENTRIES = 64;
const NATIVE_HIDE_NAME_MAX = 64;
const ROLE_LABELS_MAX_ENTRIES = 16;
const ROLE_LABELS_MAX_CHARS = 4096;
const ROLE_PATTERN = /^[a-z0-9_-]{1,32}$/;
const ROLE_ENTRY_KEYS = Object.freeze(["role", "label"]);
const LABEL_MAX = 16;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u; // control and format characters (bidi overrides, zero width) and line/paragraph separators

// Hardcoded limits (not environment variables). Contract: docs/architecture-plan-ms-hud.md section 4.1.
const LIMITS = Object.freeze({
  MAX_MONEY: 999999999, // U29, whole galleons
  TITLE_MAX: 48,
  TEXT_MAX: 240,
  TOAST_DURATION_MIN_MS: 1000,
  TOAST_DURATION_MAX_MS: 30000,
  // Default toast duration per type, resolved on the server (the --hud-toast-ms-* tokens).
  TOAST_DEFAULT_MS: Object.freeze({ info: 5000, success: 4000, warning: 7000, error: 10000 }),
  // Token buckets per target player. `error` has its own bucket so a flood of info cannot starve errors.
  NOTIFY_BUCKET: Object.freeze({ burst: 6, refillMs: 500 }),
  ERROR_BUCKET: Object.freeze({ burst: 3, refillMs: 1000 }),
  MONEY_MIN_GAP_MS: 250, // at most one setMoney send per gap, with a trailing send of the latest value
  OPENING_QUEUE_MAX: 8, // notifications waiting for the client ack while a session is opening
  OPENING_QUEUE_TTL_MS: 15000,
  MAX_WIDGET_OWNERS: 16,
  LOAD_TIMEOUT_MS: 2000,
  CLOCK_RESYNC_MS: 30000,
  OPEN_ACK_TIMEOUT_MS: 30000,
  ROLE_POLL_MS: 5000,
});

function readEnvFile(filename) {
  if (!filename) return {};
  try { return parseEnv(fs.readFileSync(filename, "utf8").replace(/^﻿/, "")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    return fail("ENV_FILE_UNREADABLE");
  }
}

// Empty or blank = fallback. Comparison after trim and lower-case.
function parseKey(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const key = raw.trim().toLowerCase();
  if (RESERVED_KEY_PATTERN.test(key)) fail("KEY_RESERVED", name);
  if (!KEY_PATTERN.test(key)) fail("KEY_INVALID", name);
  return key;
}

// Comma separated exact group names, or "*" alone. Empty = []. Names are trimmed; an empty name (stray comma) fails closed; duplicates collapse.
function parseNativeHide(raw) {
  if (raw === undefined || raw.trim() === "") return [];
  if (raw.trim() === "*") return ["*"];
  const names = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (name.length < 1 || name.length > NATIVE_HIDE_NAME_MAX || name === "*" || CONTROL_CHARACTERS.test(part)) fail("NATIVE_HIDE_INVALID");
    if (!names.includes(name)) names.push(name);
  }
  if (names.length > NATIVE_HIDE_MAX_ENTRIES) fail("NATIVE_HIDE_INVALID");
  return names;
}

// Exceptions to MS_HUD_NATIVE_HIDE=*: comma separated exact group names that stay visible. Only valid together with "*" (a list of
// names to hide already says which ones to hide, and an exception with nothing hidden has no meaning), "*" itself is not a name.
function parseNativeKeep(raw, nativeHide) {
  if (raw === undefined || raw.trim() === "") return [];
  if (nativeHide.length !== 1 || nativeHide[0] !== "*") fail("NATIVE_KEEP_INVALID");
  const names = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (name.length < 1 || name.length > NATIVE_HIDE_NAME_MAX || name === "*" || CONTROL_CHARACTERS.test(part)) fail("NATIVE_KEEP_INVALID");
    if (!names.includes(name)) names.push(name);
  }
  if (names.length > NATIVE_HIDE_MAX_ENTRIES) fail("NATIVE_KEEP_INVALID");
  return names;
}

// JSON array of { role, label } in priority order. Unknown keys, duplicates, bad roles, bad or long labels, > 16 entries fail closed.
function parseRoleLabels(raw) {
  if (raw === undefined || raw.trim() === "") return [];
  if (raw.length > ROLE_LABELS_MAX_CHARS) fail("ROLE_LABELS_INVALID");
  let list;
  try { list = JSON.parse(raw); } catch { return fail("ROLE_LABELS_INVALID"); }
  if (!Array.isArray(list) || list.length > ROLE_LABELS_MAX_ENTRIES) fail("ROLE_LABELS_INVALID");
  const seen = new Set();
  return list.map(entry => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) fail("ROLE_LABELS_INVALID");
    if (Object.keys(entry).length !== ROLE_ENTRY_KEYS.length || !ROLE_ENTRY_KEYS.every(key => Object.prototype.hasOwnProperty.call(entry, key))) fail("ROLE_LABELS_INVALID");
    if (typeof entry.role !== "string" || !ROLE_PATTERN.test(entry.role) || seen.has(entry.role)) fail("ROLE_LABELS_INVALID");
    if (typeof entry.label !== "string" || entry.label.length > LABEL_MAX * 4 || CONTROL_CHARACTERS.test(entry.label)) fail("ROLE_LABELS_INVALID");
    const label = entry.label.trim().normalize("NFC");
    if (label.length < 1 || label.length > LABEL_MAX) fail("ROLE_LABELS_INVALID");
    seen.add(entry.role);
    return Object.freeze({ role: entry.role, label });
  });
}

// Precedence: process env > ms-hud/.env. There is no database setting here: preferences go through ms-sql.
function loadConfig(env = process.env, options = {}) {
  const own = options.envFile !== undefined ? options.envFile : env === process.env ? path.resolve(__dirname, "../.env") : null;
  env = { ...readEnvFile(own), ...env };
  const editKey = parseKey(env, "MS_HUD_EDIT_KEY", DEFAULT_EDIT_KEY);
  const toggleKey = parseKey(env, "MS_HUD_TOGGLE_KEY", DEFAULT_TOGGLE_KEY);
  if (editKey === toggleKey) fail("KEY_CONFLICT");
  const nativeHide = parseNativeHide(env.MS_HUD_NATIVE_HIDE);
  return Object.freeze({
    keys: Object.freeze({ edit: editKey, toggle: toggleKey }),
    nativeHide: Object.freeze(nativeHide),
    nativeKeep: Object.freeze(parseNativeKeep(env.MS_HUD_NATIVE_KEEP, nativeHide)),
    roleLabels: Object.freeze(parseRoleLabels(env.MS_HUD_ROLE_LABELS)),
    limits: LIMITS,
  });
}

module.exports = { loadConfig, HudConfigError, LIMITS, KEY_PATTERN };
