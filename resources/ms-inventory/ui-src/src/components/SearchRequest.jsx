import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import "./stage.css";
import "./dialog.css";
import "./strip.css";
import "./overlays.css";
import { UiIcon } from "./UiIcon.jsx";
import { on, send } from "../bridge.js";
import { fmtNum } from "../format.js";
import { CONSENT_RESULTS, URGENT_TEXT, createConsentFlow } from "../lib/searchOverlayFlow.js";
import { PROGRESS_STEP_MS, REQUEST_URGENT_MS } from "../tokens.js";

// The consent request card (handoff 4.11 and 9; mockup inventory-overlays.html; plan TASK-24). It lives in the same view as the
// inventory (P16) and subscribes to its own messages, so the owner only mounts it, before it sends "ready".
//
// An accidental key press can never consent: the initial focus is on the title, not on a button, and Escape refuses. The card is
// modal only while it waits for an answer; with the result on screen it takes neither the mouse nor the keyboard. The bar and the
// seconds are written every 100 ms through refs (CSSOM), so nothing re-renders while the countdown runs.
export function SearchRequest() {
  const [flow] = useState(() => createConsentFlow({ send }));
  const request = useSyncExternalStore(flow.subscribe, flow.getState, flow.getState);

  useEffect(() => {
    const off = [on("search:prompt", flow.prompt), on("search:cancel", flow.cancel), on("searched", flow.searched)];
    return () => { off.forEach(stop => stop()); flow.clear(); };
  }, [flow]);

  return request ? <ConsentCard key={request.requestId} request={request} onAnswer={flow.answer} /> : null;
}

// Escape refuses and Tab stays inside the card. The listener is on the window capture phase, so the key never also closes
// something of the inventory underneath. Keys are read from `event.key` (ruling 4.13-8).
function useModalKeys(active, cardRef, onAnswer) {
  useLayoutEffect(() => {
    if (!active) return undefined;
    const onKey = event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onAnswer(false); // ignored once an answer is on its way
        return;
      }
      if (event.key !== "Tab") return;
      const buttons = [...cardRef.current.querySelectorAll("button")];
      const at = buttons.indexOf(document.activeElement);
      const next = event.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
      event.preventDefault();
      event.stopPropagation();
      buttons[next].focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, cardRef, onAnswer]);
}

// Focus goes to the title while the card is modal and back to where it was afterwards.
function useTitleFocus(active, cardRef, titleRef) {
  useLayoutEffect(() => {
    if (!active) return undefined;
    const previous = document.activeElement;
    const card = cardRef.current;
    titleRef.current.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      const ownsFocus = !focused || focused === document.body || card.contains(focused);
      if (ownsFocus && previous && previous !== document.body && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [active, cardRef, titleRef]);
}

function useCountdown(active, { ms, startedAt }, fillRef, secondsRef) {
  const [urgent, setUrgent] = useState(false);
  useLayoutEffect(() => {
    if (!active) return undefined;
    const paint = () => {
      const left = Math.max(0, ms - (Date.now() - startedAt));
      fillRef.current.style.setProperty("--p", (left / ms).toFixed(3));
      secondsRef.current.textContent = `${fmtNum(Math.ceil(left / 1000))} s`;
      if (left <= REQUEST_URGENT_MS) setUrgent(true);
    };
    paint();
    const timer = setInterval(paint, PROGRESS_STEP_MS);
    return () => clearInterval(timer);
  }, [active, ms, startedAt, fillRef, secondsRef]);
  return urgent;
}

// The 6 states are CSS (default, hover, active, focus, disabled) plus `loading`, the «A responder…» label of the pressed button.
function AnswerButton({ variant, label, busy, loading, onClick }) {
  return (
    <button
      type="button"
      className={`inv-btn inv-btn--${variant}${loading ? " is-loading" : ""}`}
      aria-disabled={busy ? "true" : undefined}
      aria-busy={loading ? "true" : undefined}
      onClick={onClick}
    >
      <span className="inv-btn__stack">
        <span className="inv-btn__idle">{label}</span>
        <span className="inv-btn__busy"><UiIcon name="spinner" className="inv-spinner" />A responder…</span>
      </span>
    </button>
  );
}

function ConsentCard({ request, onAnswer }) {
  const titleId = useId();
  const textId = useId();
  const cardRef = useRef(null);
  const titleRef = useRef(null);
  const fillRef = useRef(null);
  const secondsRef = useRef(null);
  const modal = request.phase !== "result";
  const answering = request.phase === "answering";
  const result = modal ? null : CONSENT_RESULTS[request.result];

  useTitleFocus(modal, cardRef, titleRef);
  useModalKeys(modal, cardRef, onAnswer);
  const urgent = useCountdown(modal, request, fillRef, secondsRef);
  const announcement = result ? result.text : urgent ? URGENT_TEXT : "";

  // The layer keeps a click beside the card from reaching the inventory or moving the focus while the card is modal.
  return (
    <div className="inv-consent-layer" data-modal={modal} onMouseDown={event => { if (event.target === event.currentTarget) event.preventDefault(); }}>
      <div className="inv-overlay inv-overlay--request">
        <div
          className={`inv-card inv-req${request.leaving ? " is-leaving" : ""}`}
          role="alertdialog"
          aria-modal={modal ? "true" : undefined}
          aria-labelledby={titleId}
          aria-describedby={textId}
          data-urgent={modal && urgent ? "true" : undefined}
          ref={cardRef}
        >
          <span className="inv-req__icon"><UiIcon name="search" /></span>
          <h2 className="inv-req__title" id={titleId} tabIndex={-1} ref={titleRef}>Pedido de revista</h2>
          <p className="inv-req__text" id={textId}>Um jogador quer revistar-te.</p>
          {modal ? (
            <>
              <div className="inv-req__timer" aria-hidden="true">
                <div className="inv-bar"><i ref={fillRef} /></div>
                <span className="inv-req__secs" ref={secondsRef} />
              </div>
              <div className="inv-req__actions">
                <AnswerButton variant="secondary" label="Recusar" busy={answering} loading={answering && !request.accept} onClick={() => onAnswer(false)} />
                <AnswerButton variant="primary" label="Aceitar" busy={answering} loading={answering && request.accept} onClick={() => onAnswer(true)} />
              </div>
            </>
          ) : (
            <p className="inv-req__result" data-tone={result.tone} aria-hidden="true"><UiIcon name={result.icon} /><span>{result.text}</span></p>
          )}
          <p className="sr-only" role="status">{announcement}</p>
        </div>
      </div>
    </div>
  );
}
