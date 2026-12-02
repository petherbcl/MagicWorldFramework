import { IconSpinner } from "./icons.jsx";
import { cx, forcedClass } from "./classes.js";

const VARIANT = { primary: "btn--primary", secondary: "btn--secondary", destructive: "btn--danger", danger: "btn--danger" };

// Edit-mode button (handoff section 5). Variants: primary, secondary, destructive (alias danger).
//  - `loading` keeps the exact dimensions (idle label and busy label share one grid cell), shows the spinner and
//    `loadingLabel`, sets aria-busy and blocks clicks. It uses aria-disabled, not `disabled`, so a focused button
//    does not lose focus when a save starts.
//  - `disabled` is the real attribute (opacity 0.5, not-allowed). The reason must be written as text next to the
//    control by the caller and linked with `aria-describedby` (passed through in `...rest`).
export function Button({
  variant = "primary",
  loading = false,
  loadingLabel = "A aguardar…",
  disabled = false,
  icon = null,
  forced,
  type = "button",
  className,
  onClick,
  children,
  ...rest
}) {
  const handleClick = event => {
    if (loading) { event.preventDefault(); return; }
    if (onClick) onClick(event);
  };
  return (
    <button
      {...rest}
      type={type}
      className={cx("btn", VARIANT[variant] || VARIANT.primary, loading && "is-loading", !loading && forcedClass(forced), className)}
      disabled={disabled}
      aria-disabled={loading ? "true" : undefined}
      aria-busy={loading ? "true" : undefined}
      onClick={handleClick}
    >
      <span className="btn__stack">
        <span className="btn__idle">{icon}{children}</span>
        <span className="btn__busy"><IconSpinner className="spinner" />{loadingLabel}</span>
      </span>
    </button>
  );
}
