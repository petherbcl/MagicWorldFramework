"use strict";
// Server side of ms-core's callbacks (ox_lib style lib.callback, ms-core 0.11.0), exported as `Callback`.
//   Client -> server: a resource registers Callback.register("res:name", (playerId, ...args) => value | Promise) on the server;
//     a client asks with Callback.await("res:name", ...args). Event pair ms-core:cb:request / ms-core:cb:response.
//   Server -> client: the server asks Callback.await("res:name", playerId, ...args); the client registered the handler.
//     Event pair ms-core:cb:call / ms-core:cb:reply.
// Pure: session lookups, sending, timers and the clock are injected; main.js only wires the events. Never throws on client input.
// Authority stays here: a client request is only a request. Handlers validate their own arguments; what a client replies is
// untrusted data.
const { createBucket } = require("./bucket");

const EVENTS = Object.freeze({ request: "ms-core:cb:request", response: "ms-core:cb:response", call: "ms-core:cb:call", reply: "ms-core:cb:reply" });
// "<resource>:<name>": the prefix is the owning resource, so its handlers go away when it stops.
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}:[A-Za-z0-9_.:-]{1,64}$/;
const ACCESS = Object.freeze(["inGame", "ready", "any"]);
const REASON = /^[A-Z_]{1,32}$/;
const MAX_ID = 2147483647;

// Plain object: `{}` or Object.create(null), also when made in another V8 context (another resource's realm has its own
// Object.prototype, whose own prototype is null). Arrays, Map, Date and class instances are refused.
const isPlainObject = value => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || (Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(value) === "[object Object]");
};
const validId = value => Number.isInteger(value) && value >= 1 && value <= MAX_ID;

function codeError(code) {
  const error = new Error("ms-core Callback: " + code);
  error.code = code;
  return error;
}

/** JSON text of `value` (undefined becomes null), or null when it cannot be serialized or is over `max` characters. */
function encode(value, max) {
  let text;
  try { text = JSON.stringify(value === undefined ? null : value); } catch { return null; }
  return typeof text === "string" && text.length <= max ? text : null;
}

/**
 * config: { burst, refillMs, maxPayload, timeoutMs, maxPendingPerPlayer } (config.callbacks).
 * session(playerId) -> { key, ready, inGame } | null: key identifies the session (a reused playerId gets another key).
 * getPlayer(playerId) -> native player | null. send(player, event, payload) emits the JSON string. logger.error(text).
 */
