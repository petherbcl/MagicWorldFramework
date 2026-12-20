"use strict";

// STORY-04.11: persistent ground drops, wired as main.js wires them: the REAL service, flush, hooks, routes, controller, config defaults and the
// world-object adapter of game.js over a fake `WorldObject`, a fake clock with timers and fake players. The first part uses a scripted fake
// repository; the last one the real Repository over the real ms-sql on every dialect the environment offers (PostgreSQL on PGlite).
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createInventoryService } = require("../server/inventory");
const { createFlush } = require("../server/flush");
const { createHooks } = require("../server/hooks");
const { createDrops, TICK_MS, SPAWN_REPORT_RATE_MS } = require("../server/drops");
const { createDeath, DEAD_OPEN_ROUTES } = require("../server/death");
const { UNLOCKED_ROUTES } = require("../server/search");
const { createRoutes } = require("../server/routes");
const { createController, CLIENT_EVENTS } = require("../server/controller");
const { loadConfig } = require("../server/config");
const { Repository } = require("../server/database/repository");
const game = require("../server/game");
const { DIALECTS, startDb } = require("./helpers/sql");

const DEFS = Object.freeze({
  galleon: { name: "galleon", kind: "currency", stack: true, weight: 0 },
  potion: { name: "potion", kind: "item", stack: true, weight: 300 },
  letter: { name: "letter", kind: "item", stack: false, weight: 20 },
});
const MESH = loadConfig({}, { envFile: null }).dropModel;
const START = Date.UTC(2026, 11, 9, 12, 0, 0);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const items = (...rows) => rows.map(([slot, name, count]) => ({ slot, name, count, metadata: {} }));

function makeScheduler() {
  let now = START, seq = 0;
  const timers = new Map();
  return {
    clock: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    count: () => timers.size,
    skip(ms) { now += ms; }, // time passes, no timer fires
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
        await settle();
      }
      now = Math.max(now, target);
      await settle();
    },
  };
}

function makeWorld() {
  const live = new Map(), creates = [], destroyed = [];
  let nextId = 500;
  const api = {
    create(key, model, options) {
      const object = { id: ++nextId, key, model, options: { ...options }, physics: false, gravity: false, simulatorId: 0, position: { x: options.x, y: options.y, z: options.z },
        speed: { x: 0, y: 0, z: 0 }, getLinearVelocity() { return this.speed; }, space: null, setVirtualWorld(world, map) { this.space = [world, map]; } };
      live.set(key, object);
      creates.push(object);
      return object;
    },
    destroy(key) { destroyed.push(key); return live.delete(key); },
  };
  return { api, live, creates, destroyed };
}

function fakeRepository(sched, state) {
  const rows = new Map();
  let nextId = 100;
  const ofKind = expired => [...rows.values()].filter(row => row.kind === "drop" && (row.expiresAt <= sched.clock()) === expired).map(row => structuredClone(row));
  return {
    rows,
    async loadByKey(key) { const row = rows.get(key); return row ? structuredClone(row) : null; },
    async loadDrops() { return ofKind(false); },
    async loadExpiredDrops() { return ofKind(true); },
    async writeBatch(batch) {
      state.batches.push(structuredClone(batch));
      if (state.gate) await state.gate.promise;
      const step = state.script.shift();
      if (step) step(batch);
      const created = batch.creates.map(input => { const id = String(++nextId); rows.set(input.key, { ...structuredClone(input), id, version: 0 }); return { key: input.key, id, version: 0 }; });
      const updated = batch.updates.map(input => { const row = rows.get(input.key); Object.assign(row, { items: structuredClone(input.items), version: row.version + 1 }); return { id: row.id, version: row.version }; });
      const deleted = batch.deletes.map(input => { rows.delete(input.key); return { id: input.id }; });
      state.logs.push(...batch.logs);
      return { created, updated, deleted };
    },
  };
}

