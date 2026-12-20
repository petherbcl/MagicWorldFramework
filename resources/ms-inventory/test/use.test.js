"use strict";

// STORY-04.07: the item use flow. Real service, handler registry, hooks, controller and routes; fake repository, ms-core / ms-character
// views, Hud, clock and timers. The last test loads server/main.js in a vm sandbox to check the wiring. No real timers, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createInventoryService } = require("../server/inventory");
const { createHandlers } = require("../server/handlers");
const { createHooks } = require("../server/hooks");
const { createController } = require("../server/controller");
const { createRoutes } = require("../server/routes");
const { createUseFlow, HANDLER_TIMEOUT_MS } = require("../server/use");
const { toWire } = require("../server/codes");

const SERVER = path.join(__dirname, "..", "server");
const DEFS = Object.freeze({
  potion: { name: "potion", label: "Poção de Wiggenweld", kind: "item", stack: true, weight: 300, usable: true, consume: 1, useTimeMs: 3000 },
  tonic: { name: "tonic", label: "Tónico", kind: "item", stack: true, weight: 100, usable: true, consume: 1, cooldownMs: 60000 },
  wand: { name: "wand", label: "Varinha", kind: "item", stack: false, weight: 100, usable: true, consume: 0, durability: { degradePerUse: 50 } },
  candle: { name: "candle", label: "Vela", kind: "item", stack: true, weight: 50, usable: true, consume: 0, durability: { degradePerUse: 50 } },
  match: { name: "match", label: "Fósforo", kind: "item", stack: false, weight: 5, usable: true, consume: 0, durability: { degradePerUse: 100, removeWhenBroken: true } },
  letter: { name: "letter", label: "Carta", kind: "item", stack: false, weight: 20, usable: false, consume: 0, actions: [{ id: "read", label: "Ler" }] },
});
const tick = () => new Promise(resolve => setImmediate(resolve));
const item = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

