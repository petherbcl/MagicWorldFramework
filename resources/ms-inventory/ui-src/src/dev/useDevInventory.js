// dev:ui only. Holds what the page has received from the (mocked) client script and the requests it is waiting for. This is the
// harness state of the scaffold; STORY-07.02 onwards build the real page state next to the real components.
import { useCallback, useEffect, useReducer, useRef } from "react";
import { newReqId, on, send, reasonMessage, messageText, TIMEOUT_MESSAGE } from "../bridge.js";
import { fmtMetres } from "../format.js";
import { applyUpdate } from "../lib/pageStore.js";
import { PENDING_TIMEOUT_MS } from "../tokens.js";

// The use with a duration is not held here: lib/useItemUse.js (STORY-07.07) owns it. Nor is the hood: components/HoodToggle.jsx does.
const initial = { catalog: null, snapshot: null, notice: null, closed: null };

function reducer(state, action) {
  switch (action.type) {
    case "catalog": return { ...state, catalog: action.payload };
    case "opened": return { ...state, snapshot: action.payload, closed: null };
    case "update": return { ...state, snapshot: applyUpdate(state.snapshot, action.payload) };
    case "closed": return { ...state, closed: "closed" };
    case "notice": return { ...state, notice: action.notice };
    default: return state;
  }
}

export function useDevInventory() {
  const [state, dispatch] = useReducer(reducer, initial);
  const pending = useRef(new Map()); // reqId -> { label, kind, timer }
  const catalogRef = useRef(null);
  catalogRef.current = state.catalog;

  const notify = useCallback((kind, text) => dispatch({ type: "notice", notice: { kind, text, id: Date.now() + Math.random() } }), []);

  useEffect(() => {
    const off = [
      on("catalog", payload => dispatch({ type: "catalog", payload })),
      on("opened", payload => dispatch({ type: "opened", payload })),
      on("update", payload => dispatch({ type: "update", payload })),
      on("closed", () => dispatch({ type: "closed" })),
      on("result", payload => {
        const entry = pending.current.get(payload.reqId);
        if (!entry) return; // a late answer after the local timeout: ignored
        clearTimeout(entry.timer);
        pending.current.delete(payload.reqId);
        if (payload.ok) {
          const distance = entry.kind === "give:peek" ? fmtMetres((payload.data?.distanceM ?? 0) * 100) : null;
          notify("ok", `${entry.label}: aceite${distance ? ` (jogador mais próximo a cerca de ${distance})` : ""}.`);
        } else {
          const distanceCm = catalogRef.current?.distances?.give;
          notify("error", `${entry.label}: ${messageText(reasonMessage(payload.code, { distanceCm }))}`);
        }
      }),
    ];
    return () => { off.forEach(fn => fn()); for (const { timer } of pending.current.values()) clearTimeout(timer); pending.current.clear(); };
  }, [notify]);

  // A request the page waits on: 5 s without an answer reverts it with the local timeout text (handoff 11, "timeout local").
  const request = useCallback((name, label, fields = {}) => {
    const reqId = newReqId();
    const timer = setTimeout(() => {
      pending.current.delete(reqId);
      notify("error", `${label}: ${messageText(TIMEOUT_MESSAGE)}`);
    }, PENDING_TIMEOUT_MS);
    pending.current.set(reqId, { label, kind: name, timer });
    send(name, { reqId, ...fields });
    return reqId;
  }, [notify]);

  return { state, request };
}
