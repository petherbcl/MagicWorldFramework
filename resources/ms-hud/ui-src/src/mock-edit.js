// dev:ui scenarios for the edit mode (TASK-15). NEVER part of the game build: only mock.js may import it, and mock.js is
// itself loaded by bridge.js only when import.meta.env.DEV.
//
// HOW TO CONNECT (two lines in src/mock.js, which another task owns):
//   1. At the top level:            import { handle as handleEdit } from "./mock-edit.js";
//   2. First line of `handle(...)`:  if (handleEdit(name, payload)) return;
// Step 1 alone already installs `window.__hudEditMock` and the hash and F6 shortcuts below (importing the module is
// enough); step 2 adds the save-reply scenarios (`saveReply`). Without step 2 the mock.js answers saves as usual
// (`__hudMock.saveMode("ok" | "invalid" | "rate" | "internal" | "offline" | "silent")`).
//
// What it gives you (console, with the page open in a normal browser):
//   __hudEditMock.open()                  editor { open: true } (same as pressing F6 in the page)
//   __hudEditMock.close("DEAD")           forced close: USER | DEAD | DOWNED | WATCHDOG | TEARDOWN (draft dropped, no question)
//   __hudEditMock.dead() / .downed() / .watchdog() / .teardown()
//   __hudEditMock.fail("UNAVAILABLE")     the next saves fail with that code (UNAVAILABLE | INVALID_LAYOUT | RATE_LIMITED |
//                                         INTERNAL); fail() or fail("") goes back to ok. Uses __hudMock.saveMode.
//   __hudEditMock.saveReply(mode)         needs step 2. "default" (mock.js answers) | "unknown" (code "WHATEVER": shows the
//                                         INTERNAL text) | "stale" (a reply with another requestId first, which must be
//                                         ignored, then the right one) | "slow" (ok after 4 s) | "silent" (no reply: the
//                                         page-side guard ends the wait after 30 s)
//   __hudEditMock.lateLayout()            a late `layout` event (outage recovery): applied after the editor closes
//   __hudEditMock.lastSave                the last { requestId, layout } the page sent
// Hash shortcuts (reload with the hash): #edit opens the editor; #edit-error=INVALID_LAYOUT opens it, moves the clock and saves
// so the failure text of that code shows (also UNAVAILABLE, RATE_LIMITED, INTERNAL), like #error of hud-edit.html.
// F6 opens the editor while it is closed (in the game the script's Key.bind does that; while open the page handles F6).

const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

const SAVE_MODE = { UNAVAILABLE: "offline", INVALID_LAYOUT: "invalid", RATE_LIMITED: "rate", INTERNAL: "internal" };
const state = { open: false, reply: "default", lastSave: null };

window.addEventListener("editor", event => { state.open = Boolean(event.detail && event.detail.open); });

const forceClose = reason => emit("editor", { open: false, reason });

export const scenarios = {
  open: () => emit("editor", { open: true }),
  close: (reason = "USER") => forceClose(reason),
  dead: () => forceClose("DEAD"),
  downed: () => forceClose("DOWNED"),
  watchdog: () => forceClose("WATCHDOG"),
  teardown: () => forceClose("TEARDOWN"),
  fail: code => {
    const hud = window.__hudMock;
    if (hud && typeof hud.saveMode === "function") hud.saveMode(SAVE_MODE[code] || "ok");
  },
  saveReply: mode => { state.reply = mode || "default"; },
  lateLayout: () => {
    const layout = {
      version: 1,
      widgets: {
        identity: { anchor: "bl", dx: 0, dy: 5.25, scale: "md", visible: true },
        health: { anchor: "bl", dx: 0, dy: 0, scale: "md", visible: true },
        clock: { anchor: "br", dx: 2, dy: 2, scale: "lg", visible: true },
        money: { anchor: "tr", dx: 0, dy: 4.25, scale: "md", visible: true },
        toasts: { anchor: "tc", dx: 14, dy: 0, scale: "md", visible: true },
      },
      toastDuration: 2,
    };
    emit("layout", { layout, source: "saved" });
  },
  get lastSave() { return state.lastSave; },
};
window.__hudEditMock = scenarios;

/**
 * Optional hook for mock.js `handle`. Returns true when it answered (mock.js must then do nothing), false otherwise.
 */
export function handle(name, payload) {
  if (name !== "save" || !payload || !Number.isInteger(payload.requestId)) return false;
  state.lastSave = payload;
  const { requestId, layout } = payload;
  const reply = (detail, delay = 500) => setTimeout(() => emit("saved", detail), delay);
  switch (state.reply) {
    case "unknown": reply({ requestId, ok: false, code: "WHATEVER" }); return true;
    case "stale":
      reply({ requestId: requestId > 1 ? requestId - 1 : requestId + 1000, ok: true, layout }, 300); // must be ignored
      reply({ requestId, ok: true, layout }, 1500);
      return true;
    case "slow": reply({ requestId, ok: true, layout }, 4000); return true;
    case "silent": return true;
    default: return false;
  }
}

// F6 opens the editor while it is closed.
window.addEventListener("keydown", event => {
  if (event.key === "F6" && !state.open) { event.preventDefault(); scenarios.open(); }
});

// Hash shortcuts. The mock.js `open` answer comes ~150 ms after `ready`, so wait a little longer.
if (location.hash === "#edit" || location.hash.startsWith("#edit-error")) {
  const code = location.hash.startsWith("#edit-error") ? location.hash.split("=")[1] || "UNAVAILABLE" : null;
  setTimeout(() => {
    if (code) scenarios.fail(code);
    scenarios.open();
    if (!code) return;
    setTimeout(() => {
      const clockHandle = document.querySelector('[data-edit-handle="clock"]');
      if (clockHandle) clockHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true }));
      setTimeout(() => { const save = document.querySelector("[data-edit-save]"); if (save) save.click(); }, 150);
    }, 400);
  }, 700);
}