function fakeTimers(state) {
  const timers = new Set();
  const setTimer = (fn, ms) => { const timer = { fn, at: state.now + ms }; timers.add(timer); return timer; };
  const clearTimer = timer => { timers.delete(timer); };
  // Moves the clock forward and runs every timer that falls due, in order.
  async function advance(ms) {
    const end = state.now + ms;
    for (;;) {
      const next = [...timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.delete(next);
      state.now = Math.max(state.now, next.at);
      next.fn();
      await tick();
    }
    state.now = end;
    await tick();
  }
  return { timers, setTimer, clearTimer, advance };
}

async function makeEnv({ withHud = true } = {}) {
  const state = { now: 1000000, players: new Map(), sent: [], events: [], trace: [], rows: new Map(), writable: null, logs: [], calls: [] };
  const timers = fakeTimers(state);
  const hud = withHud ? {
    setHidden: (playerId, owner, hidden) => { state.trace.push(["hidden", playerId, hidden]); return { ok: true }; },
    notify: (playerId, toast, options) => { state.trace.push(["toast", playerId, toast, options]); return { ok: true }; },
  } : null;
  const repository = { async loadByKey(key) { return state.rows.has(key) ? structuredClone(state.rows.get(key)) : null; } };
  const core = { Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id) } };
  const characters = {
    isPlaying: id => state.players.has(id),
    getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId } : null),
  };
  const logger = { error: line => state.logs.push(line) };
  const handlers = createHandlers();
  const hooks = createHooks({ clock: () => state.now, logger });
  const send = (playerId, name, body) => state.sent.push([playerId, name, JSON.parse(JSON.stringify(body))]);
  const emit = (name, payload) => state.events.push([name, payload]);
  const getDefinition = name => DEFS[name];
  let flow = null;
  const service = createInventoryService({
    repository, core, characters, hud: () => hud, clock: () => state.now, send, getDefinition, hooks, logger,
    emit: (name, payload) => { flow.serviceEvent(name, payload); emit(name, payload); },
    onChange: changes => flow.inventoryChanged(changes),
    persistence: { markDirty() {}, writable: () => state.writable },
  });
  flow = createUseFlow({
    service, handlers, getDefinition, hooks, core, characters, getHud: () => hud, writable: () => state.writable, send, emit, logger,
    clock: () => state.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
  const controller = createController({
    routes: { ...createRoutes({ service, notify() {} }), ...flow.routes }, limits: { burst: 1000, refillMs: 1 }, core, characters,
    isReady: () => true, send: (player, name, body) => send(player.id, name, body), notify() {}, clock: () => state.now, logger,
  });
  // The same order as main.js: the use flow sees the request before the controller.
  async function request(playerId, name, input) {
    flow.requested("ms-inventory:" + name, playerId, input);
    await controller.handle("ms-inventory:" + name, { id: playerId, connected: true }, input);
    await tick();
  }
  async function join(playerId, characterId, items = [], { open = true, sessionId = "70" + playerId } = {}) {
    state.players.set(playerId, { sessionId, characterId });
    const key = "char:" + characterId;
    state.rows.set(key, { id: "50", key, kind: "player", characterId, slots: 10, maxWeight: 100000, items, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1 });
    assert.equal((await service.loadInventory(key)).ok, true);
    assert.equal(service.attachPlayer({ playerId, sessionId, characterId, key }).ok, true);
    if (open) assert.equal((await service.open(playerId, sessionId)).ok, true);
    return { playerId, sessionId, characterId, key };
  }
  const register = (name, handler = () => true) => {
    const wrapped = (...args) => { state.calls.push(args); return handler(...args); };
    assert.equal(handlers.registerUse("shop", name, wrapped).ok, true);
  };
  const rev = key => service.inspect(key).rev;
  const count = (key, name = "potion") => service.count(key, name).count;
  const of = (event, playerId = 1) => state.sent.filter(([to, name]) => to === playerId && name === "ms-inventory:" + event).map(([, , body]) => body);
  const result = (reqId, playerId = 1) => of("result", playerId).find(body => body.reqId === reqId);
  const ended = (playerId = 1) => of("use:ended", playerId);
  const toasts = () => state.trace.filter(([kind]) => kind === "toast");
  const unlocked = (key, slot) => { const lock = service.lockSlot(key, slot); if (lock.ok) lock.release(); return lock.ok; };
  const use = (who, reqId, slot = 3) => request(who.playerId, "use", { reqId, slot, rev: rev(who.key) });
  return { state, service, flow, handlers, hooks, timers, advance: timers.advance, request, join, register, rev, count, of, result, ended, toasts, unlocked, use };
}

async function potionEnv(handler, options) {
  const env = await makeEnv(options);
  env.register("potion", handler);
  const a = await env.join(1, "11", [item(3, "potion", 5)]);
  return { env, a };
}

test("nothing is consumed during the timer; the unit is paid when the handler is called (SEC-01) and kept on success with ms:itemUsed", async () => {
  const gate = deferred();
  let seen = null;
  const { env, a } = await potionEnv(() => { seen = env.count(a.key); return gate.promise; });
  await env.use(a, "u1");
  assert.deepEqual(env.result("u1"), { reqId: "u1", ok: true, data: { ms: 3000 } });
  await env.advance(2999);
  assert.equal(env.state.calls.length, 0);
  assert.equal(env.count(a.key), 5);
  await env.advance(1);
  assert.deepEqual(env.state.calls, [[1, { name: "potion", slot: 3, metadata: {}, sessionId: "701", characterId: "11" }]]);
  assert.equal(seen, 4, "the cost is paid before the handler runs");
  assert.equal(env.count(a.key), 4);
  assert.equal(env.unlocked(a.key, 3), false);
  assert.deepEqual(env.ended(), []);
  gate.resolve(true);
  await tick();
  assert.equal(env.count(a.key), 4);
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "done", code: "OK" }]);
  assert.deepEqual(env.state.events.filter(([name]) => name === "ms:itemUsed"), [["ms:itemUsed", { playerId: 1, sessionId: "701", characterId: "11", name: "potion", slot: 3, metadata: {} }]]);
  assert.equal(env.unlocked(a.key, 3), true);
  assert.equal(env.timers.timers.size, 0);
});

test("without useTimeMs the result still comes before use:ended", async () => {
  const env = await makeEnv();
  env.register("tonic");
  const a = await env.join(1, "11", [item(3, "tonic", 2)]);
  await env.use(a, "u1");
  assert.deepEqual(env.result("u1").data, { ms: 0 });
  assert.deepEqual(env.ended(), []);
  await env.advance(0);
  const names = env.state.sent.map(([, name]) => name);
  assert.ok(names.indexOf("ms-inventory:result") < names.indexOf("ms-inventory:use:ended"));
  assert.equal(env.count(a.key, "tonic"), 1);
});

for (const [label, handler] of [
  ["returns false", () => false], ["returns a non-boolean", () => "yes"], ["throws", () => { throw new Error("boom"); }],
  ["rejects", async () => { throw new Error("boom"); }],
]) {
  test(`a handler that ${label} fails the use: the paid unit is given back in one step and the slot is unlocked`, async () => {
    const { env, a } = await potionEnv(handler);
    await env.use(a, "u1");
    await env.advance(3000);
    await env.advance(HANDLER_TIMEOUT_MS);
    assert.deepEqual(env.ended(), [{ reqId: "u1", state: "failed", code: null }]);
    assert.equal(env.count(a.key), 5);
    assert.deepEqual(env.service.getSlot(a.key, 3).item, { slot: 3, name: "potion", count: 5, metadata: {} }, "back in its own slot");
    assert.equal(env.unlocked(a.key, 3), true);
    assert.equal(env.state.events.some(([name]) => name === "ms:itemUsed"), false);
    assert.equal(env.timers.timers.size, 0);
  });
}

