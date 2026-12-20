// Page side of the contract with client/main.js. The contract itself (message names, payload shapes, slots, reqId) is documented in
// contract.js; the pt-PT texts of the wire codes are in reasons.js. This file is the transport:
//   send(name, payload)  page -> script, as window.callEvent(name, JSON.stringify(payload)); in a normal browser (`dev:ui`) the
//                        mocked server answers instead (src/dev/mockServer.js, loaded only by the dev server).
//   on(name, handler)    script -> page, as a window CustomEvent; the payload is parsed defensively and a malformed one is ignored.
// The page only ever sends the fields listed in contract.js (the script forwards them 1:1) and never any free text.
import { PAGE_TO_SCRIPT, SCRIPT_TO_PAGE, REQ_ID_MAX } from "./contract.js";

export * from "./contract.js";
export { reasonMessage, messageText, useEndMessage, TIMEOUT_MESSAGE, CLOSED_PANEL, GENERIC_CODES, HANDOFF_CODES, USE_END_CODES } from "./reasons.js";

const native = typeof window.callEvent === "function";

// Page-local tap on what is sent, whoever sends it (the use strip follows `give` and `close`). Listeners run before the message
// leaves, so their state is in place when the answer arrives. Returns the unsubscribe function.
const sentListeners = new Set();
export function onSent(listener) {
  sentListeners.add(listener);
  return () => sentListeners.delete(listener);
}

// Sends a page message to the client script. Unknown names are dropped (a typo must not reach the server).
export function send(name, payload = {}) {
  if (!PAGE_TO_SCRIPT.includes(name)) return false;
  for (const listener of sentListeners) listener(name, payload);
  if (native) window.callEvent(name, JSON.stringify(payload));
  else if (import.meta.env.DEV) mockSend(name, payload);
  return true;
}

// Subscribes to one script -> page message. The handler gets the parsed payload (an object, or a JSON string parsed defensively);
// a payload that is not valid JSON is ignored. Returns the unsubscribe function.
export function on(name, handler) {
  if (!SCRIPT_TO_PAGE.includes(name)) return () => {};
  const listener = event => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { return; }
    }
    if (detail === undefined || detail === null) return;
    handler(detail);
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

// A request id for the pending state: short, unique per page load, within the 24 characters the server accepts.
let sequence = 0;
export function newReqId() {
  sequence += 1;
  return `r${Date.now().toString(36)}${sequence.toString(36)}`.slice(0, REQ_ID_MAX);
}

// `dev:ui`: the mocked server lives in src/dev/ and is loaded only by the dev server (dead code in the game build; tools/check.mjs
// fails the build check if it leaks into client/ui/).
let mockHandler = null;
function mockSend(name, payload) {
  if (mockHandler) mockHandler(name, payload);
  else import("./dev/mockServer.js").then(module => { mockHandler = module.handle; mockHandler(name, payload); });
}
