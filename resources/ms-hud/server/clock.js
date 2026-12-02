"use strict";

// Pure world-clock helpers (plan section 4.7, U21). Only the time of day is handled: a day, month or season field in the world
// reading is never read, so a change of those can never trigger a broadcast. Wall-clock time is injected by the caller
// (`nowAt`, `lastAt` in milliseconds), nothing here reads a timer.

const DAY_SECONDS = 86400;
const SECONDS_PER_REAL_SECOND_AT_SCALE_1 = 60; // plan 4.7: within-day seconds advance by elapsedMs / 1000 * scale * 60
const MIN_TOLERANCE_SECONDS = 60;

const finite = value => typeof value === "number" && Number.isFinite(value);
const inRange = (value, min, max) => finite(value) && value >= min && value < max;

// `world` is the reading of the game world: { hour, minute, second, timeScale } (extra fields are ignored).
// Returns { h, m, s, scale } with exactly those keys, or null when a field is missing, non-finite or out of range (the tick is skipped).
function snapshot(world) {
  if (world === null || typeof world !== "object") return null;
  const { hour, minute, second, timeScale } = world;
  if (!inRange(hour, 0, 24) || !inRange(minute, 0, 60) || !inRange(second, 0, 60) || !finite(timeScale) || timeScale < 0) return null;
  return { h: hour, m: minute, s: second, scale: timeScale };
}

const secondsOfDay = ({ h, m, s }) => h * 3600 + m * 60 + s;

// Time of day expected `elapsedMs` after `snap`, as a snapshot with the same scale. Wraps at midnight; scale 0 never advances.
function predict(snap, elapsedMs) {
  const elapsed = finite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const advanced = secondsOfDay(snap) + (elapsed / 1000) * snap.scale * SECONDS_PER_REAL_SECOND_AT_SCALE_1;
  const total = ((advanced % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total - h * 3600) / 60);
  return { h, m, s: total - h * 3600 - m * 60, scale: snap.scale };
}

// Shortest distance between two times of day, in seconds (midnight wraps).
function circularDifference(a, b) {
  const d = Math.abs(secondsOfDay(a) - secondsOfDay(b)) % DAY_SECONDS;
  return Math.min(d, DAY_SECONDS - d);
}

// Should `now` (the real reading taken at `nowAt`) be broadcast, given the last broadcast `last` sent at `lastAt`?
// True when: nothing was broadcast yet; the scale changed; the real time differs from the prediction by at least
// max(60, 2 * scale * 60) in-game seconds (drift or a setTime jump); or `resyncMs` passed (not at scale 0).
// Scale 0 (frozen clock) sends only on change: any difference in the time is a change, and there is no periodic resync.
// A null `now` (invalid reading) never broadcasts.
function needsBroadcast(last, lastAt, now, nowAt, resyncMs) {
  if (now === null || now === undefined) return false;
  if (last === null || last === undefined) return true;
  if (now.scale !== last.scale) return true;
  const elapsed = finite(nowAt) && finite(lastAt) && nowAt > lastAt ? nowAt - lastAt : 0;
  if (now.scale === 0) return circularDifference(predict(last, elapsed), now) > 0;
  if (elapsed >= resyncMs) return true;
  const tolerance = Math.max(MIN_TOLERANCE_SECONDS, 2 * now.scale * SECONDS_PER_REAL_SECOND_AT_SCALE_1);
  return circularDifference(predict(last, elapsed), now) >= tolerance;
}

module.exports = { snapshot, predict, needsBroadcast, DAY_SECONDS };
