// Pure hidden-state rules of the page (plan 4.9, U22-U26, handoff 4.7). No DOM, no React, no timers, no runtime globals.
//
// The client script owns `hidden` and sends `visibility { hidden, hint? }`. Hidden hides EVERYTHING (U22): the page
// discards every toast (U23), empties and mutes the live regions, announces only the two toggle phrases (U25) and shows
// the hint once, at the moment of hiding, only when the player's own /hud command hid it (`hint: true`, U24).
//
//   applyVisibility(state, payload)  -> { state, changed, announce, hint, hintMs, clearHint, discardToasts, clearLiveRegions }

// The only two phrases a screen reader hears while toggling; everything else is muted while hidden.
export const TOGGLE_ANNOUNCEMENTS = Object.freeze({ hidden: "HUD oculto.", shown: "HUD visível." });
// The hint shown when the player hides the HUD with the /hud chat command (ms-hud 0.3.0; it replaced the F7 key).
export const HIDDEN_HINT = "HUD oculto. Escreve /hud para o mostrar.";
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
 * - visible -> hidden: announce "HUD oculto.", discard toasts, clear the live regions, `hint` = HIDDEN_HINT when
 *   `hint === true` (else `null`, no hint at all), `hintMs` 3000;
 * - hidden -> visible: announce "HUD visível.", `clearHint` (the hint goes away at once); the toast stack starts empty
 *   because it was discarded when hiding;
 * - same value again, or a payload that is not `{ hidden: boolean }`: no effect.
 */
export function applyVisibility(state, payload) {
  const same = { state, changed: false, ...NOTHING };
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return same;
  const { hidden } = payload;
  if (typeof hidden !== "boolean") return same;
  if (hidden === (state.hidden === true)) return same;
  const next = Object.freeze({ hidden });
  if (hidden) {
    const hint = payload.hint === true ? HIDDEN_HINT : null;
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