// SEC-01: a timeout is not an answer. The player is told the use failed after 10 s, but the cost paid before the call stays paid until the
// handler itself says it had no effect: a handler that never answers, or answers `true` late, never gets its effect for free.
test("SEC-01: a handler that never answers fails the use after 10 s, unlocks the slot and keeps the paid unit", async () => {
  const { env, a } = await potionEnv(() => new Promise(() => {}));
  await env.use(a, "u1");
  await env.advance(3000);
  await env.advance(HANDLER_TIMEOUT_MS - 1);
  assert.deepEqual(env.ended(), []);
  assert.equal(env.unlocked(a.key, 3), false);
  await env.advance(1);
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "failed", code: null }]);
  assert.equal(env.count(a.key), 4);
  assert.equal(env.unlocked(a.key, 3), true);
  assert.equal(env.state.events.some(([name]) => name === "ms:itemUsed"), false);
  assert.equal(env.timers.timers.size, 0);
  await env.advance(60000);
  assert.equal(env.count(a.key), 4);
});

for (const [answer, total, label] of [[true, 4, "true keeps the paid unit (the effect happened)"], [false, 5, "false gives the paid unit back"]]) {
  test(`SEC-01: an answer after the 10 s timeout: ${label}; the player was told failed once`, async () => {
    const gate = deferred();
    const { env, a } = await potionEnv(() => gate.promise);
    await env.use(a, "u1");
    await env.advance(3000);
    await env.advance(HANDLER_TIMEOUT_MS);
    assert.deepEqual(env.ended(), [{ reqId: "u1", state: "failed", code: null }]);
    assert.equal(env.count(a.key), 4);
    gate.resolve(answer);
    await tick();
    assert.deepEqual(env.ended(), [{ reqId: "u1", state: "failed", code: null }]);
    assert.equal(env.count(a.key), total);
    assert.equal(env.state.events.some(([name]) => name === "ms:itemUsed"), false);
    assert.equal(env.unlocked(a.key, 3), true);
  });
}

test("SEC-01: a late refund goes wherever it fits when the slot was reused, and never into an inventory loaded again since the payment", async () => {
  const moved = deferred();
  const { env, a } = await potionEnv(() => moved.promise);
  await env.use(a, "u1");
  await env.advance(3000 + HANDLER_TIMEOUT_MS);
  assert.equal(env.service.move({ key: a.key, slot: 3 }, { key: a.key, slot: 6 }, 4).ok, true);
  assert.equal(env.service.add(a.key, "letter", 1, {}, 3).ok, true);
  moved.resolve(false);
  await tick();
  assert.equal(env.count(a.key), 5);
  assert.equal(env.service.getSlot(a.key, 3).item.name, "letter");

  const gone = deferred();
  const second = await potionEnv(() => gone.promise);
  await second.env.use(second.a, "u1");
  await second.env.advance(3000 + HANDLER_TIMEOUT_MS);
  second.env.service.detachPlayer(1, "DISCONNECT");
  second.env.state.players.delete(1);
  assert.equal(second.env.service.unloadInventory(second.a.key, { force: true }).ok, true);
  assert.equal((await second.env.service.loadInventory(second.a.key)).ok, true); // a new load token: not the inventory that paid
  gone.resolve(false);
  await tick();
  assert.equal(second.env.count(second.a.key), 5, "the reloaded inventory is the stored one; the late refund does not add to it");
  assert.ok(second.env.state.logs.some(line => line.includes("could not be given back")));
});

test("while the handler runs the slot is locked and a request or a close no longer cancels", async () => {
  const gate = deferred();
  const { env, a } = await potionEnv(() => gate.promise);
  await env.use(a, "u1");
  await env.advance(3000);
  assert.equal(env.unlocked(a.key, 3), false);
  await env.request(1, "move", { reqId: "m1", from: { inv: "player", slot: 3 }, to: { inv: "player", slot: 4 }, count: 5, rev: env.rev(a.key) });
  assert.equal(env.result("m1").code, "STALE");
  await env.request(1, "use:cancel", { reqId: "u1" });
  await env.request(1, "close", {});
  assert.deepEqual(env.ended(), []);
  gate.resolve(true);
  await tick();
  assert.equal(env.count(a.key), 4);
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "done", code: "OK" }]);
  assert.deepEqual(env.toasts(), []);
});

// ---- P15: every cancellation path ----

