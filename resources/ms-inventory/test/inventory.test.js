"use strict";

// STORY-04.02: the service core. Fake repository, fake ms-core / ms-character views, fake Hud, fake clock; no real timers, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createInventoryService, wireCloseReason, CLOSE_REASONS, UNLOAD_IDLE_MS, TRANSACTION_MAX_STEPS, kindOfKey } = require("../server/inventory");
const { isServiceCode, toWire, WIRE_CODES, USE_END_REASONS } = require("../server/codes");

const DEFS = Object.freeze({
  galleon: { name: "galleon", kind: "currency", stack: true, weight: 0 },
  potion: { name: "potion", kind: "item", stack: true, weight: 300 },
  letter: { name: "letter", kind: "item", stack: false, weight: 20 },
  cloak: { name: "cloak", kind: "gear", stack: false, weight: 900, native: { itemId: "Back_1", slot: "Back" } },
  scarf: { name: "scarf", kind: "gear", stack: false, weight: 150, native: { itemId: "Neck_1", slot: "Neck" } },
  outfit: { name: "outfit", kind: "gear", stack: false, weight: 800, native: { itemId: "Outfit_1", slot: "Outfit" } },
  backpack: { name: "backpack", kind: "container", stack: false, weight: 1200, container: { slots: 20, maxWeight: 15000 } },
  fragile: { name: "fragile", kind: "item", stack: false, weight: 10, durability: { degradePerUse: 10 } },
});
const FORBIDDEN_ON_THE_WIRE = ["REVISION_CONFLICT", "SLOT_LOCKED", "TOO_HEAVY", "TOO_FAR", "ACCESS_DENIED", "ITEM_BROKEN", "DATABASE_UNAVAILABLE", "NOT_READY"];
const UUID = "c0f8c0f8-1234-4abc-8def-0123456789ab";
const UUID2 = "aaaaaaaa-1234-4abc-8def-0123456789ab";
const item = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });
const storedRow = (key, kind, slots, maxWeight, items = [], extra = {}) => ({
  id: "50", key, kind, characterId: null, slots, maxWeight, items, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 3, ...extra,
});
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

function makeEnv({ persistence = true, hooks = null, withHud = true, config = {} } = {}) {
  const state = {
    now: 1000000, players: new Map(), sent: [], emitted: [], hud: null, hudCalls: [], rows: new Map(), loadCalls: [], gate: null, loadError: null,
    nudges: [], writable: null, selector: null, logs: [],
  };
  state.hud = withHud ? { setHidden: (...args) => { state.hudCalls.push(args); return state.hudResult || { ok: true }; } } : null;
  const repository = {
    async loadByKey(key) {
      state.loadCalls.push(key);
      if (state.gate) await state.gate.promise;
      if (state.loadError) throw state.loadError;
      const row = state.rows.get(key);
      return row ? structuredClone(row) : null;
    },
  };
  const core = { Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id) } };
  const characters = {
    isPlaying: id => state.players.has(id),
    getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId, firstName: "Aurelia", lastName: "Thornwood", house: "Slytherin" } : null),
  };
  const send = (playerId, event, body) => {
    for (const forbidden of FORBIDDEN_ON_THE_WIRE) assert.ok(JSON.stringify(body).indexOf(`"${forbidden}"`) === -1, `${forbidden} must never reach the wire`);
    state.sent.push([playerId, event, JSON.parse(JSON.stringify(body))]);
  };
  const service = createInventoryService({
    repository, core, characters, hud: () => state.hud, clock: () => state.now, send, emit: (name, payload) => state.emitted.push([name, payload]),
    getDefinition: name => DEFS[name], logger: { error: line => state.logs.push(line) }, hooks,
    persistence: persistence ? { markDirty: key => state.nudges.push(key), writable: () => state.writable } : null,
    selectSecondary: ctx => (state.selector ? state.selector(ctx) : null), ...config,
  });
  const sentTo = (id, event) => state.sent.filter(([to, name]) => to === id && name === "ms-inventory:" + event).map(([, , body]) => body);
  // Seeds a stored player inventory (10 slots, 5000 g) and attaches the player.
  async function join(playerId, characterId, { items = [], equipment = null, slots = 10, maxWeight = 5000 } = {}) {
    const sessionId = "70" + playerId;
    state.players.set(playerId, { sessionId, characterId });
    const key = "char:" + characterId;
    state.rows.set(key, storedRow(key, "player", slots, maxWeight, items, { characterId, equipment }));
    const loaded = await service.loadInventory(key);
    assert.equal(loaded.ok, true);
    assert.deepEqual(service.attachPlayer({ playerId, sessionId, characterId, key }), { ok: true });
    service.markFlushed(key, { id: "50", version: 3 }, service.inspect(key).rev);
    state.nudges.length = 0;
    return { playerId, sessionId, characterId, key };
  }
  const stash = (key = "stash:vault", items = [], maxWeight = 1000, slots = 5) => { state.rows.set(key, storedRow(key, "stash", slots, maxWeight, items)); return key; };
  const descriptor = (key, extra = {}) => ({ key, kind: "stash", label: "Cofre", spec: { create: true, slots: 5, maxWeight: 1000 }, ...extra });
  return { service, state, join, stash, descriptor, sentTo, tick };
}
const move = (reqId, from, to, count, rev) => ({ reqId, from, to, count, rev });
const P = slot => ({ inv: "player", slot });
const S = slot => ({ inv: "secondary", slot });
const E = slot => ({ inv: "equipment", slot });
const rev = (env, key) => env.service.inspect(key).rev;
const potions = (env, key) => env.service.count(key, "potion").count;

// ---- construction ----

test("construction refuses missing collaborators and keeps persistence optional but explicit", () => {
  const ok = { repository: { loadByKey() {} }, core: { Users: { get() {}, isReady() {} } }, characters: { isPlaying() {}, getSelected() {} }, getDefinition() {}, clock: () => 1, send() {}, emit() {} };
  assert.doesNotThrow(() => createInventoryService(ok));
  for (const key of ["repository", "core", "characters", "getDefinition", "clock", "send", "emit"]) assert.throws(() => createInventoryService({ ...ok, [key]: undefined }), TypeError, key);
  assert.throws(() => createInventoryService({ ...ok, persistence: {} }), TypeError);
  assert.throws(() => createInventoryService({ ...ok, hooks: {} }), TypeError);
  assert.throws(() => createInventoryService({ ...ok, hud: {} }), TypeError);
  assert.throws(() => createInventoryService({ ...ok, selectSecondary: 1 }), TypeError);
  assert.equal(Object.isFrozen(createInventoryService(ok)), true);
});

test("without persistence the service is not operational: every mutation and open answer NOT_READY (the interlock)", async () => {
  const env = makeEnv({ persistence: false });
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  assert.equal(env.service.isOperational(), false);
  assert.equal(env.service.add(a.key, "potion", 1).code, "NOT_READY");
  assert.equal(env.service.remove(a.key, "potion", 1).code, "NOT_READY");
  assert.equal(env.service.move({ key: a.key, slot: 1 }, { key: a.key, slot: 2 }, 1).code, "NOT_READY");
  assert.equal((await env.service.open(1, a.sessionId)).code, "NOT_READY");
  assert.equal(potions(env, a.key), 5); // reads still work
});

// ---- loading and the registry ----

test("loadInventory: concurrent callers share one load, the row becomes a container with its rev, version and clean state", async () => {
  const env = makeEnv();
  const key = env.stash("stash:vault", [item(2, "potion", 4)]);
  env.state.gate = deferred();
  const first = env.service.loadInventory(key);
  const second = env.service.loadInventory(key, { create: true, slots: 99, maxWeight: 99 });
  assert.equal(env.state.loadCalls.length, 1);
  env.state.gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(a.created, false);
  assert.equal(env.state.loadCalls.length, 1);
  const view = env.service.inspect(key);
  assert.equal(view.rev, 1);
  assert.equal(view.dirty, false);
  assert.deepEqual(view.document.items, [item(2, "potion", 4)]);
  assert.equal(view.document.slots, 5); // the stored row wins over the spec
  assert.deepEqual(await env.service.loadInventory(key), { ok: true, key, token: a.token, created: false }); // already in memory: no new read
  assert.equal(env.state.loadCalls.length, 1);
  assert.equal(env.service.isLoaded(key, a.token), true);
  assert.equal(env.service.isLoaded(key, a.token + 1), false);
});

test("loadInventory: a missing row is UNKNOWN_INVENTORY unless creation is requested; a new inventory is dirty and nudges persistence", async () => {
  const env = makeEnv();
  assert.equal((await env.service.loadInventory("stash:nothing")).code, "UNKNOWN_INVENTORY");
  const made = await env.service.loadInventory("stash:nothing", { create: true, slots: 6, maxWeight: 800 });
  assert.equal(made.ok, true);
  assert.equal(made.created, true);
  assert.equal(env.service.inspect("stash:nothing").dirty, true);
  assert.deepEqual(env.state.nudges, ["stash:nothing"]);
  const dirty = env.service.snapshotDirty();
  assert.equal(dirty.length, 1);
  assert.equal(dirty[0].isNew, true);
  assert.equal(dirty[0].document.slots, 6);
  assert.equal((await env.service.loadInventory("stash:bad", { create: true, slots: 0, maxWeight: 5 })).code, "INTERNAL_ERROR"); // a bad spec is a bug, not a crash
});

test("loadInventory: invalid keys, a kind that does not match the key and an owner that does not match are refused", async () => {
  const env = makeEnv();
  for (const key of ["", "char:0", "char:x", "stash:UP", `stash:${"a".repeat(60)}`, "drop:1", "container:1", 5, null, undefined, "other:1"]) assert.equal((await env.service.loadInventory(key)).code, "INVALID_INPUT", String(key));
  assert.equal((await env.service.loadInventory("char:5", "not an object")).code, "INVALID_INPUT");
  assert.equal(kindOfKey("char:12"), "player");
  assert.equal(kindOfKey("stash:vault:char:12"), "stash");
  assert.equal(kindOfKey(`container:${UUID}`), "container");
  assert.equal(kindOfKey(`drop:${UUID}`), "drop");
  env.state.rows.set("char:5", storedRow("char:5", "stash", 5, 5));
  assert.equal((await env.service.loadInventory("char:5")).reason, "KIND_MISMATCH");
  env.state.rows.set("char:6", storedRow("char:6", "player", 5, 5, [], { characterId: "7" }));
  assert.equal((await env.service.loadInventory("char:6")).reason, "OWNER_MISMATCH");
  assert.equal(env.service.inspect("char:5").ok, false);
});

