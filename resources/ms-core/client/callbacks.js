"use strict";
// Client side of ms-core's callbacks (ms-core 0.11.0), the client's `Callback` export: Exports.get("ms-core", "Callback").
//   Callback.await("res:name", ...args)        asks the server's handler; resolves with its result.
//   Callback.register("res:name", (...args) => value | Promise)   answers the server's Callback.await(name, playerId, ...).
// Pure core (createClientCallbacks, injected emit and timers) plus the registration at the bottom. The server decides: a
// rejection carries its reason as Error.code (RATE_LIMITED, INVALID, NOT_FOUND, NOT_ALLOWED, HANDLER_ERROR, INVALID_RESPONSE)
// or a local one (TIMEOUT, TOO_MANY_PENDING, STOPPED). Constants must match server/callbacks.js (checked by the tests).

const CALLBACK_EVENTS = Object.freeze({ request: "ms-core:cb:request", response: "ms-core:cb:response", call: "ms-core:cb:call", reply: "ms-core:cb:reply" });
const CALLBACK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}:[A-Za-z0-9_.:-]{1,64}$/;
const CALLBACK_LIMITS = Object.freeze({ timeoutMs: 10000, maxPending: 64, maxPayload: 16384 });
const CALLBACK_MAX_ID = 2147483647;

function callbackError(code) {
  const error = new Error("ms-core Callback: " + code);
  error.code = code;
  return error;
}

function encodeCallback(value, max) {
  let text;
  try { text = JSON.stringify(value === undefined ? null : value); } catch { return null; }
  return typeof text === "string" && text.length <= max ? text : null;
}

function readPayload(payload) {
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { return null; } }
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
}

function createClientCallbacks({ emitServer, setTimer, clearTimer, limits = CALLBACK_LIMITS, logger = console }) {
  const handlers = new Map();
  const pending = new Map();
  let nextId = 0;

  function register(name, handler) {
    if (typeof name !== "string" || !CALLBACK_NAME.test(name)) throw new TypeError("Callback.register: name must be \"<resource>:<name>\"");
    if (typeof handler !== "function") throw new TypeError("Callback.register: handler must be a function");
    if (handlers.has(name)) throw callbackError("ALREADY_REGISTERED");
    const entry = { handler };
    handlers.set(name, entry);
    return () => { if (handlers.get(name) === entry) handlers.delete(name); };
  }

  /** Asks the server's handler `name`. Arguments must be JSON (16 KB at most); rejects instead of throwing. */
  function ask(name, ...args) {
    if (typeof name !== "string" || !CALLBACK_NAME.test(name)) return Promise.reject(new TypeError("Callback.await: name must be \"<resource>:<name>\""));
    const text = encodeCallback(args, limits.maxPayload);
    if (text === null) return Promise.reject(callbackError("INVALID"));
    if (pending.size >= limits.maxPending) return Promise.reject(callbackError("TOO_MANY_PENDING"));
    do { nextId = nextId >= CALLBACK_MAX_ID ? 1 : nextId + 1; } while (pending.has(nextId));
    const id = nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { if (pending.delete(id)) reject(callbackError("TIMEOUT")); }, limits.timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { emitServer(CALLBACK_EVENTS.request, { id, name, args: JSON.parse(text) }); }
      catch (error) { pending.delete(id); clearTimer(timer); reject(error); }
    });
  }

  /** ms-core:cb:response: settles the matching await; unknown or late ids are ignored. */
  function handleResponse(raw) {
    const payload = readPayload(raw);
    if (!payload || !Number.isInteger(payload.id)) return;
    const entry = pending.get(payload.id);
    if (!entry) return;
    pending.delete(payload.id);
    clearTimer(entry.timer);
    if (payload.ok === true) entry.resolve(payload.result === undefined ? null : payload.result);
    else entry.reject(callbackError(typeof payload.reason === "string" && /^[A-Z_]{1,32}$/.test(payload.reason) ? payload.reason : "FAILED"));
  }

  /** ms-core:cb:call: runs the local handler and replies. Returns a promise that settles once the reply was sent. */
  function handleCall(raw) {
    const payload = readPayload(raw);
    if (!payload || !Number.isInteger(payload.id) || payload.id < 1 || typeof payload.name !== "string" || !Array.isArray(payload.args)) return Promise.resolve();
    const { id, name } = payload;
    const reply = message => { try { emitServer(CALLBACK_EVENTS.reply, { id, ...message }); } catch { logger.log("[ms-core] callback reply failed: " + name); } };
    const entry = handlers.get(name);
    if (!entry) { reply({ ok: false, reason: "NOT_FOUND" }); return Promise.resolve(); }
    return Promise.resolve()
      .then(() => entry.handler(...payload.args))
      .then(result => {
        const text = encodeCallback(result, limits.maxPayload);
        if (text === null) reply({ ok: false, reason: "INVALID_RESPONSE" });
        else reply({ ok: true, result: JSON.parse(text) });
      }, error => {
        logger.log("[ms-core] callback " + name + " failed: " + (error && (error.code || error.message) || error));
        reply({ ok: false, reason: "HANDLER_ERROR" });
      });
  }

  function resourceStopped(resourceName) {
    const prefix = resourceName + ":";
    for (const name of [...handlers.keys()]) if (name.startsWith(prefix)) handlers.delete(name);
  }

  function stop() {
    for (const [id, entry] of pending) { pending.delete(id); clearTimer(entry.timer); entry.reject(callbackError("STOPPED")); }
    handlers.clear();
  }

  const api = Object.freeze({
    register,
    unregister: name => handlers.delete(name),
    isRegistered: name => handlers.has(name),
    await: ask,
  });
  return Object.freeze({ api, handleResponse, handleCall, resourceStopped, stop, pendingCount: () => pending.size });
}

if (typeof module === "object" && module && module.exports) {
  module.exports = { createClientCallbacks, CALLBACK_EVENTS, CALLBACK_NAME, CALLBACK_LIMITS };
}

// Registration inside the ArcaneMP client only (tests require this file without the globals). Logged, never thrown.
if (typeof Exports !== "undefined" && typeof Events !== "undefined" && typeof Events.emitServer === "function") {
  try {
    const callbacks = createClientCallbacks({ emitServer: (name, payload) => Events.emitServer(name, payload), setTimer: setTimeout, clearTimer: clearTimeout });
    Events.on(CALLBACK_EVENTS.response, payload => callbacks.handleResponse(payload));
    Events.on(CALLBACK_EVENTS.call, payload => { callbacks.handleCall(payload); });
    Events.on("resourceStop", name => { if (name === "ms-core") callbacks.stop(); else callbacks.resourceStopped(name); });
    if (!Exports.register("Callback", callbacks.api)) console.log("[ms-core] Callback export registration failed");
  } catch (error) {
    console.log("[ms-core] Callback not registered: " + (error && error.message ? error.message : String(error)));
  }
}