const move = (env, a, extra) => env.request(1, "move", { reqId: "m1", from: { inv: "player", slot: 3 }, to: { inv: "player", slot: 4 }, count: 5, rev: env.rev(a.key), ...extra });
for (const [label, code, event] of [
  ["a move request for the slot that the server refuses", "MOVED", (env, a) => move(env, a, { rev: 999 })],
  ["a move request that succeeds", "MOVED", (env, a) => move(env, a, {})],
  ["a move of another row onto the slot", "MOVED", (env, a) => move(env, a, { from: { inv: "player", slot: 5 }, to: { inv: "player", slot: 3 } })],
  ["a malformed move request for the slot", "MOVED", (env, a) => move(env, a, { extra: true })],
  ["a give request for the slot", "MOVED", env => env.request(1, "give", { reqId: "g1", slot: 3, count: 1, token: "t", rev: 1 })],
  ["a drop request for the slot", "MOVED", (env, a) => move(env, a, { to: { inv: "secondary", slot: 1 } })],
  ["a split request for the slot", "MOVED", (env, a) => move(env, a, { count: 2 })],
  ["another player takes the item in a search", "CHANGED", async (env, a) => {
    const thief = await env.join(2, "22", [], { open: false });
    assert.equal(env.service.move({ key: a.key, slot: 3 }, { key: thief.key, slot: 1 }, 5).ok, true);
  }],
  ["the server removes part of the stack", "CHANGED", (env, a) => { assert.equal(env.service.remove(a.key, "potion", 1, { slot: 3 }).ok, true); }],
  ["the inventory is closed", "CLOSED", env => env.request(1, "close", {})],
  ["the player dies", "DEAD", (env, a) => { env.service.close(1, a.sessionId, "DEAD"); }],
]) {
  test(`P15: ${label} cancels with ${code} and consumes nothing`, async () => {
    const { env, a } = await potionEnv();
    await env.use(a, "u1");
    await env.advance(1000);
    await event(env, a);
    assert.deepEqual(env.ended(), [{ reqId: "u1", state: "cancelled", code }]);
    const total = env.count(a.key);
    await env.advance(60000);
    assert.equal(env.state.calls.length, 0);
    assert.equal(env.count(a.key), total);
    assert.equal(env.ended().length, 1);
    assert.equal(env.state.events.some(([name]) => name === "ms:itemUsed"), false);
    assert.equal(env.unlocked(a.key, 3), true);
  });
}

test("requests and changes on other slots do not cancel", async () => {
  const { env, a } = await potionEnv();
  await env.use(a, "u1");
  assert.equal(env.service.add(a.key, "letter", 1).ok, true);
  await env.request(1, "move", { reqId: "m1", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: env.rev(a.key) });
  await env.request(1, "give", { reqId: "g1", slot: 2, count: 1, token: "t", rev: 1 });
  await env.advance(3000);
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "done", code: "OK" }]);
  assert.equal(env.count(a.key), 4);
});

test("closing during a use warns the player once the HUD is back; death does not", async () => {
  const { env, a } = await potionEnv();
  await env.use(a, "u1");
  await env.request(1, "close", {});
  const shown = env.state.trace.findIndex(([kind, , hidden]) => kind === "hidden" && hidden === false);
  assert.ok(shown >= 0 && shown < env.state.trace.findIndex(([kind]) => kind === "toast"));
  assert.deepEqual(env.toasts(), [["toast", 1, { type: "warning", title: "Uso cancelado", text: "Fechaste o inventário antes de acabar: a Poção de Wiggenweld não foi gasta." }, { sessionId: "701" }]]);
  const other = await potionEnv();
  await other.env.use(other.a, "u1");
  other.env.service.close(1, other.a.sessionId, "DEAD");
  assert.deepEqual(other.env.toasts(), []);
});

test("without ms-hud a close still cancels", async () => {
  const { env, a } = await potionEnv(undefined, { withHud: false });
  await env.use(a, "u1");
  await env.request(1, "close", {});
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "cancelled", code: "CLOSED" }]);
});

test("use:cancel ends with `user`, without a result; another reqId is ignored", async () => {
  const { env, a } = await potionEnv();
  await env.use(a, "u1");
  await env.request(1, "use:cancel", { reqId: "other" });
  assert.deepEqual(env.ended(), []);
  const results = env.of("result").length;
  await env.request(1, "use:cancel", { reqId: "u1" });
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "cancelled", code: "user" }]);
  assert.equal(env.of("result").length, results);
  await env.advance(60000);
  assert.equal(env.count(a.key), 5);
});

test("one use at a time: a second request is BUSY and the running one is not affected", async () => {
  const env = await makeEnv();
  env.register("potion");
  env.register("tonic");
  const a = await env.join(1, "11", [item(3, "potion", 5), item(4, "tonic", 1)]);
  await env.use(a, "u1");
  await env.use(a, "u2", 4);
  assert.deepEqual(env.result("u2"), { reqId: "u2", ok: false, code: "BUSY" });
  await env.advance(3000);
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "done", code: "OK" }]);
  assert.equal(env.count(a.key, "tonic"), 1);
});

// ---- refusals ----

