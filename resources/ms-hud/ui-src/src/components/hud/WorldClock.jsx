import { useEffect, useState } from "react";
import { clockAt } from "../../lib/clock.mjs";
import { HudWidget } from "./HudWidget.jsx";
import { SubtleNumber } from "./SubtleNumber.jsx";

/**
 * World clock: a pill with only HH:MM of the game world (no date, no season, U21). The page extrapolates the time from
 * the last snapshot `{ h, m, s, scale }` received at `receivedAt` (performance.now() ms) with lib/clock.mjs, using ONE
 * timer aimed at the next in-game minute (none when scale is 0, never sooner than 250 ms). It never announces anything.
 * `clock` = { snapshot, receivedAt } or null (no clock yet: the widget is not shown).
 */
export function WorldClock({ clock, off = false, hidden = false }) {
  const snapshot = clock?.snapshot ?? null;
  const receivedAt = clock?.receivedAt ?? 0;
  const [text, setText] = useState("00:00");

  useEffect(() => {
    if (snapshot === null) return undefined;
    let timer = 0;
    const tick = () => {
      const now = clockAt(snapshot, receivedAt, performance.now());
      setText(now.text);
      if (now.delayMs !== null) timer = setTimeout(tick, now.delayMs);
    };
    tick();
    return () => clearTimeout(timer);
  }, [snapshot, receivedAt]);

  return (
    <HudWidget id="clock" visible={snapshot !== null && !off}>
      <section className="hud-card hud-clock" aria-label="Hora do mundo">
        <p className="hud-clock__time">
          <SubtleNumber as="time" value={text} animate={!hidden} dateTime={text} />
        </p>
      </section>
    </HudWidget>
  );
}