// Everything main.js builds for the drops, with `repository` replaceable (the real one in the last part) and shared between "restarts".
function makeEnv({ dropMax = 300, repository = null, world = makeWorld(), sched = makeScheduler(), config: extra = {} } = {}) {
  const state = { ready: true, batches: [], logs: [], script: [], gate: null, errors: [], sent: [], players: new Map() };
  const logger = { error: line => state.errors.push(line), info() {} };
  const repo = repository ?? fakeRepository(sched, state);
  const config = { ...loadConfig({}, { envFile: null }), dropMax, ...extra };
  const core = { Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id) } };
  const characters = { isPlaying: id => state.players.has(id), getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId } : null) };
  const hooks = createHooks({ clock: sched.clock, logger });
  const send = (playerId, name, body) => state.sent.push([playerId, name, structuredClone(body)]);
  let drops = null;
  const flush = createFlush({ repository: repo, isReady: () => state.ready, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger, beforeSnapshot: () => { if (drops) drops.refreshPositions(); } });
  const service = createInventoryService({
    repository: repo, core, characters, clock: sched.clock, send, emit() {}, getDefinition: name => DEFS[name], logger, hooks,
    persistence: { markDirty: flush.markDirty, writable: flush.writable, log: flush.log, markDeleted: flush.markDeleted, isDeleting: flush.isDeleting },
    onChange: changes => { if (drops) drops.inventoryChanged(changes); },
    ground: { slots: config.playerSlots, drop: request => drops.playerDrop(request) },
  });
  flush.bind(service);
  const placement = playerId => { const p = state.players.get(playerId); return p ? game.placement({ connected: true, position: p.position, virtualWorld: p.world, location: () => ({ areaId: p.area }) }) : null; };
  drops = createDrops({
    service, repository: repo, objects: game.worldObjects(() => world.api), placement, send, getDefinition: name => DEFS[name], hooks,
    writable: key => flush.writable([key]), activePlayers: () => [...state.players].map(([playerId, p]) => ({ playerId, sessionId: p.sessionId })),
    config, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger,
  });
  const controller = createController({ routes: createRoutes({ service, notify() {} }), limits: { burst: 1000, refillMs: 1 }, core, characters,
    isReady: () => true, send: (player, name, body) => send(player.id, name, body), notify() {}, logger, clock: sched.clock });

  // A player in game with a stored inventory and the UI open.
  async function join(playerId, characterId, carried = [], at = {}) {
    state.players.set(playerId, { sessionId: "70" + playerId, characterId, position: { x: 100, y: 200, z: -86000 }, world: 0, area: "Overland", ...at });
    const key = "char:" + characterId;
    const spec = { create: true, slots: 50, maxWeight: 30000, seed: container => { for (const row of carried) container.add(row.name, row.count, row.metadata, row.slot); return { ok: true }; } };
    assert.equal((await service.loadInventory(key, spec)).ok, true);
    assert.equal(service.attachPlayer({ playerId, sessionId: "70" + playerId, characterId, key }).ok, true);
    assert.equal((await service.open(playerId, "70" + playerId)).ok, true);
    return key;
  }
  const seen = (playerId, name) => state.sent.filter(([id, event]) => id === playerId && event === "ms-inventory:" + name).map(([, , body]) => body);
  const secondary = playerId => seen(playerId, "opened").at(-1).secondary;
  const rev = playerId => service.inspect("char:" + state.players.get(playerId).characterId).rev;
  // The client move, through the route's own service call.
  const move = (playerId, from, to, count) => service.moveFromClient(playerId, "70" + playerId, { reqId: "r", from, to, count, rev: from.inv === "player" ? rev(playerId) : secondary(playerId).rev });
  const toGround = (playerId, slot = 1, count = 1, toSlot = 1) => move(playerId, { inv: "player", slot }, { inv: "secondary", slot: toSlot }, count);
  const backToGround = playerId => service.closeSecondary(playerId, "70" + playerId);
  const count = (key, name) => service.count(key, name).count;
  const flushNow = async () => { await flush.flushNow(); await settle(); };
  return { sched, state, world, repo, config, core, characters, hooks, flush, service, drops, controller, join, seen, secondary, move, toGround, backToGround, count, flushNow };
}
const dropRows = env => [...env.repo.rows.values()].filter(row => row.kind === "drop");
const uuidOf = key => key.slice("drop:".length);
const storedDrop = (n, extra = {}) => ({
  id: String(n), key: `drop:00000000-0000-4000-8000-00000000000${n}`, kind: "drop", characterId: null, slots: 50, maxWeight: 2147483647,
  items: items([1, "potion", 1]), equipment: null, areaId: "Overland", virtualWorld: 0, position: { x: 100, y: 200, z: -86090 }, expiresAt: START + 3600000, version: 0, ...extra,
});