test("refusals: not usable, broken and cooldown carry their service codes and wire codes", async () => {
  const env = await makeEnv();
  env.register("tonic");
  env.register("wand");
  env.register("letter");
  env.register("candle");
  const a = await env.join(1, "11", [item(1, "potion"), item(2, "wand", 1, { durability: 0 }), item(3, "tonic", 5), item(4, "letter"), item(5, "candle", 2)]);
  await env.use(a, "t", 3);
  await env.advance(0);
  const service = async slot => (await env.flow.routes["ms-inventory:use"]({ playerId: 1, sessionId: a.sessionId, reqId: "x" }, { reqId: "x", slot, rev: env.rev(a.key) })).code;
  for (const [slot, code, wire] of [[1, "ITEM_NOT_USABLE", "ITEM_NOT_USABLE"], [4, "ITEM_NOT_USABLE", "ITEM_NOT_USABLE"], [2, "ITEM_BROKEN", "BROKEN"], [3, "COOLDOWN", "COOLDOWN"], [5, "ITEM_NOT_USABLE", "ITEM_NOT_USABLE"], [9, "INSUFFICIENT_COUNT", "INSUFFICIENT_COUNT"]]) {
    assert.equal(await service(slot), code, "slot " + slot);
    assert.equal(toWire(code), wire);
    await env.use(a, "w" + slot, slot);
    assert.deepEqual(env.result("w" + slot), { reqId: "w" + slot, ok: false, code: wire });
  }
});

test("refusals: closed inventory, stale rev, degraded mode, use hook and malformed payloads", async () => {
  const { env, a } = await potionEnv();
  await env.request(1, "use", { reqId: "s", slot: 3, rev: 999 });
  assert.equal(env.result("s").code, "STALE");
  env.state.writable = "DATABASE_UNAVAILABLE";
  await env.use(a, "d");
  assert.equal(env.result("d").code, "OFFLINE");
  env.state.writable = null;
  env.hooks.register("shop", "use", () => false, { items: ["potion"] });
  await env.use(a, "v");
  assert.equal(env.result("v").code, "VETOED");
  await env.request(1, "use", { reqId: "i", slot: 3, rev: 1, name: "potion" });
  assert.equal(env.result("i").code, "INVALID_INPUT");
  await env.request(1, "close", {});
  await env.use(a, "c");
  assert.equal(env.result("c").code, "CLOSED");
  await env.advance(60000);
  assert.equal(env.state.calls.length, 0);
});

test("a change of conditions during the timer fails the use before the handler runs", async () => {
  const first = await potionEnv();
  await first.env.use(first.a, "u1");
  first.env.state.writable = "DATABASE_UNAVAILABLE";
  await first.env.advance(3000);
  assert.deepEqual(first.env.ended(), [{ reqId: "u1", state: "failed", code: "OFFLINE" }]);
  const second = await potionEnv();
  await second.env.use(second.a, "u1");
  second.env.handlers.removeResource("shop");
  await second.env.advance(3000);
  assert.deepEqual(second.env.ended(), [{ reqId: "u1", state: "failed", code: "ITEM_NOT_USABLE" }]);
  for (const { env, a } of [first, second]) { assert.equal(env.state.calls.length, 0); assert.equal(env.count(a.key), 5); }
});

// ---- cooldown and durability ----

test("the cooldown is per character per item, starts only on success and ends with the clock", async () => {
  const env = await makeEnv();
  let answer = false;
  env.register("tonic", () => answer);
  env.register("potion");
  const a = await env.join(1, "11", [item(3, "tonic", 5), item(4, "potion", 1)]);
  const b = await env.join(2, "22", [item(3, "tonic", 5)]);
  await env.use(a, "fail");
  await env.advance(0);
  answer = true;
  await env.use(a, "ok");
  assert.equal(env.result("ok").ok, true);
  await env.advance(0);
  await env.use(a, "again");
  assert.equal(env.result("again").code, "COOLDOWN");
  await env.use(a, "potion", 4);
  assert.equal(env.result("potion").ok, true);
  await env.advance(3000);
  await env.use(b, "other");
  assert.equal(env.result("other", 2).ok, true);
  await env.advance(60000);
  await env.use(a, "later");
  assert.equal(env.result("later").ok, true);
});

test("each use wears the item by degradePerUse; at 0 it is broken, or removed with removeWhenBroken", async () => {
  const env = await makeEnv();
  env.register("wand");
  env.register("match");
  const a = await env.join(1, "11", [item(3, "wand"), item(4, "match")]);
  for (const [reqId, durability] of [["w1", 50], ["w2", 0]]) {
    await env.use(a, reqId);
    await env.advance(0);
    assert.equal(env.service.getSlot(a.key, 3).item.metadata.durability, durability);
  }
  await env.use(a, "w3");
  assert.equal(env.result("w3").code, "BROKEN");
  await env.use(a, "m1", 4);
  await env.advance(0);
  assert.equal(env.service.getSlot(a.key, 4).item, null);
  assert.equal(env.ended().at(-1).state, "done");
});

// ---- stale sessions ----

