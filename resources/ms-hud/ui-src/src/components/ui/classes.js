// Tiny helpers shared by the edit-mode controls. No dependency, no dynamic style.
export const cx = (...parts) => parts.filter(Boolean).join(" ");

// Forced visual states exist only for the states sheet (hud-states.html `.is-hover .is-active .is-focus`).
// Production uses :hover, :active, :focus-visible and :disabled; `forced` is never set by real screens.
const FORCED = { hover: "is-hover", active: "is-active", focus: "is-focus" };
export const forcedClass = forced => FORCED[forced] || "";

// A loading control must not run its handlers (clicks, drags, key moves) yet stays focusable (aria-disabled).
export function withoutHandlers(props) {
  const result = {};
  for (const key of Object.keys(props)) if (!/^on[A-Z]/.test(key)) result[key] = props[key];
  return result;
}
