// Pure money logic of the page (plan 5.2, handoff 4.4, U5, U27, U29). No DOM, no React, no runtime globals, no clock.
//
// Whole galleons, 0..MAX_MONEY. `null` means "no economy feeds the widget": it is not rendered.
//
//   fmtNum(n)                 "1 234" with U+00A0 as thousands separator (also from 4 digits; Intl pt-PT does not group those)
//   parseAmount(raw)          { ok, amount } validation of what the script sends
//   moneyDelta(prev, next)    the gain/loss pill text and the screen reader sentence
//   createMoneyTracker()      previous value memory: one announcement per change, silent while hidden

export const MAX_MONEY = 999_999_999;
export const NBSP = String.fromCodePoint(0x00a0); // no-break space (U+00A0)
export const MINUS = String.fromCodePoint(0x2212); // typographic minus, as in the handoff pill (U+2212)
export const ARROW_UP = String.fromCodePoint(0x25b2); // black up-pointing triangle
export const ARROW_DOWN = String.fromCodePoint(0x25bc); // black down-pointing triangle
// How long the gain/loss pill stays (handoff 4.4: 2.4 s).
export const DELTA_PILL_MS = 2400;

/**
 * Whole number grouped by three digits with U+00A0. Sign is ignored (the widget only shows balances, the pill adds its
 * own sign), the fraction is dropped, a non-finite value gives "0".
 */
export function fmtNum(value) {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.abs(Math.trunc(value)) : 0;
  return BigInt(number).toString().replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
}

/** `{ ok: true, amount }` (integer 0..MAX_MONEY, or `null` = hide the widget) or `{ ok: false }`. */
export function parseAmount(raw) {
  if (raw === null) return { ok: true, amount: null };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_MONEY) return { ok: false };
  return { ok: true, amount: raw };
}

/** Reads a `money` event payload `{ amount }` (same rules as `parseAmount`). */
export function readMoneyEvent(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return { ok: false };
  if (!Object.prototype.hasOwnProperty.call(payload, "amount")) return { ok: false };
  return parseAmount(payload.amount);
}

const unit = amount => (amount === 1 ? "galeão" : "galeões");

/**
 * Difference between two balances, or `null` when there is nothing to show (either side `null`, or equal).
 * `label` is "+250" / "−120", `text` adds the arrow ("+250 ▲" / "−120 ▼"), `announcement` is the screen reader sentence.
 */
export function moneyDelta(previous, next) {
  if (!parseAmount(previous).ok || !parseAmount(next).ok) return null;
  if (previous === null || next === null || previous === next) return null;
  const gain = next > previous;
  const amount = Math.abs(next - previous);
  const label = `${gain ? "+" : MINUS}${fmtNum(amount)}`;
  const arrow = gain ? ARROW_UP : ARROW_DOWN;
  return Object.freeze({
    direction: gain ? "gain" : "loss",
    amount,
    label,
    arrow,
    text: `${label} ${arrow}`,
    announcement: `${gain ? "Ganhaste" : "Perdeste"} ${fmtNum(amount)} ${unit(amount)}.`,
  });
}

/**
 * Stateful wrapper for the MoneyWidget. `update(raw, { hidden, silent })` returns
 *   { visible, amount, text, delta, announce, changed, ignored }
 * - `delta` and `announce` exist only for a real change between two numbers: one announcement per change (U27).
 * - The first value, the value after `null`, `silent: true` and the hidden state (U22) update without pill or announcement.
 * - A value that is neither `null` nor a valid amount is ignored: the previous state is returned (`ignored: true`).
 */
export function createMoneyTracker() {
  let current = null;
  const snapshot = (extra = {}) => ({
    visible: current !== null,
    amount: current,
    text: current === null ? "" : fmtNum(current),
    delta: null,
    announce: null,
    changed: false,
    ignored: false,
    ...extra,
  });

  return {
    update(raw, options = {}) {
      const parsed = parseAmount(raw);
      if (!parsed.ok) return snapshot({ ignored: true });
      const previous = current;
      current = parsed.amount;
      const changed = previous !== current;
      const quiet = options.hidden === true || options.silent === true;
      const delta = quiet ? null : moneyDelta(previous, current);
      return snapshot({ changed, delta, announce: delta === null ? null : delta.announcement });
    },
    snapshot: () => snapshot(),
  };
}