describe("player drops", () => {
  test("a drop is created and persisted: row with position, world, area and expiry, and its world object; the Ground then shows it", async () => {
    const env = makeEnv();
    await env.drops.load();
    const key = await env.join(1, "11", items([1, "potion", 5]));
    assert.deepEqual(env.secondary(1), { key: "ground", kind: "ground", label: "Chão", slots: 50, maxWeight: null, items: [], rev: 0 });
    const result = await env.toGround(1, 1, 3);
    assert.equal(result.ok, true);
    assert.equal(env.count(key, "potion"), 2);
    await env.flushNow();
    const [row] = dropRows(env);
    assert.match(row.key, /^drop:[0-9a-f-]{36}$/);
    assert.deepEqual(row.position, { x: 100, y: 200, z: -86090 });
    assert.deepEqual([row.areaId, row.virtualWorld, row.expiresAt], ["Overland", 0, START + 60 * 60000]);
    assert.deepEqual(row.items, items([1, "potion", 3]));
    assert.ok(env.world.live.has("ms-inventory:drop:" + uuidOf(row.key)));
    assert.deepEqual(env.secondary(1), { key: row.key, kind: "ground", label: "Chão", slots: 50, maxWeight: null, items: row.items, rev: 2 });
    // A second move goes into the same drop: no new drop, no rate.
    assert.equal((await env.toGround(1, 1, 1, 2)).ok, true);
    assert.equal(env.drops.size(), 1);
  });

  test("the world object recipe: mesh, z - 90, drawDistance 3000, physics and gravity after the create, no streamRange, the pt-PT hint", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 1]), { world: 2, area: "Dungeon_A" });
    await env.toGround(1);
    const [object] = env.world.creates;
    assert.equal(object.model, MESH);
    assert.equal(MESH.length, 85);
    assert.deepEqual(object.options, { x: 100, y: 200, z: -86090, promptText: "[I] Pertences no chão", drawDistance: 3000 });
    assert.deepEqual([object.physics, object.gravity], [true, true]);
    assert.deepEqual(object.space, [2, "Dungeon_A"]);
  });

  test("the persisted position is the settled one when a simulator reported it at rest, else the creation position", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 1]));
    await env.join(2, "22", items([1, "potion", 1]), { position: { x: 900, y: 900, z: -86000 } });
    await env.join(3, "33", items([1, "potion", 1]), { position: { x: 50, y: 50, z: -86000 } });
    for (const id of [1, 2, 3]) await env.toGround(id);
    const [settled, , falling] = env.world.creates;
    Object.assign(settled, { simulatorId: 1, position: { x: 101, y: 201, z: -86105 } });
    Object.assign(falling, { simulatorId: 3, position: { x: 50, y: 50, z: -86200 }, speed: { x: 0, y: 0, z: -300 } });
    await env.flushNow();
    assert.deepEqual(dropRows(env).map(row => row.position.z).sort((a, b) => a - b), [-86105, -86090, -86090]);
  });

  test("the 3 s rate per character: RATE_LIMITED and the item stays; the global cap: NO_SPACE and the item stays", async () => {
    const env = makeEnv({ dropMax: 2 });
    const key = await env.join(1, "11", items([1, "potion", 5]));
    assert.equal((await env.toGround(1)).ok, true);
    await env.backToGround(1);
    env.sched.skip(2999);
    assert.deepEqual([(await env.toGround(1)).code, env.count(key, "potion"), env.drops.size()], ["RATE_LIMITED", 4, 1]);
    env.sched.skip(1);
    assert.equal((await env.toGround(1)).ok, true);
    await env.backToGround(1);
    env.sched.skip(3000);
    assert.deepEqual([(await env.toGround(1)).code, env.count(key, "potion"), env.drops.size()], ["NO_SPACE", 3, 2]);
  });

  test("two requests in the same instant: only one passes the rate while the first is still loading", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 2]));
    await env.drops.load();
    const [first, second] = await Promise.all([env.toGround(1), env.toGround(1)]);
    assert.deepEqual([first.ok, second.code, env.count(key, "potion"), env.drops.size()], [true, "RATE_LIMITED", 1, 1]);
  });

  test("a refused move leaves nothing behind: stale rev, empty slot, a session that ended during the load", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 1]));
    const stale = await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: 99 });
    assert.equal(stale.code, "REVISION_CONFLICT");
    assert.equal((await env.toGround(1, 9)).ok, false);
    const pending = env.toGround(1);
    env.state.players.delete(1);
    assert.equal((await pending).ok, false);
    await env.join(2, "22", items([1, "potion", 1]));
    await env.drops.load();
    const closed = env.toGround(2);
    env.service.close(2, "702", "DEAD");
    assert.equal((await closed).ok, false);
    assert.equal(env.count("char:22", "potion"), 1);
    await env.flushNow();
    assert.deepEqual([env.count(key, "potion"), env.drops.size(), dropRows(env).length, env.world.creates.length], [1, 0, 0, 0]);
  });

  test("the drop hook can veto, for a new drop and for a move into a shown one", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 3]));
    let allow = false;
    const asked = [];
    env.hooks.register("rules", "drop", ctx => { asked.push(ctx); return allow; });
    assert.deepEqual([(await env.toGround(1)).code, env.count(key, "potion"), env.drops.size()], ["VETOED", 3, 0]);
    allow = true;
    assert.equal((await env.toGround(1)).ok, true);
    allow = false;
    assert.equal((await env.toGround(1, 1, 1, 2)).code, "VETOED");
    assert.equal(env.count(key, "potion"), 2);
    assert.deepEqual([asked[0].name, asked[0].count, asked[0].from], ["potion", 1, { key, slot: 1 }]);
  });
});

