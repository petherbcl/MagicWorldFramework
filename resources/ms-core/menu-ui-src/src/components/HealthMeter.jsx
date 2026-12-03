import { useLayoutEffect, useRef } from "react";
import { describeHealth } from "../lib/healthState.mjs";
import { setVar } from "../lib/cssvars.js";
import "./info.css";

/**
 * Health tile body (handoff 7.2): value "82 / 100", state word, and a 14 px track with ticks at 25 % and 10 %. The state is
 * conveyed by icon shape (the tile label, see `StateBlock`), word, fill pattern and ticks, never by colour alone. `health` is a
 * reading `{ hp, max, downed, dead }` or `null`. With a reading the track is `role="meter"` with `aria-valuetext`; without
 * one there is NO meter, only the placeholder "— / —" and the text "Sem leitura ainda". The fill is `--hp` through the CSSOM.
 * No fall animation: the menu shows a state, not a live HUD.
 */
export function HealthMeter({ health }) {
  const view = describeHealth(health);
  const ref = useRef(null);
  useLayoutEffect(() => { if (ref.current) setVar(ref.current, "--hp", view.ratio); }, [view.ratio]);

  if (!view.meter) {
    return (
      <div ref={ref} className="menu-health" data-state={view.state}>
        <p className="menu-tile__value menu-empty" aria-hidden="true">— <small>/ —</small></p>
        <p className="sr-only">{view.valueText}</p>
        <div className="menu-health__track" aria-hidden="true" />
        <p className="menu-tile__sub">Sem leitura ainda</p>
      </div>
    );
  }
  return (
    <div ref={ref} className="menu-health" data-state={view.state}>
      <p className="menu-tile__value">{view.hp} <small>/ {view.max}</small></p>
      <p className="menu-health__state">{view.label}</p>
      <div
        className="menu-health__track"
        role="meter"
        aria-label="Vida"
        aria-valuemin={0}
        aria-valuemax={view.max}
        aria-valuenow={view.hp}
        aria-valuetext={view.valueText}
      >
        <span className="menu-health__fill" />
        <span className="menu-health__tick menu-health__tick--25" />
        <span className="menu-health__tick menu-health__tick--10" />
      </div>
    </div>
  );
}
