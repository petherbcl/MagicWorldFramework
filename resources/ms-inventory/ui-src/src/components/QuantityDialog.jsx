import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./grid.css";
import "./dialog.css";
import { ItemIcon } from "./ItemIcon.jsx";
import { UiIcon } from "./UiIcon.jsx";
import { fmtKg, fmtNum } from "../format.js";
import {
  QUANTITY_MODES, confirmLabel, fieldLabel, halfQuantity, initialQuantity, isSingle, minimumCount, quantityMax, summaryParts, trapStep,
  validateQuantity,
} from "../lib/quantityModel.js";
import { useRenderCount } from "../renderCount.js";

// The quantity dialog (handoff 4.8; plan TASK-22) for split and drop, plus the modal layer and the quantity form the Give dialog uses.
//   <QuantityDialog mode="split" | "drop" count def sourceKey offline onConfirm(n) onClose() />
//     count      live size of the source stack, 0 when the slot no longer holds the item (the dialog then closes itself)
//     sourceKey  grid key of the source slot ("p:3"): the focus goes back to it
//     onClose    unmount the dialog (called after the exit animation)
//
// Typing, the slider, the steppers and the shortcuts never set React state: `paint` writes the DOM from the value of the field, so
// nothing re-renders while the player types or drags.
const DIALOG_CLOSE_MS = 150; // --inv-exit
const FOCUSABLE = "button:not([disabled]), input:not([disabled])";
const UNKNOWN_LABEL = "Item desconhecido";
const SINGLE = Object.freeze({ ok: true, n: 1 });

const focusQuietly = element => element?.focus({ preventScroll: true });

function setAttr(element, name, on) {
  if (on) element.setAttribute(name, "true");
  else element.removeAttribute(name);
}

