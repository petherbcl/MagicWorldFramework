import { useCallback, useEffect, useRef, useState } from "react";
import { on, send } from "../bridge.js";
import { isValidKeyLabel } from "../lib/keys.mjs";
import { KeyCap } from "./KeyHint.jsx";
import { Tooltip } from "./Tooltip.jsx";

// Hand-off answer limit (--menu-handoff-timeout-ms) and page exit (--menu-exit). Kept as constants: the page has no
// reason to read them back from the CSS.
export const HANDOFF_TIMEOUT_MS = 3000;
export const CLOSE_MS = 150;

const ICONS = {
  map: <><path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z" /><path d="M9 4v14M15 6v14" /></>,
  settings: <><path d="M4 7h8M18 7h2M4 17h2M12 17h8" /><circle cx="15" cy="7" r="2.5" /><circle cx="9" cy="17" r="2.5" /></>,
  spinner: <path d="M12 3a9 9 0 1 0 9 9" />,
};

function Icon({ name, className = "" }) {
  return (
    <svg
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" focusable="false" className={`size-[1.375rem] flex-none ${className}`}
    >
      {ICONS[name]}
    </svg>
  );
}

const LABELS = Object.freeze({ map: "Mapa", settings: "Settings" });

// Support text of handoff 5.4. The "Depois, prime X" sentence is left out when there is no valid key label.
function Support({ id, supportKey }) {
  const hasKey = isValidKeyLabel(supportKey);
  if (id === "map") {
    return <>Fecha este menu e deixa o mapa do jogo disponível.{hasKey ? <> Depois, prime <KeyCap keyLabel={supportKey} />.</> : null}</>;
  }
  return <>Fecha este menu e deixa o menu do jogo disponível.{hasKey ? <> Depois, prime <KeyCap keyLabel={supportKey} /> e escolhe Settings.</> : null}</>;
}

const BASE =
  "menu-action group relative inline-flex min-h-(--menu-action-h) min-w-(--menu-action-min-w) items-center justify-center gap-3 " +
  "border-0 font-display text-[0.9375rem] leading-none font-semibold " +
  "tracking-(--letter-spacing-label) text-gold uppercase select-none whitespace-nowrap " +
  "focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-focus";
const LIVE =
  "cursor-pointer hover:-translate-y-0.5 hover:text-gold-bright active:scale-[0.98]";

/**
 * Action button (Mapa, Settings): secondary, 56 px, drawn with the game's main-menu button frame (`.menu-action` in
 * styles/menu-panel.css); the icon sits in the frame's round medallion on the right, the spinner replaces it while loading. Disabled uses `aria-disabled` (never `disabled`, so focus is not
 * lost), no hover and no lift; the reason lives in the NoticeZone. Loading keeps the dimensions (two stacked labels in
 * one grid cell). A click on a disabled or busy button does nothing and `onPress` is never called.
 * Props: id ("map" | "settings"), enabled, loading (this button's hand-off is running), blocked (the other button's
 * is), keyLabel (cap shown on the button), supportKey (key named in the support text), onPress(id).
 */
export function ActionButton({ id, enabled = true, loading = false, blocked = false, keyLabel = null, supportKey = null, onPress }) {
  const inactive = !enabled || blocked;
  const idle = !inactive && !loading;
  const tipId = `ms-menu-tip-${id}`;
  const handleClick = event => {
    if (!idle) {
      event.preventDefault();
      return;
    }
    onPress?.(id);
  };
  const state = loading ? "cursor-progress" : inactive ? "cursor-not-allowed opacity-50" : LIVE;
  return (
    <button
      type="button"
      className={`${BASE} ${state}`}
      aria-disabled={inactive ? "true" : undefined}
      aria-busy={loading ? "true" : undefined}
      aria-describedby={idle ? tipId : undefined}
      data-live={idle ? "" : undefined}
      onClick={handleClick}
    >
      <span className="menu-action__medallion" aria-hidden="true">
        {loading ? <Icon name="spinner" className="animate-[spin_0.9s_linear_infinite]" /> : <Icon name={id} />}
      </span>
      <span className="grid">
        <span className={`col-start-1 row-start-1 inline-flex items-center justify-center gap-2 ${loading ? "invisible" : ""}`}>
          {LABELS[id]}
          <KeyCap keyLabel={keyLabel} />
        </span>
        <span className={`col-start-1 row-start-1 inline-flex items-center justify-center gap-2 ${loading ? "" : "invisible"}`} aria-hidden={loading ? undefined : "true"}>
          A preparar…
        </span>
      </span>
      {idle ? <Tooltip id={tipId}><Support id={id} supportKey={supportKey} /></Tooltip> : null}
    </button>
  );
}

/**
 * Hand-off state of the two buttons. `request(id, enabled)` sends `ms-menu:action` only when that button is enabled and
 * no hand-off is running. `ms-menu:transition` for the running id: `failed` shows the failure; `ready` marks `ready`
 * and calls `onReady` (the page then closes within CLOSE_MS). No answer within HANDOFF_TIMEOUT_MS is a failure.
 * Returns { pending: id | null, failed, ready, request }.
 */
export function useHandoff({ onReady } = {}) {
  const [pending, setPending] = useState(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const pendingRef = useRef(null);
  const timer = useRef(null);
  const readyCb = useRef(onReady);
  readyCb.current = onReady;

  const stopTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const fail = useCallback(() => {
    stopTimer();
    pendingRef.current = null;
    setPending(null);
    setFailed(true);
  }, [stopTimer]);

  const request = useCallback((id, enabled = true) => {
    if (enabled !== true || pendingRef.current !== null || (id !== "map" && id !== "settings")) return;
    pendingRef.current = id;
    setPending(id);
    setFailed(false);
    send("ms-menu:action", { id });
    timer.current = setTimeout(fail, HANDOFF_TIMEOUT_MS);
  }, [fail]);

  useEffect(() => {
    const off = on("ms-menu:transition", payload => {
      if (!payload || typeof payload !== "object" || payload.id !== pendingRef.current) return;
      if (payload.state === "failed") fail();
      else if (payload.state === "ready") {
        stopTimer();
        setReady(true);
        readyCb.current?.(payload);
      }
    });
    return () => {
      off();
      stopTimer();
    };
  }, [fail, stopTimer]);

  return { pending, failed, ready, request };
}

export default ActionButton;