describe("picking up and discarding", () => {
  test("picking up the last item deletes the row in the same transaction, destroys the object and shows the empty Ground", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 2]));
    await env.toGround(1, 1, 2);
    await env.flushNow();
    const [row] = dropRows(env);
    env.state.batches.length = 0;
    assert.equal(env.move(1, { inv: "secondary", slot: 1 }, { inv: "player", slot: 1 }, 2).ok, true);
    assert.deepEqual(env.world.destroyed, ["ms-inventory:drop:" + uuidOf(row.key)]);
    assert.equal(env.secondary(1).key, "ground");
    assert.equal(env.drops.size(), 0);
    assert.equal((await env.service.loadInventory(row.key)).code, "UNKNOWN_INVENTORY", "not loadable while its DELETE waits");
    await env.flushNow();
    const [batch] = env.state.batches;
    assert.equal(env.state.batches.length, 1);
    assert.deepEqual(batch.deletes, [{ key: row.key, id: row.id, version: 0 }]);
    assert.deepEqual(batch.updates.map(update => update.key), [key]);
    assert.equal(dropRows(env).length, 0);
    assert.deepEqual(env.seen(1, "points").at(-1), []);
  });

  test("a drop emptied before it was ever written leaves no row; one emptied during its create is deleted by the next flush", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 1]));
    await env.toGround(1);
    env.move(1, { inv: "secondary", slot: 1 }, { inv: "player", slot: 1 }, 1);
    await env.flushNow();
    assert.equal(env.state.batches.flatMap(batch => [...batch.creates, ...batch.deletes]).filter(row => row.key.startsWith("drop:")).length, 0);

    env.sched.skip(3000);
    await env.toGround(1);
    let release;
    env.state.gate = { promise: new Promise(resolve => { release = resolve; }) };
    env.state.batches.length = 0;
    const running = env.flush.flushNow();
    env.move(1, { inv: "secondary", slot: 1 }, { inv: "player", slot: 1 }, 1);
    env.state.gate = null;
    release();
    await running;
    await env.flushNow();
    const [first, second] = env.state.batches;
    assert.equal(first.creates.filter(row => row.kind === "drop").length, 1);
    assert.deepEqual(second.deletes.map(row => row.key), [first.creates.find(row => row.kind === "drop").key]);
    assert.equal(dropRows(env).length, 0);
  });

  test("a DELETE an outside writer made impossible is given up and the rest of the transaction is written", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 1]));
    await env.toGround(1);
    await env.flushNow();
    const [row] = dropRows(env);
    env.move(1, { inv: "secondary", slot: 1 }, { inv: "player", slot: 1 }, 1);
    env.state.script.push(() => { throw Object.assign(new Error("VERSION_CONFLICT"), { code: "VERSION_CONFLICT", inventoryKey: row.key }); });
    await env.flushNow();
    assert.equal(env.flush.stats().deletions, 0);
    assert.deepEqual(env.repo.rows.get(key).items, items([1, "potion", 1]));
  });

  test("moving away from the shown drop refuses the move (TOO_FAR)", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 2]));
    await env.toGround(1);
    env.state.players.get(1).position = { x: 1000, y: 200, z: -86000 };
    assert.equal(env.move(1, { inv: "secondary", slot: 1 }, { inv: "player", slot: 2 }, 1).code, "TOO_FAR");
  });
});

