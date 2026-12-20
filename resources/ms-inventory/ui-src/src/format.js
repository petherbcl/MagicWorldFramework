// pt-PT number formatting (handoff section 4). Pure module.
// Intl pt-PT does not group 4-digit numbers ("1234"), but the project always groups with a no-break space: "1 234".
const NB = " ";

export const fmtNum = n => String(Math.trunc(Math.abs(Number(n)) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, NB);

// Grams -> "12,5 kg" (stored in grams, shown with one decimal).
export function fmtKg(grams) {
  const tenths = Math.round((Number(grams) || 0) / 100);
  return `${fmtNum(Math.floor(tenths / 10))},${tenths % 10}${NB}kg`;
}

// Milliseconds -> "1,9 s".
export const fmtSec = ms => `${(Math.max(0, Number(ms) || 0) / 1000).toFixed(1).replace(".", ",")}${NB}s`;

// Centimetres (the catalog distances) -> "3 m" / "3,5 m". Null when the value is not a positive finite number.
export function fmtMetres(cm) {
  const n = Number(cm);
  if (!Number.isFinite(n) || n <= 0) return null;
  const m = Math.round(n / 10) / 10;
  return `${String(m).replace(".", ",")}${NB}m`;
}
