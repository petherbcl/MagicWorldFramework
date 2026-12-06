// Contract between this CEF page and client/main.js (the V8 client script). Plan section 4.4.
// Payloads cross as JSON: page -> script with callEvent(name, JSON.stringify(payload)) (exactly two arguments),
// script -> page as a window CustomEvent(name, { detail }) (Web.emit). IDs are decimal strings. The page never
// talks to the server directly and never receives userId, sessionId, characterId or raw role names.
//
// page -> script
//   "ready"        null                              React mounted. The script answers with "open" and the buffered
//                                                    events (Web.emit before this point is lost).
//   "shown"        null                              First frame painted after the entrance; the script then hides the
//                                                    native groups and sends ms-hud:opened.
//   "save"         { requestId, layout }             The script forwards it as ms-hud:save with the same fields only.
//   "editor:close" null                              Button, Escape or auto-close after "Guardado"; the script releases focus.
//   "failed"       { code }                          Short string (error boundary hit); the script tears down and
//                                                    reports ms-hud:failed.
//
// script -> page
//   "open"         { identity: { name, house, role | null }, clock: { h, m, s, scale }, money: number | null,
//                    hiddenWidgets: string[], layout, layoutSource: "saved" | "default",
//                    labels: { edit: string | null } }
//   "health"       { hp, max, downed, dead }         Rounded integers, only when changed.
//   "identity"     { name, house, role | null }      Same payload as ms-hud:identity.
//   "clock"        { h, m, s, scale }                Same payload as ms-hud:clock.
//   "money"        { amount: number | null }         null hides the widget.
//   "toast"        { id, type, title | null, text, ms }
//   "widgets"      { hidden: ("identity" | "clock" | "money")[] }
//   "layout"       { layout, source }                Late load; applied when the editor is closed.
//   "saved"        { requestId, ok: true, layout } | { requestId, ok: false, code }
//                  code: INVALID_LAYOUT | RATE_LIMITED | UNAVAILABLE | INTERNAL (unknown = INTERNAL)
//   "visibility"   { hidden: boolean, hint?: true }      hint: hidden by the player's /hud (shows "Escreve /hud ...")
//   "editor"       { open: true } | { open: false, reason }   reason: USER | DEAD | DOWNED | WATCHDOG | TEARDOWN
//   "close"        { reason }                        Exit fade 150 ms, then visibility: hidden.

export const PAGE_TO_SCRIPT = Object.freeze(["ready", "shown", "save", "editor:close", "failed"]);
export const SCRIPT_TO_PAGE = Object.freeze([
  "open", "health", "identity", "clock", "money", "toast", "widgets", "layout", "saved", "visibility", "editor", "close",
]);

const native = typeof window.callEvent === "function";

// Sends an event to the client script. In a normal browser (`dev:ui`) the mock server answers instead.
export function send(name, payload = null) {
  if (!PAGE_TO_SCRIPT.includes(name)) return;
  if (native) window.callEvent(name, JSON.stringify(payload));
  else if (import.meta.env.DEV) mockSend(name, payload);
}

// Subscribes to one script -> page event. The handler gets the parsed payload (an object, or a JSON string parsed
// defensively); a malformed payload is ignored. Returns the unsubscribe function.
export function on(name, handler) {
  if (!SCRIPT_TO_PAGE.includes(name)) return () => {};
  const listener = event => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { return; }
    }
    if (detail === undefined) return;
    handler(detail);
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

// `dev:ui`: the mock server lives in mock.js and is loaded only by the dev server (dead code in the game build).
let mockHandler = null;
function mockSend(name, payload) {
  if (mockHandler) mockHandler(name, payload);
  else import("./mock.js").then(module => { mockHandler = module.handle; mockHandler(name, payload); });
}