test("loadInventory: database unavailability is DATABASE_UNAVAILABLE, any other failure INTERNAL_ERROR, and nothing stays registered", async () => {
  const env = makeEnv();
  for (const error of [{ kind: "NOT_READY" }, { kind: "CONNECTION" }, { kind: "TIMEOUT" }, { code: "SQL_UNAVAILABLE" }]) {
    env.state.loadError = error;
    assert.equal((await env.service.loadInventory("stash:vault")).code, "DATABASE_UNAVAILABLE");
  }
  env.state.loadError = Object.assign(new Error("secret driver text"), { code: "SOMETHING" });
  assert.equal((await env.service.loadInventory("stash:vault")).code, "INTERNAL_ERROR");
  assert.ok(env.state.logs.some(line => line.includes("SOMETHING")));
  assert.ok(!env.state.logs.join("\n").includes("secret driver text"));
  assert.equal(env.service.inspect("stash:vault").ok, false);
  env.state.loadError = null;
  env.stash();
  assert.equal((await env.service.loadInventory("stash:vault")).ok, true); // the failed load left no stale promise behind
});

test("a stored document the container model rejects (slot above the stored slots) is a clear, logged, non-cached error left to the lifecycle", async () => {
  const env = makeEnv();
  env.state.rows.set("char:9", storedRow("char:9", "player", 10, 5000, [item(11, "potion", 1)], { characterId: "9" }));
  const result = await env.service.loadInventory("char:9");
  assert.equal(result.ok, false);
  assert.equal(result.code, "INTERNAL_ERROR");
  assert.equal(result.reason, "CONTAINER_INVALID");
  assert.equal(result.detail, "ITEM_SLOT_INVALID");
  assert.equal(env.service.inspect("char:9").ok, false);
  assert.equal(env.state.logs.filter(line => line.includes("char:9") && line.includes("ITEM_SLOT_INVALID")).length, 1);
  await env.service.loadInventory("char:9");
  assert.equal(env.state.logs.filter(line => line.includes("ITEM_SLOT_INVALID")).length, 1, "the log line is throttled");
  env.state.now += 61000;
  await env.service.loadInventory("char:9");
  assert.equal(env.state.logs.filter(line => line.includes("ITEM_SLOT_INVALID")).length, 2);
});

test("unloadInventory and sweep: an idle clean stash leaves memory after 5 minutes; dirty, viewed, locked and player inventories stay", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const clean = env.stash("stash:clean");
  const busy = env.stash("stash:busy");
  const locked = env.stash("stash:locked", [item(1, "potion", 1)]);
  await env.service.loadInventory(clean); await env.service.loadInventory(busy); await env.service.loadInventory(locked);
  await env.service.loadInventory("stash:fresh", { create: true, slots: 3, maxWeight: 100 }); // dirty
  const lock = env.service.lockSlot(locked, 1);
  env.state.selector = () => env.descriptor(busy);
  assert.equal((await env.service.open(1, a.sessionId)).ok, true);
  env.state.now += UNLOAD_IDLE_MS - 1;
  assert.deepEqual(env.service.sweep(), []);
  env.state.now += 1;
  assert.deepEqual(env.service.sweep(), [clean]);
  assert.equal(env.service.inspect(clean).ok, false);
  for (const key of [busy, locked, "stash:fresh", a.key]) assert.equal(env.service.inspect(key).ok, true, key);
  assert.equal(env.service.unloadInventory(busy).code, "BUSY");
  assert.equal(env.service.unloadInventory(locked).code, "BUSY");
  lock.release();
  assert.equal(env.service.unloadInventory(locked).unloaded, true);
  assert.deepEqual(env.service.unloadInventory("stash:nothing"), { ok: true, unloaded: false });
  assert.equal(env.service.unloadInventory(a.key).code, "BUSY"); // the owner is a viewer while open
});

// ---- atomic mutations, revisions, dirty marks ----

test("a multi-inventory move touches both inventories in one synchronous step: both revs rise, both dirty, both viewers hear it", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const key = env.stash("stash:vault", [item(1, "potion", 2)], 5000);
  env.state.selector = () => env.descriptor(key);
  await env.service.open(1, a.sessionId);
  const own = rev(env, a.key), other = rev(env, key);
  env.state.sent.length = 0;
  const result = env.service.moveFromClient(1, a.sessionId, move("r1", P(1), S(1), 3, own));
  assert.equal(typeof result.then, "undefined", "the mutation is synchronous: no promise");
  assert.equal(result.ok, true);
  assert.equal(result.op, "merge");
  assert.equal(potions(env, a.key), 2);
  assert.equal(potions(env, key), 5); // already applied when the call returned
  assert.equal(rev(env, a.key), own + 1);
  assert.equal(rev(env, key), other + 1);
  assert.equal(env.service.inspect(a.key).dirty, true);
  assert.equal(env.service.inspect(key).dirty, true);
  assert.deepEqual(env.state.nudges.sort(), [a.key, key].sort());
  assert.deepEqual(env.sentTo(1, "update").sort((x, y) => x.inv.localeCompare(y.inv)), [
    { inv: "player", rev: own + 1, slots: [{ slot: 1, item: { name: "potion", count: 2, metadata: {} } }] },
    { inv: "secondary", rev: other + 1, slots: [{ slot: 1, item: { name: "potion", count: 5, metadata: {} } }] },
  ]);
  assert.equal(env.service.snapshotDirty().length, 2);
});

test("a stale revision is refused without side effects: no change, no rev bump, no dirty mark, no update", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  await env.service.open(1, a.sessionId);
  const current = rev(env, a.key);
  env.state.sent.length = 0;
  const refused = env.service.moveFromClient(1, a.sessionId, move("r", P(1), P(2), 5, current - 1));
  assert.equal(refused.code, "REVISION_CONFLICT");
  assert.equal(toWire(refused.code), "STALE");
  assert.equal(rev(env, a.key), current);
  assert.equal(env.service.inspect(a.key).dirty, false);
  assert.deepEqual(env.state.nudges, []);
  assert.deepEqual(env.sentTo(1, "update"), []);
  assert.equal(env.service.getSlot(a.key, 1).item.count, 5);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("r", P(1), P(2), 5, current + 1)).code, "REVISION_CONFLICT"); // a rev from the future is refused too
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("r", P(1), P(2), 5, current)).ok, true);
});

test("concurrent API and client moves on one slot never duplicate: exactly one wins, the rest are REVISION_CONFLICT (service) / STALE (wire)", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const key = env.stash("stash:vault", [], 5000);
  env.state.selector = () => env.descriptor(key);
  await env.service.open(1, a.sessionId);
  const at = rev(env, a.key);
  const total = () => potions(env, a.key) + potions(env, key);
  const outcomes = [
    env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 5, at)),
    env.service.moveFromClient(1, a.sessionId, move("b", P(1), S(1), 5, at)), // a give-like move out of the same slot
    env.service.add(a.key, "potion", 3, undefined, 1, { expectedRev: at }),
  ];
  assert.deepEqual(outcomes.map(result => result.ok), [true, false, false]);
  assert.deepEqual(outcomes.slice(1).map(result => result.code), ["REVISION_CONFLICT", "REVISION_CONFLICT"]);
  assert.deepEqual(outcomes.slice(1).map(result => toWire(result.code)), ["STALE", "STALE"]);
  assert.equal(total(), 5);
});

test("an API add that waits for a stash load while a client move runs applies afterwards: the sum is exactly before plus added", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const key = env.stash("stash:vault", [item(1, "potion", 1)], 5000);
  await env.service.open(1, a.sessionId);
  env.state.gate = deferred();
  const pending = env.service.withLoaded([{ key }], { playerId: 1, sessionId: a.sessionId }, () => env.service.add(key, "potion", 2));
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 5, rev(env, a.key))).ok, true);
  env.state.gate.resolve();
  assert.equal((await pending).ok, true);
  assert.equal(potions(env, a.key) + potions(env, key), 5 + 1 + 2);
});

test("withLoaded re-validates after the await: an ended session is SESSION_MISMATCH and fn never runs; an unloaded inventory is UNKNOWN_INVENTORY", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const key = env.stash();
  env.state.gate = deferred();
  let ran = 0;
  const ended = env.service.withLoaded([{ key }], { playerId: 1, sessionId: a.sessionId }, () => { ran += 1; return { ok: true }; });
  env.state.players.delete(1); // the session ends while the stash is being loaded
  env.state.gate.resolve();
  assert.equal((await ended).code, "SESSION_MISMATCH");
  assert.equal(ran, 0);
  env.state.gate = null;
  const gone = env.service.withLoaded([{ key: "stash:other" }, { key }], null, () => { ran += 1; return { ok: true }; });
  assert.equal((await gone).code, "UNKNOWN_INVENTORY"); // stash:other has no row and no create spec
  assert.equal((await env.service.withLoaded("nope", null, () => 1)).code, "INVALID_INPUT");
  assert.equal((await env.service.withLoaded([{ key }], null, () => ({ ok: true, ran: true }))).ran, true);
  assert.equal(ran, 0);
});

// ---- wire codes of refused moves ----

test("refused moves keep the service codes that map to the wire codes WEIGHT, NO_SPACE, WRONG_SLOT and CLOSED, and change nothing", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 4), item(2, "letter"), item(3, "scarf")] });
  const key = env.stash("stash:vault", [item(1, "letter"), item(2, "letter"), item(3, "letter"), item(4, "letter"), item(5, "letter")], 1000, 5);
  env.state.selector = () => env.descriptor(key);
  await env.service.open(1, a.sessionId);
  const before = JSON.stringify([env.service.inspect(a.key).document, env.service.inspect(key).document]);
  const heavy = env.service.moveFromClient(1, a.sessionId, move("a", P(1), S(1), 4, rev(env, a.key))); // swap needs a whole row: 4 potions into a letter slot
  assert.equal(heavy.code, "TOO_HEAVY");
  assert.equal(toWire(heavy.code), "WEIGHT");
  const full = env.service.moveFromClient(1, a.sessionId, move("b", P(1), S(2), 2, rev(env, a.key))); // a split onto an occupied slot: there is no slot for the rest
  assert.equal(full.code, "NO_SPACE");
  assert.equal(toWire(full.code), "NO_SPACE");
  const wrong = env.service.moveFromClient(1, a.sessionId, move("c", P(3), E("Head"), 1, rev(env, a.key)));
  assert.equal(wrong.code, "WRONG_SLOT");
  assert.equal(toWire(wrong.code), "WRONG_SLOT");
  env.state.selector = null;
  const guarded = makeEnv();
  const g = await guarded.join(1, "11", { items: [item(1, "potion", 1)] });
  const far = guarded.stash("stash:far", [], 5000);
  guarded.state.selector = () => guarded.descriptor(far, { guard: () => guarded.state.guard || null });
  assert.equal((await guarded.service.open(1, g.sessionId)).ok, true);
  guarded.state.guard = "TOO_FAR"; // the player walked out of range
  const out = guarded.service.moveFromClient(1, g.sessionId, move("d", P(1), S(1), 1, rev(guarded, g.key)));
  assert.equal(out.code, "TOO_FAR");
  assert.equal(toWire(out.code), "CLOSED");
  assert.equal(guarded.service.getSlot(g.key, 1).item.count, 1);
  assert.equal(before, JSON.stringify([env.service.inspect(a.key).document, env.service.inspect(key).document]));
});

