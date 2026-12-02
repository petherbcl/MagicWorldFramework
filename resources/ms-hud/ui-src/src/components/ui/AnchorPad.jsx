import { IconArrow } from "./icons.jsx";
import { cx, forcedClass } from "./classes.js";

export const ANCHOR_ORDER = ["tl", "tc", "tr", "bl", "bc", "br"];
export const ANCHOR_LABEL = {
  tl: "canto superior esquerdo",
  tc: "centro superior",
  tr: "canto superior direito",
  bl: "canto inferior esquerdo",
  bc: "centro inferior",
  br: "canto inferior direito",
};

// Six anchor buttons (corners and centres): the pointer-free alternative to dragging (WCAG 2.5.7). Each button is
// 44x44, shows an arrow towards its corner (static class per anchor) and the current one has aria-pressed="true",
// a cyan border and an underline mark (never colour alone). Controlled: `value` + `onChange(anchor)`.
//  - `disabled`: real attribute (opacity 0.5); `loading`: shimmer, opacity 0.75, clicks ignored, still focusable.
export function AnchorPad({ value, onChange, label = "Ancorar o widget", disabled = false, loading = false, describedBy, forced, className }) {
  return (
    <div className={cx("anchor-pad", className)} role="group" aria-label={label} aria-describedby={describedBy} aria-busy={loading ? "true" : undefined}>
      {ANCHOR_ORDER.map(anchor => (
        <button
          key={anchor}
          type="button"
          className={cx("anchor-btn", `anchor-btn--${anchor}`, loading && "is-loading", !loading && !disabled && forcedClass(forced))}
          aria-pressed={value === anchor ? "true" : "false"}
          aria-label={`Ancorar ao ${ANCHOR_LABEL[anchor]}`}
          aria-disabled={loading ? "true" : undefined}
          disabled={disabled}
          onClick={() => { if (!loading && onChange) onChange(anchor); }}
        >
          <IconArrow />
        </button>
      ))}
    </div>
  );
}
