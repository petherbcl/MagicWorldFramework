import { useEffect, useRef, useState } from "react";
import { on, send } from "../bridge.js";
import { setVar } from "../lib/cssvars.js";
import { coverValue, createHoleReporter, isPreviewOff, previewReasonText, readSettleMs } from "../hole.mjs";

// The transparent window the game draws the live character through (handoff 3). Always mounted: it also exists while
// loading, on error and without preview (then it carries the opaque --menu-hole-fill placeholder). Never animated,
// never moved, nothing but its 3 px frame paints over it.
export default function AvatarHole({ hidden }) {
  const holeRef = useRef(null);
  const reporterRef = useRef(null);
  const [preview, setPreview] = useState({ off: false, reason: null });

  useEffect(() => {
    const element = holeRef.current;
    const settleMs = readSettleMs(getComputedStyle(document.documentElement).getPropertyValue("--menu-hole-settle-ms"));
    const reporter = createHoleReporter({
      getRect: () => element.getBoundingClientRect(),
      send: message => send("ms-menu:hole", message),
      settleMs,
    });
    reporterRef.current = reporter;
    reporter.start();
    const observer = new ResizeObserver(() => reporter.report());
    observer.observe(element);
    const onResize = () => reporter.report();
    window.addEventListener("resize", onResize);
    const offRefresh = on("ms-menu:refresh", () => reporter.refresh());
    const offPreview = on("ms-menu:preview", payload => {
      setPreview(isPreviewOff(payload) ? { off: true, reason: payload.reason ?? null } : { off: false, reason: null });
    });
    // Native event of the avatar preview: paint the cover while the match converges. CSSOM through the custom property
    // --menu-hole-cover (never a style= attribute); an empty value removes it.
    const offCover = on("amp:hole:cover", payload => setVar(element, "--menu-hole-cover", coverValue(payload)));
    return () => {
      offCover();
      offPreview();
      offRefresh();
      window.removeEventListener("resize", onResize);
      observer.disconnect();
      reporter.dispose();
      reporterRef.current = null;
    };
  }, []);

  // Exit protocol: visible false first (close requested or ms-menu:closing), the panel fades after.
  useEffect(() => {
    if (hidden) reporterRef.current?.hide();
  }, [hidden]);

  return (
    <div id="hole" ref={holeRef} aria-hidden="true" data-preview={preview.off ? "off" : "on"}>
      <div className="menu-hole__placeholder">
        <svg viewBox="0 0 60 100" focusable="false" aria-hidden="true">
          <circle cx="30" cy="20" r="13" />
          <path d="M8 98c0-26 9-44 22-44s22 18 22 44z" />
        </svg>
        <strong>Pré-visualização indisponível</strong>
        <span>{previewReasonText(preview.reason)}</span>
      </div>
    </div>
  );
}
