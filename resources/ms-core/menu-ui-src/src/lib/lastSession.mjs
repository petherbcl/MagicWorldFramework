// "Última sessão" of the menu page (handoff 7.3, plan P11). No DOM, no React, no runtime globals.
// Proposed format, to confirm in game (Q8): Intl pt-PT, medium date and short time, hard spaces.

const NBSP = String.fromCodePoint(0x00a0);
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The ISO text when it is a valid ISO 8601 instant with an offset, else `null`. */
export function parseLastSession(raw) {
  if (typeof raw !== "string" || !ISO_INSTANT.test(raw)) return null;
  if (Number.isNaN(new Date(raw).getTime())) return null;
  // Date rolls an impossible day over (30 Feb becomes 2 Mar): the calendar day written must exist.
  const [year, month, day] = raw.slice(0, 10).split("-").map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day ? raw : null;
}

/**
 * Formatted date and time of an ISO string, or `null` (not a string, malformed, impossible date, or no Intl support).
 * `options.timeZone` is only for tests; the page uses the local zone.
 */
export function formatLastSession(raw, options = {}) {
  const iso = parseLastSession(raw);
  if (iso === null) return null;
  try {
    const formatter = new Intl.DateTimeFormat("pt-PT", {
      dateStyle: "medium",
      timeStyle: "short",
      ...(typeof options.timeZone === "string" ? { timeZone: options.timeZone } : {}),
    });
    return formatter.format(new Date(iso)).replace(/[  ]/g, NBSP);
  } catch {
    return null;
  }
}
