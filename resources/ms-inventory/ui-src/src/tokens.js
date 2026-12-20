// Values of the `--inv-*` tokens that JavaScript reads (handoff section 3: the `*-ms` tokens and `--inv-drag-threshold-px`).
// They are mirrored here instead of read with getComputedStyle so a timer never depends on layout; `tools/check.mjs` compares this
// table with src/styles/design-tokens.css (the copy of docs/design/design-tokens.css), so the two cannot drift apart silently.
// Pure module: no window, no import.meta.

export const TOKEN_VALUES = Object.freeze({
  "--inv-request-ms": 15000,         // search request countdown (the server is the clock)
  "--inv-request-urgent-ms": 5000,   // last seconds of the countdown
  "--inv-result-hold-ms": 2500,      // result of a search request stays this long
  "--inv-progress-step-ms": 100,     // the use bar is refreshed every 100 ms
  "--inv-use-result-ms": 2500,       // "Bebeste ..." / "Cancelado." stays in the footer strip
  "--inv-refused-hold-ms": 3000,     // refused ring + badge
  "--inv-pending-timeout-ms": 5000,  // no answer from the server: revert as refused
  "--inv-tt-delay": 80,              // tooltip intent delay, in ms (CSS value "80ms")
  "--inv-drag-threshold-px": 4,      // pointer travel before a press becomes a drag
  "--inv-menu-max-extra": 6,         // context menu entries registered by other resources
});

export const REQUEST_MS = TOKEN_VALUES["--inv-request-ms"];
export const REQUEST_URGENT_MS = TOKEN_VALUES["--inv-request-urgent-ms"];
export const RESULT_HOLD_MS = TOKEN_VALUES["--inv-result-hold-ms"];
export const PROGRESS_STEP_MS = TOKEN_VALUES["--inv-progress-step-ms"];
export const USE_RESULT_MS = TOKEN_VALUES["--inv-use-result-ms"];
export const REFUSED_HOLD_MS = TOKEN_VALUES["--inv-refused-hold-ms"];
export const PENDING_TIMEOUT_MS = TOKEN_VALUES["--inv-pending-timeout-ms"];
export const TOOLTIP_DELAY_MS = TOKEN_VALUES["--inv-tt-delay"];
export const DRAG_THRESHOLD_PX = TOKEN_VALUES["--inv-drag-threshold-px"];
export const MENU_MAX_EXTRA = TOKEN_VALUES["--inv-menu-max-extra"];