function createCallbacks({ config, session, getPlayer, send, logger = console, now, setTimer, clearTimer }) {
  const handlers = new Map();          // name -> { handler, access }
  const buckets = new Map();           // playerId -> token bucket (requests and replies)
  const pending = new Map();           // id -> { playerId, name, resolve, reject, timer } (server -> client)
  let nextId = 0;

  const fail = (player, id, reason) => send(player, EVENTS.response, { id, ok: false, reason });

  function take(playerId) {
    let bucket = buckets.get(playerId);
    if (!bucket) { bucket = createBucket({ burst: config.burst, refillMs: config.refillMs, now }); buckets.set(playerId, bucket); }
    return bucket.take();
  }

  function allowed(access, state) {
    if (access === "any") return true;
    if (!state) return false;
    return access === "ready" ? state.ready === true : state.inGame === true;
  }

  // ---- Registry (the exported API) ----

  function register(name, handler, options = {}) {
    if (typeof name !== "string" || !NAME.test(name)) throw new TypeError("Callback.register: name must be \"<resource>:<name>\"");
    if (typeof handler !== "function") throw new TypeError("Callback.register: handler must be a function");
    if (!isPlainObject(options)) throw new TypeError("Callback.register: options must be an object");
    const access = options.access === undefined ? "inGame" : options.access;
    if (!ACCESS.includes(access)) throw new TypeError("Callback.register: access must be inGame, ready or any");
    if (handlers.has(name)) throw codeError("ALREADY_REGISTERED");
    const entry = { handler, access };
    handlers.set(name, entry);
    // The returned function only removes this registration, never a later one under the same name.
    return () => { if (handlers.get(name) === entry) handlers.delete(name); };
  }

  function unregister(name) { return handlers.delete(name); }

  // ---- Client -> server ----

  /** Handles ms-core:cb:request. Returns a promise that settles once the answer was sent (or dropped); never rejects. */
  function handleRequest(player, payload) {
    if (!player || !Number.isFinite(player.id) || !isPlainObject(payload) || !validId(payload.id)) return Promise.resolve();
    const { id } = payload;
    if (!take(player.id)) { fail(player, id, "RATE_LIMITED"); return Promise.resolve(); }
    const keys = Object.keys(payload);
    if (keys.length !== 3 || typeof payload.name !== "string" || !NAME.test(payload.name) || !Array.isArray(payload.args)
      || encode(payload.args, config.maxPayload) === null) { fail(player, id, "INVALID"); return Promise.resolve(); }
    const entry = handlers.get(payload.name);
    if (!entry) { fail(player, id, "NOT_FOUND"); return Promise.resolve(); }
    const before = session(player.id);
    if (!allowed(entry.access, before)) { fail(player, id, "NOT_ALLOWED"); return Promise.resolve(); }
    const key = before ? before.key : null;
    // Staleness: native ids are reused, so the answer goes out only to the same connection and session that asked.
    // `connected` is false once this handle no longer resolves to a connected player (a reused id gets a new handle).
    const same = () => player.connected !== false && (session(player.id)?.key ?? null) === key;
    return Promise.resolve()
      .then(() => entry.handler(player.id, ...payload.args))
      .then(result => {
        if (!same()) return;
        const text = encode(result, config.maxPayload);
        if (text === null) { logger.error("[ms-core] callback " + payload.name + " returned an invalid or oversized result"); fail(player, id, "INVALID_RESPONSE"); return; }
        send(player, EVENTS.response, { id, ok: true, result: JSON.parse(text) });
      }, error => {
        logger.error("[ms-core] callback " + payload.name + " failed: " + (error?.code || error?.name || "Error"));
        if (same()) fail(player, id, "HANDLER_ERROR");
      })
      .catch(() => logger.error("[ms-core] callback " + payload.name + " answer failed"));
  }

  // ---- Server -> client ----

  /** Asks `playerId`'s client to run its handler `name`; resolves with the client's (untrusted) result. */
  function call(name, playerId, ...args) {
    if (typeof name !== "string" || !NAME.test(name)) return Promise.reject(new TypeError("Callback.await: name must be \"<resource>:<name>\""));
    const player = Number.isFinite(playerId) ? getPlayer(playerId) : null;
    if (!player) return Promise.reject(codeError("PLAYER_NOT_FOUND"));
    const text = encode(args, config.maxPayload);
    if (text === null) return Promise.reject(codeError("INVALID"));
    let count = 0;
    for (const entry of pending.values()) if (entry.playerId === playerId) count++;
    if (count >= config.maxPendingPerPlayer) return Promise.reject(codeError("TOO_MANY_PENDING"));
    do { nextId = nextId >= MAX_ID ? 1 : nextId + 1; } while (pending.has(nextId));
    const id = nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { if (pending.delete(id)) reject(codeError("TIMEOUT")); }, config.timeoutMs);
      pending.set(id, { playerId, resolve, reject, timer });
      try { send(player, EVENTS.call, { id, name, args: JSON.parse(text) }); }
      catch (error) { pending.delete(id); clearTimer(timer); reject(error); }
    });
  }

  /** Handles ms-core:cb:reply: only the player that was asked can answer, once. */
  function handleReply(player, payload) {
    if (!player || !Number.isFinite(player.id) || !isPlainObject(payload) || !validId(payload.id)) return;
    const entry = pending.get(payload.id);
    if (!entry || entry.playerId !== player.id) return;
    if (!take(player.id)) return; // a flood of replies costs tokens too; the request then times out
    pending.delete(payload.id);
    clearTimer(entry.timer);
    if (payload.ok === true && encode(payload.result, config.maxPayload) !== null) entry.resolve(payload.result === undefined ? null : payload.result);
    else entry.reject(codeError(payload.ok === true ? "INVALID_RESPONSE" : typeof payload.reason === "string" && REASON.test(payload.reason) ? payload.reason : "FAILED"));
  }

  // ---- Lifecycle ----

  function playerLeft(playerId) {
    buckets.delete(playerId);
    for (const [id, entry] of pending) {
      if (entry.playerId !== playerId) continue;
      pending.delete(id); clearTimer(entry.timer); entry.reject(codeError("PLAYER_LEFT"));
    }
  }

  /** Drops every handler a stopping resource registered (names are prefixed with its name). */
  function resourceStopped(resourceName) {
    const prefix = resourceName + ":";
    for (const name of [...handlers.keys()]) if (name.startsWith(prefix)) handlers.delete(name);
  }

  function stop() {
    for (const [id, entry] of pending) { pending.delete(id); clearTimer(entry.timer); entry.reject(codeError("STOPPED")); }
    handlers.clear(); buckets.clear();
  }

  const api = Object.freeze({
    register, unregister,
    isRegistered: name => handlers.has(name),
    await: call,
  });

  return Object.freeze({ api, handleRequest, handleReply, playerLeft, resourceStopped, stop, pendingCount: () => pending.size });
}

module.exports = { createCallbacks, EVENTS, NAME };
