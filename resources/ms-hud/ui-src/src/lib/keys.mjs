// Pure key label helpers of the page (plan 4.9, U24, U35). No DOM, no React, no runtime globals.
//
// The client script asks the game for the label of the toggle key (`Key.getLabel`) and forwards it as `keyLabel`. The game
// answers in English ("F7", "INSERT", "Page Up"); that is accepted, there is no table of our own. The page only checks
// that the text is safe and usable as part of the hint "HUD oculto. Prime {tecla} para o mostrar.".

export const MIN_LABEL_LENGTH = 1;
export const MAX_LABEL_LENGTH = 16;

// Same forbidden characters as server/validation.js for notification text (C0/C1 controls, line and paragraph
// separators, zero-width and bidi characters, BOM) plus soft hyphen and the Arabic letter mark, which are invisible too.
// Built from code points so that no invisible character sits in the source file.
const FORBIDDEN_RANGES = [
  [0x0000, 0x001f], [0x007f, 0x009f], // C0, DEL, C1 controls
  [0x00ad, 0x00ad], [0x061c, 0x061c], // soft hyphen, Arabic letter mark
  [0x180e, 0x180e], [0x200b, 0x200f], // Mongolian vowel separator, zero-width characters, LRM, RLM
  [0x2028, 0x2029], // line and paragraph separators
  [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], // bidi embeddings and isolates, word joiner and invisible operators
  [0xfeff, 0xfeff], // byte order mark
];
const escapeUnit = code => `\\u${code.toString(16).padStart(4, "0")}`;
const FORBIDDEN = new RegExp(`[${FORBIDDEN_RANGES.map(([from, to]) => `${escapeUnit(from)}-${escapeUnit(to)}`).join("")}]`, "u");
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Validates and formats a key label. Returns the trimmed, NFC-normalised label, or `null` when it is not usable
 * (not a string, empty or only spaces, over 16 characters, a control, bidi or zero-width character anywhere, a lone
 * surrogate, no letter or digit). `null` means "no hint".
 */
export function formatKeyLabel(raw) {
  if (typeof raw !== "string") return null;
  // Checked on the raw text: trimming must not hide a tab or a newline.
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

/** "HUD oculto. Prime F7 para o mostrar." or `null` when the label is not valid (the hint is then not shown). */
export function hiddenHint(raw) {
  const label = formatKeyLabel(raw);
  return label === null ? null : `HUD oculto. Prime ${label} para o mostrar.`;
}
