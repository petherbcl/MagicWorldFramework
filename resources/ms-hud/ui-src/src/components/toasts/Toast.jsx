import { memo, useLayoutEffect, useRef } from "react";
import { setVar } from "../../lib/cssvars.js";
import { TOAST_ICONS } from "./icons.jsx";

// One visual toast (hud-toasts.html). Purely presentational: it carries no live region, it is `aria-hidden` (the text
// reaches screen readers once, through the two persistent regions of ToastStack) and the HUD never captures the mouse,
// so there is no close button and no interactive state. Title and text are React text nodes, never markup.
// `toast` is a queue entry: { id, type, title, text, durationMs, leaving }.
export const Toast = memo(function Toast({ toast }) {
  const ref = useRef(null);
  const Icon = TOAST_ICONS[toast.type] ?? TOAST_ICONS.info;
  // Time bar length (CSSOM, allowed by the CSP). Layout effect: set before the first paint, so the bar starts right.
  useLayoutEffect(() => { setVar(ref.current, "--ms", `${toast.durationMs}ms`); }, [toast.durationMs]);
  return (
    <div ref={ref} className="ms-toast" data-id={String(toast.id)} data-type={toast.type} data-leaving={toast.leaving ? "true" : "false"} aria-hidden="true">
      <Icon className="ms-toast__icon" />
      <div>
        {toast.title ? <p className="ms-toast__title">{toast.title}</p> : null}
        <p className="ms-toast__text">{toast.text}</p>
      </div>
      <span className="ms-toast__bar" />
    </div>
  );
});
