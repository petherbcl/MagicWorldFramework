// Inline SVG glyphs of the slot, the equipment silhouettes and the weight meter (paths of the symbol sprite of
// docs/design/mockups/inventory-common.js). Inline components, not a sprite, so there is no global element and nothing can leak into
// another stage; all of them are decorative (`aria-hidden`): the meaning is always in the label or the text next to them.

const STROKE = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" };
const stroke = (width, join = true) => ({ fill: "none", stroke: "currentColor", strokeWidth: width, strokeLinecap: "round", ...(join ? { strokeLinejoin: "round" } : {}) });

const GLYPHS = {
  spinner: { attrs: stroke(2.6, false), body: <><circle cx="12" cy="12" r="9" strokeOpacity=".25" /><path d="M21 12a9 9 0 0 0-9-9" /></> },
  noentry: { attrs: stroke(2.4, false), body: <><circle cx="12" cy="12" r="8.5" /><path d="M6 6l12 12" /></> },
  move: { attrs: stroke(2.2), body: <><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" /><path d="M5 19.5h14" /></> },
  merge: { attrs: stroke(2.4, false), body: <path d="M12 5v14M5 12h14" /> },
  swap: { attrs: stroke(2.2), body: <path d="M5 8h13l-3.5-3.5M19 16H6l3.5 3.5" /> },
  check: { attrs: stroke(2.6), body: <path d="M5 12.5l4.5 4.5L19 7.5" /> },
  hourglass: { attrs: STROKE, body: <path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9" /> },
  crack: { attrs: { fill: "none", strokeLinecap: "round", strokeLinejoin: "round" }, body: <><path d="M13.5 1.5l-3.5 6.5 4.5 3.5-4.5 5 2.5 6" stroke="#0B141C" strokeWidth="4" /><path d="M13.5 1.5l-3.5 6.5 4.5 3.5-4.5 5 2.5 6" stroke="currentColor" strokeWidth="1.6" /></> },
  seal: { attrs: { stroke: "none" }, body: <><path d="M12 2.5l2 2.2 2.9-.4.6 2.9 2.6 1.4-1.2 2.7 1.2 2.7-2.6 1.4-.6 2.9-2.9-.4-2 2.2-2-2.2-2.9.4-.6-2.9L3.9 14l1.2-2.7L3.9 8.6l2.6-1.4.6-2.9 2.9.4z" fill="currentColor" /><circle cx="12" cy="11.3" r="3.2" fill="#0B141C" /></> },
  weight: { attrs: STROKE, body: <><path d="M7 9h10l2.5 11h-15z" /><circle cx="12" cy="6" r="2.5" /></> },
  warn: { attrs: STROKE, body: <><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4.5M12 17.5h.01" /></> },
  error: { attrs: STROKE, body: <><path d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7z" /><path d="M9 9l6 6M15 9l-6 6" /></> },
  // Silhouettes of the empty equipment slots (one per native gear slot).
  "s-head": { attrs: STROKE, body: <><path d="M3 18.5h18" /><path d="M6 18.5c2-1 3-4 4-8l3-6.5 2 5.5 1 3c.5 3 1.5 5 3 6" /></> },
  "s-face": { attrs: STROKE, body: <><circle cx="7" cy="13" r="3.5" /><circle cx="17" cy="13" r="3.5" /><path d="M10.5 13h3M3.5 13 2 10M20.5 13 22 10" /></> },
  "s-neck": { attrs: STROKE, body: <><path d="M6 4c0 4 12 4 12 0" /><path d="M6 4c-1 3 0 5 3 6l-1 10h3l1-9" /><path d="M18 4c1 3 0 5-3 6" /></> },
  "s-outfit": { attrs: STROKE, body: <path d="M9 3l3 3 3-3 4 3-1 5-2-1 1 11H7l1-11-2 1-1-5z" /> },
  "s-back": { attrs: STROKE, body: <><path d="M8 3h8l4 18H4z" /><path d="M9 3c0 3 6 3 6 0" /></> },
  "s-hands": { attrs: STROKE, body: <path d="M7 21v-6l-2-5a1.2 1.2 0 0 1 2.2-1L9 12V4.5a1.2 1.2 0 0 1 2.4 0V11V3.5a1.2 1.2 0 0 1 2.4 0V11V4.5a1.2 1.2 0 0 1 2.4 0V12V7a1.2 1.2 0 0 1 2.4 0v8l-2 6z" /> },
};

export function Glyph({ name, className }) {
  const glyph = GLYPHS[name];
  if (!glyph) return null;
  return <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...glyph.attrs}>{glyph.body}</svg>;
}
