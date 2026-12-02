import { memo, useLayoutEffect, useRef } from "react";
import { setVar } from "../../lib/cssvars.js";
import { placement } from "../../lib/layout.mjs";
import { useHudLayout } from "./HudFrame.jsx";
import { WIDGET_NAMES } from "./widgets.js";

const round = value => Math.round(value * 1000) / 1000;

/**
 * Root of every widget. Convention used by the editor (TASK-15) and the toast stack (TASK-14):
 *   data-hud-widget="identity|health|clock|money|toasts"   widget id (also `data-name`, the pt-PT name)
 *   data-anchor="tl|tc|tr|bl|bc|br"  data-scale="sm|md|lg"   static attributes, the CSS maps them to anchor and 90/100/120 %
 *   data-visible="true|false"        false = display: none (layout switch, `widgets` event, or no feed)
 *   data-nofeed="true"               money without an economy (the editor shows the ghost note)
 * The entry (anchor, dx, dy, scale, visible) comes from the layout context, unless `widget` is given. `--dx` and `--dy`
 * are written with setVar (CSSOM, allowed by the CSP) from `placement()`, which clamps the box into the 16:9 safe area
 * using the measured size and the viewport, so a stored layout can never put a widget off screen. The widget re-places
 * itself when its size or the window changes (ResizeObserver).
 *
 * Props: id (required), visible (extra gate, default true), nofeed, widget (override of the layout entry), children.
 */
export const HudWidget = memo(function HudWidget({ id, visible = true, nofeed = false, widget, children }) {
  const layout = useHudLayout();
  const entry = widget ?? layout?.widgets?.[id] ?? null;
  const ref = useRef(null);
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const anchor = entry?.anchor ?? "tl";
  const scale = entry?.scale ?? "md";
  const shown = visible && entry !== null && entry.visible !== false && !nofeed;

  const place = () => {
    const el = ref.current;
    const current = entryRef.current;
    if (el === null || current === null) return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const result = placement(current, { width: window.innerWidth, height: window.innerHeight, rem }, { width: el.offsetWidth, height: el.offsetHeight });
    setVar(el, "--dx", `${round(result ? result.dx : current.dx)}rem`);
    setVar(el, "--dy", `${round(result ? result.dy : current.dy)}rem`);
  };

  // Offsets follow the entry; the observer re-places when the box size changes (text, fonts, show/hide) or the window resizes.
  useLayoutEffect(() => {
    place();
  }, [entry?.anchor, entry?.dx, entry?.dy, entry?.scale, shown]);
  useLayoutEffect(() => {
    const el = ref.current;
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(el);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, []);

  return (
    <div
      ref={ref}
      className="hud-widget"
      data-hud-widget={id}
      data-name={WIDGET_NAMES[id]}
      data-anchor={anchor}
      data-scale={scale}
      data-visible={String(shown)}
      data-nofeed={nofeed ? "true" : undefined}
    >
      {children}
    </div>
  );
});
