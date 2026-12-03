"use strict";

const UNIQUE_IDENTIFIERS = Object.freeze(["accountId", "steamId", "epicId", "discordId", "hardwareId"]);

class CoreError extends Error {
  constructor(code, message = code) { super(message); this.name = "CoreError"; this.code = code; }
}

function check(condition, code) { if (!condition) throw new CoreError(code); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function json(value, maxBytes = 16384) {
  check(value !== undefined, "INVALID_JSON");
  let encoded;
  try {
    encoded = JSON.stringify(value, (key, item) => {
      check(!["__proto__", "constructor", "prototype"].includes(key), "INVALID_JSON_KEY");
      check(typeof item !== "function" && typeof item !== "undefined" && typeof item !== "symbol", "INVALID_JSON");
      if (typeof item === "number") check(Number.isFinite(item), "INVALID_JSON");
      return item;
    });
  } catch (error) { if (error instanceof CoreError) throw error; throw new CoreError("INVALID_JSON"); }
  check(typeof encoded === "string" && Buffer.byteLength(encoded) <= maxBytes, "JSON_TOO_LARGE");
  return encoded;
}
function metadata(key, value) {
  check(typeof key === "string" && /^[a-z][a-zA-Z0-9_.:-]{0,63}$/.test(key) &&
    !["userId", "roles", "allowlist", "identities", "permissions", "prototype", "constructor"].includes(key), "INVALID_METADATA_KEY");
  return JSON.parse(json(value));
}
function observed(player) {
  const result = {};
  for (const key of ["accountId", "steamId", "epicId", "discordId", "discordName", "hardwareId", "ip", "nickname"]) {
    const value = player[key];
    if (typeof value === "string" && value.trim()) result[key] = value.trim().slice(0, key === "nickname" ? 100 : 256).trimEnd();
  }
  return result;
}

function publicId(value) {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  check(typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n, "INVALID_ID");
  return id;
}
// SEC-03: true for errors that mean "the database can not answer right now" (ms-sql SqlError kinds or the
// repository's SQL_UNAVAILABLE), as opposed to bugs or validation failures.
const UNAVAILABLE_KINDS = ["NOT_READY", "CONNECTION", "TIMEOUT"];
const isDatabaseUnavailable = error => Boolean(error) && (error.code === "SQL_UNAVAILABLE" || UNAVAILABLE_KINDS.includes(error.kind));

// Custom menu validators (plan TASK-03). Pure: anything from the client or another resource goes through them.
const MENU_ACTIONS = Object.freeze(["map", "settings"]);
// Reasons a client may report on ms-core:menu:closed (server-only reasons are never accepted from the client).
const MENU_CLIENT_CLOSE_REASONS = Object.freeze(["USER", "ACTION", "PAGE_FAILED", "CLIENT_ERROR", "WORLD_CHANGED"]);
const MENU_KEY_LABEL_MAX = 16;
const MENU_NAME_MAX = 65;
const MENU_KEY_LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} +./_-]{0,15}$/u;
// Control, bidi (U+202A-202E, U+2066-2069), zero width (U+200B-200D, U+2060, U+FEFF) and lone surrogates.
const MENU_FORBIDDEN_CHARS = /[\p{Cc}‪-‮⁦-⁩​-‍⁠﻿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

// Key label shown in the menu (e.g. "M", "ESC"): returns the label itself or null.
function menuKeyLabel(value) {
  if (typeof value !== "string" || value === "") return null;
  if (MENU_FORBIDDEN_CHARS.test(value)) return null;
  if (Array.from(value).length > MENU_KEY_LABEL_MAX) return null;
  // Plain allowlist (ESC, M, F5, Num 1, ...): no markup characters such as * ` [ < > can reach the **key** hint text.
  if (!MENU_KEY_LABEL_PATTERN.test(value)) return null;
  return value;
}
// Only the exact strings "map" and "settings"; anything else is null.
function menuAction(value) { return typeof value === "string" && MENU_ACTIONS.includes(value) ? value : null; }
function menuCloseReason(value) { return typeof value === "string" && MENU_CLIENT_CLOSE_REASONS.includes(value) ? value : null; }
// Highest of admin > moderator > player among the character roles; house roles and unknown values are ignored.
function accountRole(roles) {
  const list = Array.isArray(roles) ? roles : [];
  if (list.includes("admin")) return "admin";
  if (list.includes("moderator")) return "moderator";
  return "player";
}
// First name + last name joined by one space, cut to 65 characters. Text only, never HTML.
function menuName(firstName, lastName) {
  const parts = [firstName, lastName].filter(part => typeof part === "string" && part.trim() !== "").map(part => part.trim());
  const joined = parts.join(" ");
  // Rows edited outside the creation flow skip its character rules: fail closed (no name, so no character) on control, bidi,
  // zero width or lone surrogate characters.
  if (MENU_FORBIDDEN_CHARS.test(joined)) return "";
  return Array.from(joined).slice(0, MENU_NAME_MAX).join("").trimEnd();
}
module.exports = {
  CoreError, isDatabaseUnavailable, check, clone, json, metadata, observed, publicId, UNIQUE_IDENTIFIERS,
  menuKeyLabel, menuAction, menuCloseReason, accountRole, menuName,
};
