import { createContext, useContext } from "react";
import { IconEyeOff } from "../../icons/index.jsx";
import "./hud.css";

// The layout the widgets read (`draftLayout ?? layout`, chosen by App). HudWidget takes its entry from here.
const LayoutContext = createContext(null);
export const useHudLayout = () => useContext(LayoutContext);

/**
 * 16:9 frame centred on the screen (`min(100vw, 177.78vh)`), `pointer-events: none`, transparent. Children are the
 * widgets; they sit inside `.hud-root`, the subtree that fades and goes `visibility: hidden` when the HUD is hidden or
 * closed (U22). Everything that must survive the hidden state lives OUTSIDE that subtree, as siblings of `.hud-root`:
 * the 3 s hint and the persistent toggle region that carries the only two phrases announced while hidden (U25).
 *
 * Props
 *   layout      normalised layout the widgets use (App passes `draftLayout ?? layout`, so the editor preview shows live)
 *   state       "pre" (before `open`, nothing visible) | "shown" | "hidden" | "closed"
 *   entering    true while the entrance animation runs (per-widget fade + 8 px rise, 40 ms stagger)
 *   hint        { text, on } for the hidden-HUD hint pill (aria-hidden, never announced); text may be null
 *   toggleText  current text of the toggle region ("HUD oculto." / "HUD visível." or "")
 */
export function HudFrame({ layout, state = "shown", entering = false, hint = null, toggleText = "", children }) {
  return (
    <div className={entering ? "hud-frame is-entering" : "hud-frame"} data-hud={state} lang="pt-PT">
      <LayoutContext.Provider value={layout}>
        <div className="hud-root">{children}</div>
      </LayoutContext.Provider>
      <div className={hint?.on && hint.text ? "hud-hidden-chip is-on" : "hud-hidden-chip"} aria-hidden="true">
        <IconEyeOff />
        <span>{hint?.text ?? ""}</span>
      </div>
      <p className="hud-sr" role="status" data-hud-live="toggle">{toggleText}</p>
    </div>
  );
}