test("a guard that throws or answers a code refuses the move as CLOSED, and a move with the UI closed is ACCESS_DENIED", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 1)] });
  const key = env.stash("stash:vault", [], 5000);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 1, 1)).code, "ACCESS_DENIED"); // not open
  let mode = null;
  env.state.selector = () => env.descriptor(key, { guard: () => { if (mode === "throw") throw new Error("x"); return mode; } });
  await env.service.open(1, a.sessionId);
  mode = "throw";
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", P(1), S(1), 1, rev(env, a.key))).code, "ACCESS_DENIED");
  mode = "ACCESS_DENIED";
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("c", P(1), S(1), 1, rev(env, a.key))).code, "ACCESS_DENIED");
  mode = null;
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("d", P(1), S(1), 1, rev(env, a.key))).ok, true);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("e", S(1), P(1), 1, rev(env, key))).ok, true); // the source rev is the SECONDARY's
});

test("a move that names the secondary when none is open is ACCESS_DENIED; a slot above the real slot count is INVALID_INPUT", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 1)] });
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), S(1), 1, rev(env, a.key))).code, "ACCESS_DENIED");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", P(1), P(11), 1, rev(env, a.key))).code, "INVALID_INPUT");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("c", P(1), P(1), 1, rev(env, a.key))).code, "INVALID_INPUT");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("d", P(5), P(6), 1, rev(env, a.key))).code, "INSUFFICIENT_COUNT");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("e", P(1), P(2), 9, rev(env, a.key))).code, "INSUFFICIENT_COUNT");
});

// ---- equipment ----

test("equip and unequip change only the authoritative state, synchronously, with one rev bump and updates for the grid and the body", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "outfit"), item(2, "scarf")] });
  await env.service.open(1, a.sessionId);
  const at = rev(env, a.key);
  env.state.sent.length = 0;
  const result = env.service.moveFromClient(1, a.sessionId, move("a", P(1), E("Outfit"), 1, at));
  assert.equal(result.ok, true);
  assert.equal(result.op, "equip");
  assert.equal(typeof result.then, "undefined");
  assert.equal(env.service.getSlot(a.key, "Outfit").item.name, "outfit");
  assert.equal(env.service.getSlot(a.key, 1).item, null);
  assert.equal(rev(env, a.key), at + 1, "the equipment shares the player's rev: one bump for the whole move");
  assert.deepEqual(env.sentTo(1, "update"), [
    { inv: "player", rev: at + 1, slots: [{ slot: 1, item: null }] },
    { inv: "equipment", rev: at + 1, slots: [{ slot: "Outfit", item: { name: "outfit", count: 1, metadata: {} } }] },
  ]);
  assert.equal(env.service.inspect(a.key).document.items.length, 1);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", E("Outfit"), P(5), 1, at + 1)).op, "unequip");
  assert.equal(env.service.getSlot(a.key, "Outfit").item, null);
  assert.equal(env.service.getSlot(a.key, 5).item.name, "outfit");
});

test("worn gear never counts toward the weight and swapping a worn piece returns the old one to the grid", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "cloak"), item(2, "potion", 16)], equipment: { Back: { name: "cloak", metadata: {} } }, maxWeight: 5000 });
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), E("Back"), 1, rev(env, a.key))).op, "equip"); // swap: the worn cloak goes to slot 1
  assert.equal(env.service.getSlot(a.key, 1).item.name, "cloak");
  assert.equal(env.service.getSlot(a.key, "Back").item.name, "cloak");
});

test("gear moves only between the player's own bag and the body: any other route is WRONG_SLOT", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "scarf")], equipment: { Neck: { name: "scarf", metadata: {} } } });
  const key = env.stash("stash:vault", [item(1, "scarf")], 5000);
  env.state.selector = () => env.descriptor(key);
  await env.service.open(1, a.sessionId);
  const at = () => rev(env, a.key);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", S(1), E("Neck"), 1, rev(env, key))).code, "WRONG_SLOT"); // equip straight from the stash
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", E("Neck"), S(2), 1, at())).code, "WRONG_SLOT"); // unequip straight into the stash
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("c", E("Neck"), E("Head"), 1, at())).code, "WRONG_SLOT");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("d", P(1), E("Head"), 1, at())).code, "WRONG_SLOT"); // a scarf is not a head piece
  assert.equal(env.service.getSlot(a.key, "Neck").item.name, "scarf");
  assert.equal(env.service.getSlot(key, 1).item.name, "scarf");
});

// ---- locks ----

test("a locked slot refuses moves, removals and same-item adds as SLOT_LOCKED (wire STALE) until released; locks never leak across a reload", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "letter")] });
  await env.service.open(1, a.sessionId);
  const lock = env.service.lockSlot(a.key, 1);
  assert.equal(lock.ok, true);
  assert.equal(env.service.lockSlot(a.key, 1).code, "SLOT_LOCKED");
  assert.equal(env.service.lockSlot(a.key, 99).code, "INVALID_INPUT");
  assert.equal(env.service.lockSlot("stash:none", 1).code, "UNKNOWN_INVENTORY");
  const at = rev(env, a.key);
  const locked = [
    env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(3), 5, at)),
    env.service.moveFromClient(1, a.sessionId, move("b", P(2), P(1), 1, at)), // into the locked slot
    env.service.remove(a.key, "potion", 1),
    env.service.add(a.key, "potion", 1),
    env.service.add(a.key, "potion", 1, undefined, 1),
    env.service.setMetadata(a.key, 1, {}),
  ];
  assert.deepEqual(locked.map(result => result.code), Array(6).fill("SLOT_LOCKED"));
  assert.equal(toWire("SLOT_LOCKED"), "STALE");
  assert.equal(rev(env, a.key), at);
  assert.equal(env.service.add(a.key, "letter", 1).ok, true, "another item still goes to a free slot");
  lock.release(); lock.release();
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("c", P(1), P(3), 5, rev(env, a.key))).ok, true);
  const second = env.service.lockSlot(a.key, 3);
  env.service.close(1, a.sessionId);
  env.service.markFlushed(a.key, { id: "50", version: 4 }, rev(env, a.key));
  second.release();
  assert.equal(env.service.unloadInventory(a.key).unloaded, true);
});

// ---- persistence gate and hooks ----

test("the write gate refuses every mutation with its code while reads and the open UI keep working", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 2)] });
  await env.service.open(1, a.sessionId);
  env.state.writable = "DATABASE_UNAVAILABLE";
  const refused = [
    env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 1, rev(env, a.key))),
    env.service.add(a.key, "potion", 1), env.service.remove(a.key, "potion", 1), env.service.setDurability(a.key, 1, 5),
  ];
  assert.deepEqual(refused.map(result => result.code), Array(4).fill("DATABASE_UNAVAILABLE"));
  assert.equal(toWire("DATABASE_UNAVAILABLE"), "OFFLINE");
  assert.equal(potions(env, a.key), 2);
  assert.equal(env.service.inspect(a.key).dirty, false);
  assert.equal((await env.service.open(1, a.sessionId)).ok, true); // already open: a refresh is still served
  env.state.writable = "NOT_A_CODE";
  assert.equal(env.service.add(a.key, "potion", 1).code, "DATABASE_UNAVAILABLE");
  env.state.writable = null;
  assert.equal(env.service.add(a.key, "potion", 1).ok, true);
});

test("a veto hook leaves the state unchanged (move, equip, create, remove, open); a throwing hook is a veto with one throttled log", async () => {
  const seen = [];
  let verdict = false;
  const hooks = { check: (event, ctx) => { seen.push([event, ctx]); if (verdict === "throw") throw new Error("boom"); return verdict; } };
  const env = makeEnv({ hooks });
  const a = await env.join(1, "11", { items: [item(1, "potion", 2), item(2, "scarf")] });
  const before = JSON.stringify(env.service.inspect(a.key).document);
  assert.equal((await env.service.open(1, a.sessionId)).code, "VETOED");
  verdict = true;
  assert.equal((await env.service.open(1, a.sessionId)).ok, true);
  verdict = false;
  const at = rev(env, a.key);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(3), 1, at)).code, "VETOED");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", P(2), E("Neck"), 1, at)).code, "VETOED");
  assert.equal(env.service.add(a.key, "potion", 1).code, "VETOED");
  assert.equal(env.service.remove(a.key, "potion", 1).code, "VETOED");
  assert.deepEqual(seen.map(([event]) => event), ["open", "open", "move", "equip", "create", "remove"]);
  assert.equal(seen[2][1].name, "potion");
  assert.deepEqual(seen[2][1].from, { key: a.key, slot: 1 });
  assert.equal(JSON.stringify(env.service.inspect(a.key).document), before);
  assert.equal(rev(env, a.key), at);
  assert.equal(env.service.inspect(a.key).dirty, false);
  verdict = "throw";
  assert.equal(env.service.add(a.key, "potion", 1).code, "VETOED");
  assert.equal(env.service.add(a.key, "potion", 1).code, "VETOED");
  assert.equal(env.state.logs.filter(line => line.includes("create hook threw")).length, 1);
  assert.equal(env.service.setMetadata(a.key, 2, { label: "x" }).ok, true, "metadata changes have no veto event in the plan");
  verdict = undefined; // only an explicit false vetoes
  assert.equal(env.service.add(a.key, "potion", 1).ok, true);
});

// ---- open, close, HUD ----

test("open sends the full snapshot, hides the HUD once through the server and emits ms:inventoryOpened; opening again only refreshes", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 3, { label: "Poção forte" }), item(4, "letter")], equipment: { Neck: { name: "scarf", metadata: { durability: 80 } } } });
  assert.deepEqual(await env.service.open(1, a.sessionId), { ok: true });
  assert.deepEqual(env.sentTo(1, "opened"), [{
    player: {
      slots: 10, maxWeight: 5000, rev: 1, label: "Aurelia Thornwood",
      items: [item(1, "potion", 3, { label: "Poção forte" }), item(4, "letter")],
      equipment: { Neck: { name: "scarf", metadata: { durability: 80 } } },
    },
    secondary: null,
  }]);
  assert.deepEqual(env.state.hudCalls, [[1, "ms-inventory", true, { sessionId: a.sessionId }]]);
  assert.deepEqual(env.state.emitted, [["ms:inventoryOpened", { playerId: 1, sessionId: a.sessionId, characterId: "11", secondary: null }]]);
  assert.deepEqual(await env.service.open(1, a.sessionId), { ok: true, refreshed: true });
  assert.equal(env.sentTo(1, "opened").length, 2);
  assert.equal(env.state.hudCalls.length, 1);
  assert.equal(env.state.emitted.length, 1);
});

