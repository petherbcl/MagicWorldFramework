import { useLayoutEffect, useRef } from "react";
import { setVar } from "../lib/cssvars.js";
import "./info.css";

/**
 * One information block (handoff 7.2): a labelled `<section>` with an uppercase title. Not interactive (no hover, no focus).
 * `busy` sets aria-busy while the data loads (and nothing else: no phrase is announced). `index` is the entrance stagger
 * position (`--i`, written through the CSSOM, never a style attribute). `id` must be unique: it names the title.
 */
export function InfoBlock({ id, title, index = 0, wide = false, busy = false, className = "", house, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => { if (ref.current) setVar(ref.current, "--i", index); }, [index]);
  const classes = ["menu-block", wide ? "menu-block--wide" : "", className].filter(Boolean).join(" ");
  return (
    <section ref={ref} className={classes} aria-labelledby={id} aria-busy={busy ? "true" : undefined} data-house={house}>
      <h2 className="menu-block__title" id={id}>{title}</h2>
      {children}
    </section>
  );
}
