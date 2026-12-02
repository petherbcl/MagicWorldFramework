// Pure clock logic of the page (plan 4.7, U21, handoff 4.3). No DOM, no React, no timers, no runtime globals:
// the real time is injected by the caller (`now`, `receivedAt` in milliseconds).
//
// The server sends `{ h, m, s, scale }` now and then; the page extrapolates HH:MM from the last snapshot with the same
// rule as server/clock.js `predict` and schedules a single timer at the next in-game minute. The midnight wrap
// (23:59 to 00:00) happens here, no new snapshot is needed. v1 shows only the time: nothing here knows about dates.

const SECONDS_IN_DAY = 86400;
const GAME_SECONDS_PER_REAL_SECOND_AT_SCALE_1 = 60; // plan 4.7, same constant as the server
// Shortest delay of the minute timer (plan 4.7): never faster than this, however high the scale.
export const MIN_DELAY_MS = 250;

const finite = value => typeof value === "number" && Number.isFinite(value);
const inRange = (value, min, max) => finite(value) && value >= min && value < max;

/**
 * Validates a clock payload like server `snapshot` does. Returns a fresh `{ h, m, s, scale }` (exactly those keys)
 * or `null` when a field is missing, non-finite or out of range (h 0-23, m and s 0-59, scale >= 0).
 */
export function parseClock(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { h, m, s, scale } = raw;
  if (!inRange(h, 0, 24) || !inRange(m, 0, 60) || !inRange(s, 0, 60) || !finite(scale) || scale < 0) return null;
  return { h, m, s, scale };
}

const secondsOfDay = ({ h, m, s }) => h * 3600 + m * 60 + s;

/**
 * Time of day `elapsedMs` after `snapshot`: `{ h, m, s, scale }` with integer h and m. Wraps at midnight, never goes
 * back for a negative elapsed time, scale 0 never advances. Same arithmetic as server/clock.js `predict`.
 */
export function predict(snapshot, elapsedMs) {
  const elapsed = finite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const advanced = secondsOfDay(snapshot) + (elapsed / 1000) * snapshot.scale * GAME_SECONDS_PER_REAL_SECOND_AT_SCALE_1;
  const total = ((advanced % SECONDS_IN_DAY) + SECONDS_IN_DAY) % SECONDS_IN_DAY;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total - h * 3600) / 60);
  return { h, m, s: total - h * 3600 - m * 60, scale: snapshot.scale };
}

const pad2 = value => String(value).padStart(2, "0");

/** "HH:MM" from integer hour and minute ("21:45"); fractional values are floored. */
export function formatTime({ h, m }) {
  return `${pad2(Math.floor(h))}:${pad2(Math.floor(m))}`;
}

/**
 * Delay in ms until the predicted time reaches the next in-game minute, or `null` when the clock is frozen (scale 0:
 * no timer). Never below MIN_DELAY_MS. It is rounded up by one extra millisecond so the timer never fires just before the
 * boundary and shows the same minute twice.
 */
export function delayToNextMinute(snapshot, elapsedMs) {
  if (snapshot.scale <= 0) return null;
  const now = predict(snapshot, elapsedMs);
  const remainingGameSeconds = 60 - now.s;
  const delay = (remainingGameSeconds / (snapshot.scale * GAME_SECONDS_PER_REAL_SECOND_AT_SCALE_1)) * 1000;
  return Math.max(MIN_DELAY_MS, Math.ceil(delay) + 1);
}

/**
 * What the WorldClock shows and when to look again, from the last snapshot `snapshot` received at `receivedAt`,
 * evaluated at `now`: `{ h, m, text, delayMs }`. `delayMs` is `null` for scale 0 (no timer). Passes from 23:59 to
 * 00:00 without a new snapshot.
 */
export function clockAt(snapshot, receivedAt, now) {
  const elapsed = finite(now) && finite(receivedAt) && now > receivedAt ? now - receivedAt : 0;
  const time = predict(snapshot, elapsed);
  return { h: time.h, m: time.m, text: formatTime(time), delayMs: delayToNextMinute(snapshot, elapsed) };
}
