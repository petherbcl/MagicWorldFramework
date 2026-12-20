"use strict";

// STORY-04.10: death modes, wired as main.js wires them: the REAL service, flush, hooks, drops, use flow, search flow, routes and controller
// over a fake repository, a fake `WorldObject`, a fake clock with timers and fake players. Then the main.js wiring (ArcaneMP globals faked)
// and the audit row through the real Repository over the real ms-sql on every dialect the environment offers (PostgreSQL on PGlite).
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createInventoryService } = require("../server/inventory");
const { createFlush } = require("../server/flush");
const { createHooks } = require("../server/hooks");
const { createDrops } = require("../server/drops");
const { createDeath, auditDetails, DEAD_OPEN_ROUTES } = require("../server/death");
const { createUseFlow } = require("../server/use");
const { createHandlers } = require("../server/handlers");
const { createSearchFlow } = require("../server/search");
const { createRoutes } = require("../server/routes");
const { createController, CLIENT_EVENTS } = require("../server/controller");
const { loadConfig } = require("../server/config");
const { Repository } = require("../server/database/repository");
const game = require("../server/game");
const { DIALECTS, startDb } = require("./helpers/sql");

const DEFS = Object.freeze({
  galleon: { name: "galleon", kind: "currency", stack: true, weight: 0 },
  potion: { name: "potion", label: "Poção", kind: "item", stack: true, weight: 300, usable: true, consume: 1, useTimeMs: 3000 },
  relic: { name: "relic", kind: "item", stack: false, weight: 50, keepOnDeath: true },
  letter: { name: "letter", kind: "item", stack: false, weight: 20 },
  scarf: { name: "scarf", kind: "gear", stack: false, weight: 150, native: { itemId: "Neck_1", slot: "Neck" } },
});
const START = Date.UTC(2026, 11, 9, 12, 0, 0);
const MODEL = loadConfig({}, { envFile: null }).dropModel;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const item = (slot, name, count = 1) => ({ slot, name, count, metadata: {} });
const CARRIED = Object.freeze([item(1, "galleon", 40), item(2, "potion", 3), item(3, "relic"), item(4, "letter"), item(5, "scarf"), item(6, "galleon", 2), item(7, "ghost", 4)]);
const WORN = Object.freeze({ Neck: { name: "scarf", metadata: {} } });

