import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { on, send } from "./bridge.js";
import { normalizeState } from "./lib/normalizeState.mjs";
import MenuPanel from "./components/MenuPanel.jsx";
import { InfoColumn } from "./components/InfoColumn.jsx";
import { ActionButton, CLOSE_MS, useHandoff } from "./components/ActionButton.jsx";
import { KeyHint } from "./components/KeyHint.jsx";
import { NoticeZone } from "./components/NoticeZone.jsx";
import "./styles/menu-panel.css";

// Composition slots of MenuPanel. `info` is the whole information column (InfoColumn renders `.menu-info` itself, so
// MenuPanel does not wrap it). `footer` children sit in `.menu-footer` (grid: key hint | notice zone | actions).
// While a hand-off to the native menu runs, `setBusy(true)` makes ESC ignored. DOM order = Tab order:
// Fechar (header), Tentar de novo (info), Mapa (absent when `hidden`: M is the game's own map key), Settings.
function Footer({ state, setBusy, onReady }) {
  const h = useHandoff({ onReady });
  const busy = h.pending !== null;
  useEffect(() => {
    setBusy(busy);
  }, [busy, setBusy]);
  const actions = state.actions;
  const button = (id, keyLabel, supportKey) => (
    <ActionButton
      id={id}
      enabled={actions[id].enabled}
      loading={h.pending === id}
      blocked={busy && h.pending !== id}
      onPress={pressed => h.request(pressed, actions[pressed].enabled)}
      keyLabel={keyLabel}
      supportKey={supportKey}
    />
  );
  return (
    <>
      <KeyHint keyLabel="ESC">Fechar</KeyHint>
      <NoticeZone busy={busy} failed={h.failed} actions={actions} />
      <div className="flex items-center gap-4">
        {actions.map.hidden ? null : button("map", actions.map.keyLabel, actions.map.keyLabel)}
        {button("settings", null, state.pauseKeyLabel)}
      </div>
    </>
  );
}

export default function App() {
  const [raw, setRaw] = useState(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeRequested, setCloseRequested] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const closeSent = useRef(false);
  const readyTimer = useRef(null);

  const state = useMemo(() => normalizeState(raw), [raw]);

  useEffect(() => {
    const offState = on("ms-menu:state", payload => {
      setRetrying(false);
      setRaw(payload);
    });
    const offClosing = on("ms-menu:closing", () => setClosing(true));
    send("ms-menu:ready");
    return () => {
      offState();
      offClosing();
      if (readyTimer.current !== null) clearTimeout(readyTimer.current);
    };
  }, []);

  // Once only. The hole goes hidden first (child effect of this render), then ms-menu:close is sent.
  const requestClose = useCallback(() => {
    if (closeSent.current) return;
    closeSent.current = true;
    setCloseRequested(true);
  }, []);
  useEffect(() => {
    if (closeRequested) send("ms-menu:close");
  }, [closeRequested]);

  const onRetry = useCallback(() => {
    setRetrying(true);
    send("ms-menu:retry");
  }, []);
  // Hand-off ready: the page closes within CLOSE_MS (handoff 5 and 10).
  const onReady = useCallback(() => {
    if (readyTimer.current !== null) return;
    readyTimer.current = setTimeout(requestClose, CLOSE_MS);
  }, [requestClose]);

  return (
    <MenuPanel
      closing={closing}
      closeRequested={closeRequested}
      busy={busy}
      onClose={requestClose}
      info={<InfoColumn state={state} retrying={retrying} onRetry={onRetry} />}
      footer={<Footer state={state} setBusy={setBusy} onReady={onReady} />}
    />
  );
}