describe("start, expiry and points", () => {
  test("two stored drops survive a restart: both indexed, both objects recreated at the stored position with no further offset", async () => {
    const env = makeEnv();
    for (const n of [1, 2]) env.repo.rows.set(storedDrop(n).key, storedDrop(n));
    await env.join(1, "11");
    await env.drops.load();
    assert.equal(env.drops.size(), 2);
    assert.equal(env.world.creates.length, 2);
    assert.deepEqual(env.world.creates.map(object => object.options.z), [-86090, -86090]);
    const rows = env.seen(1, "points").at(-1);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], { key: storedDrop(1).key, kind: "drop", label: "Pertences no chão", x: 100, y: 200, z: -86090, radius: 300, objectId: 501 });
  });

  test("points carry only the drops of the player's world and map, and no contents", async () => {
    const env = makeEnv();
    env.repo.rows.set(storedDrop(1).key, storedDrop(1));
    env.repo.rows.set(storedDrop(2).key, storedDrop(2, { virtualWorld: 4 }));
    env.repo.rows.set(storedDrop(3).key, storedDrop(3, { areaId: "Dungeon_A" }));
    await env.drops.load();
    await env.join(1, "11");
    assert.deepEqual(env.drops.points(1).map(row => row.key), [storedDrop(1).key]);
    assert.ok(env.drops.points(1).every(row => !("items" in row)));
    env.state.players.get(1).world = 4;
    await env.sched.advance(TICK_MS);
    assert.deepEqual(env.seen(1, "points").at(-1).map(row => row.key), [storedDrop(2).key]);
  });

  test("a stored drop that already expired is purged at the start: no object, row deleted, drop_expired logged", async () => {
    const env = makeEnv();
    env.repo.rows.set(storedDrop(1).key, storedDrop(1, { expiresAt: START - 1 }));
    await env.drops.load();
    await env.flushNow();
    assert.deepEqual([env.world.creates.length, env.drops.size(), dropRows(env).length], [0, 0, 0]);
    assert.deepEqual(env.state.logs, [{ action: "drop_expired", inventoryKey: storedDrop(1).key }]);
  });

  test("a live drop expires: row and object deleted with one log row in the same transaction, and the viewer gets the Ground back", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 1]));
    await env.toGround(1);
    await env.flushNow();
    const [row] = dropRows(env);
    env.state.batches.length = 0;
    await env.sched.advance(60 * 60000 + TICK_MS);
    assert.deepEqual([env.world.live.size, env.drops.size(), dropRows(env).length], [0, 0, 0]);
    const batch = env.state.batches.find(candidate => candidate.deletes.length > 0);
    assert.deepEqual(batch.logs, [{ action: "drop_expired", inventoryKey: row.key }]);
    assert.equal(env.secondary(1).key, "ground");
    assert.equal(env.sched.count(), 0, "no ticking without drops");
  });

  test("a client-reported spawn failure is logged once per drop; the drop stays and can be picked up", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 1]));
    await env.toGround(1);
    const dropKey = env.secondary(1).key;
    for (let i = 0; i < 3; i++) assert.equal(env.drops.reportSpawnFailure(dropKey).ok, true);
    assert.equal(env.state.errors.filter(line => line.includes(dropKey)).length, 1);
    assert.equal(env.drops.reportSpawnFailure("drop:none").ok, false);
    assert.equal(env.move(1, { inv: "secondary", slot: 1 }, { inv: "player", slot: 1 }, 1).ok, true);
    assert.equal(env.count(key, "potion"), 1);
  });

  // STORY-04.19: the route of ms-inventory:drop:spawnfailed behind the real controller and the real death lock (as main.js composes them).
  describe("ms-inventory:drop:spawnfailed", () => {
    const EVENT = "ms-inventory:drop:spawnfailed";
    const FORGED = "drop:00000000-0000-4000-8000-000000000999";
    function wired(env, dead = new Set()) {
      const death = createDeath({ service: env.service, drops: env.drops, getDefinition: name => DEFS[name], mode: "none", placement: () => null, isDead: id => dead.has(id), logger: { error() {} } });
      const routes = death.guardRoutes({ ...createRoutes({ service: env.service, notify() {} }), ...env.drops.routes });
      const controller = createController({ routes, limits: { burst: 1000, refillMs: 1 }, core: env.core, characters: env.characters,
        isReady: () => true, send: (player, name, body) => env.state.sent.push([player.id, name, structuredClone(body)]), notify() {}, logger: { error() {} }, clock: env.sched.clock });
      return { report: (playerId, input) => controller.handle(EVENT, { id: playerId, connected: true }, input) };
    }
    const reports = (env, key) => env.state.errors.filter(line => line.includes(key) && line.includes("could not spawn")).length;
    const results = env => env.state.sent.filter(([, name]) => name === "ms-inventory:result");

    test("a player in range of a live drop reports it once: reportSpawnFailure runs, one error line per drop, no item, row or object changes, no reply", async () => {
      const env = makeEnv();
      const key = await env.join(1, "11", items([1, "potion", 2]));
      await env.join(2, "22", []);
      await env.toGround(1);
      const dropKey = env.secondary(1).key;
      await env.flushNow();
      const before = JSON.stringify([env.service.inspect(dropKey), env.service.inspect(key), dropRows(env), [...env.world.live.keys()], env.world.destroyed]);
      const sentBefore = results(env).length;
      const ctl = wired(env);
      await ctl.report(2, { key: dropKey });
      assert.equal(reports(env, dropKey), 1);
      await env.sched.advance(10000);
      await ctl.report(1, { key: dropKey }); // the same drop again, from another player: still one line
      await env.flushNow();
      assert.equal(reports(env, dropKey), 1);
      assert.equal(JSON.stringify([env.service.inspect(dropKey), env.service.inspect(key), dropRows(env), [...env.world.live.keys()], env.world.destroyed]), before);
      assert.equal(env.drops.size(), 1);
      assert.equal(results(env).length, sentBefore, "fire and forget: nothing is answered");
      assert.equal(env.count(dropKey, "potion"), 1);
      assert.equal(env.count(key, "potion"), 1);
    });

    test("forged, stale or malformed reports change nothing and log nothing", async () => {
      const env = makeEnv();
      await env.join(1, "11", items([1, "potion", 1]));
      await env.join(2, "22", [], { position: { x: 500000, y: 200, z: -86000 } }); // far away
      await env.join(3, "33", [], { world: 5 }); // another world
      await env.join(4, "44", [], { area: "Elsewhere" }); // another map
      await env.toGround(1);
      const dropKey = env.secondary(1).key;
      const ctl = wired(env);
      for (const [who, input] of [
        [2, { key: dropKey }], [3, { key: dropKey }], [4, { key: dropKey }], [1, { key: FORGED }], [1, { key: "drop:none" }], [1, { key: "char:11" }], [1, { key: "stash:vault" }],
        [1, { key: dropKey.toUpperCase().replace("DROP:", "drop:") + "x" }], [1, { key: dropKey, extra: 1 }], [1, { key: [dropKey] }], [1, { key: { toString: () => dropKey } }],
        [1, {}], [1, null], [1, "x"], [1, [dropKey]], [1, { key: 7 }], [1, { key: "" }], [1, { key: dropKey + " " }], [1, { key: "drop:" + "a".repeat(5000) }],
      ]) await ctl.report(who, input);
      assert.equal(env.state.errors.length, 0);
      assert.equal(env.count(dropKey, "potion"), 1);
      // a player that is in game but has no active inventory is ignored too
      env.state.players.set(9, { sessionId: "709", characterId: "99", position: { x: 100, y: 200, z: -86000 }, world: 0, area: "Overland" });
      await ctl.report(9, { key: dropKey });
      assert.equal(reports(env, dropKey), 0);
      // and an expired drop that the purge has not removed yet
      env.sched.skip(61 * 60000);
      await ctl.report(1, { key: dropKey });
      assert.equal(reports(env, dropKey), 0);
      assert.equal(env.count(dropKey, "potion"), 1);
    });

    test("a dead player is locked out (the route is not in DEAD_OPEN_ROUTES), and the lock is lifted when they live again", async () => {
      const env = makeEnv();
      await env.join(1, "11", items([1, "potion", 1]));
      await env.toGround(1);
      const dropKey = env.secondary(1).key;
      const dead = new Set([1]);
      const ctl = wired(env, dead);
      assert.equal(DEAD_OPEN_ROUTES.includes(EVENT), false);
      assert.equal(UNLOCKED_ROUTES.includes(EVENT), false, "the searched are locked out as well (search.js guards every route outside its list)");
      await ctl.report(1, { key: dropKey });
      assert.equal(reports(env, dropKey), 0);
      dead.clear();
      await ctl.report(1, { key: dropKey });
      assert.equal(reports(env, dropKey), 1);
    });

    test("rate limited per player: a second report inside the window is ignored, one after it is accepted", async () => {
      const env = makeEnv();
      await env.join(1, "11", items([1, "potion", 1]));
      await env.join(2, "22", items([1, "potion", 1]));
      await env.toGround(1);
      const first = env.secondary(1).key;
      await env.toGround(2);
      const second = env.secondary(2).key;
      assert.notEqual(first, second);
      const ctl = wired(env);
      await ctl.report(1, { key: first });
      await ctl.report(1, { key: second });
      assert.deepEqual([reports(env, first), reports(env, second)], [1, 0]);
      env.sched.skip(SPAWN_REPORT_RATE_MS);
      await ctl.report(1, { key: second });
      assert.deepEqual([reports(env, first), reports(env, second)], [1, 1]);
      env.drops.release(1); // a disconnect forgets the window
      await ctl.report(1, { key: second });
      assert.equal(reports(env, second), 1, "one line per drop whatever the window");
    });
  });

  test("a world object that cannot be created leaves a persisted, pickable drop; stop destroys the objects", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 2]));
    env.world.api.create = () => { throw new TypeError("bad mesh"); };
    assert.equal((await env.toGround(1)).ok, true);
    await env.flushNow();
    assert.equal(dropRows(env).length, 1);
    assert.ok(env.state.errors.some(line => line.includes("world object")));
    env.drops.stop();
    assert.equal(env.world.destroyed.length, 1);
    assert.equal(env.sched.count(), 0);
  });
});

