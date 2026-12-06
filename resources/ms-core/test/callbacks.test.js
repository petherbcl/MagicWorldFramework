"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createCallbacks, EVENTS, NAME } = require("../server/callbacks");
const { createClientCallbacks, CALLBACK_EVENTS, CALLBACK_NAME, CALLBACK_LIMITS } = require("../client/callbacks");
const { loadConfig } = require("../server/config");

const CONFIG = loadConfig({}).callbacks;
const tick = () => new Promise(resolve => setImmediate(resolve));

function fakeTimers() {
  const timers = new Map();
  let next = 0;
  return {
    timers,
    setTimer: (fn, ms) => { const id = ++next; timers.set(id, { fn, ms }); return id; },
    clearTimer: id => timers.delete(id),
    fire: () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } },
  };
}

// sessions: playerId -> { key, ready, inGame }
function server({ sessions = {}, config = CONFIG } = {}) {
  const sent = [], errors = [], players = new Map(), t = fakeTimers();
  let clock = 0;
  const cb = createCallbacks({
    config, session: id => sessions[id] ?? null, getPlayer: id => players.get(id) ?? null,
    send: (player, event, payload) => sent.push([player.id, event, JSON.parse(JSON.stringify(payload))]),
    logger: { error: text => errors.push(text) }, now: () => clock, setTimer: t.setTimer, clearTimer: t.clearTimer,
  });
  const player = id => { const p = { id, connected: true }; players.set(id, p); return p; };
  return { cb, sent, errors, player, sessions, t, advance: ms => { clock += ms; } };
}
const inGame = key => ({ key, ready: true, inGame: true });
const req = (id, name, args = []) => ({ id, name, args });

test("protocol constants are the same on both sides", () => {
  assert.deepEqual({ ...EVENTS }, { ...CALLBACK_EVENTS });
  assert.equal(NAME.source, CALLBACK_NAME.source);
  assert.equal(CONFIG.maxPayload, CALLBACK_LIMITS.maxPayload);
  assert.deepEqual({ ...CONFIG }, { burst: 20, refillMs: 100, maxPayload: 16384, timeoutMs: 10000, maxPendingPerPlayer: 32 });
});

test("register: validates name, handler and access; duplicates throw; unregister only removes its own entry", () => {
  const { cb } = server();
  for (const name of ["noprefix", ":x", "Res:x", "res:", "res:has space", 5]) assert.throws(() => cb.api.register(name, () => 1), TypeError, String(name));
  assert.throws(() => cb.api.register("res:x", "nope"), TypeError);
  assert.throws(() => cb.api.register("res:x", () => 1, { access: "admin" }), TypeError);
  const off = cb.api.register("res:x", () => 1);
  assert.throws(() => cb.api.register("res:x", () => 2), error => error.code === "ALREADY_REGISTERED");
  off();
  const second = cb.api.register("res:x", () => 2);
  off(); // stale unregister: must not remove the new one
  assert.equal(cb.api.isRegistered("res:x"), true);
  second();
  assert.equal(cb.api.isRegistered("res:x"), false);
});

test("client -> server: the handler gets the playerId and the arguments; the result goes back to the same id", async () => {
  const s = server({ sessions: { 7: inGame("s1") } });
  s.cb.api.register("res:sum", (playerId, a, b) => ({ playerId, total: a + b }));
  await s.cb.handleRequest(s.player(7), req(3, "res:sum", [2, 5]));
  assert.deepEqual(s.sent, [[7, EVENTS.response, { id: 3, ok: true, result: { playerId: 7, total: 7 } }]]);
});

