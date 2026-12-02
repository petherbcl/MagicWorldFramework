// Pure hidden-state rules of the page (plan 4.9, U22-U26, handoff 4.7). No DOM, no React, no timers, no runtime globals.
//
// The client script owns `hidden` and sends `visibility { hidden, keyLabel? }`. Hidden hides EVERYTHING (U22): the page
// discards every toast (U23), empties and mutes the live regions, announces only the two toggle phrases (U25) and shows
// the hint once, at the moment of hiding, only with a valid key label (U24).
//
//   applyVisibility(state, payload)  -> { state, changed, announce, hint, hintMs, clearHint, discardToasts, clearLiveRegions }

import { hiddenHint } from "./keys.mjs";

// The only two phrases a screen reader hears while toggling; everything else is muted while hidden.
export const TOGGLE_ANNOUNCEMENTS = Object.freeze({ hidden: "HUD oculto.", shown: "HUD visível." });
// How long the hint pill stays (--hud-hidden-hint-ms, 3000).
export const HINT_MS = 3000;

/** Initial state: the HUD starts shown (no hint and no announcement at start-up). */
export function initialVisibility() {
  return Object.freeze({ hidden: false });
}

/** True when HUD live regions may receive text (never while hidden). */
export function allowsAnnouncements(state) {
  return state.hidden !== true;
}

const NOTHING = Object.freeze({ announce: null, hint: null, hintMs: 0, clearHint: false, discardToasts: false, clearLiveRegions: false });

/**
 * Applies a `visibility` payload to `state` (`{ hidden }`). Only a change of `hidden` has effects:
 * - visible -> hidden: announce "HUD oculto.", discard toasts, clear the live regions, `hint` = the hint text when
 *   `keyLabel` is valid (else `null`, no hint at all), `hintMs` 3000;
 * - hidden -> visible: announce "HUD visível.", `clearHint` (the hint goes away at once); the toast stack starts empty
 *   because it was discarded when hiding;
 * - same value again, or a payload that is not `{ hidden: boolean }`: no effect.
 */
export function applyVisibility(state, payload) {
  const same = { state, changed: false, ...NOTHING };
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return same;
  const { hidden, keyLabel } = payload;
  if (typeof hidden !== "boolean") return same;
  if (hidden === (state.hidden === true)) return same;
  const next = Object.freeze({ hidden });
  if (hidden) {
    const hint = hiddenHint(keyLabel);
    return {
      state: next,
      changed: true,
      announce: TOGGLE_ANNOUNCEMENTS.hidden,
      hint,
      hintMs: hint === null ? 0 : HINT_MS,
      clearHint: false,
      discardToasts: true,
      clearLiveRegions: true,
    };
  }
  return { state: next, changed: true, announce: TOGGLE_ANNOUNCEMENTS.shown, hint: null, hintMs: 0, clearHint: true, discardToasts: false, clearLiveRegions: false };
}
