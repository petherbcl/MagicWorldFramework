import { InfoIcon } from "../icons/InfoIcons.jsx";
import "./info.css";

const FORCED = { hover: "is-hover", active: "is-active", focus: "is-focus" };

/**
 * "Sem ligação ao servidor" banner (handoff 5.3, 7.4), `role="alert"`, rendered only when `load` is "error" (by the caller).
 * "Tentar de novo" is a secondary 44 px button with the six states: default, hover, active, focus-visible (real pseudo-classes),
 * Disabled and Loading. While `retrying` (the request is in flight) it is Disabled and Loading: `aria-disabled` (not the
 * `disabled` attribute, so a focused button keeps the focus), `aria-busy`, spinner and "A tentar…" in the same grid cell as
 * the idle label, so the width does not change; clicks are ignored. `forced` ("hover" | "active" | "focus") exists only for
 * a states sheet; real screens never set it.
 */
export function ErrorBanner({ retrying = false, onRetry, forced }) {
  const classes = ["menu-retry", retrying ? "is-loading" : FORCED[forced] || ""].filter(Boolean).join(" ");
  const handleClick = event => {
    if (retrying) { event.preventDefault(); return; }
    if (onRetry) onRetry(event);
  };
  return (
    <div className="menu-banner" role="alert">
      <InfoIcon name="cloud-off" className="menu-banner__icon" />
      <p><strong>Sem ligação ao servidor.</strong> Alguns dados não estão disponíveis. O resto do menu continua a funcionar.</p>
      <button
        type="button"
        className={classes}
        aria-disabled={retrying ? "true" : undefined}
        aria-busy={retrying ? "true" : undefined}
        onClick={handleClick}
      >
        <span className="menu-retry__stack">
          <span className="menu-retry__idle"><InfoIcon name="retry" />Tentar de novo</span>
          <span className="menu-retry__busy"><InfoIcon name="spinner" className="menu-retry__spinner" />A tentar…</span>
        </span>
      </button>
    </div>
  );
}