test("async handlers and undefined results; handler errors are logged by name and answered HANDLER_ERROR", async () => {
  const s = server({ sessions: { 1: inGame("s") } });
  s.cb.api.register("res:later", async () => { await tick(); });
  s.cb.api.register("res:boom", () => { const e = new Error("secret detail"); e.code = "NOPE"; throw e; });
  await s.cb.handleRequest(s.player(1), req(1, "res:later"));
  await s.cb.handleRequest(s.player(1), req(2, "res:boom"));
  assert.deepEqual(s.sent.map(([, , p]) => p), [{ id: 1, ok: true, result: null }, { id: 2, ok: false, reason: "HANDLER_ERROR" }]);
  assert.deepEqual(s.errors, ["[ms-core] callback res:boom failed: NOPE"]);
});

test("access: inGame by default, ready and any on request", async () => {
  const s = server({ sessions: { 1: { key: "a", ready: true, inGame: false } } });
  s.cb.api.register("res:game", () => "g");
  s.cb.api.register("res:ready", () => "r", { access: "ready" });
  s.cb.api.register("res:any", () => "y", { access: "any" });
  const p1 = s.player(1), p2 = s.player(2); // 2 has no session at all
  for (const [p, name] of [[p1, "res:game"], [p1, "res:ready"], [p2, "res:ready"], [p2, "res:any"]]) await s.cb.handleRequest(p, req(9, name));
  assert.deepEqual(s.sent.map(([id, , p]) => [id, p.ok ? p.result : p.reason]), [[1, "NOT_ALLOWED"], [1, "r"], [2, "NOT_ALLOWED"], [2, "y"]]);
});

test("malformed requests: no valid id is dropped, the rest answer INVALID or NOT_FOUND", async () => {
  const s = server({ sessions: { 1: inGame("s") } });
  const p = s.player(1);
  for (const payload of [null, [], "x", {}, { id: 0, name: "res:x", args: [] }, { id: 1.5 }]) await s.cb.handleRequest(p, payload);
  assert.equal(s.sent.length, 0);
  const big = "x".repeat(CONFIG.maxPayload);
  for (const payload of [{ id: 1, name: "bad", args: [] }, { id: 1, name: "res:x", args: {} }, { id: 1, name: "res:x", args: [big] },
    { id: 1, name: "res:x", args: [], extra: 1 }]) await s.cb.handleRequest(p, payload);
  await s.cb.handleRequest(p, req(2, "res:missing"));
  assert.deepEqual(s.sent.map(([, , p]) => p.reason), ["INVALID", "INVALID", "INVALID", "INVALID", "NOT_FOUND"]);
});

test("results that are not JSON or too big answer INVALID_RESPONSE", async () => {
  const s = server({ sessions: { 1: inGame("s") } });
  s.cb.api.register("res:big", () => "x".repeat(CONFIG.maxPayload + 1));
  s.cb.api.register("res:cycle", () => { const o = {}; o.self = o; return o; });
  await s.cb.handleRequest(s.player(1), req(1, "res:big"));
  await s.cb.handleRequest(s.player(1), req(2, "res:cycle"));
  assert.deepEqual(s.sent.map(([, , p]) => p.reason), ["INVALID_RESPONSE", "INVALID_RESPONSE"]);
});

test("staleness: no answer when the player disconnected or the session changed during the handler", async () => {
  const s = server({ sessions: { 1: inGame("old"), 2: inGame("x") } });
  let release;
  s.cb.api.register("res:slow", () => new Promise(resolve => { release = resolve; }));
  const p1 = s.player(1);
  const first = s.cb.handleRequest(p1, req(1, "res:slow"));
  await tick();
  s.sessions[1] = inGame("new"); // same playerId, another session
  release(1); await first;
  const p2 = s.player(2);
  const second = s.cb.handleRequest(p2, req(2, "res:slow"));
  await tick();
  p2.connected = false;
  release(2); await second;
  assert.deepEqual(s.sent, []);
});

test("rate limit per player: 20 in a burst, then one every 100 ms", async () => {
  const s = server({ sessions: { 1: inGame("s"), 2: inGame("t") } });
  s.cb.api.register("res:x", () => 1);
  const p = s.player(1);
  for (let i = 1; i <= 21; i++) await s.cb.handleRequest(p, req(i, "res:x"));
  assert.equal(s.sent.at(-1)[2].reason, "RATE_LIMITED");
  await s.cb.handleRequest(s.player(2), req(1, "res:x"));
  assert.equal(s.sent.at(-1)[2].ok, true);
  s.advance(100);
  await s.cb.handleRequest(p, req(30, "res:x"));
  assert.equal(s.sent.at(-1)[2].ok, true);
});