test("the snapshot carries only occupied gear slots, no label when the character has no name, and a Ground without a weight limit as null", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const ground = env.stash("stash:ground", [item(1, "potion", 2)], 1000000, 30);
  env.state.selector = () => env.descriptor(ground, { kind: "ground", label: "Chão", unlimitedWeight: true });
  await env.service.open(1, a.sessionId);
  const [opened] = env.sentTo(1, "opened");
  assert.deepEqual(opened.player.equipment, {});
  assert.deepEqual(opened.secondary, { key: ground, kind: "ground", label: "Chão", slots: 30, maxWeight: null, items: [item(1, "potion", 2)], rev: 1 });
  const named = makeEnv();
  const b = await named.join(2, "12");
  const stashKey = named.stash("stash:vault");
  named.state.selector = () => named.descriptor(stashKey);
  await named.service.open(2, b.sessionId);
  assert.equal(named.sentTo(2, "opened")[0].secondary.maxWeight, 1000);
});

test("close gives the HUD back exactly once, sends closed { reason } through the code table and emits ms:inventoryClosed once per open", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  await env.service.open(1, a.sessionId);
  assert.deepEqual(env.service.close(1, a.sessionId), { ok: true });
  assert.deepEqual(env.service.close(1, a.sessionId), { ok: true }); // idempotent
  assert.deepEqual(env.sentTo(1, "closed"), [{ reason: "CLOSED" }]);
  assert.deepEqual(env.state.hudCalls.map(call => call[2]), [true, false]);
  assert.deepEqual(env.state.emitted.map(([name]) => name), ["ms:inventoryOpened", "ms:inventoryClosed"]);
  assert.deepEqual(env.state.emitted[1][1], { playerId: 1, sessionId: a.sessionId, characterId: "11", secondary: null, reason: "CLIENT" });
  await env.service.open(1, a.sessionId); // reopens: hidden again, a second pair of events
  assert.deepEqual(env.state.hudCalls.map(call => call[2]), [true, false, true]);
});

for (const [path, run, wire] of [
  ["ms-inventory:close", (env, a) => env.service.close(1, a.sessionId), "CLOSED"],
  ["player death", (env, a) => env.service.close(1, a.sessionId, "DEAD"), "DEAD"],
  ["session end", (env, a) => { env.state.players.delete(1); return env.service.sessionEnded(a.sessionId); }, "SESSION_MISMATCH"],
  ["disconnect", (env) => env.service.detachPlayer(1, "DISCONNECT"), "SESSION_MISMATCH"],
  ["resource stop of ms-inventory", (env) => env.service.shutdown("STOPPED"), "OFFLINE"],
]) {
  test(`HUD is returned exactly once on the close path: ${path}`, async () => {
    const env = makeEnv();
    const a = await env.join(1, "11");
    await env.service.open(1, a.sessionId);
    run(env, a);
    run(env, a); // a second trigger of any other path must not give it back twice
    env.service.detachPlayer(1, "DISCONNECT");
    env.service.shutdown("STOPPED");
    assert.deepEqual(env.state.hudCalls.map(call => call[2]), [true, false]);
    assert.deepEqual(env.state.hudCalls[1], [1, "ms-inventory", false, { sessionId: a.sessionId }]);
    assert.deepEqual(env.sentTo(1, "closed").map(body => body.reason), [wire]);
    assert.equal(env.state.emitted.filter(([name]) => name === "ms:inventoryClosed").length, 1);
  });
}

test("ms-hud absent, throwing or refusing never breaks the inventory, and a hide that was refused is not 'given back'", async () => {
  const absent = makeEnv({ withHud: false });
  const a = await absent.join(1, "11", { items: [item(1, "potion", 1)] });
  assert.equal((await absent.service.open(1, a.sessionId)).ok, true);
  assert.equal(absent.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 1, 1)).ok, true);
  assert.equal(absent.service.close(1, a.sessionId).ok, true);
  const broken = makeEnv();
  const b = await broken.join(1, "11");
  broken.state.hud = { setHidden() { throw new Error("hud exploded"); } };
  assert.equal((await broken.service.open(1, b.sessionId)).ok, true);
  assert.equal(broken.service.close(1, b.sessionId).ok, true);
  assert.ok(broken.state.logs.some(line => line.includes("Hud.setHidden failed")));
  const refusing = makeEnv();
  const c = await refusing.join(1, "11");
  refusing.state.hudResult = { ok: false, code: "NO_HUD" };
  await refusing.service.open(1, c.sessionId);
  refusing.service.close(1, c.sessionId);
  assert.equal(refusing.state.hudCalls.length, 1, "nothing was hidden, so nothing is given back");
  const noMethod = makeEnv();
  noMethod.state.hud = {};
  const d = await noMethod.join(1, "11");
  assert.equal((await noMethod.service.open(1, d.sessionId)).ok, true);
});

// ---- staleness ----

test("the session ends while a stash is being loaded for open: SESSION_MISMATCH, nothing is shown, hidden or left viewing", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const key = env.stash();
  env.state.selector = () => env.descriptor(key);
  env.state.gate = deferred();
  const opening = env.service.open(1, a.sessionId);
  await env.tick();
  env.state.players.delete(1);
  env.state.gate.resolve();
  assert.equal((await opening).code, "SESSION_MISMATCH");
  assert.deepEqual(env.sentTo(1, "opened"), []);
  assert.deepEqual(env.state.hudCalls, []);
  assert.deepEqual(env.state.emitted, []);
  assert.equal(env.service.unloadInventory(key).unloaded, true); // no viewer was registered
});

test("a close, a disconnect or a reused playerId during an async open cancels it; a stale session id never reaches the record", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 1)] });
  const key = env.stash();
  env.state.selector = () => env.descriptor(key);
  env.state.gate = deferred();
  const first = env.service.open(1, a.sessionId);
  await env.tick();
  env.service.close(1, a.sessionId); // the player closes before the open finished
  env.state.gate.resolve();
  assert.equal((await first).code, "SESSION_MISMATCH");
  assert.deepEqual(env.state.hudCalls, []);
  env.state.gate = null;
  assert.equal((await env.service.open(1, a.sessionId)).ok, true); // and a fresh open works
  // player 1 leaves and another character connects with the same playerId
  env.state.players.set(1, { sessionId: "NEW", characterId: "12" });
  env.state.rows.set("char:12", storedRow("char:12", "player", 10, 5000, [item(1, "letter")], { characterId: "12" }));
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 1, 1)).code, "SESSION_MISMATCH"); // the old record is dropped, its HUD returned
  assert.deepEqual(env.state.hudCalls.map(call => call[2]), [true, false]);
  assert.equal((await env.service.loadInventory("char:12")).ok, true);
  assert.deepEqual(env.service.attachPlayer({ playerId: 1, sessionId: "NEW", characterId: "12", key: "char:12" }), { ok: true });
  assert.equal((await env.service.open(1, "NEW")).ok, true);
  assert.equal(env.sentTo(1, "opened").at(-1).player.items[0].name, "letter", "the new character sees its own inventory only");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", P(1), P(2), 1, 1)).code, "SESSION_MISMATCH");
});

test("attachPlayer refuses a wrong shape, a stale session, a foreign character and an inventory that is not loaded; a reused id closes the old record", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.attachPlayer().code, "INVALID_INPUT");
  assert.equal(env.service.attachPlayer({ playerId: "1", sessionId: "x", characterId: "11", key: a.key }).code, "INVALID_INPUT");
  assert.equal(env.service.attachPlayer({ playerId: 1, sessionId: "x", characterId: "11", key: a.key }).code, "SESSION_MISMATCH");
  assert.equal(env.service.attachPlayer({ playerId: 1, sessionId: a.sessionId, characterId: "11", key: "char:77" }).code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.attachPlayer({ playerId: 1, sessionId: a.sessionId, characterId: "99", key: a.key }).code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.attachPlayer({ playerId: 1, sessionId: a.sessionId, characterId: "11", key: env.stash() }).code, "UNKNOWN_INVENTORY");
  assert.deepEqual(env.service.attachPlayer({ playerId: 1, sessionId: a.sessionId, characterId: "11", key: a.key }), { ok: true }); // same session again: replaces the record
  assert.deepEqual(env.state.hudCalls.map(call => call[2]), [true, false]);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(2), 1, 1)).code, "ACCESS_DENIED"); // the new record is not open
});

// ---- secondary ----

test("open with a secondary loads it first, validates the descriptor and registers the viewer; a refusing guard or hook leaves nothing open", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const key = env.stash("stash:vault", [item(1, "potion", 2)], 5000);
  for (const bad of [{ key: "nope", kind: "stash", label: "x" }, { key, kind: "pile", label: "x" }, { key, kind: "stash", label: "" }, { key: a.key, kind: "stash", label: "x" },
    { key, kind: "stash", label: "x", guard: 1 }, { key, kind: "stash", label: "x", unlimitedWeight: "yes" }, "string"]) {
    env.state.selector = () => bad;
    assert.equal((await env.service.open(1, a.sessionId)).code, "INTERNAL_ERROR", JSON.stringify(bad));
  }
  assert.deepEqual(env.state.hudCalls, []);
  env.state.selector = () => { throw new Error("selector down"); };
  assert.equal((await env.service.open(1, a.sessionId)).code, "INTERNAL_ERROR");
  env.state.selector = () => env.descriptor(key, { guard: () => "TOO_FAR" });
  assert.equal((await env.service.open(1, a.sessionId)).code, "TOO_FAR");
  assert.deepEqual(env.state.hudCalls, []);
  assert.equal(env.service.unloadInventory(key).unloaded, true); // the refused open left no viewer
  env.state.selector = () => env.descriptor(key);
  env.state.rows.delete(key);
  assert.equal((await env.service.open(1, a.sessionId)).ok, true); // the descriptor's spec creates it
  assert.equal(env.sentTo(1, "opened").at(-1).secondary.key, key);
  assert.deepEqual(env.state.emitted.at(-1)[1].secondary, { key, kind: "stash" });
  env.state.rows.set("stash:down", storedRow("stash:down", "stash", 5, 5));
  env.state.loadError = { kind: "TIMEOUT" };
  env.service.close(1, a.sessionId);
  env.state.selector = () => env.descriptor("stash:down", { spec: undefined });
  assert.equal((await env.service.open(1, a.sessionId)).code, "DATABASE_UNAVAILABLE");
});