for (const [label, end] of [
  ["the session changes (reused player id)", env => { env.state.players.set(1, { sessionId: "999", characterId: "33" }); }],
  ["the player disconnects", env => { env.flow.release(1); env.service.detachPlayer(1, "DISCONNECT"); env.state.players.delete(1); }],
  ["the session ends", (env, a) => { env.flow.sessionEnded(a.sessionId); env.service.sessionEnded(a.sessionId); }],
  ["the resource stops", env => { env.flow.shutdown(); env.service.shutdown(); }],
]) {
  test(`${label} during the timer: nothing is consumed, nothing is sent and the slot is unlocked`, async () => {
    const gate = deferred();
    const { env, a } = await potionEnv(() => gate.promise);
    await env.use(a, "u1");
    end(env, a);
    gate.resolve(true);
    await env.advance(60000);
    assert.equal(env.state.calls.length, 0);
    assert.deepEqual(env.ended(), []);
    assert.equal(env.count(a.key), 5);
    assert.equal(env.unlocked(a.key, 3), true);
    assert.equal(env.timers.timers.size, 0);
    assert.deepEqual(env.toasts(), []);
  });
  // SEC-01: once the handler was called its cost is paid; the end of the session neither cancels the call nor drops the slot lock (which
  // keeps the inventory loaded), so the answer is settled by inventory key: `true` keeps the cost, anything else gives it back.
  // On a resource stop the cost stays paid whatever the handler answers later (it may still apply its effect).
  for (const answer of [true, false]) {
    const total = answer || label === "the resource stops" ? 4 : 5;
    test(`SEC-01: ${label} during the handler, which then answers ${answer}: ${total === 4 ? "the unit stays paid" : "the unit is given back"}, nothing is sent and the slot ends unlocked`, async () => {
      const gate = deferred();
      const { env, a } = await potionEnv(() => gate.promise);
      await env.use(a, "u1");
      await env.advance(3000);
      assert.equal(env.count(a.key), 4);
      end(env, a);
      if (label !== "the resource stops") assert.equal(env.unlocked(a.key, 3), false, "the lock outlives the session until the handler answers");
      gate.resolve(answer);
      await env.advance(60000);
      assert.deepEqual(env.ended(), []);
      assert.equal(env.count(a.key), total);
      assert.equal(env.unlocked(a.key, 3), true);
      assert.equal(env.timers.timers.size, 0);
      assert.deepEqual(env.toasts(), []);
      assert.equal(env.state.events.some(([name]) => name === "ms:itemUsed"), false);
    });
  }
}

test("SEC-01: a disconnect during the handler keeps the inventory loaded until the answer, so the cost is charged by key before the unload", async () => {
  const gate = deferred();
  const { env, a } = await potionEnv(() => gate.promise);
  await env.use(a, "u1");
  await env.advance(3000);
  env.flow.release(1);
  env.service.detachPlayer(1, "DISCONNECT");
  env.state.players.delete(1);
  assert.equal(env.service.isSlotLocked(a.key, 3), true, "the lifecycle's unload (retried while BUSY) waits for this lock");
  assert.equal(env.service.unloadInventory(a.key).code, "BUSY");
  gate.resolve(true);
  await tick();
  assert.equal(env.count(a.key), 4);
  assert.equal(env.service.inspect(a.key).dirty, true, "the paid unit is in the next flush");
  assert.deepEqual(env.ended(), []);
});

test("SEC-01: a reused player id can use again while the detached use of the old session still holds its own slot", async () => {
  const gate = deferred();
  const env = await makeEnv();
  env.register("potion", () => gate.promise);
  env.register("tonic");
  const a = await env.join(1, "11", [item(3, "potion", 5), item(4, "tonic", 2)]);
  await env.use(a, "u1");
  await env.advance(3000);
  env.flow.sessionEnded(a.sessionId);
  env.service.sessionEnded(a.sessionId);
  const b = await env.join(1, "11", [], { sessionId: "702" });
  assert.equal(b.key, a.key);
  await env.request(1, "use", { reqId: "u2", slot: 4, rev: env.rev(a.key) });
  assert.equal(env.result("u2").ok, true);
  await env.advance(0);
  assert.deepEqual(env.ended().at(-1), { reqId: "u2", state: "done", code: "OK" });
  assert.equal(env.count(a.key, "tonic"), 1);
  gate.resolve(true);
  await tick();
  assert.equal(env.count(a.key), 4);
  assert.equal(env.ended().filter(body => body.reqId === "u1").length, 0, "the new session hears nothing of the old use");
});

test("SEC-01: a refused cost (veto hook or database down at the end of the timer) never calls the handler", async () => {
  const vetoed = await potionEnv();
  vetoed.env.hooks.register("shop", "remove", () => false, { items: ["potion"] });
  await vetoed.env.use(vetoed.a, "u1");
  await vetoed.env.advance(3000);
  assert.deepEqual(vetoed.env.ended(), [{ reqId: "u1", state: "failed", code: "VETOED" }]);
  const down = await potionEnv();
  await down.env.use(down.a, "u1");
  await down.env.advance(2999);
  down.env.state.writable = "DATABASE_UNAVAILABLE";
  await down.env.advance(1);
  assert.deepEqual(down.env.ended(), [{ reqId: "u1", state: "failed", code: "OFFLINE" }]);
  for (const { env, a } of [vetoed, down]) {
    assert.equal(env.state.calls.length, 0);
    assert.equal(env.count(a.key), 5);
    assert.equal(env.unlocked(a.key, 3), true);
  }
});