test("server -> client: sends the call, resolves with the reply of that player only", async () => {
  const s = server();
  s.player(5); s.player(6);
  const result = s.cb.api.await("res:look", 5, "a", 1);
  assert.deepEqual(s.sent, [[5, EVENTS.call, { id: 1, name: "res:look", args: ["a", 1] }]]);
  s.cb.handleReply(s.player(6), { id: 1, ok: true, result: "wrong player" }); // ignored
  s.cb.handleReply({ id: 5, connected: true }, { id: 1, ok: true, result: { x: 1 } });
  assert.deepEqual(await result, { x: 1 });
  assert.equal(s.cb.pendingCount(), 0);
  assert.equal(s.t.timers.size, 0);
});

test("server -> client: client errors, timeout, unknown player, invalid args, pending cap, leave and stop", async () => {
  const s = server({ config: { ...CONFIG, maxPendingPerPlayer: 2 } });
  s.player(5);
  const failed = s.cb.api.await("res:x", 5);
  s.cb.handleReply({ id: 5 }, { id: 1, ok: false, reason: "NOT_FOUND" });
  await assert.rejects(failed, error => error.code === "NOT_FOUND");
  const odd = s.cb.api.await("res:x", 5);
  s.cb.handleReply({ id: 5 }, { id: 2, ok: false, reason: "<b>" });
  await assert.rejects(odd, error => error.code === "FAILED");

  const late = s.cb.api.await("res:x", 5);
  assert.equal([...s.t.timers.values()][0].ms, 10000);
  s.t.fire();
  await assert.rejects(late, error => error.code === "TIMEOUT");

  await assert.rejects(s.cb.api.await("res:x", 99), error => error.code === "PLAYER_NOT_FOUND");
  await assert.rejects(s.cb.api.await("bad", 5), TypeError);
  await assert.rejects(s.cb.api.await("res:x", 5, 1n), error => error.code === "INVALID");

  const a = s.cb.api.await("res:x", 5), b = s.cb.api.await("res:x", 5);
  await assert.rejects(s.cb.api.await("res:x", 5), error => error.code === "TOO_MANY_PENDING");
  s.cb.playerLeft(5);
  await assert.rejects(a, error => error.code === "PLAYER_LEFT");
  await assert.rejects(b, error => error.code === "PLAYER_LEFT");

  s.player(6);
  const c = s.cb.api.await("res:x", 6);
  s.cb.stop();
  await assert.rejects(c, error => error.code === "STOPPED");
});

test("resourceStopped removes only that resource's handlers", () => {
  const { cb } = server();
  cb.api.register("ms-hud:a", () => 1);
  cb.api.register("ms-hud-extra:b", () => 1);
  cb.api.register("ms-spawn:c", () => 1);
  cb.resourceStopped("ms-hud");
  assert.deepEqual(["ms-hud:a", "ms-hud-extra:b", "ms-spawn:c"].map(cb.api.isRegistered), [false, true, true]);
});

// ---- Client ------------------------------------------------------------------------------------------------------------------

function client() {
  const sent = [], logs = [], t = fakeTimers();
  const cb = createClientCallbacks({ emitServer: (event, payload) => sent.push([event, payload]), setTimer: t.setTimer, clearTimer: t.clearTimer,
    logger: { log: text => logs.push(text) } });
  return { cb, sent, logs, t };
}

