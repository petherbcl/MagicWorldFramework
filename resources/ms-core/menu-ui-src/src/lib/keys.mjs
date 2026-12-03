// Pure key label rule of the menu page (handoff 5.2, same rule as resources/ms-hud/ui-src/src/lib/keys.mjs).
// `Key.getLabel` may answer in English ("M", "ESC", "Enter"); the page only checks the text is safe and usable.

export const MIN_LABEL_LENGTH = 1;
export const MAX_LABEL_LENGTH = 16;

// C0/C1 controls, soft hyphen, Arabic letter mark, zero-width, bidi, line/paragraph separators, BOM. Built from code
// points so that no invisible character sits in the source file.
const FORBIDDEN_RANGES = [
  [0x0000, 0x001f], [0x007f, 0x009f],
  [0x00ad, 0x00ad], [0x061c, 0x061c],
  [0x180e, 0x180e], [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
const escapeUnit = code => `\\u${code.toString(16).padStart(4, "0")}`;
const FORBIDDEN = new RegExp(`[${FORBIDDEN_RANGES.map(([from, to]) => `${escapeUnit(from)}-${escapeUnit(to)}`).join("")}]`, "u");
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Trimmed, NFC-normalised label, or `null` when not usable (not a string, empty or only spaces, over 16 characters, a
 * control/bidi/zero-width character anywhere, a lone surrogate, no letter or digit). `null` means "no key shown".
 */
export function formatKeyLabel(raw) {
  if (typeof raw !== "string") return null;
  if (LONE_SURROGATE.test(raw) || FORBIDDEN.test(raw)) return null;
  const label = raw.normalize("NFC").trim();
  const length = [...label].length;
  if (length < MIN_LABEL_LENGTH || length > MAX_LABEL_LENGTH) return null;
  if (!LETTER_OR_DIGIT.test(label)) return null;
  return label;
}

/** True when `formatKeyLabel` accepts the label. */
export function isValidKeyLabel(raw) {
  return formatKeyLabel(raw) !== null;
}
