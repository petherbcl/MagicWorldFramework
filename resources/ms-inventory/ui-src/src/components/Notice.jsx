import { useEffect, useRef, useState } from "react";
import { messageText } from "../reasons.js";
import { UiIcon } from "./UiIcon.jsx";

// Footer notice zone and the offline banner (handoff 4.13, plan TASK-18).
//
// Notice: the one place that gives feedback while the inventory is open (the HUD is hidden then). The visual line is aria-hidden; the same
// text goes ONCE to a separate sr-only region, `role="status"` for info and ok, `role="alert"` for errors, so nothing is announced twice.
// The region is emptied first and filled 50 ms later so a repeated identical message is announced again (handoff 9, "Anúncios").
//
// A notice is `{ id, kind, text, title?, lead?, announce? }`:
//   id        unique per message (a new id restarts the 8 s timer and the announcement; the same id never repeats either)
//   kind      "info" | "ok" | "error" (anything else is shown as info)
//   text      the sentence; title / lead are the optional bold openings of reasons.js ("Inventário cheio:" + "não há slots livres.")
//   announce  false = visual only (a drop hint that is announced only if the player drops); default true
export const NOTICE_MS = 8000;
const ANNOUNCE_DELAY_MS = 50;
const ICON_OF_KIND = Object.freeze({ info: "info", ok: "success", error: "error" });
const kindOf = notice => (Object.prototype.hasOwnProperty.call(ICON_OF_KIND, notice?.kind) ? notice.kind : "info");

export function Notice({ notice }) {
  const id = notice?.id ?? null;
  const noticeRef = useRef(notice);
  noticeRef.current = notice;
  const [expiredId, setExpiredId] = useState(null);
  const [announced, setAnnounced] = useState(null); // { kind, text } while it sits in a sr-only region

  useEffect(() => {
    const current = noticeRef.current;
    setAnnounced(null);
    if (id === null || !current) return undefined;
    const timers = [];
    if (current.announce !== false) {
      timers.push(setTimeout(() => setAnnounced({ kind: kindOf(current), text: messageText(current) }), ANNOUNCE_DELAY_MS));
    }
    timers.push(setTimeout(() => { setExpiredId(id); setAnnounced(null); }, NOTICE_MS));
    return () => timers.forEach(clearTimeout);
  }, [id]);

  const visible = notice && id !== expiredId ? notice : null;
  const kind = visible ? kindOf(visible) : "none";
  return (
    <div className="inv-notice-zone">
      <p className={`inv-notice inv-notice--${kind}`} aria-hidden="true">
        {visible ? (
          <>
            <UiIcon name={ICON_OF_KIND[kind]} />
            <span>
              {visible.title ? <strong>{visible.title}. </strong> : null}
              {visible.lead ? <strong>{visible.lead} </strong> : null}
              {visible.text}
            </span>
          </>
        ) : null}
      </p>
      <p className="sr-only" role="status">{announced && announced.kind !== "error" ? announced.text : ""}</p>
      <p className="sr-only" role="alert">{announced && announced.kind === "error" ? announced.text : ""}</p>
    </div>
  );
}

// Offline / database unavailable (handoff 4.13): `role="alert"` above the panels, texts verbatim. The retry button keeps its size while
// pending («A tentar…»), stays focusable (aria-disabled instead of disabled) and ignores clicks until the request ends.
export function OfflineBanner({ retrying = false, onRetry }) {
  const handleClick = () => { if (!retrying && typeof onRetry === "function") onRetry(); };
  return (
    <div className="inv-banner" role="alert">
      <UiIcon name="cloudOff" />
      <p><strong>Sem ligação ao servidor.</strong> O inventário está só de leitura: não podes mover, usar, dar nem largar itens até a ligação voltar.</p>
      <button
        type="button"
        className={`inv-btn inv-btn--secondary${retrying ? " is-loading" : ""}`}
        aria-disabled={retrying ? "true" : undefined}
        aria-busy={retrying ? "true" : undefined}
        onClick={handleClick}
      >
        <span className="inv-btn__stack">
          <span className="inv-btn__idle"><UiIcon name="reset" />Tentar de novo</span>
          <span className="inv-btn__busy"><UiIcon name="spinner" className="inv-spinner" />A tentar…</span>
        </span>
      </button>
    </div>
  );
}
