// Normalises the `ms-menu:state` payload (handoff 5.2). No DOM, no React, no runtime globals, never throws.
// A missing or `null` field is an explicit empty value, never an invented one. Unknown stat ids are ignored.
// Actions are the one exception to "missing = empty": a missing action is disabled (fail closed, "unavailable").

import { formatClock } from "./clock.mjs";
import { sanitizeHealth } from "./healthState.mjs";
import { formatKeyLabel } from "./keys.mjs";
import { parseLastSession } from "./lastSession.mjs";
import { parseAmount } from "./money.mjs";
import { role } from "./role.mjs";

export const LOADS = Object.freeze(["ready", "loading", "error"]);
const MAX_NAME_LENGTH = 65;
const MAX_MINUTES = 100_000_000;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value, max) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= max ? trimmed : null;
};
const minutes = value => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_MINUTES ? Math.floor(value) : null);

function character(raw) {
  if (!isObject(raw)) return null;
  const year = typeof raw.year === "number" && Number.isInteger(raw.year) && raw.year >= 1 && raw.year <= 99 ? raw.year : null;
  return { name: text(raw.name, MAX_NAME_LENGTH), house: text(raw.house, 32), year };
}

function account(raw) {
  if (!isObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : typeof raw.id === "number" && Number.isSafeInteger(raw.id) && raw.id >= 0 ? String(raw.id) : null;
  return { id: id !== null && /^\d{1,20}$/.test(id) ? id : null, role: role(raw.role) };
}

function playtime(raw) {
  if (!isObject(raw)) return null;
  return { totalMinutes: minutes(raw.totalMinutes), sessionMinutes: minutes(raw.sessionMinutes) };
}

// DOWNED keeps its own text; BUSY, LOCKED and anything unknown share the "unavailable" text (handoff 5.3).
function action(raw) {
  if (!isObject(raw)) return { enabled: false, reason: "BUSY", keyLabel: null };
  // `hidden: true` (exactly) drops the button: the Map one when M is the game's own map key (ms-core 0.11.0).
  if (raw.hidden === true) return { enabled: false, reason: null, keyLabel: null, hidden: true };
  const keyLabel = formatKeyLabel(raw.keyLabel);
  if (raw.enabled === true) return { enabled: true, reason: null, keyLabel };
  return { enabled: false, reason: raw.reason === "DOWNED" ? "DOWNED" : "BUSY", keyLabel };
}

function lastSession(stats) {
  if (!Array.isArray(stats)) return null;
  for (const entry of stats) {
    if (isObject(entry) && entry.id === "lastSession") return parseLastSession(entry.value);
  }
  return null;
}

function build(raw) {
  const input = isObject(raw) ? raw : {};
  const vitals = isObject(input.vitals) ? input.vitals : {};
  const money = parseAmount(vitals.money === undefined ? null : vitals.money);
  const actions = isObject(input.actions) ? input.actions : {};
  return {
    load: LOADS.includes(input.load) ? input.load : "loading",
    character: character(input.character),
    account: account(input.account),
    vitals: {
      health: sanitizeHealth(vitals.health),
      money: money.ok ? money.amount : null,
      clock: formatClock(vitals.clock),
    },
    playtime: playtime(input.playtime),
    lastSession: lastSession(input.stats),
    actions: { map: action(actions.map), settings: action(actions.settings) },
    pauseKeyLabel: formatKeyLabel(input.pauseKeyLabel),
  };
}

/** Always returns a complete normalised state (`load` falls back to "loading"); never throws, whatever the input. */
export function normalizeState(raw) {
  try {
    return build(raw);
  } catch {
    return build(null);
  }
}