test("secondary:close returns to the Ground: the selector is asked to prefer it, the viewer is released and a fresh snapshot is sent", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const stashKey = env.stash("stash:vault", [], 5000);
  const groundKey = env.stash("stash:ground", [item(1, "potion", 1)], 1000000, 30);
  const asked = [];
  env.state.selector = ctx => { asked.push(ctx.preferGround); return ctx.preferGround ? env.descriptor(groundKey, { kind: "ground", label: "Chão", unlimitedWeight: true }) : env.descriptor(stashKey); };
  await env.service.open(1, a.sessionId);
  assert.deepEqual(await env.service.closeSecondary(1, a.sessionId), { ok: true });
  assert.deepEqual(asked, [false, true]);
  const [, second] = env.sentTo(1, "opened");
  assert.equal(second.secondary.kind, "ground");
  assert.equal(second.secondary.maxWeight, null);
  assert.equal(env.service.unloadInventory(stashKey).unloaded, true, "the stash has no viewer any more");
  assert.equal(env.state.hudCalls.length, 1, "the HUD stays hidden: the inventory is still open");
  env.state.selector = null;
  assert.deepEqual(await env.service.closeSecondary(1, a.sessionId), { ok: true });
  assert.equal(env.sentTo(1, "opened").at(-1).secondary, null);
  env.service.close(1, a.sessionId);
  assert.equal((await env.service.closeSecondary(1, a.sessionId)).code, "ACCESS_DENIED");
  assert.equal((await env.service.closeSecondary(1, "bad")).code, "SESSION_MISMATCH");
});

test("secondary:close while the replacement loads is cancelled by a close or an ended session", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11");
  const ground = env.stash("stash:ground", [], 1000000, 30);
  env.state.selector = ctx => (ctx.preferGround ? env.descriptor(ground, { kind: "ground", label: "Chão" }) : null);
  await env.service.open(1, a.sessionId);
  env.state.gate = deferred();
  const closing = env.service.closeSecondary(1, a.sessionId);
  await env.tick();
  env.service.close(1, a.sessionId);
  env.state.gate.resolve();
  assert.equal((await closing).code, "SESSION_MISMATCH");
  assert.equal(env.sentTo(1, "opened").length, 1);
  assert.deepEqual(env.state.hudCalls.map(call => call[2]), [true, false]);
});

test("every viewer of an inventory hears its updates; a viewer of a player inventory as a secondary gets the new rev even for a worn-gear change", async () => {
  const env = makeEnv();
  const owner = await env.join(1, "11", { items: [item(1, "scarf"), item(2, "potion", 2)] });
  const watcher = await env.join(2, "12");
  env.state.selector = ctx => (ctx.playerId === 2 ? env.descriptor(owner.key, { kind: "search", label: "Revistar" }) : null);
  await env.service.open(1, owner.sessionId);
  await env.service.open(2, watcher.sessionId);
  env.state.sent.length = 0;
  const at = rev(env, owner.key);
  assert.equal(env.service.moveFromClient(1, owner.sessionId, move("a", P(1), E("Neck"), 1, at)).ok, true);
  assert.deepEqual(env.sentTo(1, "update").map(body => body.inv), ["player", "equipment"]);
  assert.deepEqual(env.sentTo(2, "update"), [{ inv: "secondary", rev: at + 1, slots: [{ slot: 1, item: null }] }]);
  env.state.sent.length = 0;
  assert.equal(env.service.moveFromClient(1, owner.sessionId, move("b", E("Neck"), E("Neck"), 1, at + 1)).code, "WRONG_SLOT");
  assert.equal(env.service.setMetadata(owner.key, "Neck", { label: "Verde" }).ok, true);
  assert.deepEqual(env.sentTo(2, "update"), [{ inv: "secondary", rev: at + 2, slots: [] }]);
  assert.deepEqual(env.sentTo(1, "update"), [{ inv: "equipment", rev: at + 2, slots: [{ slot: "Neck", item: { name: "scarf", count: 1, metadata: { label: "Verde" } } }] }]);
  // the watcher moves an item out of the searched inventory (stealing): the owner hears it as a grid update
  env.state.sent.length = 0;
  assert.equal(env.service.moveFromClient(2, watcher.sessionId, move("c", S(2), P(1), 2, at + 2)).ok, true);
  assert.equal(env.sentTo(1, "update")[0].inv, "player");
  assert.equal(potions(env, watcher.key), 2);
  assert.equal(potions(env, owner.key), 0);
});

// ---- orphans, nesting, metadata (the pure model's decisions surface through the service) ----

test("orphan items cannot move, merge or split through the service, and the inventory stays unchanged", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "ghost", 3), item(2, "potion", 1)] });
  await env.service.open(1, a.sessionId);
  const before = JSON.stringify(env.service.inspect(a.key).document);
  const at = rev(env, a.key);
  for (const request of [move("a", P(1), P(5), 3, at), move("b", P(1), P(5), 1, at), move("c", P(2), P(1), 1, at), move("d", P(1), E("Head"), 1, at)]) {
    assert.equal(env.service.moveFromClient(1, a.sessionId, request).code, request.to.inv === "equipment" ? "UNKNOWN_ITEM" : "UNKNOWN_ITEM");
  }
  assert.equal(JSON.stringify(env.service.inspect(a.key).document), before);
  assert.equal(rev(env, a.key), at);
  assert.equal(env.service.remove(a.key, "ghost", 3).ok, true, "the admin path can still remove an orphan");
});

test("containers never nest: a backpack moved into a container inventory is CONTAINER_NESTING", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "backpack", 1, { container: UUID })] });
  const key = `container:${UUID2}`;
  env.state.rows.set(key, storedRow(key, "container", 5, 5000));
  env.state.selector = () => env.descriptor(key, { kind: "container", label: "Mochila" });
  await env.service.open(1, a.sessionId);
  const result = env.service.moveFromClient(1, a.sessionId, move("a", P(1), S(1), 1, rev(env, a.key)));
  assert.equal(result.code, "CONTAINER_NESTING");
  assert.equal(env.service.getSlot(a.key, 1).item.name, "backpack");
  const allow = await env.service.loadInventory("container:" + "bbbbbbbb-1234-4abc-8def-0123456789ab", { create: true, slots: 3, maxWeight: 500, allow: ["potion"] });
  assert.equal(allow.ok, true);
  assert.equal(env.service.add("container:bbbbbbbb-1234-4abc-8def-0123456789ab", "letter", 1).code, "VETOED"); // allow / deny violations keep VETOED (open question for the Architect)
});

test("setMetadata and setDurability work on single units only and respect the slot lock; reads expose copies", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 2), item(2, "fragile")] });
  assert.equal(env.service.setMetadata(a.key, 1, { label: "x" }).code, "INVALID_INPUT");
  assert.equal(env.service.setDurability(a.key, 2, 40).ok, true);
  assert.equal(env.service.getSlot(a.key, 2).item.metadata.durability, 40);
  assert.equal(env.service.setDurability(a.key, 2, 101).code, "INVALID_INPUT");
  assert.equal(env.service.setMetadata("stash:none", 1, {}).code, "UNKNOWN_INVENTORY");
  const copy = env.service.getSlot(a.key, 2).item;
  copy.metadata.durability = 1;
  assert.equal(env.service.getSlot(a.key, 2).item.metadata.durability, 40);
  assert.deepEqual(env.service.canCarry(a.key, "potion", 5), { ok: true, canCarry: true });
  assert.equal(env.service.canCarry(a.key, "potion", 999).code, "TOO_HEAVY");
  assert.equal(env.service.canCarry("stash:none", "potion", 1).code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.search(a.key, "potion").slots.length, 1);
  assert.equal(env.service.count("stash:none", "potion").code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.getSlot("stash:none", 1).code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.search("stash:none", "potion").code, "UNKNOWN_INVENTORY");
});

test("add and remove refuse by their own codes: INSUFFICIENT_COUNT, NO_SPACE, UNKNOWN_ITEM, expectedRev, unknown inventory", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 2)], slots: 10, maxWeight: 5000 });
  assert.equal(env.service.remove(a.key, "potion", 3).code, "INSUFFICIENT_COUNT");
  assert.equal(env.service.add(a.key, "mystery", 1).code, "UNKNOWN_ITEM");
  assert.equal(env.service.add(a.key, "letter", 11).code, "NO_SPACE");
  assert.equal(env.service.add("stash:none", "letter", 1).code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.remove(a.key, "potion", 1, { expectedRev: 99 }).code, "REVISION_CONFLICT");
  const result = env.service.add(a.key, "potion", 2);
  assert.equal(result.ok, true);
  assert.equal(result.rev, 2);
  assert.equal(env.service.remove(a.key, "potion", 1, { slot: 1 }).rev, 3);
});

// ---- the flush seam ----

test("snapshotDirty and markFlushed: copies for the flush, the row identity is remembered, and a change during the write keeps it dirty", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 2)] });
  assert.deepEqual(env.service.snapshotDirty(), []);
  env.service.add(a.key, "letter", 1);
  const [snapshot] = env.service.snapshotDirty();
  assert.equal(snapshot.key, a.key);
  assert.equal(snapshot.kind, "player");
  assert.equal(snapshot.id, "50");
  assert.equal(snapshot.version, 3);
  assert.equal(snapshot.isNew, false);
  assert.equal(snapshot.characterId, "11");
  assert.equal(snapshot.document.items.length, 2);
  snapshot.document.items.length = 0; // a copy: the registry is not affected
  assert.equal(env.service.getSlot(a.key, 1).item.count, 2);
  env.service.add(a.key, "letter", 1); // a change while the write is in flight
  assert.equal(env.service.markFlushed(a.key, { id: "50", version: 4 }, snapshot.rev), true);
  assert.equal(env.service.inspect(a.key).dirty, true);
  assert.equal(env.service.snapshotDirty()[0].version, 4);
  assert.equal(env.service.markFlushed(a.key, {}, rev(env, a.key)), true);
  assert.equal(env.service.inspect(a.key).dirty, false);
  assert.equal(env.service.markFlushed("stash:none", {}, 1), false);
  const created = await env.service.loadInventory("stash:new", { create: true, slots: 3, maxWeight: 100 });
  assert.equal(created.ok, true);
  env.service.markFlushed("stash:new", { id: 77, version: 0 }, rev(env, "stash:new"));
  assert.equal(env.service.inspect("stash:new").dirty, false);
  env.service.add("stash:new", "letter", 1);
  assert.deepEqual(env.service.snapshotDirty().map(row => [row.id, row.isNew]), [["77", false]]);
});

