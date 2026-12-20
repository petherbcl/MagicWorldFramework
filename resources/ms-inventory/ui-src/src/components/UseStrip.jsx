import { useEffect, useLayoutEffect, useRef, useState } from "react";
import "./strip.css";
import { ItemIcon } from "./ItemIcon.jsx";
import { UiIcon } from "./UiIcon.jsx";
import { fmtNum, fmtSec } from "../format.js";
import { endView, progressAt } from "../lib/itemUseFlow.js";
import { verbOf } from "../reasons.js";
import { PROGRESS_STEP_MS } from "../tokens.js";

// The use strip of the footer (handoff 4.10 and 9; mockup inventory-components.html 9b; plan TASK-23). It takes the place of the shortcut
// list while a use runs and while its result is shown (InventoryStage `strip`).
//   <UseStrip key={use.reqId} use={use} onCancel={...} />    `use` is the "running" or "ended" state of lib/itemUseFlow.js
//
// The bar and the time left are written every 100 ms through refs (CSSOM, no state), so nothing re-renders while the use runs, and
// reduced motion cannot break it (there is no CSS transition). The announcement goes once at the start and once at the end, never per step.
const ANNOUNCE_DELAY_MS = 50;
const ICON_OF_TONE = Object.freeze({ done: "success", cancelled: "info", failed: "error" });

const lastsText = ms => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `Demora ${fmtNum(seconds)} ${seconds === 1 ? "segundo" : "segundos"}.`;
};

export function UseStrip({ use, onCancel }) {
  const barRef = useRef(null);
  const fillRef = useRef(null);
  const timeRef = useRef(null);
  const cancelledHere = useRef(false);
  const [announced, setAnnounced] = useState("");
  const ended = use.phase === "ended";
  const view = ended ? endView(use) : null;
  const label = verbOf(use.name).progress;
  const announcement = ended ? view.text : `${label} ${lastsText(use.ms)}`;

  useLayoutEffect(() => {
    const paint = progress => {
      fillRef.current.style.setProperty("--p", progress.toFixed(3));
      barRef.current.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
      timeRef.current.textContent = ended ? "" : fmtSec(use.ms * (1 - progress));
    };
    if (ended) { paint(use.progress); return undefined; }
    const step = () => paint(progressAt(use.startedAt, use.ms, Date.now()));
    step();
    const timer = setInterval(step, PROGRESS_STEP_MS);
    return () => clearInterval(timer);
  }, [ended, use.ms, use.startedAt, use.progress]);

  // The «Cancelar» button leaves with the result: focus goes back to the slot instead of being lost on the page.
  useLayoutEffect(() => {
    if (!ended || !cancelledHere.current || (document.activeElement && document.activeElement !== document.body)) return;
    document.querySelector(`[data-k="p:${use.slot}"]`)?.focus({ preventScroll: true });
  }, [ended, use.slot]);

  // Emptied first and filled 50 ms later, like the footer notice (handoff 9, "Anúncios").
  useEffect(() => {
    setAnnounced("");
    const timer = setTimeout(() => setAnnounced(announcement), ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [announcement]);

  const cancel = () => { cancelledHere.current = true; onCancel(); };
  const urgent = view?.tone === "failed";

  return (
    <div className="inv-use" data-state={ended ? view.tone : "running"} role="group" aria-label={label}>
      <span className="inv-use__icon"><ItemIcon image={use.image} className="inv-use__img" /></span>
      <p className="inv-use__head">
        <span className="inv-use__label">{label}</span>
        <span className="inv-use__time" aria-hidden="true" ref={timeRef} />
      </p>
      <div className="inv-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} ref={barRef}>
        <i ref={fillRef} />
      </div>
      <p className="inv-use__note" aria-hidden={ended ? "true" : undefined}>
        <UiIcon name={ended ? ICON_OF_TONE[view.tone] : "info"} />
        {ended ? view.text : "Fechar o inventário ou mover o item cancela."}
      </p>
      {ended ? null : <button type="button" className="inv-btn inv-btn--secondary" onClick={cancel}>Cancelar</button>}
      <p className="sr-only" role="status">{urgent ? "" : announced}</p>
      <p className="sr-only" role="alert">{urgent ? announced : ""}</p>
    </div>
  );
}