describe("system drops (ruling 10)", () => {
  const from = (key, slot, count) => ({ from: { key, slot }, count });
  const at = { position: { x: 100, y: 200, z: -86000 }, virtualWorld: 0, areaId: "Overland" };

  test("exempt from the rate and the cap, expires by the TTL, destroys no item", async () => {
    const env = makeEnv({ dropMax: 2 });
    for (const n of [1, 2]) env.repo.rows.set(storedDrop(n).key, storedDrop(n));
    await env.drops.load();
    const key = await env.join(1, "11", items([1, "potion", 2], [2, "galleon", 40]));
    const result = await env.drops.systemDrop({ ...at, moves: [from(key, 1, 2), from(key, 2, 40)], items: [{ name: "letter", count: 3 }] });
    assert.equal(result.ok, true);
    assert.equal(env.drops.size(), 3);
    assert.deepEqual([env.count(key, "potion"), env.count(key, "galleon")], [0, 0]);
    assert.deepEqual([env.count(result.key, "potion"), env.count(result.key, "galleon"), env.count(result.key, "letter")], [2, 40, 3]);
    await env.flushNow();
    const row = env.repo.rows.get(result.key);
    assert.deepEqual([row.position.z, row.expiresAt], [-86090, START + 3600000]);
  });

  test("a system drop does not count as the player's drop for the rate, and is not held back by a recent one", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 5]));
    await env.toGround(1);
    env.sched.skip(1000);
    assert.equal((await env.drops.systemDrop({ ...at, moves: [from(key, 1, 1)] })).ok, true);
    assert.equal(env.drops.size(), 2);
  });

  test("at 3 x the cap a throttled error is logged and the system drop is still created", async () => {
    const env = makeEnv({ dropMax: 1 });
    for (const n of [1, 2, 3]) env.repo.rows.set(storedDrop(n).key, storedDrop(n));
    await env.drops.load();
    const lines = () => env.state.errors.filter(line => line.includes("3 times")).length;
    for (let i = 0; i < 2; i++) assert.equal((await env.drops.systemDrop({ ...at, items: [{ name: "potion", count: 1 }] })).ok, true);
    assert.deepEqual([env.drops.size(), lines()], [5, 1]);
  });

  test("database unavailable: DATABASE_UNAVAILABLE for system and player drops, the items stay", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 2]));
    await env.drops.load();
    env.state.ready = false;
    assert.equal((await env.drops.systemDrop({ ...at, moves: [from(key, 1, 2)] })).code, "DATABASE_UNAVAILABLE");
    assert.equal((await env.toGround(1)).code, "DATABASE_UNAVAILABLE");
    assert.deepEqual([env.count(key, "potion"), env.drops.size(), env.world.creates.length], [2, 0, 0]);
  });

  test("a refused system drop (missing items, nothing to drop) changes nothing and leaves no empty drop", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 1]));
    assert.equal((await env.drops.systemDrop({ ...at, moves: [from(key, 1, 1), from(key, 7, 1)] })).ok, false);
    assert.equal((await env.drops.systemDrop({ ...at })).code, "INVALID_INPUT");
    await env.flushNow();
    assert.deepEqual([env.count(key, "potion"), env.drops.size(), dropRows(env).length], [1, 0, 0]);
  });

  test("no client event reaches the system path: crafted payloads of every event create nothing, and a drop move keeps the limits", async () => {
    const env = makeEnv({ dropMax: 1 });
    env.repo.rows.set(storedDrop(1).key, storedDrop(1));
    await env.drops.load();
    const key = await env.join(1, "11", items([1, "potion", 2]));
    const player = { id: 1, connected: true };
    const move = { reqId: "r1", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: env.service.inspect(key).rev };
    for (const name of CLIENT_EVENTS.filter(event => event !== "ms-inventory:close")) {
      await env.controller.handle(name, player, { ...move, system: true, position: { x: 0, y: 0, z: 0 } });
    }
    assert.equal(env.drops.size(), 1);
    await env.controller.handle("ms-inventory:move", player, move);
    assert.deepEqual(env.seen(1, "result").at(-1), { reqId: "r1", ok: false, code: "NO_SPACE" });
    assert.deepEqual([env.count(key, "potion"), env.drops.size()], [2, 1]);
  });
});