test("a nudge that throws never breaks the mutation and a sender that throws never breaks the update fan-out", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 2)] });
  await env.service.open(1, a.sessionId);
  const broken = createInventoryService({
    repository: { loadByKey: async () => null }, core: { Users: { get: () => ({ sessionId: "701" }), isReady: () => true } },
    characters: { isPlaying: () => true, getSelected: () => ({ characterId: "11" }) }, getDefinition: name => DEFS[name], clock: () => 1,
    send() { throw new Error("socket closed"); }, emit() { throw new Error("bus down"); }, logger: { error() { throw new Error("log down"); } },
    persistence: { markDirty() { throw new Error("flush down"); } },
  });
  await broken.loadInventory("char:11", { create: true, slots: 5, maxWeight: 1000 });
  assert.deepEqual(broken.attachPlayer({ playerId: 1, sessionId: "701", characterId: "11", key: "char:11" }), { ok: true });
  assert.equal((await broken.open(1, "701")).ok, true);
  assert.equal(broken.add("char:11", "potion", 1).ok, true);
  assert.equal(broken.close(1, "701").ok, true);
});

// ---- codes ----

test("every code the service, the routes and the payload checks produce is a service code, and close reasons map to wire codes", () => {
  const sources = ["inventory.js", "routes.js", "payloads.js"].map(file => fs.readFileSync(path.join(__dirname, "..", "server", file), "utf8")).join("\n");
  const codes = new Set([...sources.matchAll(/(?:fail|code:)\(?\s*"([A-Z_]+)"/g)].map(match => match[1]));
  assert.ok(codes.size > 8);
  for (const code of codes) assert.equal(isServiceCode(code), true, code);
  for (const [name, mapped] of Object.entries(CLOSE_REASONS)) {
    assert.ok(isServiceCode(mapped) || USE_END_REASONS.includes(mapped), name);
    const wire = wireCloseReason(name);
    assert.ok(WIRE_CODES.includes(wire) || USE_END_REASONS.includes(wire), name);
    assert.ok(!FORBIDDEN_ON_THE_WIRE.includes(wire), name + " leaked a service-only code");
    assert.match(wire, /^[A-Z][A-Z0-9_]{0,31}$/);
  }
  assert.equal(wireCloseReason("nonsense"), "CLOSED");
  assert.equal(wireCloseReason(undefined), "CLOSED");
  assert.equal(wireCloseReason("__proto__"), "CLOSED");
  assert.equal(wireCloseReason("TOO_FAR"), "CLOSED");
});

test("no mutation primitive returns a promise: validate, hooks and apply happen before the call returns", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 2), item(2, "fragile")] });
  const key = env.stash("stash:vault", [], 5000);
  await env.service.loadInventory(key);
  const calls = [
    () => env.service.add(a.key, "letter", 1), () => env.service.remove(a.key, "potion", 1), () => env.service.setMetadata(a.key, 2, { label: "a" }),
    () => env.service.setDurability(a.key, 2, 10), () => env.service.move({ key: a.key, slot: 1 }, { key, slot: 1 }, 1), () => env.service.lockSlot(a.key, 1),
    () => env.service.moveFromClient(1, a.sessionId, move("a", P(1), P(4), 1, 1)), () => env.service.snapshotDirty(), () => env.service.inspect(a.key),
  ];
  for (const call of calls) assert.equal(typeof call()?.then, "undefined");
  assert.equal(env.service.move({ key: a.key, slot: 1 }, { key: "stash:unloaded", slot: 1 }, 1).code, "UNKNOWN_INVENTORY");
  assert.equal(env.service.move(null, null, 1).code, "UNKNOWN_INVENTORY");
});

// ---- STORY-04.05: the `fit` and `seed` options of loadInventory and the onChange observer ----

test("04.05 loadInventory without `fit` still refuses the slot above the stored count (the strict default is unchanged), and `fit` widens it instead of dropping the row", async () => {
  const env = makeEnv();
  env.state.rows.set("char:9", storedRow("char:9", "player", 10, 5000, [item(11, "potion", 1), item(2, "letter", 1)], { characterId: "9" }));
  assert.equal((await env.service.loadInventory("char:9", { slots: 10, maxWeight: 5000 })).reason, "CONTAINER_INVALID");
  const fitted = await env.service.loadInventory("char:9", { slots: 10, maxWeight: 5000, fit: true });
  assert.equal(fitted.ok, true);
  const info = env.service.inspect("char:9");
  assert.equal(info.document.slots, 11);
  assert.deepEqual(info.document.items.map(row => row.slot), [2, 11]);
  assert.equal(info.dirty, true, "the new size is stored by the next flush");
  assert.deepEqual(env.state.nudges, ["char:9"]);
});

test("04.05 `fit` never repairs anything else: a duplicate slot, a bad count or an absurd slot stays refused", async () => {
  const env = makeEnv();
  for (const [index, items] of [[[item(1, "potion", 1), item(1, "potion", 1)], "dup"], [[item(1, "potion", 0)], "count"], [[item(5000, "potion", 1)], "huge"]].map(([list], i) => [i, list])) {
    const key = `char:${20 + index}`;
    env.state.rows.set(key, storedRow(key, "player", 10, 5000, items, { characterId: String(20 + index) }));
    const result = await env.service.loadInventory(key, { slots: 10, maxWeight: 5000, fit: true });
    assert.equal(result.reason, "CONTAINER_INVALID", key);
    assert.equal(env.service.inspect(key).ok, false);
  }
});

test("04.05 `fit` on a stored inventory of the configured size changes nothing and stays clean", async () => {
  const env = makeEnv();
  env.state.rows.set("char:9", storedRow("char:9", "player", 10, 5000, [item(3, "potion", 1)], { characterId: "9" }));
  assert.equal((await env.service.loadInventory("char:9", { slots: 10, maxWeight: 5000, fit: true })).ok, true);
  assert.equal(env.service.inspect("char:9").dirty, false);
  assert.deepEqual(env.state.nudges, []);
});

test("04.05 `seed` runs once, on a brand-new container only, before it is registered; a refusal or a throw registers nothing", async () => {
  const env = makeEnv();
  let calls = 0;
  const seed = container => { calls += 1; return container.add("potion", 2); };
  const created = await env.service.loadInventory("char:30", { create: true, slots: 10, maxWeight: 5000, characterId: "30", seed });
  assert.deepEqual([created.ok, created.created, calls], [true, true, 1]);
  assert.equal(env.service.count("char:30", "potion").count, 2);
  assert.equal(env.service.inspect("char:30").dirty, true);
  assert.equal((await env.service.loadInventory("char:30", { create: true, slots: 10, maxWeight: 5000, characterId: "30", seed })).created, false);
  assert.equal(calls, 1, "a present inventory is not seeded again");
  env.state.rows.set("char:31", storedRow("char:31", "player", 10, 5000, [], { characterId: "31" }));
  await env.service.loadInventory("char:31", { slots: 10, maxWeight: 5000, seed });
  assert.equal(calls, 1, "a stored inventory is never seeded");
  for (const bad of [() => ({ ok: false, code: "TOO_HEAVY" }), () => { throw new Error("secret seed text"); }, () => undefined]) {
    const result = await env.service.loadInventory("char:32", { create: true, slots: 10, maxWeight: 5000, characterId: "32", seed: bad });
    assert.deepEqual([result.ok, result.code, result.reason], [false, "INTERNAL_ERROR", "SEED_FAILED"]);
    assert.equal(env.service.inspect("char:32").ok, false);
  }
  assert.ok(!env.state.logs.join("\n").includes("secret seed text"));
  assert.equal((await env.service.loadInventory("char:33", { create: true, slots: 10, maxWeight: 5000, characterId: "33", seed: "nope" })).code, "INVALID_INPUT");
});

test("04.05 onChange reports every committed mutation with the touched inventories, after the viewers heard it, and a throwing observer breaks nothing", async () => {
  const seen = [];
  const env = makeEnv({ config: { onChange: changes => { seen.push(changes); } } });
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  assert.equal(env.service.add(a.key, "potion", 1).ok, true);
  assert.deepEqual(seen.at(-1), [{ key: "char:11", kind: "player", characterId: "11" }]);
  const stashKey = env.stash("stash:vault", [], 5000, 5);
  await env.service.loadInventory(stashKey);
  seen.length = 0;
  assert.equal(env.service.move({ key: a.key, slot: 1 }, { key: stashKey, slot: 1 }, 2).ok, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].map(change => change.key).sort(), ["char:11", "stash:vault"]);
  assert.equal(env.service.move({ key: a.key, slot: 9 }, { key: stashKey, slot: 1 }, 1).ok, false);
  assert.equal(seen.length, 1, "a refused mutation reports nothing");
  const bad = makeEnv({ config: { onChange: () => { throw new Error("observer"); } } });
  const b = await bad.join(1, "11");
  assert.equal(bad.service.add(b.key, "potion", 1).ok, true);
  assert.throws(() => makeEnv({ config: { onChange: 5 } }), TypeError);
});

// ---- STORY-04.15: toRev on moves between inventories and the transaction primitive ----

const DROP = "drop:" + UUID;
const DROP2 = "drop:" + UUID2;
// Seeds a stored (clean) ground drop and answers the secondary descriptor that shows it.
function ground(env, items = [], slots = 10) {
  env.state.rows.set(DROP, storedRow(DROP, "drop", slots, 100000, items));
  return { key: DROP, kind: "ground", label: "Chão", unlimitedWeight: true };
}
const stateOf = (env, keys) => keys.map(key => { const view = env.service.inspect(key); return { rev: view.rev, dirty: view.dirty, document: view.document }; });
const quiet = env => { env.state.sent.length = 0; env.state.emitted.length = 0; env.state.nudges.length = 0; };

test("04.15 a move from the ground with a toRev older than the destination rev is REVISION_CONFLICT and changes neither inventory", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const descriptor = ground(env, [item(1, "letter")]);
  env.state.selector = () => descriptor;
  assert.equal((await env.service.open(1, a.sessionId)).ok, true);
  assert.equal(env.service.add(a.key, "potion", 1).ok, true); // the player inventory moves on: the toRev the client saw is now old
  const own = rev(env, a.key), other = rev(env, DROP);
  const before = stateOf(env, [a.key, DROP]);
  quiet(env);
  const refused = env.service.moveFromClient(1, a.sessionId, { ...move("r1", S(1), P(2), 1, other), toRev: own - 1 });
  assert.equal(refused.code, "REVISION_CONFLICT");
  assert.equal(refused.reason, "TO_REV");
  assert.equal(toWire(refused.code), "STALE");
  assert.deepEqual(stateOf(env, [a.key, DROP]), before);
  assert.deepEqual(env.state.nudges, []);
  assert.deepEqual(env.state.sent, []);
  assert.equal(env.service.moveFromClient(1, a.sessionId, { ...move("r2", S(1), P(2), 1, other), toRev: own + 1 }).code, "REVISION_CONFLICT", "a toRev from the future too");
  assert.equal(env.service.moveFromClient(1, a.sessionId, { ...move("r3", S(1), P(2), 1, other - 1), toRev: own }).reason, "REV", "the source rev is still checked first");
  assert.deepEqual(stateOf(env, [a.key, DROP]), before);
  const accepted = env.service.moveFromClient(1, a.sessionId, { ...move("r4", S(1), P(2), 1, other), toRev: own });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.rev, other + 1, "the answer still carries the source rev");
  assert.equal(rev(env, a.key), own + 1);
  // Player and equipment share one rev: a move inside one inventory never checks toRev.
  assert.equal(env.service.moveFromClient(1, a.sessionId, { ...move("r5", P(2), P(4), 1, rev(env, a.key)), toRev: 999 }).ok, true);
});

