import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { DialogHead, DialogShell, QuantityForm } from "./QuantityDialog.jsx";
import { UiIcon } from "./UiIcon.jsx";
import { newReqId, on, send } from "../bridge.js";
import { INITIAL_GIVE_STATE, createGiveFlow } from "../lib/giveFlow.js";
import { QUANTITY_MODES, distanceNote } from "../lib/quantityModel.js";
import { reasonMessage } from "../reasons.js";

// The Give dialog (handoff 4.9; plan TASK-22): always to the nearest player, who is chosen by the server when the dialog opens and again
// at confirm. The page draws the rule and the rounded distance, never an id, a name or a number of the other player.
//   <GiveDialog slot count def rev distanceCm sourceKey offline onNotice({ kind, text, lead?, title? }) onClose() />
//     slot, rev    of the player inventory, as the page holds them now
//     count        live size of the stack, 0 when the slot no longer holds the item (the dialog then closes itself)
//     distanceCm   catalog.distances.give, for the range text of «Ninguém por perto»
const UNKNOWN_LABEL = "Item desconhecido";

function RetryButton({ busy, offline, label, busyLabel, onClick }) {
  return (
    <button
      type="button"
      className={`inv-btn inv-btn--secondary${busy ? " is-loading" : ""}`}
      aria-disabled={busy ? "true" : undefined}
      aria-busy={busy ? "true" : undefined}
      disabled={offline}
      onClick={onClick}
    >
      <span className="inv-btn__stack">
        <span className="inv-btn__idle"><UiIcon name="reset" />{label}</span>
        <span className="inv-btn__busy"><UiIcon name="spinner" className="inv-spinner" />{busyLabel}</span>
      </span>
    </button>
  );
}

// Everything before a recipient is known: searching, nobody near, a tie, or a search that failed.
function Resolving({ step, busy, offline, distanceCm, onSearch }) {
  if (step === "searching") {
    return (
      <p className="inv-give__resolving" role="status">
        <UiIcon name="spinner" className="inv-spinner" />A procurar o jogador mais próximo…
      </p>
    );
  }
  if (step === "error") {
    return (
      <>
        <p className="inv-dialog__error" role="alert">
          <UiIcon name="cloudOff" />
          <span><strong>Não foi possível procurar.</strong> O servidor não respondeu. Tenta de novo.</span>
        </p>
        <div className="inv-dialog__actions inv-dialog__actions--retry">
          <RetryButton busy={busy} offline={offline} label="Tentar de novo" busyLabel="A tentar…" onClick={onSearch} />
        </div>
      </>
    );
  }
  const message = reasonMessage(step === "none" ? "NO_TARGET" : "AMBIGUOUS_TARGET", { distanceCm });
  return (
    <div className="inv-empty" role="status">
      <UiIcon name="users" />
      <strong>{message.title}</strong>
      <p>{message.text}</p>
      <RetryButton busy={busy} offline={offline} label="Procurar de novo" busyLabel="A procurar…" onClick={onSearch} />
    </div>
  );
}

export function GiveDialog({ slot, count, def, rev, distanceCm, sourceKey, offline = false, onNotice, onClose }) {
  const titleId = useId();
  const titleRef = useRef(null);
  const flowRef = useRef(null);
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const [state, setState] = useState(INITIAL_GIVE_STATE);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const flow = createGiveFlow({
      send,
      newReqId,
      listen: handler => on("result", handler),
      notify: notice => noticeRef.current?.(notice),
      onChange: setState,
      onDone: () => setDone(true),
      label: def?.label ?? UNKNOWN_LABEL,
      distanceCm,
    });
    flowRef.current = flow;
    flow.search();
    return () => flow.close();
  }, []);

  useLayoutEffect(() => {
    if (state.step !== "target") titleRef.current?.focus({ preventScroll: true });
  }, [state.step]);

  // While a give is on the way the server's `update` may empty the slot before its `result` arrives: keep showing what was confirmed.
  const frozen = state.busy === "give" || done;
  const shown = useRef(count);
  if (!frozen && count > 0) shown.current = count;

  return (
    <DialogShell titleId={titleId} sourceKey={sourceKey} dismiss={done || (!frozen && count < 1)} onClose={onClose}>
      {close => (state.step === "target" ? (
        <div className="inv-step" key="target">
          <QuantityForm
            mode="give"
            titleId={titleId}
            count={shown.current}
            def={def}
            note={distanceNote(state.distanceM)}
            changes={state.changes}
            busy={frozen}
            offline={offline}
            error={state.error}
            onCancel={close}
            onConfirm={n => flowRef.current.give({ slot, count: n, rev })}
          />
        </div>
      ) : (
        <div className="inv-step" key={state.step}>
          <DialogHead titleId={titleId} titleRef={titleRef} title={QUANTITY_MODES.give.title} def={def} count={shown.current} />
          <Resolving
            step={state.step}
            busy={state.busy === "search"}
            offline={offline}
            distanceCm={distanceCm}
            onSearch={() => flowRef.current.search()}
          />
          <div className="inv-dialog__actions">
            <button type="button" className="inv-btn inv-btn--secondary" onClick={close}>Cancelar</button>
          </div>
        </div>
      ))}
    </DialogShell>
  );
}
