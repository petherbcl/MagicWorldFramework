// Pure money logic of the menu page (handoff 7.2). No DOM, no React, no runtime globals, no clock.
// Copy of the relevant part of resources/ms-hud/ui-src/src/lib/money.mjs.
//
//   fmtNum(n)         "1 234" with U+00A0 as thousands separator (also from 4 digits; Intl pt-PT does not group those)
//   parseAmount(raw)  `{ ok, amount }`; `null` means "no economy" and is valid

export const MAX_MONEY = 999_999_999;
export const NBSP = String.fromCodePoint(0x00a0);

/** Whole number grouped by three digits with U+00A0. Sign ignored, fraction dropped, non-finite gives "0". */
export function fmtNum(value) {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.abs(Math.trunc(value)) : 0;
  return BigInt(number).toString().replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
}

/** `{ ok: true, amount }` (integer 0..MAX_MONEY, or `null` = no economy) or `{ ok: false }`. */
export function parseAmount(raw) {
  if (raw === null) return { ok: true, amount: null };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_MONEY) return { ok: false };
  return { ok: true, amount: raw };
}
