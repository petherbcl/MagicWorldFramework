// State of the real page (STORY-07.09): what the client script said about the open inventory, and the few things no component owns
// (offline, the secondary closed by the server, the footer notice, the extra actions). No window, no React: components/PageStage.jsx
// renders it, tools/check.mjs drives it with fake timers.
//
//   const store = createPageStore({ send, newReqId });
//   store.catalog / opened / update / close / offline / received / result   the script -> page messages (`close` is `closed`)
//   store.sent(name, payload)       every page message sent: `close` drops the inventory at once, a `move` on the secondary is remembered
//   store.setNotice(notice | null)  the footer; ignored with the inventory closed (the HUD is back then and the server toasts)
//   store.request(name, fields)     a request with a reqId whose only outcome is the footer (the extra context-menu actions)
//   store.retry()                   «Tentar de novo» of the offline banner: asks for a fresh snapshot
//
// getState(): { catalog, snapshot, open, closing, session, offline, retrying, secondaryClosed, notice }
// `snapshot` stays for the exit fade (`closing`), then it is null. `session` changes on every opening, so the owner starts from scratch.
import { fmtNum } from "../format.js";
import { reasonMessage, TIMEOUT_MESSAGE } from "../reasons.js";
import { PENDING_TIMEOUT_MS } from "../tokens.js";

export const EXIT_MS = 150; // --inv-exit
const MAX_TRACKED = 64;

// The snapshot with one `update` of the server on top.
export function applyUpdate(snapshot, update) {
  if (!snapshot || !Array.isArray(update?.slots)) return snapshot;
  if (update.inv === "equipment") {
    const equipment = { ...snapshot.player.equipment };
    for (const { slot, item } of update.slots) { if (item) equipment[slot] = { name: item.name, metadata: item.metadata }; else delete equipment[slot]; }
    return { ...snapshot, player: { ...snapshot.player, equipment, rev: update.rev } };
  }
  const key = update.inv === "secondary" ? "secondary" : "player";
  const base = snapshot[key];
  if (!base) return snapshot;
  const bySlot = new Map(base.items.map(row => [row.slot, row]));
  for (const { slot, item } of update.slots) { if (item) bySlot.set(slot, { slot, ...item }); else bySlot.delete(slot); }
  return { ...snapshot, [key]: { ...base, items: [...bySlot.values()].sort((a, b) => a.slot - b.slot), rev: update.rev } };
}

// Footer text of units another player gave (the words of the server toast, handoff 4.13). The label is the catalog's, never wire text.
export function receivedText({ name, count }, catalog) {
  const label = catalog?.items?.find(item => item.name === name)?.label ?? "Item desconhecido";
  return `Recebeste ${fmtNum(count)} x ${label} de outro jogador.`;
}

export function createPageStore({
  send, newReqId,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  let state = {
    catalog: null, snapshot: null, open: false, closing: false, session: 0,
    offline: false, retrying: false, secondaryClosed: false, notice: null,
  };
  const listeners = new Set();
  const moves = new Set(); // reqIds of the moves that touch the secondary
  const requests = new Map(); // reqId -> timer
  let exitTimer = null;
  let retryTimer = null;
  let noticeSeq = 0;

  const set = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const noticeId = () => { noticeSeq += 1; return now() + noticeSeq / 1000; };
  const say = (kind, message) => { if (state.open) set({ notice: { ...message, kind, id: noticeId() } }); };
  const stopExit = () => { if (exitTimer !== null) { clearTimer(exitTimer); exitTimer = null; } };
  const stopRetry = () => { if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; } };
  function forget() {
    for (const timer of requests.values()) clearTimer(timer);
    requests.clear();
    moves.clear();
    stopRetry();
  }

  function catalog(payload) {
    if (Array.isArray(payload?.items)) set({ catalog: payload });
  }

  function opened(payload) {
    if (!payload?.player) return;
    stopRetry();
    const patch = { snapshot: payload, retrying: false, secondaryClosed: false };
    if (!state.open) {
      stopExit();
      Object.assign(patch, { open: true, closing: false, session: state.session + 1, offline: false, notice: null });
    }
    set(patch);
  }

  function update(payload) {
    if (state.open) set({ snapshot: applyUpdate(state.snapshot, payload) });
  }

  // The server's `closed`, or the page's own `close` (the view loses the focus at once, so nothing may stay waiting for an answer).
  function close() {
    if (!state.open) return;
    forget();
    set({ open: false, closing: true, offline: false, retrying: false, secondaryClosed: false, notice: null });
    exitTimer = setTimer(() => { exitTimer = null; set({ snapshot: null, closing: false }); }, EXIT_MS);
  }

  function offline(payload) {
    if (!state.open || typeof payload?.value !== "boolean") return;
    stopRetry();
    set({ offline: payload.value, retrying: false });
  }

  function retry() {
    if (!state.open || !state.offline || state.retrying) return;
    retryTimer = setTimer(() => { retryTimer = null; set({ retrying: false }); }, PENDING_TIMEOUT_MS);
    set({ retrying: true });
    send("open", {});
  }

  function received(payload) {
    if (typeof payload?.name !== "string" || !Number.isSafeInteger(payload.count) || payload.count < 1) return;
    say("ok", { text: receivedText(payload, state.catalog) });
  }

  function request(name, fields) {
    if (!state.open) return null;
    const reqId = newReqId();
    requests.set(reqId, setTimer(() => { requests.delete(reqId); say("error", TIMEOUT_MESSAGE); }, PENDING_TIMEOUT_MS));
    send(name, { reqId, ...fields });
    return reqId;
  }

  function result(payload) {
    const reqId = payload?.reqId;
    // The server has no message for "the secondary was closed": a refused move that touched it says so.
    if (moves.delete(reqId) && !payload.ok && payload.code === "CLOSED") set({ secondaryClosed: true });
    if (!requests.has(reqId)) return;
    clearTimer(requests.get(reqId));
    requests.delete(reqId);
    if (!payload.ok) say("error", reasonMessage(payload.code));
  }

  function sent(name, payload) {
    if (name === "close") { close(); return; }
    if (name !== "move" || (payload?.from?.inv !== "secondary" && payload?.to?.inv !== "secondary")) return;
    moves.add(payload.reqId);
    if (moves.size > MAX_TRACKED) moves.delete(moves.values().next().value);
  }

  function setNotice(notice) {
    if (state.open) set({ notice: notice ?? null });
  }

  return {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    catalog, opened, update, close, offline, retry, received, request, result, sent, setNotice,
    // The page is going away: no timer survives it.
    dispose() { forget(); stopExit(); },
  };
}
