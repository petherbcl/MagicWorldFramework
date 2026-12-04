import { memo, useLayoutEffect, useRef } from "react";
import { parseEmphasis } from "../../lib/toasts.mjs";
import { setVar } from "../../lib/cssvars.js";

// One visual toast (hud-toasts.html). Purely presentational: it carries no live region, it is `aria-hidden` (the text
// reaches screen readers once, through the two persistent regions of ToastStack) and the HUD never captures the mouse,
// so there is no close button and no interactive state. Title and text are React text nodes, never markup.
// `toast` is a queue entry: { id, type, title, text, durationMs, leaving }.
// `**word**` renders bold; every piece is still a React text node (never markup).
const Rich = ({ value }) => parseEmphasis(value).map((part, i) => (part.bold ? <strong key={i}>{part.text}</strong> : part.text));

export const Toast = memo(function Toast({ toast }) {
  const ref = useRef(null);
  // Time bar length (CSSOM, allowed by the CSP). Layout effect: set before the first paint, so the bar starts right.
  useLayoutEffect(() => { setVar(ref.current, "--ms", `${toast.durationMs}ms`); }, [toast.durationMs]);
  return (
    <div ref={ref} className="ms-toast" data-id={String(toast.id)} data-type={toast.type} data-leaving={toast.leaving ? "true" : "false"} aria-hidden="true">
      <div>
        {toast.title ? <p className="ms-toast__title"><Rich value={toast.title} /></p> : null}
        <p className="ms-toast__text"><Rich value={toast.text} /></p>
      </div>
      <span className="ms-toast__bar" />
      <span className="ms-toast__sparks" />
    </div>
  );
});
