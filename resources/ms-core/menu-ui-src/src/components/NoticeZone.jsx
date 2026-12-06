// Notice zone of the footer (handoff 5.3, 8, 9). Both live regions exist from the first render and the zone keeps its
// height, so the page never jumps and screen readers announce text added later: `role="status"` carries the
// hand-off progress and the reason of a disabled action, `role="alert"` carries the hand-off failure.

const LABELS = Object.freeze({ map: "Mapa", settings: "Settings" });

const ICONS = {
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 7.8v.2" /></>,
  warn: <><path d="M12 4l9 16H3z" /><path d="M12 10v4M12 17v.2" /></>,
};

function Icon({ name, className }) {
  return (
    <svg
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" focusable="false" className={`size-[1.1rem] flex-none ${className}`}
    >
      {ICONS[name]}
    </svg>
  );
}

/**
 * Reason text of the disabled actions, or `null` when none is disabled. DOWNED names the button; BUSY, LOCKED and
 * anything unknown share "Indisponível de momento." (normalizeState already maps them to BUSY). Equal texts show once.
 */
export function reasonText(actions) {
  const texts = [];
  for (const id of ["map", "settings"]) {
    const action = actions?.[id];
    if (!action || action.enabled === true || action.hidden === true) continue;
    const text = action.reason === "DOWNED" ? `${LABELS[id]} indisponível enquanto estás inconsciente.` : "Indisponível de momento.";
    if (!texts.includes(text)) texts.push(text);
  }
  return texts.length > 0 ? texts.join(" ") : null;
}

const ROW = "m-0 flex items-center gap-2 text-sm leading-[1.35]";

// Props: `busy` (hand-off in progress), `failed` (hand-off failed or unanswered), `actions` ({ map, settings } of the
// normalised state). Priority: failure, then progress, then the reason of a disabled action.
export function NoticeZone({ busy = false, failed = false, actions }) {
  const reason = !failed && !busy ? reasonText(actions) : null;
  return (
    <div className="min-h-[2.6rem]">
      <p role="status" className={`${ROW} ${busy && !failed ? "text-parchment" : "text-mist"}`}>
        {busy && !failed ? (
          <>
            <Icon name="info" className="text-gold" />
            <span>A passar para o menu do jogo…</span>
          </>
        ) : reason !== null ? (
          <>
            <Icon name="info" className="text-arcane" />
            <span>{reason}</span>
          </>
        ) : null}
      </p>
      <p role="alert" className={`${ROW} text-parchment`}>
        {failed ? (
          <>
            <Icon name="warn" className="text-ember" />
            <span>
              <strong className="font-bold text-ember">Não foi possível passar para o menu do jogo.</strong> Tenta de novo.
            </span>
          </>
        ) : null}
      </p>
    </div>
  );
}

export default NoticeZone;
