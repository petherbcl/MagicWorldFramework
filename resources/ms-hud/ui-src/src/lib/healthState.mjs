// Pure health logic of the page (plan 4.8, handoff 4.2). No DOM, no React, no runtime globals, no clock.
//
// The client script rounds the reading to integers and sends `{ hp, max, downed, dead }` only when it changes. The
// page still validates it: a value out of range is clamped, anything that is not a usable reading is rejected.
//
//   healthState(raw)         "pending" | "ok" | "low" | "critical" | "down" | "dead"
//   describeHealth(raw)      everything the HealthBar renders for one reading (label, icon, meter text, ratio)
//   createHealthTracker()    remembers the previous state: announcement only on a state change, "falling" flag

export const HEALTH_STATES = Object.freeze(["pending", "ok", "low", "critical", "down", "dead"]);
// Thresholds in percent of max (handoff 4.2). Comparisons are done on integers (hp * 100 <= max * limit), so 10/100
// and 3/30 are both exactly "critical" with no floating point rounding.
export const LOW_PERCENT = 25;
export const CRITICAL_PERCENT = 10;

// Card label (uppercase as in the handoff table) and icon key (suffix of the mockup sprite ids, "i-heart-half" -> "heart-half").
export const STATE_LABELS = Object.freeze({ pending: "", ok: "", low: "BAIXA", critical: "CRÍTICA", down: "INCONSCIENTE", dead: "MORTO" });
export const STATE_ICONS = Object.freeze({
  pending: "heart-outline",
  ok: "heart",
  low: "heart-half",
  critical: "heart-alert",
  down: "heart-broken",
  dead: "skull",
});
// Live-region text, said only when the state changes (never for every value).
export const STATE_ANNOUNCEMENTS = Object.freeze({
  ok: "Vida normal.",
  low: "Vida baixa.",
  critical: "Vida crítica.",
  down: "Estás inconsciente.",
  dead: "Morreste.",
});
export const PENDING_VALUE_TEXT = "Vida: sem leitura ainda.";
export const PENDING_DISPLAY = "— / —";

const isBoolish = value => value === undefined || typeof value === "boolean";

/**
 * Validates one reading. Returns `{ hp, max, downed, dead }` (integers, `0 <= hp <= max`, `max >= 1`) or `null` when
 * it is not usable: not an object, hp or max not a finite number, max below 1 after rounding (that includes max 0,
 * which would divide by zero), a flag that is neither a boolean nor missing. Out-of-range hp is clamped.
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

function viewOf(reading) {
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
  const hp = state === "dead" ? 0 : reading.hp; // a dead character shows 0, as in the mockup
  const base = `${hp} de ${reading.max} pontos de vida`;
  return Object.freeze({
    state,
    hp,
    max: reading.max,
    ratio: hp / reading.max,
    label: STATE_LABELS[state],
    icon: STATE_ICONS[state],
    display: `${hp} / ${reading.max}`,
    // pt-PT, e.g. "73 de 100 pontos de vida, baixa" (state word in lower case, nothing extra for "ok").
    valueText: state === "ok" ? base : `${base}, ${STATE_LABELS[state].toLowerCase()}`,
    meter: true,
  });
}

/** Render data for one reading (frozen). `null` or an unusable reading gives the "pending" placeholder view. */
export function describeHealth(raw) {
  return viewOf(sanitizeHealth(raw));
}

/**
 * Announcement for a transition, or `null`. Only a change of state is announced; nothing while the HUD is hidden
 * (U22, no recovery announcement on showing); nothing for "pending"; the first valid reading is announced only when
 * it is not "ok".
 */
export function healthAnnouncement(previousState, nextState, { hidden = false } = {}) {
  if (hidden) return null;
  if (previousState === nextState) return null;
  if (nextState === "pending" || !(nextState in STATE_ANNOUNCEMENTS)) return null;
  if (previousState === "pending" && nextState === "ok") return null;
  return STATE_ANNOUNCEMENTS[nextState];
}

/**
 * Stateful wrapper for the HealthBar. `update(raw, { hidden })` returns
 *   { view, state, previousState, changed, announce, falling, ignored }
 * - `null`/`undefined` (no reading yet) goes back to the placeholder, with no announcement.
 * - A non-null value that is not a valid reading is ignored: the previous view is kept (`ignored: true`).
 * - While hidden the state still updates (it is correct on showing) but `announce` is always `null`.
 * - `falling` is true when the ratio went down since the previous valid reading (the card plays the trail).
 */
export function createHealthTracker() {
  let state = "pending";
  let ratio = null;
  let view = viewOf(null);

  return {
    update(raw, options = {}) {
      const previousState = state;
      if (raw === null || raw === undefined) {
        state = "pending";
        ratio = null;
        view = viewOf(null);
        return { view, state, previousState, changed: previousState !== state, announce: null, falling: false, ignored: false };
      }
      const reading = sanitizeHealth(raw);
      if (reading === null) {
        return { view, state, previousState, changed: false, announce: null, falling: false, ignored: true };
      }
      const next = viewOf(reading);
      const falling = ratio !== null && next.ratio < ratio;
      const announce = healthAnnouncement(previousState, next.state, { hidden: options.hidden === true });
      state = next.state;
      ratio = next.ratio;
      view = next;
      return { view, state, previousState, changed: previousState !== state, announce, falling, ignored: false };
    },
    get state() {
      return state;
    },
    get view() {
      return view;
    },
  };
}