test("04.15 the same move without toRev behaves as before this story", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const descriptor = ground(env, [item(1, "letter")]);
  env.state.selector = () => descriptor;
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.add(a.key, "potion", 1).ok, true); // the destination moved on: without toRev nobody checks it
  const own = rev(env, a.key), other = rev(env, DROP);
  quiet(env);
  const result = env.service.moveFromClient(1, a.sessionId, move("r", S(1), P(2), 1, other));
  assert.deepEqual(result, { ok: true, op: "move", rev: other + 1 });
  assert.equal(rev(env, a.key), own + 1);
  assert.equal(env.service.getSlot(a.key, 2).item.name, "letter");
  assert.deepEqual(env.state.nudges.sort(), [DROP, a.key].sort());
  assert.equal(env.service.move({ key: DROP, slot: 1 }, { key: a.key, slot: 3 }, 1, { expectedRev: rev(env, DROP) }).code, "INSUFFICIENT_COUNT", "the service move without toRev is unchanged too");
});

test("04.15 transaction: two stacks into a new ground inventory and one removal apply together; each inventory bumps rev once and each viewer hears one update", async () => {
  const seen = [];
  const env = makeEnv({ config: { onChange: changes => seen.push(changes) } });
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "letter"), item(3, "galleon", 100)] });
  assert.equal((await env.service.loadInventory(DROP2, { create: true, slots: 10, maxWeight: 100000 })).created, true);
  env.state.selector = () => ({ key: DROP2, kind: "ground", label: "Chão", unlimitedWeight: true });
  await env.service.open(1, a.sessionId);
  const own = rev(env, a.key), other = rev(env, DROP2);
  quiet(env);
  seen.length = 0;
  const result = env.service.transaction([
    { op: "move", from: { key: a.key, slot: 1 }, to: { key: DROP2, slot: 1 }, count: 5 },
    { op: "move", from: { key: a.key, slot: 2 }, to: { key: DROP2, slot: 2 }, count: 1 },
    { op: "remove", key: a.key, name: "galleon", count: 10 },
  ], { playerId: 1 });
  assert.equal(typeof result.then, "undefined", "synchronous: no promise");
  assert.deepEqual(result, {
    ok: true, steps: [{ op: "move", action: "move" }, { op: "move", action: "move" }, { op: "remove", removed: 10 }], revs: { [DROP2]: other + 1, [a.key]: own + 1 },
  });
  assert.equal(potions(env, a.key), 0);
  assert.equal(potions(env, DROP2), 5);
  assert.equal(env.service.count(DROP2, "letter").count, 1);
  assert.equal(env.service.count(a.key, "galleon").count, 90);
  assert.equal(rev(env, a.key), own + 1);
  assert.equal(rev(env, DROP2), other + 1);
  assert.equal(env.service.inspect(a.key).dirty, true);
  assert.equal(env.service.inspect(DROP2).dirty, true);
  assert.deepEqual(env.state.nudges.sort(), [DROP2, a.key].sort(), "each inventory is marked dirty once");
  assert.deepEqual(env.sentTo(1, "update").sort((x, y) => x.inv.localeCompare(y.inv)), [
    { inv: "player", rev: own + 1, slots: [{ slot: 1, item: null }, { slot: 2, item: null }, { slot: 3, item: { name: "galleon", count: 90, metadata: {} } }] },
    { inv: "secondary", rev: other + 1, slots: [{ slot: 1, item: { name: "potion", count: 5, metadata: {} } }, { slot: 2, item: { name: "letter", count: 1, metadata: {} } }] },
  ]);
  assert.equal(seen.length, 1, "onChange hears the transaction once");
  assert.equal(env.service.snapshotDirty().length, 2, "the coalesced flush takes both in one batch");
});

test("04.15 transaction: a refused third step (veto or no fit) leaves every inventory as it was: no content, rev, dirty mark, update or event", async () => {
  let vetoRemove = true;
  const hooks = { check: event => !(vetoRemove && event === "remove") };
  let changes = 0;
  const env = makeEnv({ hooks, config: { onChange: () => { changes += 1; } } });
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "scarf"), item(3, "galleon", 100)] });
  const descriptor = ground(env, [item(1, "potion", 2)]);
  env.state.selector = () => descriptor;
  await env.service.open(1, a.sessionId);
  const before = stateOf(env, [a.key, DROP]);
  quiet(env);
  const steps = third => [
    { op: "move", from: { key: a.key, slot: 1 }, to: { key: DROP, slot: 1 }, count: 3 }, // merges into the ground's stack
    { op: "move", from: { key: a.key, slot: 2 }, to: { key: a.key, slot: "Neck" }, count: 1 }, // equips
    third,
  ];
  assert.deepEqual(env.service.transaction(steps({ op: "remove", key: a.key, name: "galleon", count: 10 })), { ok: false, code: "VETOED", reason: "HOOK", step: 3 });
  assert.deepEqual(stateOf(env, [a.key, DROP]), before);
  vetoRemove = false;
  assert.deepEqual(env.service.transaction(steps({ op: "add", key: DROP, name: "letter", count: 50 })), { ok: false, code: "NO_SPACE", reason: "NO_FREE_SLOT", step: 3 });
  assert.deepEqual(stateOf(env, [a.key, DROP]), before);
  assert.deepEqual(env.service.transaction(steps({ op: "add", key: a.key, name: "potion", count: 100 })), { ok: false, code: "TOO_HEAVY", reason: "WEIGHT_LIMIT", step: 3 });
  assert.deepEqual(stateOf(env, [a.key, DROP]), before);
  assert.deepEqual(env.state.sent, [], "no update reached anyone");
  assert.deepEqual(env.state.emitted, []);
  assert.deepEqual(env.state.nudges, [], "nothing was marked dirty");
  assert.equal(changes, 0);
  const done = env.service.transaction(steps({ op: "remove", key: a.key, name: "galleon", count: 10 }));
  assert.equal(done.ok, true, "the same first two steps with a valid third one pass");
  assert.equal(potions(env, DROP), 5);
  assert.equal(env.service.getSlot(a.key, "Neck").item.name, "scarf");
  assert.equal(changes, 1);
});

test("04.15 transaction: every step is planned against the state the previous steps left", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "letter")], slots: 2 });
  ground(env);
  await env.service.loadInventory(DROP);
  assert.equal(env.service.add(a.key, "letter", 1).code, "NO_SPACE", "alone, the add does not fit the full bag");
  const own = rev(env, a.key);
  const freed = env.service.transaction([
    { op: "move", from: { key: a.key, slot: 2 }, to: { key: DROP, slot: 1 }, count: 1 }, // step 1 frees slot 2
    { op: "add", key: a.key, name: "letter", count: 1, expectedRev: own }, // step 2 fills it; expectedRev is the rev BEFORE the transaction
  ]);
  assert.equal(freed.ok, true);
  assert.deepEqual(freed.steps, [{ op: "move", action: "move" }, { op: "add", added: 1 }]);
  assert.equal(env.service.getSlot(a.key, 2).item.name, "letter");
  assert.equal(env.service.count(DROP, "letter").count, 1);
  assert.equal(rev(env, a.key), own + 1);
  const chained = env.service.transaction([
    { op: "move", from: { key: a.key, slot: 1 }, to: { key: DROP, slot: 2 }, count: 5 },
    { op: "remove", key: DROP, name: "potion", count: 5 }, // removes what step 1 brought
  ]);
  assert.equal(chained.ok, true);
  assert.equal(potions(env, a.key) + potions(env, DROP), 0);
});

test("04.15 transaction: the write gate, revisions, toRev, slot locks, unknown items and unknown inventories hold for every step and name it", async () => {
  const env = makeEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "letter")] });
  ground(env, [item(1, "letter")]);
  await env.service.loadInventory(DROP);
  const own = rev(env, a.key);
  const first = { op: "move", from: { key: a.key, slot: 1 }, to: { key: DROP, slot: 2 }, count: 5 };
  const before = JSON.stringify([env.service.inspect(a.key), env.service.inspect(DROP)]);
  quiet(env);
  const cases = [
    [[first, { op: "add", key: a.key, name: "nothing_known", count: 1 }], "UNKNOWN_ITEM"],
    [[first, { op: "remove", key: a.key, name: "letter", count: 1, expectedRev: own - 1 }], "REVISION_CONFLICT"],
    [[first, { op: "move", from: { key: DROP, slot: 1 }, to: { key: a.key, slot: 1 }, count: 1, toRev: own + 5 }], "REVISION_CONFLICT"],
    [[first, { op: "remove", key: "stash:none", name: "letter", count: 1 }], "UNKNOWN_INVENTORY"],
    [[first, first], "INSUFFICIENT_COUNT"],
  ];
  for (const [steps, code] of cases) {
    const result = env.service.transaction(steps);
    assert.equal(result.ok, false);
    assert.deepEqual([result.code, result.step], [code, 2], code);
    assert.equal(JSON.stringify([env.service.inspect(a.key), env.service.inspect(DROP)]), before, code);
  }
  const lock = env.service.lockSlot(a.key, 2);
  assert.deepEqual(env.service.transaction([first, { op: "move", from: { key: a.key, slot: 2 }, to: { key: DROP, slot: 3 }, count: 1 }]), { ok: false, code: "SLOT_LOCKED", reason: "LOCKED", step: 2 });
  lock.release();
  env.state.writable = "DATABASE_UNAVAILABLE";
  assert.deepEqual(env.service.transaction([first]), { ok: false, code: "DATABASE_UNAVAILABLE", reason: "WRITE_GATE", step: 1 });
  env.state.writable = null;
  assert.equal(JSON.stringify([env.service.inspect(a.key), env.service.inspect(DROP)]), before);
  assert.deepEqual(env.state.nudges, []);
  const ok = env.service.transaction([{ ...first, expectedRev: own }, { op: "move", from: { key: DROP, slot: 1 }, to: { key: a.key, slot: 1 }, count: 1, toRev: own }]);
  assert.equal(ok.ok, true, "matching revisions pass, checked against the revs before the transaction");
});

