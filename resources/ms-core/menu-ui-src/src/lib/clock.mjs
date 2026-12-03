// World clock of the menu page (handoff 7.2): only `HH:MM`. No date, no season, no DOM, no timers, no runtime globals.

const isInt = (value, min, max) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const pad2 = value => String(value).padStart(2, "0");

/** True for `{ h, m }` with integer h 0-23 and m 0-59. */
export function isValidClock(raw) {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) && isInt(raw.h, 0, 23) && isInt(raw.m, 0, 59);
}

/** "21:45" from `{ h, m }`, or `null` when the clock is missing or not valid. */
export function formatClock(raw) {
  return isValidClock(raw) ? `${pad2(raw.h)}:${pad2(raw.m)}` : null;
}
