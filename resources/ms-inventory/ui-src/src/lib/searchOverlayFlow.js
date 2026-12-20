// Target side of a search (STORY-07.08; handoff 4.11 and 4.12): the consent request card and the "being searched" banner.
// No window, no React: SearchRequest.jsx and SearchedBanner.jsx render it, tools/check.mjs drives it with fake timers.
// Neither side ever shows who is searching: no name, no id, no number (D27), and the banner has no way to end the search (D23).
//
//   const consent = createConsentFlow({ send });
//   consent.prompt(payload) / consent.cancel(payload) / consent.searched(payload)   "search:prompt", "search:cancel", "searched"
//   consent.answer(accept)                                                         sends "search:answer" once
//   getState(): null | { requestId, ms, startedAt, phase: "open" | "answering" | "result", accept, result?, leaving? }
//
//   const banner = createBannerFlow({});
//   banner.searched(payload)                                                       "searched"
//   getState(): null | { active, text, leaving }
//
// "search:answer" has no acknowledgement in contract.js. A refusal is shown at once. An acceptance is only confirmed by
// `searched { active: true }`; without it within the pending timeout the card says the answer did not arrive.
import { PENDING_TIMEOUT_MS, RESULT_HOLD_MS } from "../tokens.js";

const EXIT_MS = 150; // --inv-exit
// "search:cancel" carries no reason, and the server also sends it when its own 15 s run out, which reaches the page at about the
// same instant as the local countdown ends. A withdrawal this close to the end is therefore shown as an expiry.
export const EXPIRY_SLACK_MS = 500;

export const CONSENT_RESULTS = Object.freeze({
  accepted: Object.freeze({ tone: "ok", icon: "success", text: "Aceitaste. Estão a revistar o teu inventário." }),
  refused: Object.freeze({ tone: "no", icon: "error", text: "Recusaste o pedido." }),
  expired: Object.freeze({ tone: "muted", icon: "hourglass", text: "O pedido expirou. Ninguém te revistou." }),
  cancelled: Object.freeze({ tone: "muted", icon: "info", text: "O pedido foi cancelado." }),
  error: Object.freeze({ tone: "no", icon: "cloudOff", text: "Sem ligação: a tua resposta não chegou. O pedido expira sozinho." }),
});
export const URGENT_TEXT = "Faltam 5 segundos para responder.";

export const BANNER_TEXT = "Alguém está a revistar o teu inventário.";
const BANNER_END_TEXTS = Object.freeze({
  ENDED: "A revista terminou.",
  TOO_FAR: "A revista terminou: ficaram longe um do outro.",
  DEAD: "A revista terminou.",
  LEFT: "A revista terminou: quem te revistava saiu do servidor.",
  STOPPED: "A revista terminou.",
});
export const SEARCH_END_REASONS = Object.freeze(Object.keys(BANNER_END_TEXTS));
export const bannerEndText = reason => (Object.prototype.hasOwnProperty.call(BANNER_END_TEXTS, reason) ? BANNER_END_TEXTS[reason] : BANNER_END_TEXTS.ENDED);

const validRequestId = value => (typeof value === "string" && value.length > 0) || Number.isSafeInteger(value);

// A value with subscribers and at most one running timer.
function createStore(setTimer, clearTimer) {
  let current = null;
  let timer = null;
  const listeners = new Set();
  const set = next => { current = next; for (const listener of listeners) listener(); };
  const stop = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const wait = (fn, ms) => { stop(); timer = setTimer(() => { timer = null; fn(); }, ms); };
  const clear = () => { stop(); if (current !== null) set(null); };
  return {
    set, wait, stop, clear,
    getState: () => current,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

// The finished card or banner: held, then faded out, then removed.
const leaveAfterHold = store => store.wait(() => {
  store.set({ ...store.getState(), leaving: true });
  store.wait(store.clear, EXIT_MS);
}, RESULT_HOLD_MS);

export function createConsentFlow({
  send,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  const store = createStore(setTimer, clearTimer);

  function finish(result) {
    store.set({ ...store.getState(), phase: "result", result, leaving: false });
    leaveAfterHold(store);
  }

  function prompt(payload) {
    const requestId = payload?.requestId;
    const ms = payload?.ms;
    if (!validRequestId(requestId) || !Number.isFinite(ms) || ms <= 0) return;
    store.set({ requestId, ms, startedAt: now(), phase: "open", accept: false });
    store.wait(() => finish("expired"), ms); // expiry equals refusal: nothing is sent
  }

  function answer(accept) {
    const current = store.getState();
    if (current?.phase !== "open") return;
    store.set({ ...current, phase: "answering", accept });
    store.wait(() => finish("error"), PENDING_TIMEOUT_MS);
    try {
      send("search:answer", { requestId: current.requestId, accept });
    } catch {
      finish("error"); // the transport itself failed, the card says so
      return;
    }
    if (!accept) finish("refused");
  }

  function cancel(payload) {
    const current = store.getState();
    if (!current || current.phase === "result" || payload?.requestId !== current.requestId) return;
    const left = current.ms - (now() - current.startedAt);
    finish(current.phase === "open" && left <= EXPIRY_SLACK_MS ? "expired" : "cancelled");
  }

  function searched(payload) {
    const current = store.getState();
    if (payload?.active !== true || !current?.accept) return;
    if (current.phase === "answering" || current.result === "error") finish("accepted");
  }

  return { getState: store.getState, subscribe: store.subscribe, clear: store.clear, prompt, answer, cancel, searched };
}

export function createBannerFlow({ setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer) } = {}) {
  const store = createStore(setTimer, clearTimer);

  function searched(payload) {
    if (typeof payload?.active !== "boolean") return;
    if (payload.active) {
      store.stop();
      store.set({ active: true, text: BANNER_TEXT, leaving: false });
      return;
    }
    if (!store.getState()?.active) return;
    store.set({ active: false, text: bannerEndText(payload.reason), leaving: false });
    leaveAfterHold(store);
  }

  return { getState: store.getState, subscribe: store.subscribe, clear: store.clear, searched };
}