test("04.15 transaction: malformed lists are INVALID_INPUT, a call from inside a veto hook or another transaction is BUSY, a throwing step restores everything", async () => {
  let inner = null;
  let depth = 0;
  let env = null;
  const hooks = {
    running: () => depth > 0,
    check: () => { depth += 1; try { if (inner) inner.result = env.service.transaction(inner.steps); return true; } finally { depth -= 1; } },
  };
  env = makeEnv({ hooks });
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "letter")] });
  const whole = { ok: false, code: "INVALID_INPUT", reason: "TRANSACTION", step: null };
  const removal = { op: "remove", key: a.key, name: "potion", count: 1 };
  for (const bad of [undefined, null, {}, [], "x", Array(TRANSACTION_MAX_STEPS + 1).fill(removal)]) assert.deepEqual(env.service.transaction(bad), whole);
  assert.deepEqual(env.service.transaction([removal], "x"), whole);
  for (const [steps, step] of [[[removal, { op: "drop" }], 2], [[{ op: "move", to: { key: a.key, slot: 3 }, count: 1 }], 1], [[removal, removal, { op: "add", key: 5, name: "potion", count: 1 }], 3], [[null], 1]]) {
    assert.deepEqual(env.service.transaction(steps), { ok: false, code: "INVALID_INPUT", reason: "STEP", step });
  }
  assert.equal(potions(env, a.key), 5, "a malformed list is refused before any step runs");
  inner = { steps: [{ op: "remove", key: a.key, name: "letter", count: 1 }] };
  assert.equal(env.service.add(a.key, "potion", 1).ok, true); // its create hook tries a transaction
  assert.deepEqual(inner.result, { ok: false, code: "BUSY", reason: "IN_HOOK", step: null });
  inner.result = null;
  assert.equal(env.service.transaction([{ op: "add", key: a.key, name: "potion", count: 1 }]).ok, true); // a step's hook tries another one
  assert.deepEqual(inner.result, { ok: false, code: "BUSY", reason: "NESTED", step: null });
  assert.equal(env.service.count(a.key, "letter").count, 1);
  inner = null;
  const at = rev(env, a.key);
  const before = JSON.stringify(env.service.inspect(a.key));
  const exploding = { op: "move", from: { get key() { throw new Error("boom"); }, slot: 1 }, to: { key: a.key, slot: 3 }, count: 1 };
  assert.deepEqual(env.service.transaction([removal, exploding]), { ok: false, code: "INTERNAL_ERROR", reason: "STEP_THREW", step: 2 });
  assert.equal(JSON.stringify(env.service.inspect(a.key)), before);
  assert.equal(rev(env, a.key), at);
  assert.equal(env.state.logs.filter(line => line.includes("transaction step threw")).length, 1);
  assert.equal(env.service.transaction([removal]).ok, true, "the service is usable again after a refusal");
});

test("07.09: `offline { value }` follows the snapshot while the database is unavailable and every change, for open inventories only", async () => {
  const env = makeEnv();
  const sent = env.state.sent;
  const a = await env.join(1, "900001");
  await env.join(2, "900002");
  const offline = () => sent.filter(([, name]) => name === "ms-inventory:offline").map(([playerId, , body]) => [playerId, body.value]);
  await env.service.open(1, a.sessionId);
  assert.deepEqual(offline(), []);
  env.state.writable = "REVISION_CONFLICT"; // a version conflict is not "offline"
  await env.service.open(1, a.sessionId);
  assert.deepEqual(offline(), []);
  env.state.writable = "DATABASE_UNAVAILABLE";
  sent.length = 0;
  await env.service.open(1, a.sessionId);
  assert.deepEqual(sent.map(([, name]) => name), ["ms-inventory:opened", "ms-inventory:offline"]);
  assert.deepEqual(offline(), [[1, true]]);
  sent.length = 0;
  env.service.setOffline(false);
  env.service.setOffline(true);
  assert.deepEqual(offline(), [[1, false], [1, true]], "the player with the inventory closed hears nothing");
});

// ---- STORY-04.23 (SEC-04): the audit of a move through an audited secondary ----

function auditEnv({ log = true } = {}) {
  const rows = [];
  let env = null;
  env = makeEnv({ config: { persistence: { markDirty() {}, writable: () => env.state.writable, ...(log ? { log: row => { rows.push(structuredClone(row)); return true; } } : {}) } } });
  return Object.assign(env, { rows });
}
const AUDIT = Object.freeze({ take: "search_take", put: "search_put", actorUserId: "5001", details: { mode: "consent" } });

test("an audited secondary: a take and a put queue one row each in the same synchronous step, with names, counts, keys and the actor only", async () => {
  const env = auditEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5), item(2, "letter")] });
  const key = env.stash("stash:vault", [item(1, "potion", 4)], 5000);
  env.state.selector = () => env.descriptor(key, { wireKey: "search", kind: "search", audit: AUDIT });
  assert.equal((await env.service.open(1, a.sessionId)).ok, true);
  const taken = env.service.moveFromClient(1, a.sessionId, move("a", S(1), P(3), 3, rev(env, key)));
  assert.equal(taken.ok, true);
  assert.equal(env.rows.length, 1, "queued before the call returned: no await between the move and the row");
  const put = env.service.moveFromClient(1, a.sessionId, move("b", P(2), S(2), 1, rev(env, a.key)));
  assert.equal(put.ok, true);
  assert.deepEqual(env.rows, [
    { action: "search_take", inventoryKey: key, targetKey: a.key, itemName: "potion", itemCount: 3, actorUserId: "5001", actorCharacterId: "11", details: { mode: "consent", direction: "take", op: "split" } },
    { action: "search_put", inventoryKey: a.key, targetKey: key, itemName: "letter", itemCount: 1, actorUserId: "5001", actorCharacterId: "11", details: { mode: "consent", direction: "put", op: "move" } },
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(env.rows[0].details)) < 2048, "far below the log's details limit");
  assert.ok(!JSON.stringify(env.state.sent).includes("search_take"), "the audit never reaches the page");
});

test("a refused move writes no row: stale revision, empty source, guard, write gate and a count above the stack", async () => {
  const env = auditEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const key = env.stash("stash:vault", [item(1, "potion", 4)], 5000);
  let guard = null;
  env.state.selector = () => env.descriptor(key, { kind: "search", audit: AUDIT, guard: () => guard });
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", S(1), P(3), 1, rev(env, key) - 1)).code, "REVISION_CONFLICT");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", S(4), P(3), 1, rev(env, key))).code, "INSUFFICIENT_COUNT");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("c", S(1), P(3), 9, rev(env, key))).code, "INSUFFICIENT_COUNT");
  guard = "TOO_FAR";
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("d", S(1), P(3), 1, rev(env, key))).code, "TOO_FAR");
  guard = null;
  env.state.writable = "DATABASE_UNAVAILABLE";
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("e", S(1), P(3), 1, rev(env, key))).code, "DATABASE_UNAVAILABLE");
  assert.deepEqual(env.rows, []);
});

test("a move inside one inventory, in the player's own inventory or through an unaudited secondary writes no row", async () => {
  const env = auditEnv();
  const a = await env.join(1, "11", { items: [item(1, "potion", 5)] });
  const key = env.stash("stash:vault", [item(1, "potion", 4)], 5000);
  env.state.selector = () => env.descriptor(key, { kind: "search", audit: AUDIT });
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", S(1), S(2), 1, rev(env, key))).ok, true);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", P(1), P(2), 1, rev(env, a.key))).ok, true);
  assert.deepEqual(env.rows, []);
  env.service.close(1, a.sessionId);
  env.state.selector = () => env.descriptor(key); // a stash without `audit`
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("c", S(2), P(3), 1, rev(env, key))).ok, true);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("d", P(3), S(1), 1, rev(env, a.key))).ok, true);
  assert.deepEqual(env.rows, []);
});

test("a swap writes two rows (one stack each way); a merge counts the units moved", async () => {
  const env = auditEnv();
  const a = await env.join(1, "11", { items: [item(1, "letter"), item(2, "potion", 5)] });
  const key = env.stash("stash:vault", [item(1, "potion", 4)], 5000);
  env.state.selector = () => env.descriptor(key, { kind: "search", audit: AUDIT });
  await env.service.open(1, a.sessionId);
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", P(2), S(1), 2, rev(env, a.key))).op, "merge");
  assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", P(1), S(1), 1, rev(env, a.key))).op, "swap");
  assert.deepEqual(env.rows.map(row => [row.action, row.itemName, row.itemCount, row.inventoryKey, row.targetKey]), [
    ["search_put", "potion", 2, a.key, key], ["search_put", "letter", 1, a.key, key], ["search_take", "potion", 6, key, a.key],
  ]);
});

test("a row that cannot be queued does not undo the move: one throttled log line, no identity in it", async () => {
  for (const log of [false, true]) {
    const env = auditEnv({ log });
    if (log) env.rows.push = () => { throw new Error("queue broke"); };
    const a = await env.join(1, "11", { items: [] });
    const key = env.stash("stash:vault", [item(1, "potion", 4)], 5000);
    env.state.selector = () => env.descriptor(key, { kind: "search", audit: AUDIT });
    await env.service.open(1, a.sessionId);
    assert.equal(env.service.moveFromClient(1, a.sessionId, move("a", S(1), P(1), 1, rev(env, key))).ok, true);
    assert.equal(env.service.moveFromClient(1, a.sessionId, move("b", S(1), P(2), 1, rev(env, key))).ok, true);
    assert.equal(potions(env, a.key), 2, "the moves stand");
    const lines = env.state.logs.filter(line => line.includes("audit"));
    assert.equal(lines.length, 1, "throttled to one line");
    assert.ok(!lines[0].includes("5001") && !lines[0].includes("char:"), lines[0]);
  }
});

test("a malformed audit descriptor is refused like any malformed descriptor", async () => {
  const bad = [
    { take: "Search take", put: "search_put" }, { take: "search_take" }, { take: "search_take", put: "search_put", actorUserId: "abc" },
    { take: "search_take", put: "search_put", details: { text: "x".repeat(300) } }, { take: "search_take", put: "search_put", details: [] }, "yes",
  ];
  for (const audit of bad) {
    const env = auditEnv();
    const a = await env.join(1, "11", { items: [] });
    const key = env.stash("stash:vault", [item(1, "potion", 4)], 5000);
    env.state.selector = () => env.descriptor(key, { audit });
    assert.equal((await env.service.open(1, a.sessionId)).code, "INTERNAL_ERROR", JSON.stringify(audit));
  }
});