function makeScheduler() {
  let now = START, seq = 0;
  const timers = new Map();
  return {
    clock: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    skip(ms) { now += ms; },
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
  const live = new Map(), creates = [];
  let nextId = 500;
  const api = {
    create(key, model, options) {
      const object = { id: ++nextId, key, model, options: { ...options }, simulatorId: 0, position: { x: options.x, y: options.y, z: options.z }, space: null,
        setVirtualWorld(world, map) { this.space = [world, map]; } };
      live.set(key, object);
      creates.push(object);
      return object;
    },
    destroy: key => live.delete(key),
  };
  return { api, live, creates };
}

// `holdDrops`: loads of new drop inventories wait until state.release() is called.
function fakeRepository(state) {
  const rows = new Map();
  let nextId = 100;
  return {
    rows,
    async loadByKey(key) {
      if (state.hold !== null && key.startsWith("drop:")) await state.hold;
      const row = rows.get(key);
      return row ? structuredClone(row) : null;
    },
    async loadDrops() { return [...rows.values()].filter(row => row.kind === "drop").map(row => structuredClone(row)); },
    async loadExpiredDrops() { return []; },
    async writeBatch(batch) {
      state.batches.push(structuredClone(batch));
      const created = batch.creates.map(input => { const id = String(++nextId); rows.set(input.key, { ...structuredClone(input), id, version: 0 }); return { key: input.key, id, version: 0 }; });
      const updated = batch.updates.map(input => { const row = rows.get(input.key); Object.assign(row, { items: structuredClone(input.items), version: row.version + 1 }); return { id: row.id, version: row.version }; });
      const deleted = batch.deletes.map(input => { rows.delete(input.key); return { id: input.id }; });
      state.logs.push(...batch.logs);
      return { created, updated, deleted };
    },
  };
}

function makeEnv({ mode = "all", dropMax = 300, repository = null } = {}) {
  const state = { ready: true, batches: [], logs: [], errors: [], warnings: [], sent: [], events: [], players: new Map(), hold: null, release: null };
  const sched = makeScheduler();
  const world = makeWorld();
  const logger = { error: line => state.errors.push(line), warn: line => state.warnings.push(line), info() {}, log() {} };
  const repo = repository ?? fakeRepository(state);
  const config = { ...loadConfig({}, { envFile: null }), dropMax, deathMode: mode };
  const core = {
    Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId, userId: "9" + id } : null), isReady: id => state.players.has(id),
      hasPermission: async () => true }, // /revistar without a consent prompt
    Players: { isDead: id => state.players.get(id)?.dead === true },
  };
  const characters = { isPlaying: id => state.players.has(id), getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId } : null) };
  const hud = { hidden: new Map(), setHidden(playerId, owner, value) { this.hidden.set(playerId, value); return { ok: true }; }, notify: () => ({ ok: true }) };
  const hooks = createHooks({ clock: sched.clock, logger });
  const handlers = createHandlers();
  const send = (playerId, name, body) => state.sent.push([playerId, name, structuredClone(body)]);
  let drops = null, useFlow = null, searchFlow = null;
  const flush = createFlush({ repository: repo, isReady: () => state.ready, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger, beforeSnapshot: () => { if (drops) drops.refreshPositions(); } });
  const service = createInventoryService({
    repository: repo, core, characters, hud: () => hud, clock: sched.clock, send, getDefinition: name => DEFS[name], logger, hooks,
    emit: (name, payload) => { if (useFlow) useFlow.serviceEvent(name, payload); if (searchFlow) searchFlow.serviceEvent(name, payload); state.events.push([name, payload]); },
    selectSecondary: ctx => (searchFlow ? searchFlow.selectSecondary(ctx) : null),
    persistence: { markDirty: flush.markDirty, writable: flush.writable, log: flush.log, markDeleted: flush.markDeleted, isDeleting: flush.isDeleting },
    onChange: changes => { if (useFlow) useFlow.inventoryChanged(changes); if (drops) drops.inventoryChanged(changes); },
    ground: { slots: config.playerSlots, drop: request => drops.playerDrop(request) },
  });
  flush.bind(service);
  const placement = playerId => {
    const p = state.players.get(playerId);
    return p ? game.placement({ connected: true, position: p.position, virtualWorld: p.world, location: () => ({ areaId: p.area }) }) : null;
  };
  drops = createDrops({
    service, repository: repo, objects: game.worldObjects(() => world.api), placement, send, getDefinition: name => DEFS[name], hooks,
    writable: key => flush.writable([key]), activePlayers: () => [...state.players].map(([playerId, p]) => ({ playerId, sessionId: p.sessionId })),
    config, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger,
  });
  const death = createDeath({ service, drops, getDefinition: name => DEFS[name], placement, mode, isDead: id => core.Players.isDead(id), logger });
  useFlow = createUseFlow({ service, handlers, getDefinition: name => DEFS[name], hooks, writable: key => flush.writable([key]), core, characters,
    getHud: () => hud, send, emit() {}, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger });
  const whereabouts = playerId => { const p = state.players.get(playerId); return p ? { position: p.position, space: p.world + "\u0000" + p.area } : null; };
  searchFlow = createSearchFlow({
    service, core, characters, whereabouts, maxDistance: config.interactDistance, send, emit() {}, audit: flush.log, getHud: () => hud,
    resolveNearest: playerId => {
      const other = [...state.players].find(([id, p]) => id !== playerId && !p.dead);
      return other ? { ok: true, playerId: other[0], sessionId: other[1].sessionId, characterId: other[1].characterId } : { ok: false, code: "NO_TARGET" };
    },
    clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger,
  });
  const controller = createController({
    routes: death.guardRoutes(searchFlow.guardRoutes({ ...createRoutes({ service, notify() {} }), ...useFlow.routes, ...searchFlow.routes })),
    limits: { burst: 1000, refillMs: 1 }, core, characters, isReady: () => true, send: (player, name, body) => send(player.id, name, body), notify() {}, logger, clock: sched.clock,
  });

  async function join(playerId, characterId, carried = CARRIED, { worn = WORN, open = false, ...at } = {}) {
    state.players.set(playerId, { sessionId: "70" + playerId, characterId, position: { x: 100, y: 200, z: -86000 }, world: 3, area: "Dungeon_A", ...at });
    const key = "char:" + characterId;
    if (repository === null) {
      repo.rows.set(key, { id: String(playerId), key, kind: "player", characterId, slots: 50, maxWeight: 30000, items: structuredClone(carried), equipment: structuredClone(worn),
        areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 0 });
      assert.equal((await service.loadInventory(key)).ok, true);
    } else {
      const spec = { create: true, slots: 50, maxWeight: 30000, seed: container => { for (const row of carried) container.add(row.name, row.count, row.metadata, row.slot); return { ok: true }; } };
      assert.equal((await service.loadInventory(key, spec)).ok, true);
    }
    assert.equal(service.attachPlayer({ playerId, sessionId: "70" + playerId, characterId, key }).ok, true);
    if (open) assert.equal((await service.open(playerId, "70" + playerId)).ok, true);
    return key;
  }
  // The ms:playerDied listener of main.js.
  function die(playerId, extra = {}) {
    const player = state.players.get(playerId);
    player.dead = true;
    const payload = { playerId, sessionId: player.sessionId, userId: "9" + playerId, characterId: player.characterId, ...extra };
    service.close(playerId, payload.sessionId, "DEAD");
    searchFlow.died(payload);
    return death.died(payload);
  }
  const names = key => service.inspect(key).document.items.map(row => `${row.slot}:${row.name}x${row.count}`);
  const dropKeys = () => [...world.live.keys()].map(key => "drop:" + key.slice("ms-inventory:drop:".length));
  const flushNow = async () => { await flush.flushNow(); await settle(); };
  const hold = () => { state.hold = new Promise(resolve => { state.release = () => { state.hold = null; resolve(); }; }); };
  return { sched, state, world, repo, hooks, handlers, flush, service, drops, death, useFlow, searchFlow, controller, hud, join, die, names, dropKeys, flushNow, hold };
}