// The modal layer: focus trapped inside, Escape closes only this level, the focus goes back to the source slot.
// `dismiss` closes it from the outside (confirmed, or the item left the slot). `children(close)` draws the content.
export function DialogShell({ titleId, sourceKey, dismiss = false, onClose, children }) {
  const boxRef = useRef(null);
  const [closing, setClosing] = useState(false);
  const [origin] = useState(() => document.activeElement);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const restoreFocus = () => {
    const slot = sourceKey ? document.querySelector(`[role="gridcell"][data-k="${sourceKey}"]`) : null;
    focusQuietly(slot ?? (origin?.isConnected ? origin : null));
  };
  const close = () => { restoreFocus(); setClosing(true); };

  useEffect(() => { if (dismiss && !closing) close(); }, [dismiss]);

  useEffect(() => {
    if (!closing) return undefined;
    const timer = setTimeout(() => onCloseRef.current(), DIALOG_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [closing]);

  // Removed without `close` (the owner unmounted it): the focus must not be lost with it.
  useLayoutEffect(() => {
    const box = boxRef.current;
    return () => {
      const active = document.activeElement;
      if (!active || active === document.body || box.contains(active)) restoreFocus();
    };
  }, []);

  // A control that was removed or disabled must not leave the focus outside: the title takes it.
  useLayoutEffect(() => {
    if (closing || dismiss) return;
    const active = document.activeElement;
    if (!boxRef.current.contains(active) || active.disabled) focusQuietly(boxRef.current.querySelector(".inv-dialog__title"));
  });

  const onKeyDown = event => {
    if (event.key === "Enter" && event.repeat) { event.preventDefault(); return; } // a held Enter never confirms
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    event.preventDefault();
    const controls = [...boxRef.current.querySelectorAll(FOCUSABLE)];
    focusQuietly(controls[trapStep(controls.indexOf(document.activeElement), controls.length, event.shiftKey)]);
  };
  // A press on the scrim or on a text of the box keeps the focus where it is.
  const keepFocus = event => { if (!event.target.closest("button, input")) event.preventDefault(); };

  return (
    <div
      className={`inv-dialog-layer${closing ? " is-closing" : ""}`}
      onKeyDown={onKeyDown}
      onMouseDown={keepFocus}
      onContextMenu={event => event.preventDefault()}
    >
      <div ref={boxRef} className="inv-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        {children(close)}
      </div>
    </div>
  );
}

// Title (with the optional distance hint in its accessible name), the optional amber banner and the item preview.
export function DialogHead({ titleId, titleRef, title, note = null, banner = null, def, count }) {
  return (
    <>
      <h2 ref={titleRef} className="inv-dialog__title" id={titleId} tabIndex={-1}>
        {title}
        {note ? <span className="inv-dialog__title-note">{note}</span> : null}
      </h2>
      {banner}
      <div className="inv-dialog__item">
        <div className="inv-slot inv-dialog__thumb" aria-hidden="true">
          <ItemIcon image={def?.image} className="inv-slot__icon" />
          {count > 1 ? <span className="inv-slot__qty">{fmtNum(count)}</span> : null}
        </div>
        <div>
          <strong>{def?.label ?? UNKNOWN_LABEL}</strong>
          <span>Tens {fmtNum(count)} · {fmtKg(Number(def?.weight) || 0)} cada</span>
        </div>
      </div>
    </>
  );
}

const TargetChanged = () => (
  <p className="inv-dialog__changed" role="alert">
    <UiIcon name="warn" />
    <span><strong>O jogador mais próximo mudou.</strong> Confirma de novo para dar a quem está agora mais perto.</span>
  </p>
);

// A refusal that keeps the dialog open: a message of reasons.js, above the actions.
function DialogError({ message }) {
  return (
    <p className="inv-dialog__error" role="alert">
      <UiIcon name="error" />
      <span>
        {message.title ? <strong>{message.title}. </strong> : null}
        {message.lead ? <strong>{message.lead} </strong> : null}
        {message.text}
      </span>
    </p>
  );
}

// Quantity step. `changes` counts the TARGET_CHANGED answers: the banner shows and the title takes the focus, so a second Enter never
// gives by accident. `busy` is «A enviar…»: every control but the confirm button (which keeps the focus) is disabled.
export function QuantityForm({
  mode, titleId, count, def, note = null, changes = 0, busy = false, offline = false, error = null, onConfirm, onCancel,
}) {
  useRenderCount("QuantityDialog");
  const inputId = useId();
  const errorId = useId();
  const summaryId = useId();
  const formRef = useRef(null);
  const titleRef = useRef(null);
  const inputRef = useRef(null);
  const rangeRef = useRef(null);
  const decRef = useRef(null);
  const incRef = useRef(null);
  const chipsRef = useRef(null);
  const errorRef = useRef(null);
  const errorTextRef = useRef(null);
  const summaryRef = useRef(null);
  const confirmRef = useRef(null);
  const idleRef = useRef(null);

  const label = def?.label ?? UNKNOWN_LABEL;
  const weight = Number(def?.weight) || 0;
  const max = quantityMax(mode, count);
  const single = isSingle(mode, count);
  const read = () => (single ? SINGLE : validateQuantity(inputRef.current.value, max));

  function paintControls(result) {
    const input = inputRef.current;
    const range = rangeRef.current;
    setAttr(input, "aria-invalid", !result.ok);
    setAttr(input, "aria-busy", busy);
    input.disabled = busy;
    if (result.ok) {
      range.value = String(result.n);
      range.style.setProperty("--p", String(max > 1 ? (result.n - 1) / (max - 1) : 1));
      range.setAttribute("aria-valuetext", `${fmtNum(result.n)} de ${fmtNum(max)}`);
    }
    range.disabled = busy || max < 2;
    const limits = [[decRef.current, !result.ok || result.n <= 1], [incRef.current, !result.ok || result.n >= max]];
    for (const [button, atLimit] of limits) {
      if ((busy || atLimit) && document.activeElement === button) focusQuietly(input);
      button.disabled = busy || atLimit;
    }
    for (const chip of chipsRef.current.children) {
      chip.setAttribute("aria-pressed", String(result.ok && result.n === Number(chip.value)));
      chip.disabled = busy;
    }
  }

  function paintMessages(result) {
    const message = result.ok ? "" : result.message;
    errorRef.current.hidden = result.ok;
    if (errorTextRef.current.textContent !== message) errorTextRef.current.textContent = message;
    const parts = result.ok ? summaryParts(mode, { n: result.n, count, label, weight }) : [[" "]];
    summaryRef.current.replaceChildren(...parts.map(([text, strong]) => {
      if (!strong) return document.createTextNode(text);
      const element = document.createElement("strong");
      element.textContent = text;
      return element;
    }));
  }

  function paint() {
    const result = read();
    const confirm = confirmRef.current;
    // The control with the focus is about to be disabled: keep it on the busy button.
    const focused = document.activeElement;
    if (busy && focused !== confirm && formRef.current.contains(focused) && focused.matches("input, button")) focusQuietly(confirm);
    idleRef.current.textContent = confirmLabel(mode, result.ok ? result.n : null);
    setAttr(confirm, "aria-disabled", busy || offline || !result.ok);
    if (single) return;
    paintControls(result);
    paintMessages(result);
  }

  useLayoutEffect(() => { paint(); });
  useLayoutEffect(() => {
    if (inputRef.current) { focusQuietly(inputRef.current); inputRef.current.select(); }
    else focusQuietly(titleRef.current);
  }, []);
  useLayoutEffect(() => { if (changes > 0) focusQuietly(titleRef.current); }, [changes]);

  const set = value => { inputRef.current.value = String(value); paint(); };
  const step = delta => { const result = read(); if (result.ok) set(Math.min(max, Math.max(1, result.n + delta))); };
  const submit = event => {
    event.preventDefault();
    if (busy || offline) return;
    const result = read();
    if (!result.ok) { focusQuietly(inputRef.current); return; }
    onConfirm(result.n);
  };

  return (
    <form ref={formRef} onSubmit={submit} noValidate>
      <DialogHead
        titleId={titleId}
        titleRef={titleRef}
        title={QUANTITY_MODES[mode].title}
        note={note}
        banner={changes > 0 ? <TargetChanged key={changes} /> : null}
        def={def}
        count={count}
      />
      {single ? (
        <p className="inv-qty__summary inv-qty__summary--single">
          {summaryParts(mode, { n: 1, count, label, weight }).map(([text, strong]) => (strong ? <strong key={text}>{text}</strong> : text))}
        </p>
      ) : (
        <div className="inv-qty">
          <label className="inv-qty__label" htmlFor={inputId}>{fieldLabel(mode, max)}</label>
          <div className="inv-qty__row">
            <button ref={decRef} type="button" className="inv-qty__step" aria-label="Menos 1" onClick={() => step(-1)}><UiIcon name="minus" /></button>
            <input
              ref={inputRef}
              className="inv-qty__input"
              id={inputId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              defaultValue={initialQuantity(mode, count)}
              aria-describedby={`${errorId} ${summaryId}`}
              onInput={() => paint()}
            />
            <button ref={incRef} type="button" className="inv-qty__step" aria-label="Mais 1" onClick={() => step(1)}><UiIcon name="plus" /></button>
          </div>
          <input
            ref={rangeRef}
            className="inv-range"
            type="range"
            min="1"
            max={max}
            step="1"
            defaultValue={initialQuantity(mode, count)}
            aria-label={fieldLabel(mode, max)}
            onInput={event => set(event.currentTarget.value)}
          />
          <div className="inv-qty__scale" aria-hidden="true"><span>1</span><span>{fmtNum(max)}</span></div>
          <div ref={chipsRef} className="inv-qty__chips" role="group" aria-label="Atalhos de quantidade">
            <button type="button" className="inv-btn inv-btn--secondary" value="1" onClick={() => set(1)}>1</button>
            <button type="button" className="inv-btn inv-btn--secondary" value={halfQuantity(count, max)} onClick={() => set(halfQuantity(count, max))}>Metade</button>
            <button type="button" className="inv-btn inv-btn--secondary" value={max} onClick={() => set(max)}>{QUANTITY_MODES[mode].all}</button>
          </div>
          <p ref={errorRef} className="inv-qty__error" id={errorId} role="alert"><UiIcon name="error" /><span ref={errorTextRef} /></p>
          <p ref={summaryRef} className="inv-qty__summary" id={summaryId} />
        </div>
      )}
      {error ? <DialogError message={error} /> : null}
      <div className="inv-dialog__actions">
        <button type="button" className="inv-btn inv-btn--secondary" disabled={busy} onClick={onCancel}>Cancelar</button>
        <button ref={confirmRef} type="submit" className={`inv-btn inv-btn--primary${busy ? " is-loading" : ""}`} aria-busy={busy ? "true" : undefined}>
          <span className="inv-btn__stack">
            <span ref={idleRef} className="inv-btn__idle" />
            <span className="inv-btn__busy"><UiIcon name="spinner" className="inv-spinner" />A enviar…</span>
          </span>
        </button>
      </div>
    </form>
  );
}

// Split and drop. Both are sent by the owner, so the dialog closes as soon as the quantity is confirmed.
export function QuantityDialog({ mode, count, def, sourceKey, offline = false, onConfirm, onClose }) {
  const titleId = useId();
  const [confirmed, setConfirmed] = useState(false);
  const usable = count >= minimumCount(mode);
  const shown = useRef(count); // what the player was looking at, kept while the dialog leaves
  if (!confirmed && usable) shown.current = count;
  return (
    <DialogShell titleId={titleId} sourceKey={sourceKey} dismiss={confirmed || !usable} onClose={onClose}>
      {close => (
        <div className="inv-step">
          <QuantityForm
            mode={mode}
            titleId={titleId}
            count={shown.current}
            def={def}
            offline={offline}
            onCancel={close}
            onConfirm={n => { setConfirmed(true); onConfirm(n); }}
          />
        </div>
      )}
    </DialogShell>
  );
}