test("SEC-01: a refund refused by the inventory (database down when the handler fails) keeps the cost paid and is logged", async () => {
  const gate = deferred();
  const { env, a } = await potionEnv(() => gate.promise);
  await env.use(a, "u1");
  await env.advance(3000);
  env.state.writable = "DATABASE_UNAVAILABLE";
  gate.resolve(false);
  await tick();
  assert.deepEqual(env.ended(), [{ reqId: "u1", state: "failed", code: null }]);
  assert.equal(env.count(a.key), 4);
  assert.equal(env.unlocked(a.key, 3), true);
  assert.ok(env.state.logs.some(line => line.includes("could not be given back (DATABASE_UNAVAILABLE)")));
});

test("SEC-01: wear is paid before the handler and undone exactly when it fails; a removed broken item comes back", async () => {
  const env = await makeEnv();
  let answer = false;
  const seen = [];
  env.register("wand", () => { seen.push(env.service.getSlot(a.key, 3).item.metadata.durability); return answer; });
  env.register("match", () => { seen.push(env.service.getSlot(a.key, 4).item); return answer; });
  const a = await env.join(1, "11", [item(3, "wand", 1, { durability: 100, note: "x" }), item(4, "match", 1, { note: "y" })]);
  await env.use(a, "w1");
  await env.advance(0);
  await env.use(a, "m1", 4);
  await env.advance(0);
  assert.deepEqual(seen, [50, null]);
  assert.deepEqual(env.service.getSlot(a.key, 3).item.metadata, { durability: 100, note: "x" });
  assert.deepEqual(env.service.getSlot(a.key, 4).item, { slot: 4, name: "match", count: 1, metadata: { note: "y" } });
  answer = true;
  await env.use(a, "w2");
  await env.advance(0);
  assert.equal(env.service.getSlot(a.key, 3).item.metadata.durability, 50);
});

// ---- actions ----

test("an action runs its registered handler: false refuses, nothing is consumed, errors and timeouts are INTERNAL_ERROR", async () => {
  const env = await makeEnv();
  const a = await env.join(1, "11", [item(3, "letter")]);
  const act = (reqId, actionId = "read") => env.request(1, "action", { reqId, slot: 3, actionId, rev: env.rev(a.key) });
  await act("none");
  assert.equal(env.result("none").code, "ITEM_NOT_USABLE");
  let answer = () => undefined;
  const seen = [];
  env.handlers.registerAction("shop", "letter", "read", (playerId, context) => { seen.push([playerId, context]); return answer(); });
  await act("void");
  assert.deepEqual(env.result("void"), { reqId: "void", ok: true });
  assert.deepEqual(seen, [[1, { name: "letter", slot: 3, metadata: {}, sessionId: "701", characterId: "11" }]]);
  for (const [reqId, handler, code] of [["no", () => false, "VETOED"], ["boom", () => { throw new Error("boom"); }, "INTERNAL_ERROR"], ["reject", async () => { throw new Error("x"); }, "INTERNAL_ERROR"]]) {
    answer = handler;
    await act(reqId);
    assert.equal(env.result(reqId).code, code);
  }
  answer = () => new Promise(() => {});
  const slow = act("slow"); // settles only when the timeout fires
  await tick();
  assert.equal(env.result("slow"), undefined);
  await env.advance(HANDLER_TIMEOUT_MS);
  await slow;
  assert.equal(env.result("slow").code, "INTERNAL_ERROR");
  await act("unknown", "burn");
  assert.equal(env.result("unknown").code, "INVALID_INPUT");
  assert.equal(env.count(a.key, "letter"), 1);
});

// ---- wiring and D12 ----