const ALL_SLOTS = ["1:galleonx40", "2:potionx3", "3:relicx1", "4:letterx1", "5:scarfx1", "6:galleonx2", "7:ghostx4"];

describe("death modes", () => {
  for (const [mode, kept, dropped] of [
    ["none", ALL_SLOTS, null],
    ["galleons", ["2:potionx3", "3:relicx1", "4:letterx1", "5:scarfx1", "7:ghostx4"], ["1:galleonx40", "2:galleonx2"]],
    ["all", ["3:relicx1", "7:ghostx4"], ["1:galleonx40", "2:potionx3", "3:letterx1", "4:scarfx1", "5:galleonx2"]],
  ]) {
    test(`mode ${mode}`, async () => {
      const env = makeEnv({ mode });
      const key = await env.join(1, "11");
      assert.deepEqual(env.names(key), ALL_SLOTS);
      assert.equal((await env.die(1)).ok, true);
      await env.flushNow();
      assert.deepEqual(env.names(key), kept);
      assert.equal(env.service.inspect(key).document.equipment.Neck.name, "scarf", "worn gear stays");
      assert.deepEqual(env.dropKeys().map(env.names), dropped === null ? [] : [dropped]);
      assert.equal(env.state.logs.filter(row => row.action === "death_drop").length, dropped === null ? 0 : 1);
      assert.deepEqual(env.state.warnings, []);
    });
  }

  test("one drop at the death position, world and area, with one death_drop row in the same flush as the move", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11");
    env.hold();
    const done = env.die(1);
    Object.assign(env.state.players.get(1), { position: { x: 9000, y: 9000, z: 0 }, world: 0, area: "Overland" }); // respawned elsewhere during the load
    env.state.release();
    const result = await done;
    await env.flushNow();
    const row = env.repo.rows.get(result.key);
    assert.deepEqual([row.position, row.virtualWorld, row.areaId], [{ x: 100, y: 200, z: -86090 }, 3, "Dungeon_A"]);
    assert.equal(env.world.creates.length, 1);
    assert.deepEqual([env.world.creates[0].model, env.world.creates[0].space], [MODEL, [3, "Dungeon_A"]]);
    const batch = env.state.batches.find(candidate => candidate.logs.length > 0);
    assert.deepEqual(batch.logs, [{ action: "death_drop", inventoryKey: key, targetKey: result.key, actorCharacterId: "11", actorUserId: "91",
      details: { mode: "all", items: { galleon: 42, potion: 3, letter: 1, scarf: 1 } } }]);
    assert.deepEqual([batch.updates.map(update => update.key), batch.creates.map(create => create.key)], [[key], [result.key]]);
  });

  test("nothing to move: no drop, no row, no warning", async () => {
    const env = makeEnv();
    await env.join(1, "11", [item(1, "relic")]);
    assert.deepEqual(await env.die(1), { ok: true, dropped: false });
    await env.flushNow();
    assert.deepEqual([env.drops.size(), env.state.logs, env.state.warnings], [0, [], []]);
  });

  test("a repeated death event while the drop is in progress, or after it, makes no second drop", async () => {
    const env = makeEnv();
    await env.join(1, "11");
    env.hold();
    const first = env.die(1);
    assert.equal((await env.die(1)).code, "BUSY");
    env.state.release();
    assert.equal((await first).ok, true);
    assert.deepEqual(await env.die(1), { ok: true, dropped: false });
    assert.equal(env.drops.size(), 1);
  });

  test("ruling 10: the death drop ignores MS_INVENTORY_DROP_MAX and the 3 s rate of the player", async () => {
    const env = makeEnv({ dropMax: 1 });
    const key = await env.join(1, "11", [item(1, "potion", 2), item(2, "letter")], { open: true });
    const moved = await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: env.service.inspect(key).rev });
    assert.equal(moved.ok, true);
    env.sched.skip(1000);
    assert.equal((await env.die(1)).ok, true);
    assert.equal(env.drops.size(), 2);
    assert.deepEqual(env.names(key), []);
    assert.equal(env.dropKeys().flatMap(env.names).filter(row => row.includes("potion")).length, 2, "no unit destroyed");
  });

  test("a move hook veto: nothing is dropped, the player keeps every item and one warning is logged", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11");
    const seen = [];
    assert.equal(env.hooks.register("shop", "move", ctx => { seen.push([ctx.playerId, ctx.name]); return ctx.name !== "letter"; }).ok, true);
    assert.equal((await env.die(1)).code, "VETOED");
    await env.flushNow();
    assert.deepEqual(env.names(key), ALL_SLOTS);
    assert.deepEqual([env.drops.size(), env.world.creates.length, env.state.logs], [0, 0, []]);
    assert.deepEqual([...env.repo.rows.keys()], [key], "no empty drop is stored");
    assert.deepEqual(seen[0], [1, "galleon"], "the hooks see the dead player");
    assert.equal(env.state.warnings.length, 1);
    assert.match(env.state.warnings[0], /vetoed/);
  });

  test("database unavailable: DATABASE_UNAVAILABLE, the items stay and the inventory, search and use are still closed", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", CARRIED, { open: true });
    env.state.ready = false;
    assert.equal((await env.die(1)).code, "DATABASE_UNAVAILABLE");
    assert.deepEqual([env.names(key), env.drops.size(), env.world.creates.length], [ALL_SLOTS, 0, 0]);
    assert.equal(env.service.viewOf(1, "701").open, false);
    assert.equal(env.hud.hidden.get(1), false);
    assert.equal(env.state.warnings.length, 1);
  });

  test("death closes everything: the inventory, a search of either side and a waiting use (DEAD), and the HUD is given back", async () => {
    const env = makeEnv();
    assert.equal(env.handlers.registerUse("shop", "potion", () => true).ok, true);
    const key = await env.join(1, "11", CARRIED);
    await env.join(2, "22", [item(1, "potion")]);
    assert.equal((await env.service.open(1, "701")).ok, true);
    await env.controller.handle("ms-inventory:use", { id: 1, connected: true }, { reqId: "u1", slot: 2, rev: env.service.inspect(key).rev });
    assert.equal((await env.searchFlow.start(2, "702")).ok, true);
    await settle();
    assert.deepEqual([env.searchFlow.stats().searches, env.hud.hidden.get(1), env.hud.hidden.get(2)], [1, true, true]);

    assert.equal((await env.die(1)).ok, true);
    await settle();
    assert.equal(env.searchFlow.stats().searches, 0);
    assert.deepEqual([env.service.viewOf(1, "701").open, env.service.viewOf(2, "702").open], [false, false]);
    assert.deepEqual([env.hud.hidden.get(1), env.hud.hidden.get(2)], [false, false]);
    const ended = env.state.sent.filter(([id, name]) => id === 1 && name === "ms-inventory:use:ended").map(([, , body]) => body);
    assert.deepEqual(ended, [{ reqId: "u1", state: "cancelled", code: "DEAD" }]);
    await env.sched.advance(5000);
    assert.deepEqual(env.names(key), ["3:relicx1", "7:ghostx4"], "the cancelled use consumed nothing");
  });

  test("a slot locked under a running use handler stays (its cost already paid before the call, SEC-01); the rest is dropped and the cost stays", async () => {
    const env = makeEnv();
    let finish;
    env.handlers.registerUse("shop", "potion", () => new Promise(resolve => { finish = resolve; }));
    const key = await env.join(1, "11", CARRIED, { open: true });
    await env.controller.handle("ms-inventory:use", { id: 1, connected: true }, { reqId: "u1", slot: 2, rev: env.service.inspect(key).rev });
    await env.sched.advance(3000);
    assert.equal(env.service.isSlotLocked(key, 2), true);

    const result = await env.die(1);
    assert.equal(result.ok, true);
    assert.deepEqual(env.names(key), ["2:potionx2", "3:relicx1", "7:ghostx4"]);
    assert.deepEqual(env.names(result.key), ["1:galleonx40", "2:letterx1", "3:scarfx1", "4:galleonx2"]);
    assert.equal(env.state.warnings.length, 1);
    finish(true);
    await settle();
    assert.deepEqual(env.names(key), ["2:potionx2", "3:relicx1", "7:ghostx4"]);
  });

  test("while the drop loads, a respawned player's move is refused BUSY and the rows are read again before they leave", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11", [item(1, "potion", 5), item(2, "letter")]);
    env.hold();
    const done = env.die(1);
    env.state.players.get(1).dead = false; // alive again before the drop finished (a dead sender answers DEAD, STORY-04.18)
    assert.equal((await env.service.open(1, "701")).ok, true);
    await env.controller.handle("ms-inventory:move", { id: 1, connected: true },
      { reqId: "m1", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 9 }, count: 5, rev: env.service.inspect(key).rev });
    assert.deepEqual(env.state.sent.filter(([, name]) => name === "ms-inventory:result").at(-1)[2], { reqId: "m1", ok: false, code: "BUSY" });
    assert.equal(env.service.remove(key, "potion", 2).ok, true); // server code (another resource) changes the inventory meanwhile
    env.state.release();
    const result = await done;
    assert.equal(result.ok, true);
    assert.deepEqual(env.names(result.key), ["1:potionx3", "2:letterx1"]);
    assert.deepEqual(env.names(key), []);
    // The hold ends with the drop: the route answers again.
    assert.equal((await env.service.open(1, "701")).ok, true);
    await env.controller.handle("ms-inventory:move", { id: 1, connected: true },
      { reqId: "m2", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 9 }, count: 1, rev: env.service.inspect(key).rev });
    assert.notEqual(env.state.sent.filter(([, name]) => name === "ms-inventory:result").at(-1)[2].code, "BUSY");
  });

  for (const [title, leave] of [
    ["disconnects", env => { env.service.detachPlayer(1, "DISCONNECT"); env.state.players.delete(1); }],
    ["is replaced by another session on the same player id", env => { env.state.players.set(1, { sessionId: "999", characterId: "33", position: { x: 0, y: 0, z: 0 }, world: 0, area: "Overland" }); }],
    ["switches character", env => { env.state.players.get(1).characterId = "33"; }],
  ]) {
    test(`a player that ${title} while the drop loads: nothing leaves and no empty drop stays`, async () => {
      const env = makeEnv();
      const key = await env.join(1, "11");
      env.hold();
      const done = env.die(1);
      leave(env);
      env.state.release();
      assert.deepEqual(await done, { ok: true, dropped: false });
      await env.flushNow();
      assert.deepEqual(env.names(key), ALL_SLOTS);
      assert.deepEqual([env.drops.size(), env.world.creates.length, [...env.repo.rows.keys()]], [0, 0, [key]]);
    });
  }

  test("a stale or malformed event, an unknown position and a stopped drop store move nothing", async () => {
    const env = makeEnv();
    const key = await env.join(1, "11");
    for (const payload of [null, {}, { playerId: "1", sessionId: "701" }]) assert.equal((await env.death.died(payload)).code, "INVALID_INPUT");
    assert.equal((await env.death.died({ playerId: 1, sessionId: "1" })).code, "SESSION_MISMATCH");
    assert.equal((await env.death.died({ playerId: 1, sessionId: "701", characterId: "99" })).code, "SESSION_MISMATCH");
    env.state.players.get(1).area = "";
    assert.equal((await env.death.died({ playerId: 1, sessionId: "701" })).code, "NOT_READY");
    env.state.players.get(1).area = "Overland";
    env.drops.stop();
    assert.equal((await env.death.died({ playerId: 1, sessionId: "701" })).code, "NOT_READY");
    assert.deepEqual(env.names(key), ALL_SLOTS);
    assert.equal(env.drops.size(), 0);
  });

  test("the audit details stay within a log row and say how many names were left out", () => {
    const taken = Array.from({ length: 200 }, (_, index) => ({ name: "item_with_a_rather_long_name_" + index, count: 999999999 }));
    const details = auditDetails("all", taken);
    assert.ok(Buffer.byteLength(JSON.stringify(details)) <= 2048);
    assert.equal(Object.keys(details.items).length + details.omitted, 200);
  });
});

