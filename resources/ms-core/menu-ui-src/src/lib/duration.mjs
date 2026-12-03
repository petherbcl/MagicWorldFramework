// Pure duration formatting of the menu page (handoff 7.3). No DOM, no React, no runtime globals, no clock.
//
//   formatDuration(seconds)   "128 h 42 min" | "42 min" | "menos de 1 min" | null (not a usable number)
//   formatMinutes(minutes)    same, from whole minutes (the page contract sends `totalMinutes` / `sessionMinutes`)
//
// Spaces are hard spaces (U+00A0) so a value never breaks across lines.

export const NBSP = String.fromCodePoint(0x00a0);
export const LESS_THAN_A_MINUTE = `menos de 1${NBSP}min`;

/** Duration for seconds >= 0. Anything that is not a finite number >= 0 gives `null` (the page shows a dash). */
export function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  const totalMinutes = Math.floor(seconds / 60);
  if (totalMinutes < 1) return LESS_THAN_A_MINUTE;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 1) return `${minutes}${NBSP}min`;
  return `${hours}${NBSP}h${NBSP}${minutes}${NBSP}min`;
}

/** Duration for whole minutes >= 0 (same rules as `formatDuration`). */
export function formatMinutes(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) return null;
  return formatDuration(Math.floor(minutes) * 60);
}
