import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconCoin, IconDown, IconUp } from "../../icons/index.jsx";
import { createMoneyTracker, DELTA_PILL_MS } from "../../lib/money.mjs";
import { HudWidget } from "./HudWidget.jsx";
import { SubtleNumber } from "./SubtleNumber.jsx";
import { useAnnouncer } from "./useAnnouncer.js";

/**
 * Money widget (plan 5.2, handoff 4.4). `amount` = whole galleons (0..999 999 999) or null when no economy feeds it:
 * then the widget is not shown (`data-nofeed`, the editor shows the ghost note). The value is grouped with U+00A0
 * (lib/money.mjs). A change shows the gain/loss pill for 2.4 s as a separate element (no layout shift) and is announced
 * once through the persistent status region. First value, value after null and everything while `hidden` update
 * silently: no digit swap, no pill, no announcement (U22, U27).
 */
export function MoneyWidget({ amount, off = false, hidden = false }) {
  const trackerRef = useRef(null);
  if (trackerRef.current === null) trackerRef.current = createMoneyTracker();
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const [shown, setShown] = useState({ visible: false, text: "0", quiet: true });
  const [delta, setDelta] = useState(null); // { direction, label } of the last change (kept while the pill fades out)
  const [pillOn, setPillOn] = useState(false);
  const pillTimer = useRef(0);
  const live = useAnnouncer(hidden);
  const { say } = live;

  useLayoutEffect(() => {
    const result = trackerRef.current.update(amount, { hidden: hiddenRef.current });
    if (result.ignored) return;
    setShown({ visible: result.visible, text: result.visible ? result.text : "0", quiet: result.delta === null });
    clearTimeout(pillTimer.current);
    if (result.delta !== null) {
      setDelta({ direction: result.delta.direction, label: result.delta.label });
      setPillOn(true);
      pillTimer.current = setTimeout(() => setPillOn(false), DELTA_PILL_MS);
      say(result.announce);
    } else {
      setPillOn(false);
    }
  }, [amount, say]);

  // Hiding the HUD drops the pill at once (the card itself fades with the whole HUD).
  useEffect(() => {
    if (hidden) {
      clearTimeout(pillTimer.current);
      setPillOn(false);
    }
  }, [hidden]);
  useEffect(() => () => clearTimeout(pillTimer.current), []);

  return (
    <HudWidget id="money" visible={!off} nofeed={!shown.visible}>
      <section className="hud-card hud-money" aria-label="Dinheiro">
        <IconCoin className="hud-money__coin" />
        <span className="hud-money__label">Galeões</span>
        <SubtleNumber className="hud-money__value" value={shown.text} animate={!shown.quiet} />
      </section>
      <span className="hud-money__delta" data-dir={delta?.direction} data-on={pillOn ? "true" : "false"} aria-hidden="true">
        {delta?.direction === "loss" ? <IconDown /> : <IconUp />}
        <span>{delta?.label ?? ""}</span>
      </span>
      <p className="hud-sr" role="status" data-hud-live="money">{live.text}</p>
    </HudWidget>
  );
}