test("client await: sends the request and settles with the matching response", async () => {
  const c = client();
  const a = c.cb.api.await("res:sum", 1, 2), b = c.cb.api.await("res:other");
  assert.deepEqual(c.sent, [[CALLBACK_EVENTS.request, { id: 1, name: "res:sum", args: [1, 2] }], [CALLBACK_EVENTS.request, { id: 2, name: "res:other", args: [] }]]);
  c.cb.handleResponse(JSON.stringify({ id: 1, ok: true, result: 3 }));
  c.cb.handleResponse({ id: 2, ok: false, reason: "NOT_ALLOWED" });
  c.cb.handleResponse({ id: 2, ok: true, result: "late" }); // already settled: ignored
  assert.equal(await a, 3);
  await assert.rejects(b, error => error.code === "NOT_ALLOWED");
  assert.equal(c.cb.pendingCount(), 0);
});

test("client await: bad name or arguments reject locally; timeout; stop", async () => {
  const c = client();
  await assert.rejects(c.cb.api.await("nope"), TypeError);
  await assert.rejects(c.cb.api.await("res:x", "x".repeat(CALLBACK_LIMITS.maxPayload)), error => error.code === "INVALID");
  assert.equal(c.sent.length, 0);
  const late = c.cb.api.await("res:x");
  c.t.fire();
  await assert.rejects(late, error => error.code === "TIMEOUT");
  const stopped = c.cb.api.await("res:x");
  c.cb.stop();
  await assert.rejects(stopped, error => error.code === "STOPPED");
});

test("client handlers answer the server's calls (result, NOT_FOUND, HANDLER_ERROR, INVALID_RESPONSE)", async () => {
  const c = client();
  c.cb.api.register("res:pos", async (a) => ({ x: a }));
  c.cb.api.register("res:boom", () => { throw new Error("x"); });
  c.cb.api.register("res:fn", () => () => 1);
  await c.cb.handleCall({ id: 1, name: "res:pos", args: [4] });
  await c.cb.handleCall(JSON.stringify({ id: 2, name: "res:none", args: [] }));
  await c.cb.handleCall({ id: 3, name: "res:boom", args: [] });
  await c.cb.handleCall({ id: 4, name: "res:big", args: [] });
  c.cb.api.register("res:big", () => "x".repeat(CALLBACK_LIMITS.maxPayload + 1));
  await c.cb.handleCall({ id: 5, name: "res:big", args: [] });
  await c.cb.handleCall({ id: 6, name: "res:fn", args: [] });
  await c.cb.handleCall({ id: 0, name: "res:pos", args: [] }); // malformed: no reply
  assert.deepEqual(c.sent.map(([event, p]) => [event, p.id, p.ok ? p.result : p.reason]), [
    [CALLBACK_EVENTS.reply, 1, { x: 4 }], [CALLBACK_EVENTS.reply, 2, "NOT_FOUND"], [CALLBACK_EVENTS.reply, 3, "HANDLER_ERROR"],
    [CALLBACK_EVENTS.reply, 4, "NOT_FOUND"], [CALLBACK_EVENTS.reply, 5, "INVALID_RESPONSE"], [CALLBACK_EVENTS.reply, 6, "INVALID_RESPONSE"]]);
  c.cb.resourceStopped("res");
  assert.equal(c.cb.api.isRegistered("res:pos"), false);
});

test("the client script registers Callback and its listeners inside ArcaneMP", () => {
  const registered = [], listeners = [];
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "client", "callbacks.js"), "utf8"), vm.createContext({
    Exports: { register: (name, value) => { registered.push([name, value]); return true; } },
    Events: { on: (name, fn) => listeners.push(name), emitServer: () => {} },
    setTimeout: () => 1, clearTimeout: () => {}, console: { log: () => {} },
  }));
  assert.deepEqual(registered.map(([name]) => name), ["Callback"]);
  assert.deepEqual(listeners.sort(), [CALLBACK_EVENTS.call, CALLBACK_EVENTS.response, "resourceStop"].sort());
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).mafiahub;
  assert.deepEqual(manifest.clientScripts, ["client/callbacks.js", "client/points.js", "client/main.js"]);
  assert.ok(manifest.exports.includes("Callback"));
});