describe("one character cannot exhaust the shared drop cap (SEC-05)", () => {
  const from = (key, slot, count) => ({ from: { key, slot }, count });
  const at = { position: { x: 100, y: 200, z: -86000 }, virtualWorld: 0, areaId: "Overland" };
  // One more player drop of the character, from the first slot, past the 3 s rate.
  async function dropOne(env, playerId) {
    env.sched.skip(3000);
    await env.backToGround(playerId);
    return env.toGround(playerId);
  }

  test("the default is 10 live drops per character: the 11th is refused with NO_SPACE and keeps its item, another character can still drop", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", items([1, "potion", 30]));
    await env.join(2, "22", items([1, "potion", 5]));
    assert.equal(env.config.dropPlayerMax, 10);
    for (let i = 0; i < 10; i++) assert.equal((await dropOne(env, 1)).ok, true, `drop ${i + 1}`);
    assert.equal(env.drops.size(), 10);
    const refused = await dropOne(env, 1);
    assert.equal(refused.code, "NO_SPACE");
    assert.deepEqual([env.count(key, "potion"), env.drops.size()], [20, 10]);
    assert.equal((await env.toGround(2)).ok, true);
    assert.equal(env.drops.size(), 11);
  });

  test("a drop that is emptied or expires frees an allowance of the character", async () => {
    const env = makeEnv({ config: { dropPlayerMax: 2 } });
    const key = await env.join(1, "11", items([1, "potion", 10]));
    assert.equal((await dropOne(env, 1)).ok, true);
    const first = [...env.world.live.keys()][0];
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal((await dropOne(env, 1)).code, "NO_SPACE");
    // Expiry: the purge removes the first two, then the character can drop again.
    await env.sched.advance(60 * 60000 + TICK_MS);
    assert.equal(env.drops.size(), 0);
    assert.equal(env.world.live.has(first), false);
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal(env.count(key, "potion"), 10 - 3);
  });

  test("the limit is configurable (MS_INVENTORY_DROP_PLAYER_MAX -> config.dropPlayerMax) and invalid values are refused", async () => {
    const env = makeEnv({ config: { dropPlayerMax: 1 } });
    await env.join(1, "11", items([1, "potion", 5]));
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal((await dropOne(env, 1)).code, "NO_SPACE");
    for (const bad of [0, -1, 1.5, "10", null]) {
      assert.throws(() => makeEnv({ config: { dropPlayerMax: bad } }), TypeError, String(bad));
    }
  });

  test("the global cap counts player drops only: system drops are never refused by it and do not use it up", async () => {
    const env = makeEnv({ dropMax: 2 });
    const key = await env.join(1, "11", items([1, "potion", 20]));
    for (let i = 0; i < 3; i++) assert.equal((await env.drops.systemDrop({ ...at, moves: [from(key, 1, 1)] })).ok, true);
    assert.equal(env.drops.size(), 3);
    // Three system drops are live and the cap is 2, yet two player drops still fit; the third hits the cap.
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal((await dropOne(env, 1)).code, "NO_SPACE");
    assert.equal(env.drops.size(), 5);
    // And a system drop is still created with the cap full.
    assert.equal((await env.drops.systemDrop({ ...at, moves: [from(key, 1, 1)] })).ok, true);
    assert.equal(env.drops.size(), 6);
  });

  test("system drops do not consume the per-character allowance", async () => {
    const env = makeEnv({ config: { dropPlayerMax: 2 } });
    const key = await env.join(1, "11", items([1, "potion", 20]));
    for (let i = 0; i < 4; i++) assert.equal((await env.drops.systemDrop({ ...at, moves: [from(key, 1, 1)] })).ok, true);
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal((await dropOne(env, 1)).ok, true);
    assert.equal((await dropOne(env, 1)).code, "NO_SPACE");
    assert.equal(env.drops.size(), 6);
  });

  test("drops loaded from the database belong to no character: they count toward the global cap but not toward a character's limit", async () => {
    const env = makeEnv({ dropMax: 3, config: { dropPlayerMax: 2 } });
    for (const n of [1, 2]) env.repo.rows.set(storedDrop(n).key, storedDrop(n));
    await env.drops.load();
    await env.join(1, "11", items([1, "potion", 5]));
    await env.join(2, "22", items([1, "potion", 5]));
    assert.equal((await env.toGround(1)).ok, true);
    assert.equal((await dropOne(env, 2)).code, "NO_SPACE"); // 3 live = the global cap, nothing to do with character 22's own limit
    assert.equal(env.drops.size(), 3);
  });
});

