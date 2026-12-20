// The requests of the Give dialog (STORY-07.06; handoff 4.9, plan 4.3, D24, D27). No window, no React.
//
// The page never learns who the other player is: it only keeps the opaque token of the last answer, here, outside the state the dialog
// draws. One request at a time; no answer within PENDING_TIMEOUT_MS counts as a failure and a late answer is ignored.
//
//   const flow = createGiveFlow({ send, newReqId, listen, notify, onChange, onDone, label, distanceCm });
//   flow.search()                       "give:peek": on open, «Procurar de novo», «Tentar de novo»
//   flow.give({ slot, count, rev })     "give" with the token held; false when there is nothing to confirm
//   flow.close()                        the dialog went away; a give already sent is still reported through `notify`
//
// listen(handler) -> unsubscribe (the `result` message); notify(notice) feeds the footer; onChange(state) redraws; onDone() closes.
// state: { step: "searching" | "target" | "none" | "ambiguous" | "error", busy: null | "search" | "give", distanceM, changes, error }
// `changes` counts the TARGET_CHANGED answers of the current target; `error` is a message of reasons.js for the quantity step.
import { reasonMessage, TIMEOUT_MESSAGE } from "../reasons.js";
import { PENDING_TIMEOUT_MS } from "../tokens.js";
import { giveSuccessText } from "./quantityModel.js";

export const INITIAL_GIVE_STATE = Object.freeze({ step: "searching", busy: null, distanceM: null, changes: 0, error: null });

const STEP_OF_CODE = Object.freeze({ NO_TARGET: "none", AMBIGUOUS_TARGET: "ambiguous" });
const stepOf = code => (Object.hasOwn(STEP_OF_CODE, code) ? STEP_OF_CODE[code] : null);
const tokenOf = data => (typeof data?.token === "string" && data.token !== "" ? data.token : null);

export function createGiveFlow({
  send, newReqId, listen, notify, onChange, onDone, label, distanceCm,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  let state = INITIAL_GIVE_STATE;
  let token = null;
  let waiting = null; // { reqId, kind: "search" | "give", count, timer }
  let stopListening = null;
  let closed = false;

  const set = patch => { state = { ...state, ...patch }; if (!closed) onChange(state); };
  const stop = () => { stopListening?.(); stopListening = null; };

  function request(kind, name, fields, count) {
    const reqId = newReqId();
    stopListening ??= listen(result);
    waiting = { reqId, kind, count, timer: setTimer(() => result({ reqId, ok: false, timeout: true }), PENDING_TIMEOUT_MS) };
    set({ busy: kind, error: null });
    send(name, { reqId, ...fields });
  }

  function search() {
    if (waiting || closed) return;
    request("search", "give:peek", {});
  }

  function searched(payload) {
    token = payload.ok ? tokenOf(payload.data) : null;
    if (token) set({ step: "target", busy: null, distanceM: payload.data.distanceM ?? null, changes: 0 });
    else set({ step: stepOf(payload.code) ?? "error", busy: null, distanceM: null });
  }

  function refused(payload) {
    const message = payload.timeout ? TIMEOUT_MESSAGE : reasonMessage(payload.code, { distanceCm });
    if (closed) { notify({ ...message, kind: "error" }); return; }
    const next = payload.code === "TARGET_CHANGED" ? tokenOf(payload.data) : null;
    if (next) {
      token = next;
      set({ busy: null, distanceM: payload.data.distanceM ?? null, changes: state.changes + 1 });
    } else if (payload.code === "TARGET_CHANGED") {
      set({ step: "searching", busy: null });
      search(); // no token to confirm with: ask again
    } else if (stepOf(payload.code)) {
      token = null;
      set({ step: stepOf(payload.code), busy: null });
    } else {
      set({ busy: null, error: message });
    }
  }

  function result(payload) {
    if (!waiting || payload?.reqId !== waiting.reqId) return;
    const { kind, count, timer } = waiting;
    clearTimer(timer);
    waiting = null;
    if (kind === "search") searched(payload);
    else if (!payload.ok) refused(payload);
    else {
      token = null;
      notify({ kind: "ok", text: giveSuccessText(count, label) });
      if (!closed) onDone();
    }
    if (closed && !waiting) stop();
  }

  function give({ slot, count, rev }) {
    if (waiting || closed || state.step !== "target" || !token) return false;
    request("give", "give", { slot, count, token, rev }, count);
    return true;
  }

  function close() {
    closed = true;
    if (waiting?.kind === "give") return; // keeps listening: the outcome still goes to the footer
    if (waiting) clearTimer(waiting.timer);
    waiting = null;
    stop();
  }

  return { search, give, close };
}