describe("STORY-04.18: a dead player cannot touch their inventory", () => {
  const player = { id: 1, connected: true };
  const results = env => env.state.sent.filter(([id, name]) => id === 1 && name === "ms-inventory:result").map(([, , body]) => body);
  const requests = rev => [
    ["move", { reqId: "move", from: { inv: "player", slot: 4 }, to: { inv: "player", slot: 20 }, count: 1, rev }],
    ["use", { reqId: "use", slot: 2, rev }],
    ["action", { reqId: "action", slot: 2, actionId: "inspect", rev }],
    ["give:peek", { reqId: "peek", slot: 4 }],
    ["give", { reqId: "give", slot: 4, count: 1, token: "gt-1", rev }],
  ];

  for (const mode of ["none", "all"]) {
    test(`mode ${mode}: move, use, action, give and give:peek answer DEAD with nothing changed; alive again, the move succeeds`, async () => {
      const env = makeEnv({ mode });
      let uses = 0;
      env.handlers.registerUse("shop", "potion", () => { uses += 1; return true; });
      // keepOnDeath rows only, so the death drop of mode "all" leaves them in place.
      const key = await env.join(1, "11", [item(3, "relic"), item(4, "relic")]);
      await env.die(1);
      assert.equal((await env.service.open(1, "701")).ok, true, "opening stays possible");
      const before = env.names(key);
      const rev = env.service.inspect(key).rev;
      const guarded = env.death.guardRoutes(Object.fromEntries(CLIENT_EVENTS.map(name => [name, async () => ({ ok: true })])));
      for (const [name, body] of requests(rev)) {
        // give / give:peek are not in this table's routes: ask the guard itself.
        if (name.startsWith("give")) assert.deepEqual(await guarded["ms-inventory:" + name]({ playerId: 1, sessionId: "701" }, body), { ok: false, code: "DEAD" }, name);
        else {
          await env.controller.handle("ms-inventory:" + name, player, body);
          assert.deepEqual(results(env).at(-1), { reqId: body.reqId, ok: false, code: "DEAD" }, name);
        }
      }
      await env.sched.advance(5000);
      assert.deepEqual([env.names(key), env.service.inspect(key).rev, uses], [before, rev, 0]);

      await env.controller.handle("ms-inventory:close", player, {});
      assert.equal(env.service.viewOf(1, "701").open, false, "closing stays possible");
      assert.equal(env.hud.hidden.get(1), false);

      env.state.players.get(1).dead = false;
      assert.equal((await env.service.open(1, "701")).ok, true);
      await env.controller.handle("ms-inventory:move", player, { reqId: "alive", from: { inv: "player", slot: 4 }, to: { inv: "player", slot: 20 }, count: 1, rev: env.service.inspect(key).rev });
      assert.deepEqual(results(env).at(-1), { reqId: "alive", ok: true });
      assert.deepEqual(env.names(key), ["3:relicx1", "20:relicx1"]);
    });
  }

  test("deny by default: only the open routes reach their handler for a dead player, a new one is locked, non-functions are kept", async () => {
    const env = makeEnv();
    await env.join(1, "11");
    env.state.players.get(1).dead = true;
    const calls = [];
    const names = [...CLIENT_EVENTS, "ms-inventory:future"];
    const guarded = env.death.guardRoutes({ ...Object.fromEntries(names.map(name => [name, async () => { calls.push(name); return { ok: true }; }])), other: 7 });
    const ctx = { playerId: 1, sessionId: "701" };
    for (const name of names) {
      const open = DEAD_OPEN_ROUTES.includes(name);
      assert.deepEqual(await guarded[name](ctx, {}), open ? { ok: true } : { ok: false, code: "DEAD" }, name);
    }
    assert.deepEqual(calls.sort(), [...DEAD_OPEN_ROUTES].sort());
    assert.deepEqual([...DEAD_OPEN_ROUTES].sort(), ["close", "open", "search:answer", "search:end", "secondary:close", "use:cancel"].map(name => "ms-inventory:" + name));
    assert.equal(guarded.other, 7);
    assert.throws(() => createDeath({ mode: "none" }), TypeError, "isDead is required in every mode");
  });

  test("an exhausted rate limit does not keep a closed page without its HUD", async () => {
    const env = makeEnv();
    await env.join(1, "11", CARRIED, { open: true });
    const limited = createController({
      routes: createRoutes({ service: env.service, notify() {} }), limits: { burst: 1, refillMs: 100000 }, core: { Users: { get: () => ({ sessionId: "701" }), isReady: () => true } },
      characters: { isPlaying: () => true }, isReady: () => true, send() {}, notify() {}, clock: env.sched.clock,
    });
    await limited.handle("ms-inventory:open", player, {});
    await limited.handle("ms-inventory:open", player, {}); // the bucket is empty now
    assert.equal(env.hud.hidden.get(1), true);
    await limited.handle("ms-inventory:close", player, {});
    assert.equal(env.service.viewOf(1, "701").open, false);
    assert.equal(env.hud.hidden.get(1), false);
  });
});

