// The one use with a duration the page can have (STORY-07.07; handoff 4.10, plan 4.3). No window, no React: useItemUse.js renders it,
// tools/check.mjs drives it with fake timers.
//
// The server is the clock: `result { data: { ms } }` starts the bar and `use:ended` ends it; the page never decides that a use finished.
//
//   const flow = createItemUseFlow({ send, newReqId, notify });
//   flow.request({ slot, rev, name, label, image })   "use"; false (nothing sent, «Já estás a usar outro item.») while one is in progress
//   flow.cancel()                                     "use:cancel"; the strip changes only on the server's `use:ended`
//   flow.result(payload) / flow.ended(payload)        the `result` and `use:ended` messages
//   flow.sent(name, payload)                          every page message sent: `close` drops the strip, a `give` of the slot is remembered
//   flow.clear()                                      the `closed` message, or the page going away
//
// getState(): null | { phase: "pending" | "running" | "ended", reqId, slot, name, label, image,
//                      ms, startedAt (running), state, code, progress (ended), giveReqId, gave }
import { messageText, reasonMessage, TIMEOUT_MESSAGE, useEndMessage } from "../reasons.js";
import { PENDING_TIMEOUT_MS, USE_RESULT_MS } from "../tokens.js";

// How far a use of `ms` is, from 0 to 1.
export const progressAt = (startedAt, ms, at) => (ms > 0 ? Math.min(1, Math.max(0, (at - startedAt) / ms)) : 1);

// What an ended use shows. tone: "done" (green) | "failed" (interrupted: ember, announced as an alert) | "cancelled" (grey).
export function endView({ state, code, name, label, gave }) {
  const tone = state === "done" ? "done" : state === "failed" || code === "DEAD" ? "failed" : "cancelled";
  return { tone, text: messageText(useEndMessage(code, { name, label, gave })) };
}

// "p:<slot>" of the use that is asked for or running (the context menu disables «Usar» with it), or null.
export const usingKey = use => (use && use.phase !== "ended" ? `p:${use.slot}` : null);

// The player grid `ui` map with the slot of the use marked: waiting for the server, then in use.
export function markUseSlot(playerUi, use) {
  const key = usingKey(use);
  if (key === null) return playerUi;
  return { ...playerUi, [key]: { ...playerUi[key], ...(use.phase === "pending" ? { pending: true } : { using: true }) } };
}

export function createItemUseFlow({
  send, newReqId, notify,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  let current = null;
  let timer = null; // the request timeout while pending, the result hold once ended
  let noticeSeq = 0;
  const listeners = new Set();

  const set = next => { current = next; for (const listener of listeners) listener(); };
  const stopTimer = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const clear = () => { stopTimer(); if (current !== null) set(null); };
  const refuse = message => { noticeSeq += 1; notify({ ...message, kind: "error", id: now() + noticeSeq / 1000 }); };

  function request({ slot, rev, name, label, image }) {
    if (current && current.phase !== "ended") { refuse(reasonMessage("BUSY")); return false; }
    stopTimer();
    const reqId = newReqId();
    set({ phase: "pending", reqId, slot, name, label, image });
    timer = setTimer(() => { timer = null; clear(); refuse(TIMEOUT_MESSAGE); }, PENDING_TIMEOUT_MS);
    send("use", { reqId, slot, rev });
    return true;
  }

  function cancel() {
    if (current?.phase === "running") send("use:cancel", { reqId: current.reqId });
  }

  function result(payload) {
    if (!current) return;
    if (current.giveReqId && payload?.reqId === current.giveReqId) { if (payload.ok) set({ ...current, gave: true }); return; }
    if (current.phase !== "pending" || payload?.reqId !== current.reqId) return;
    stopTimer();
    const ms = payload.data?.ms;
    if (payload.ok && Number.isFinite(ms) && ms >= 0) { set({ ...current, phase: "running", ms, startedAt: now() }); return; }
    clear();
    refuse(reasonMessage(payload.code));
  }

  function ended(payload) {
    if (!current || current.phase === "ended" || payload?.reqId !== current.reqId) return;
    stopTimer();
    const reached = current.phase === "running" ? progressAt(current.startedAt, current.ms, now()) : 0;
    set({ ...current, phase: "ended", state: payload.state, code: payload.code, progress: payload.state === "done" ? 1 : reached });
    timer = setTimer(() => { timer = null; clear(); }, USE_RESULT_MS);
  }

  function sent(name, payload) {
    if (name === "close") { clear(); return; } // closing cancels the use; the page shows nothing about it (handoff 4.10)
    if (name !== "give" || !current || payload?.slot !== current.slot) return;
    // The server ends the use with MOVED before it answers the give; a give sent again (nearest player changed) is followed too.
    if (current.phase !== "ended" || current.giveReqId) set({ ...current, giveReqId: payload.reqId });
  }

  return {
    getState: () => current,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    request, cancel, result, ended, sent, clear,
  };
}