test("D12: no server source calls the game's item use", () => {
  for (const file of fs.readdirSync(SERVER).filter(name => name.endsWith(".js"))) {
    assert.ok(!/inventory\??\.use\s*\(/.test(fs.readFileSync(path.join(SERVER, file), "utf8")), file);
  }
});

test("main.js wires use, the P15 observer, the open / close events and use:ended; player.inventory.use is never called", async () => {
  const state = { now: 0, opened: [], removed: [], nativeUses: 0 };
  const timers = fakeTimers(state);
  const handlers = {}, clientHandlers = {}, registered = {}, emitted = [];
  const player = { id: 1, connected: true, emit: (name, body) => emitted.push([name, JSON.parse(body)]), inventory: { use: () => { state.nativeUses += 1; } } };
  let deps = null;
  const service = {
    isOperational: () => true, open: () => ({ ok: true }), moveFromClient: () => ({ ok: false, code: "SLOT_LOCKED" }),
    inspect: () => ({ ok: true, rev: 1 }), getSlot: () => ({ ok: true, item: item(3, "potion", 2) }),
    lockSlot: () => ({ ok: true, release() {} }), remove: (...args) => { state.removed.push(args); return { ok: true }; },
    detachPlayer() {}, sessionEnded() {}, shutdown() {}, snapshotDirty: () => [], markFlushed() {}, loadInventory() {}, isLoaded() {},
    unloadInventory() {}, attachPlayer() {}, count: () => ({ ok: true, count: 0 }),
    viewOf: () => null, move: () => ({ ok: false }), // the give of STORY-04.08 is built over the same service
    close: () => ({ ok: true }), closeSecondary: async () => ({ ok: true }), // and the search of STORY-04.09
    transaction: () => ({ ok: false }), discard: () => ({ ok: true }), setDropPosition: () => false, log: () => true, // and the drops of STORY-04.11
    isSlotLocked: () => false, search: () => ({ ok: true, slots: [] }), setMetadata() {}, sweep() {}, secondaryOf: () => null, // and the stashes of STORY-04.12
    setDurability: () => ({ ok: true }), // the use flow pays wear before its handler (SEC-01)
    canCarry: () => ({ ok: false, code: "NO_SPACE" }), add: () => ({ ok: false, code: "NO_SPACE" }), // and the native loot of STORY-04.14
  };
  const native = { Back_002_Rare: "gear", Back_014_Basic: "gear", Outfit_002_Basic: "gear", BroomHouse: "mount" };
  const find = id => Object.keys(native).find(key => key.toLowerCase() === String(id).toLowerCase());
  const exportsByName = {
    Sql: { isReady: () => true, dialect: "postgres", awaitConnection: async () => true, withLock: async (name, fn) => fn({ single: async () => ({ present: 1 }), query: async () => [] }) },
    Core: { Users: { get: () => ({ sessionId: "701" }), isReady: () => true } },
    Characters: { isPlaying: () => true, getSelected: () => ({ characterId: "11" }) },
  };
  const config = { limits: { burst: 50, refillMs: 100 }, playerSlots: 50, playerWeight: 30000, starterKit: [], openKey: "i", interactDistance: 300, dropTtlMinutes: 60, dropMax: 300, dropModel: null, deathMode: "none", logRetentionDays: 90 };
  vm.runInNewContext(fs.readFileSync(path.join(SERVER, "main.js"), "utf8"), {
    console: { log() {}, error() {}, warn() {} },
    Events: { on: (name, fn) => { handlers[name] = fn; }, onClient: (name, fn) => { clientHandlers[name] = fn; }, emit() {} },
    Exports: { get: (resource, name) => exportsByName[name] ?? null, register: (name, value) => { registered[name] = value; return true; } },
    PlayerManager: { getById: () => player }, Chat: { sendToPlayer() {} },
    InventoryCatalog: { get: id => (find(id) ? { itemId: find(id), kind: native[find(id)] } : null), has: id => Boolean(find(id)) },
    setTimeout: timers.setTimer, clearTimeout: timers.clearTimer,
    require: request => {
      if (request === "./inventory") return { createInventoryService: given => { deps = given; return service; } };
      if (request === "./config") return { loadConfig: () => config };
      return require(path.join(SERVER, request));
    },
  }, { filename: "server/main.js" });
  await handlers.resourceStart("ms-inventory");
  assert.equal(registered.Inventory.registerUse("shop", "potion", () => true).ok, true);
  const opened = () => deps.emit("ms:inventoryOpened", { playerId: 1, sessionId: "701", characterId: "11", secondary: null });
  const use = async reqId => { clientHandlers["ms-inventory:use"](player, { reqId, slot: 3, rev: 1 }); await tick(); };
  const ended = () => emitted.filter(([name]) => name === "ms-inventory:use:ended").map(([, body]) => body);
  opened();
  await use("u1");
  assert.deepEqual(emitted.at(-1), ["ms-inventory:result", { reqId: "u1", ok: true, data: { ms: 3000 } }]);
  clientHandlers["ms-inventory:move"](player, { reqId: "m1", from: { inv: "player", slot: 3 }, to: { inv: "player", slot: 4 }, count: 2, rev: 1 });
  await tick();
  assert.deepEqual(ended().at(-1), { reqId: "u1", state: "cancelled", code: "MOVED" });
  await use("u2");
  deps.emit("ms:inventoryClosed", { playerId: 1, sessionId: "701", characterId: "11", secondary: null, reason: "CLIENT" });
  assert.deepEqual(ended().at(-1), { reqId: "u2", state: "cancelled", code: "CLOSED" });
  opened();
  await use("u3");
  await timers.advance(3000);
  assert.deepEqual(ended().at(-1), { reqId: "u3", state: "done", code: "OK" });
  assert.equal(state.removed.length, 1);
  assert.equal(state.nativeUses, 0);
  handlers.resourceStop("ms-inventory");
});