test("main.js wiring: ms:playerDied closes first and then drops what MS_INVENTORY_DEATH_MODE takes, at the Player's position", async () => {
  const SERVER = path.join(__dirname, "..", "server");
  const handlers = {}, calls = [], errors = [];
  const rows = [item(1, "galleon", 5), item(2, "anything")];
  const service = {
    isOperational: () => true, close: (...args) => { calls.push(["close", ...args]); return { ok: true }; }, open: async () => ({ ok: true }), closeSecondary: async () => ({ ok: true }),
    viewOf: () => ({ key: "char:11", characterId: "11", open: false }), inspect: () => ({ ok: true, rev: 1, document: { slots: 50, items: rows } }),
    isSlotLocked: () => false, log: () => true, shutdown() {}, snapshotDirty: () => [], markFlushed() {}, loadInventory() {}, isLoaded() {}, unloadInventory() {},
    attachPlayer() {}, detachPlayer() {}, sessionEnded() {}, count: () => ({ ok: true, count: 0 }), getSlot() {}, lockSlot() {}, remove() {}, move() {}, moveFromClient() {},
    transaction: () => ({ ok: false }), discard: () => ({ ok: true }), setDropPosition: () => false,
    search: () => ({ ok: true, slots: [] }), setMetadata() {}, sweep() {}, secondaryOf: () => null, // and the stashes of STORY-04.12
    canCarry: () => ({ ok: false, code: "NO_SPACE" }), add: () => ({ ok: false, code: "NO_SPACE" }), // the native loot of STORY-04.14 is built over it too
  };
  const drops = { systemDrop: async request => { calls.push(["systemDrop", request]); return { ok: true, key: "drop:x" }; }, load: async () => ({}), stop() {}, release() {}, points: () => [], nearest: () => null, descriptor: () => null, wake() {}, routes: {} };
  const player = { id: 4, connected: true, position: { x: 1, y: 2, z: 3 }, virtualWorld: 7, location: () => ({ areaId: "Overland" }), emit() {} };
  const exportsByName = {
    Sql: { isReady: () => true, dialect: "postgres", awaitConnection: async () => true, withLock: async (name, fn) => fn({ single: async () => ({ present: 1 }), query: async () => [] }) },
    Core: { Users: { get: () => ({ sessionId: "804" }), isReady: () => true } },
    Characters: { isPlaying: () => true, getSelected: () => ({ characterId: "11" }) },
  };
  const config = { ...loadConfig({}, { envFile: null }), deathMode: "galleons", starterKit: [] };
  vm.runInNewContext(fs.readFileSync(path.join(SERVER, "main.js"), "utf8"), {
    console: { log() {}, error: line => errors.push(line), warn() {} },
    Events: { on: (name, fn) => { handlers[name] = fn; }, onClient() {}, emit() {} },
    Exports: { get: (resource, name) => exportsByName[name] ?? null, register: () => true },
    PlayerManager: { getById: id => (id === 4 ? player : null) }, Chat: { sendToPlayer() {} },
    InventoryCatalog: { get: id => ({ itemId: id, kind: id === "BroomHouse" ? "mount" : "gear" }), has: () => true },
    setTimeout, clearTimeout,
    require: request => {
      if (request === "./inventory") return { createInventoryService: () => service };
      if (request === "./drops") return { createDrops: () => drops };
      if (request === "./config") return { loadConfig: () => config };
      // Every item name is a plain item for the death flow; the real catalog is used for the rest.
      if (request === "./death") return { createDeath: deps => createDeath({ ...deps, getDefinition: name => DEFS[name] ?? { name } }) };
      return require(path.join(SERVER, request));
    },
  }, { filename: "server/main.js" });
  await handlers.resourceStart("ms-inventory").catch(error => assert.fail(error.message + " " + errors.join("; ")));
  handlers["ms:playerDied"]({ playerId: 4, sessionId: "804", userId: "1", characterId: "11" });
  await settle();
  assert.deepEqual(calls.map(call => call[0]), ["close", "systemDrop"]);
  assert.deepEqual(calls[0].slice(1), [4, "804", "DEAD"]);
  const request = calls[1][1];
  assert.deepEqual([request.position, request.virtualWorld, request.areaId, request.playerId], [{ x: 1, y: 2, z: 3 }, 7, "Overland", 4]);
  assert.deepEqual(structuredClone(request.moves), [{ from: { key: "char:11", slot: 1 }, count: 5 }]);
  await handlers.resourceStop("ms-inventory");
});

// ---- the real Repository and ms-sql, per dialect ----

for (const target of DIALECTS) describe(`death drop against the real repository (${target.name})`, { skip: target.skip }, () => {
  let db, sql;
  before(async () => { db = await startDb(target); sql = db.sql; await new Repository(sql).createTables(); });
  after(async () => { await db?.stop(); });
  beforeEach(async () => { await db.resetTables(); await db.seedCharacters(2); });

  test("the move, the drop row and the death_drop log row are stored together", async () => {
    const env = makeEnv({ repository: new Repository(sql) });
    await env.join(1, "1", [item(1, "potion", 3), item(2, "relic")]);
    await env.flushNow();
    const result = await env.die(1);
    assert.equal(result.ok, true);
    await env.flushNow();
    assert.equal(Number(await sql.scalar("SELECT COUNT(*) FROM ms_inventories")), 2);
    assert.equal(await sql.scalar("SELECT action FROM ms_inventory_log"), "death_drop");
    assert.equal(await sql.scalar("SELECT target_key FROM ms_inventory_log"), result.key);
    assert.deepEqual(env.state.errors, []);
    env.drops.stop();
    await env.flush.stop();
  });
});