// ---- the real Repository and ms-sql, per dialect ----

for (const target of DIALECTS) describe(`drops against the real repository (${target.name})`, { skip: target.skip }, () => {
  let db, sql;
  before(async () => { db = await startDb(target); sql = db.sql; await new Repository(sql).createTables(); });
  after(async () => { await db?.stop(); });
  beforeEach(async () => { await db.resetTables(); await db.seedCharacters(2); });
  const total = async table => Number(await sql.scalar(`SELECT COUNT(*) FROM ${table}`));

  test("created, persisted, recreated after a restart, purged with its log row once expired", async () => {
    const sched = makeScheduler();
    const repository = new Repository(sql, { clock: sched.clock });
    const first = makeEnv({ repository, sched });
    await first.join(1, "1", items([1, "potion", 3]));
    assert.equal((await first.toGround(1, 1, 3)).ok, true);
    await first.flushNow();
    const stored = await repository.loadDrops();
    assert.equal(stored.length, 1);
    assert.deepEqual([stored[0].position, stored[0].areaId, stored[0].virtualWorld, stored[0].expiresAt], [{ x: 100, y: 200, z: -86090 }, "Overland", 0, START + 3600000]);
    first.drops.stop();
    await first.flush.stop();

    const second = makeEnv({ repository, sched });
    await second.drops.load();
    assert.deepEqual(second.world.creates.map(object => [object.key, object.options.z]), [["ms-inventory:drop:" + uuidOf(stored[0].key), -86090]]);
    sched.skip(3600000);
    assert.deepEqual([(await repository.loadDrops()).length, (await repository.loadExpiredDrops()).length], [0, 1]);
    await second.drops.purge();
    await second.flushNow();
    assert.equal(await total("ms_inventories"), 1, "only the player's inventory is left");
    assert.equal(await sql.scalar("SELECT action FROM ms_inventory_log"), "drop_expired");
    second.drops.stop();
    await second.flush.stop();
  });
});
