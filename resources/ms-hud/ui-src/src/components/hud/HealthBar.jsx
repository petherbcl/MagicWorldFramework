import { useLayoutEffect, useRef, useState } from "react";
import { HealthIcon } from "../../icons/index.jsx";
import { setVar } from "../../lib/cssvars.js";
import { createHealthTracker, describeHealth } from "../../lib/healthState.mjs";
import { HudWidget } from "./HudWidget.jsx";
import { useAnnouncer } from "./useAnnouncer.js";

/**
 * Health card (plan 4.8, handoff 4.2). `health` is the last `{ hp, max, downed, dead }` of the script, or null while
 * there is no valid reading yet (placeholder: outline heart, dotted empty track, "— / —", no meter role, no announcement).
 * The state is conveyed by icon shape + word + fill pattern + ticks, never by colour alone. The status region announces
 * state changes only, never while hidden (U22). The value text is not animated; the bar is (translateX, trail on a fall).
 */
export function HealthBar({ health, hidden = false }) {
  const trackerRef = useRef(null);
  if (trackerRef.current === null) trackerRef.current = createHealthTracker();
  const cardRef = useRef(null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const [view, setView] = useState(() => describeHealth(null));
  const live = useAnnouncer(hidden);
  const { say, clear } = live;

  // One place for everything a new reading does. The fill and the trail are driven imperatively (CSS variables through
  // setVar and the `is-falling` class, which React never rewrites because the className prop is constant), because the
  // trail needs a forced reflow between "start the transition" and "set the target" (mockup healthApi).
  useLayoutEffect(() => {
    const result = trackerRef.current.update(health, { hidden: hiddenRef.current });
    if (result.ignored) return;
    setView(result.view);
    const card = cardRef.current;
    const ratio = result.view.ratio;
    setVar(card, "--hp", ratio);
    if (result.falling) {
      card.classList.add("is-falling");
      void card.offsetWidth;
    } else {
      card.classList.remove("is-falling");
    }
    setVar(card, "--hp-trail", ratio);
    if (result.announce) say(result.announce);
    else if (result.state === "pending") clear(); // back to the placeholder: nothing stale left in the region
  }, [health, say, clear]);

  return (
    <HudWidget id="health">
      <section ref={cardRef} className="hud-card hud-health" data-state={view.state} aria-label="Vida">
        <div className="hud-health__row">
          <HealthIcon name={view.icon} className="hud-icon hud-health__icon" />
          <span className="hud-health__label">Vida</span>
          {view.label ? <span className="hud-health__tag">{view.label}</span> : null}
          <span className="hud-health__value">
            {view.meter ? (
              <>{view.hp}<span> / {view.max}</span></>
            ) : (
              <>
                <span aria-hidden="true">{view.display}</span>
                <span className="hud-sr">{view.valueText}</span>
              </>
            )}
          </span>
        </div>
        <div
          className="hud-health__bar"
          role={view.meter ? "meter" : undefined}
          aria-hidden={view.meter ? undefined : "true"}
          aria-label={view.meter ? "Pontos de vida" : undefined}
          aria-valuemin={view.meter ? 0 : undefined}
          aria-valuemax={view.meter ? view.max : undefined}
          aria-valuenow={view.meter ? view.hp : undefined}
          aria-valuetext={view.meter ? view.valueText : undefined}
        >
          <div className="hud-health__trail" />
          <div className="hud-health__fill" />
          <i className="hud-health__tick hud-health__tick--low" aria-hidden="true" />
          <i className="hud-health__tick hud-health__tick--crit" aria-hidden="true" />
        </div>
        <p className="hud-sr" role="status" data-hud-live="health">{live.text}</p>
      </section>
    </HudWidget>
  );
}
