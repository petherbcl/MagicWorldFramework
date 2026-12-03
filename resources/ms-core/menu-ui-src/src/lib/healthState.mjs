// Pure health logic of the menu page (handoff 7.2). No DOM, no React, no runtime globals, no clock.
// Same rules as resources/ms-hud/ui-src/src/lib/healthState.mjs (dead, down, critical <= 10 %, low <= 25 %, ok), without
// the live tracker: the menu shows a state, it is not a live HUD.
//
//   healthState(raw)     "pending" | "ok" | "low" | "critical" | "down" | "dead"
//   describeHealth(raw)  everything the HealthMeter renders (label, icon, display, ratio, valueText)

export const HEALTH_STATES = Object.freeze(["pending", "ok", "low", "critical", "down", "dead"]);
export const LOW_PERCENT = 25;
export const CRITICAL_PERCENT = 10;

export const STATE_LABELS = Object.freeze({ pending: "", ok: "", low: "BAIXA", critical: "CRÍTICA", down: "INCONSCIENTE", dead: "MORTO" });
export const STATE_ICONS = Object.freeze({
  pending: "heart-outline",
  ok: "heart",
  low: "heart-half",
  critical: "heart-alert",
  down: "heart-broken",
  dead: "skull",
});
export const PENDING_VALUE_TEXT = "Vida: sem leitura ainda.";
export const PENDING_DISPLAY = "— / —";

const isBoolish = value => value === undefined || typeof value === "boolean";

/**
 * Validates one reading. Returns `{ hp, max, downed, dead }` (integers, `0 <= hp <= max`, `max >= 1`) or `null` when it
 * is not usable (not an object, hp or max not finite numbers, max below 1 after rounding, a flag that is not a boolean).
 * Out-of-range hp is clamped.
 */
export function sanitizeHealth(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { hp, max, downed, dead } = raw;
  if (typeof hp !== "number" || typeof max !== "number" || !Number.isFinite(hp) || !Number.isFinite(max)) return null;
  if (!isBoolish(downed) || !isBoolish(dead)) return null;
  const top = Math.round(max);
  if (top < 1) return null;
  const value = Math.min(top, Math.max(0, Math.round(hp)));
  return { hp: value, max: top, downed: downed === true, dead: dead === true };
}

function stateOfReading({ hp, max, downed, dead }) {
  if (dead) return "dead";
  if (hp <= 0 && !downed) return "dead";
  if (downed) return "down";
  if (hp * 100 <= max * CRITICAL_PERCENT) return "critical";
  if (hp * 100 <= max * LOW_PERCENT) return "low";
  return "ok";
}

/** State of a raw reading; "pending" when there is no valid reading (null, garbage, max 0). */
export function healthState(raw) {
  const reading = sanitizeHealth(raw);
  return reading === null ? "pending" : stateOfReading(reading);
}

/** Render data for one reading (frozen). `null` or an unusable reading gives the "pending" placeholder view. */
export function describeHealth(raw) {
  const reading = sanitizeHealth(raw);
  if (reading === null) {
    return Object.freeze({
      state: "pending",
      hp: null,
      max: null,
      ratio: 0,
      label: "",
      icon: STATE_ICONS.pending,
      display: PENDING_DISPLAY,
      valueText: PENDING_VALUE_TEXT,
      meter: false,
    });
  }
  const state = stateOfReading(reading);
  const hp = state === "dead" ? 0 : reading.hp;
  const base = `${hp} de ${reading.max} pontos de vida`;
  return Object.freeze({
    state,
    hp,
    max: reading.max,
    ratio: hp / reading.max,
    label: STATE_LABELS[state],
    icon: STATE_ICONS[state],
    display: `${hp} / ${reading.max}`,
    valueText: state === "ok" ? base : `${base}, ${STATE_LABELS[state].toLowerCase()}`,
    meter: true,
  });
}
