"use strict";

// STORY-04.12: stashes, backpacks, the nearest-secondary choice, openInventory / registerStash and the "drop" route, wired as main.js wires
// them: the REAL service, flush, hooks, catalog, export, drops, stash flow, routes and controller over a scripted fake repository, fake players
// (roles, house, permission, position) and a fake clock with timers. Nothing here ran in game, on MySQL / MariaDB or in the smoke runtime.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createInventoryService } = require("../server/inventory");
const { createFlush } = require("../server/flush");
const { createHooks } = require("../server/hooks");
const { createCatalog } = require("../server/catalog");
const { createHandlers } = require("../server/handlers");
const { createInventoryApi } = require("../server/api");
const { createDrops } = require("../server/drops");
const { createStashRegistry, createStashes, SWEEP_MS, ADMIN_RECHECK_MS } = require("../server/stashes");
const { createRoutes } = require("../server/routes");
const { createController, CLIENT_EVENTS } = require("../server/controller");
const { createDeath, HELD_ROUTES } = require("../server/death");
const { validateItems, validateStashes } = require("../server/items");
const { loadConfig } = require("../server/config");
const game = require("../server/game");

const BASE = validateItems([
  { name: "galleon", label: "Galeao", weight: 0, kind: "currency", stack: true },
  { name: "potion", label: "Pocao", weight: 300, stack: true },
  { name: "letter", label: "Carta", weight: 20, stack: false },
  { name: "backpack", label: "Mochila", weight: 1200, kind: "container", stack: false, container: { slots: 6, maxWeight: 5000 } },
  { name: "satchel", label: "Bolsa", weight: 400, kind: "container", stack: false, container: { slots: 3, maxWeight: 2000, deny: ["letter"] } },
], { catalog: { get: () => ({ kind: "gear" }), has: () => true } });
const START = Date.UTC(2026, 11, 9, 12, 0, 0);
const AT = { x: 100, y: 200, z: -86000 };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const items = (...rows) => rows.map(([slot, name, count, metadata = {}]) => ({ slot, name, count, metadata }));
const UUID_KEY = /^container:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function makeScheduler() {
  let now = START, seq = 0;
  const timers = new Map();
  return {
    clock: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    count: () => timers.size,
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
      const created = batch.creates.map(input => { const id = String(++nextId); rows.set(input.key, { ...structuredClone(input), id, version: 0 }); return { key: input.key, id, version: 0 }; });
      const updated = batch.updates.map(input => { const row = rows.get(input.key); Object.assign(row, { items: structuredClone(input.items), version: row.version + 1 }); return { id: row.id, version: row.version }; });
      const deleted = batch.deletes.map(input => { rows.delete(input.key); return { id: input.id }; });
      state.logs.push(...batch.logs);
      return { created, updated, deleted };
    },
  };
}

const VAULT = { id: "vault", label: "Cofre", slots: 10, maxWeight: 20000, personal: false, coords: { x: 100, y: 200, z: -86000, areaId: "Overland" } };

// `stashes`: the config definitions. `extra` replaces config values (interactDistance, ...).
function makeEnv({ stashes = [VAULT], extra = {} } = {}) {
  const sched = makeScheduler();
  const state = { ready: true, batches: [], logs: [], errors: [], sent: [], players: new Map(), changes: 0 };
  const logger = { error: line => state.errors.push(line), info() {}, warn() {} };
  const repo = fakeRepository(sched, state);
  const config = { ...loadConfig({}, { envFile: null }), ...extra };
  const core = {
    Users: {
      get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id),
      hasPermission: async (id, permission) => (state.players.get(id)?.admin === true && permission === "inventory.admin"),
    },
    Players: { get: id => { const p = state.players.get(id); return p ? { playerId: id, sessionId: p.sessionId, characterId: p.characterId, roles: p.roles } : null; }, isDead: id => state.players.get(id)?.dead === true },
  };
  const characters = { isPlaying: id => state.players.has(id), getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId, house: state.players.get(id).house } : null) };
  const hooks = createHooks({ clock: sched.clock, logger });
  const catalog = createCatalog({ nativeCatalog: () => null, onChange: () => { state.changes += 1; } });
  catalog.setBase(BASE);
  const handlers = createHandlers();
  const send = (playerId, name, body) => state.sent.push([playerId, name, structuredClone(body)]);
  const registry = createStashRegistry({ logger });
  registry.setBase(validateStashes(stashes));
  let drops = null, flowStashes = null;
  const flush = createFlush({ repository: repo, isReady: () => state.ready, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger, beforeSnapshot: () => { if (drops) drops.refreshPositions(); } });
  const service = createInventoryService({
    repository: repo, core, characters, clock: sched.clock, send, emit() {}, getDefinition: name => catalog.get(name), logger, hooks,
    selectSecondary: ctx => (flowStashes ? flowStashes.select(ctx) : null),
    persistence: { markDirty: flush.markDirty, writable: flush.writable, log: flush.log, markDeleted: flush.markDeleted, isDeleting: flush.isDeleting, link: flush.link },
    onChange: changes => { if (drops) drops.inventoryChanged(changes); },
    ground: { slots: config.playerSlots, drop: request => drops.playerDrop(request) },
  });
  flush.bind(service);
  const placement = playerId => {
    const p = state.players.get(playerId);
    return p ? game.placement({ connected: true, position: p.position, virtualWorld: p.world, location: () => ({ areaId: p.area }) }) : null;
  };
  const activePlayers = () => [...state.players].map(([playerId, p]) => ({ playerId, sessionId: p.sessionId }));
  drops = createDrops({
    service, repository: repo, objects: { create: () => ({ ok: true, id: 1 }), destroy() {}, settledPosition: () => null }, placement, send, getDefinition: name => catalog.get(name), hooks,
    writable: key => flush.writable([key]), activePlayers, config, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger,
    extraPoints: playerId => (flowStashes ? flowStashes.points(playerId) : []), hasExtraPoints: () => registry.hasCoords(),
  });
  flowStashes = createStashes({
    service, registry, drops, core, characters, getDefinition: name => catalog.get(name), placement, activePlayers,
    clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger,
  });
  registry.onChange(() => flowStashes.registryChanged());
  const { api, releaseResource } = createInventoryApi({
    version: "0.1.0", isReady: () => true, getService: () => service, getStashes: () => flowStashes, stashRegistry: registry, core, characters, catalog, hooks, handlers, clock: sched.clock, logger,
  });
  const death = createDeath({ service, drops, getDefinition: name => catalog.get(name), mode: "none", isDead: playerId => core.Players.isDead(playerId), logger });
  const routes = death.guardRoutes({ ...createRoutes({ service, notify() {} }), ...drops.routes, ...flowStashes.routes });
  const controller = createController({ routes, limits: { burst: 1000, refillMs: 1 }, core, characters, isReady: () => true,
    send: (player, name, body) => send(player.id, name, body), notify() {}, logger, clock: sched.clock });

  // A player in game with a stored inventory; the UI is opened only with `open: true`.
  async function join(playerId, characterId, carried = [], { open = false, at = {}, ...who } = {}) {
    state.players.set(playerId, { sessionId: "70" + playerId, characterId, position: { ...AT }, world: 0, area: "Overland", roles: ["player"], house: "Slytherin", admin: false, dead: false, ...at, ...who });
    const key = "char:" + characterId;
    const spec = { create: true, slots: 30, maxWeight: 30000, seed: container => { for (const row of carried) container.add(row.name, row.count, row.metadata, row.slot); return { ok: true }; } };
    assert.equal((await service.loadInventory(key, spec)).ok, true);
    assert.equal(service.attachPlayer({ playerId, sessionId: "70" + playerId, characterId, key }).ok, true);
    if (open) assert.equal((await service.open(playerId, "70" + playerId)).ok, true);
    return key;
  }
  const player = playerId => state.players.get(playerId);
  const sessionOf = playerId => "70" + playerId;
  const open = playerId => service.open(playerId, sessionOf(playerId));
  const seen = (playerId, name) => state.sent.filter(([id, event]) => id === playerId && event === "ms-inventory:" + name).map(([, , body]) => body);
  const secondary = playerId => seen(playerId, "opened").at(-1).secondary;
  const shown = playerId => service.secondaryOf(playerId, sessionOf(playerId));
  const rev = playerId => service.inspect("char:" + player(playerId).characterId).rev;
  const call = (playerId, name, body) => controller.handle("ms-inventory:" + name, { id: playerId, connected: true }, body);
  const results = playerId => seen(playerId, "result");
  const count = (key, name) => service.count(key, name).count;
  const flushNow = async () => { await flush.flushNow(); await settle(); };
  return { sched, state, repo, config, hooks, flush, service, drops, registry, stashes: flowStashes, api, releaseResource, controller, join, player, open, seen, secondary, shown, rev, call, results, count, flushNow, catalog };
}

describe("the nearest accessible secondary", () => {
  test("with a stash and a drop both in range, the closer one is the secondary; with none in range it is the Ground", async () => {
    const env = makeEnv();
    await env.drops.load();
    // 100 cm from the stash, so a drop made here (90 cm below the player) is the closer of the two.
    await env.join(1, "11", items([1, "potion", 5]), { open: true, at: { position: { x: 100, y: 200, z: -86000 + 100 } } });
    assert.deepEqual([env.secondary(1).key, env.secondary(1).kind, env.secondary(1).label], ["stash:vault", "stash", "Cofre"]);
    await env.call(1, "drop", { reqId: "d", slot: 1, count: 3, rev: env.rev(1) });
    assert.equal(env.drops.size(), 1);
    await env.service.close(1, "701");
    await env.open(1);
    assert.deepEqual([env.secondary(1).kind, env.secondary(1).label, env.secondary(1).items.map(item => [item.name, item.count])], ["ground", "Chão", [["potion", 3]]]);
    assert.match(env.shown(1).key, /^drop:/);
    // Standing at the stash (distance 0) it wins over the drop (90 cm).
    env.player(1).position = { x: 100, y: 200, z: -86000 };
    await env.service.close(1, "701");
    await env.open(1);
    assert.equal(env.secondary(1).kind, "stash");
    // Nothing within range of either: the empty Ground.
    env.player(1).position = { x: 5000, y: 200, z: -86000 };
    await env.service.close(1, "701");
    await env.open(1);
    assert.deepEqual(env.secondary(1), { key: "ground", kind: "ground", label: "Chão", slots: env.config.playerSlots, maxWeight: null, items: [], rev: 0 });
  });

  test("secondary:close goes back to the Ground, and opening again picks the nearest one again", async () => {
    const env = makeEnv();
    await env.join(1, "11", [], { open: true });
    assert.equal(env.secondary(1).kind, "stash");
    await env.call(1, "secondary:close", {});
    assert.equal(env.secondary(1).kind, "ground");
    assert.equal(env.shown(1), null);
    await env.service.close(1, "701");
    await env.open(1);
    assert.equal(env.secondary(1).kind, "stash");
  });

  test("a restricted stash the player cannot open is skipped for the next one, then the Ground; a dead player always gets the Ground", async () => {
    const closed = { ...VAULT, id: "prefects", label: "Prefeitos", roles: ["prefect"], coords: { ...VAULT.coords, z: -86000 + 10 } };
    const env = makeEnv({ stashes: [closed, { ...VAULT, coords: { ...VAULT.coords, z: -86000 + 50 } }] });
    await env.join(1, "11", [], { open: true });
    assert.equal(env.secondary(1).label, "Cofre"); // the prefects' stash is nearer but not accessible
    await env.join(2, "22", [], { open: false, roles: ["player", "prefect"] });
    await env.open(2);
    assert.equal(env.secondary(2).label, "Prefeitos");
    env.player(2).dead = true;
    await env.service.close(2, "702");
    await env.open(2);
    assert.equal(env.secondary(2).kind, "ground");
  });

  test("a stash on another map or in another virtual world is never picked", async () => {
    const env = makeEnv({ stashes: [{ ...VAULT, coords: { ...VAULT.coords, areaId: "Dungeon_A" } }, { ...VAULT, id: "other", coords: { ...VAULT.coords, virtualWorld: 3 } }] });
    await env.join(1, "11", [], { open: true });
    assert.equal(env.secondary(1).kind, "ground");
    assert.deepEqual(env.stashes.points(1), []);
  });
});

describe("access rules through openInventory", () => {
  test("role: refused with ACCESS_DENIED without the role and without inventory.admin; the role and the admin open it", async () => {
    const env = makeEnv({ stashes: [{ id: "prefects", label: "Prefeitos", slots: 8, maxWeight: 9000, personal: false, roles: ["prefect"] }] });
    await env.join(1, "11");
    await env.join(2, "22", [], { roles: ["player", "prefect"] });
    await env.join(3, "33", [], { admin: true });
    assert.deepEqual(await env.api.openInventory(1, "stash:prefects"), { ok: false, code: "ACCESS_DENIED" });
    assert.equal(env.shown(1), null);
    assert.deepEqual(await env.api.openInventory(2, "stash:prefects"), { ok: true });
    assert.deepEqual(env.shown(2), { key: "stash:prefects", kind: "stash" });
    assert.deepEqual(await env.api.openInventory(3, "stash:prefects"), { ok: true });
    assert.equal(env.secondary(3).label, "Prefeitos");
  });

  test("house (ruling 6): Gryffindor is refused (wire CLOSED), Slytherin opens, an admin opens whatever the house", async () => {
    const env = makeEnv({ stashes: [{ id: "snakes", label: "Serpentes", slots: 8, maxWeight: 9000, personal: false, houses: ["Slytherin"] }] });
    await env.join(1, "11", [], { house: "Gryffindor" });
    await env.join(2, "22", [], { house: "Slytherin" });
    await env.join(3, "33", [], { house: "Gryffindor", admin: true });
    const refused = await env.api.openInventory(1, "stash:snakes");
    assert.deepEqual(refused, { ok: false, code: "ACCESS_DENIED" });
    assert.equal(require("../server/codes").toWire(refused.code), "CLOSED");
    assert.deepEqual(await env.api.openInventory(2, "stash:snakes"), { ok: true });
    assert.deepEqual(await env.api.openInventory(3, "stash:snakes"), { ok: true });
  });

  test("roles and houses are alternatives (plan 4.9 'or'); every move through the secondary asks again, so a lost role closes it", async () => {
    const env = makeEnv({ stashes: [{ id: "either", label: "Ou", slots: 8, maxWeight: 9000, personal: false, roles: ["prefect"], houses: ["Ravenclaw"] }] });
    await env.join(1, "11", items([1, "potion", 4]), { house: "Ravenclaw" });
    await env.join(2, "22", [], { roles: ["prefect"], house: "Gryffindor" });
    assert.equal((await env.api.openInventory(1, "stash:either")).ok, true);
    assert.equal((await env.api.openInventory(2, "stash:either")).ok, true);
    const move = to => env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: to }, count: 1, rev: env.rev(1) });
    assert.equal((await env.service.open(1, "701")).refreshed, true);
    assert.equal((await move(1)).ok, true);
    env.player(1).house = "Gryffindor"; // lost the house: the next request is refused and nothing moved
    const refused = await move(2);
    assert.deepEqual([refused.ok, refused.code], [false, "ACCESS_DENIED"]);
    assert.equal(env.count("char:11", "potion"), 3);
  });

  test("inventory.admin is asked on every selection, and a revoked permission ends within one request after the recheck time", async () => {
    const env = makeEnv({ stashes: [{ id: "locked", label: "Fechado", slots: 8, maxWeight: 9000, personal: false, roles: ["warden"] }] });
    await env.join(1, "11", items([1, "potion", 4]), { admin: true });
    assert.equal((await env.api.openInventory(1, "stash:locked")).ok, true);
    const move = to => env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: to }, count: 1, rev: env.rev(1) });
    assert.equal((await move(1)).ok, true);
    env.player(1).admin = false;
    assert.equal((await move(2)).ok, true, "the cached answer is still fresh");
    await env.sched.advance(ADMIN_RECHECK_MS + 1);
    assert.equal((await move(3)).ok, true, "this request starts the recheck");
    await settleAll();
    assert.deepEqual([(await move(4)).ok, (await move(4)).code], [false, "ACCESS_DENIED"]);
    assert.equal(env.count("char:11", "potion"), 1);
  });

  test("an unknown stash, a malformed key and a character key are refused without side effects", async () => {
    const env = makeEnv();
    await env.join(1, "11");
    assert.deepEqual(await env.api.openInventory(1, "stash:nowhere"), { ok: false, code: "UNKNOWN_INVENTORY" });
    for (const key of ["stash:vault:char:11", "char:11", "container:c0f8c0f8-1234-4abc-8def-0123456789ab", "", "stash:", 5, null]) {
      assert.deepEqual(await env.api.openInventory(1, key), { ok: false, code: "INVALID_INPUT" }, String(key));
    }
    assert.deepEqual(await env.api.openInventory("1", "stash:vault"), { ok: false, code: "INVALID_INPUT" });
    assert.deepEqual(await env.api.openInventory(99, "stash:vault"), { ok: false, code: "SESSION_MISMATCH" });
    env.player(1).dead = true;
    assert.deepEqual(await env.api.openInventory(1, "stash:vault"), { ok: false, code: "DEAD" });
    assert.equal(env.shown(1), null);
  });

  test("the open hook can veto, and the inventory stays closed or on the Ground", async () => {
    const env = makeEnv();
    await env.join(1, "11", [], { open: false });
    assert.equal(env.hooks.register("test", "open", ctx => ctx.key !== "stash:vault").ok, true);
    assert.deepEqual(await env.api.openInventory(1, "stash:vault"), { ok: false, code: "VETOED" });
    assert.equal(env.shown(1), null);
    assert.equal((await env.open(1)).code, "VETOED", "the nearest pick goes through the same hook");
    // Already open on the Ground: the explicit open of a vetoed stash leaves the Ground as it was.
    env.hooks.removeResource("test");
    await env.open(1);
    await env.call(1, "secondary:close", {});
    assert.equal(env.hooks.register("test", "open", ctx => ctx.key !== "stash:vault").ok, true);
    assert.deepEqual(await env.api.openInventory(1, "stash:vault"), { ok: false, code: "VETOED" });
    assert.equal(env.secondary(1).kind, "ground");
  });
});

async function settleAll() { await settle(); }

describe("distance", () => {
  test("a player's own request is TOO_FAR beyond the radius; openInventory is not checked; a stash without coords is reachable only by openInventory", async () => {
    const env = makeEnv({ stashes: [{ ...VAULT, coords: { ...VAULT.coords, x: 1100 } }, { id: "bank", label: "Banco", slots: 10, maxWeight: 9000, personal: false }] });
    await env.join(1, "11", items([1, "potion", 5]), { open: true });
    assert.equal(env.secondary(1).kind, "ground"); // 10 m away: not picked
    assert.equal((await env.api.openInventory(1, "stash:vault")).ok, true);
    assert.equal(env.secondary(1).label, "Cofre");
    const move = (slot, to) => env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot }, to: { inv: "secondary", slot: to }, count: 1, rev: env.rev(1) });
    assert.equal((await move(1, 1)).ok, true, "a script opened it on purpose: no distance on its moves");
    assert.equal((await env.api.openInventory(1, "stash:bank")).ok, true);
    assert.equal(env.secondary(1).label, "Banco");
    // The nearest-pick path, standing at the stash and then walking off: the guard answers TOO_FAR and nothing moves.
    env.player(1).position = { x: 1100, y: 200, z: -86000 };
    await env.service.close(1, "701");
    await env.open(1);
    assert.equal(env.secondary(1).label, "Cofre");
    assert.equal((await move(1, 2)).ok, true);
    env.player(1).position = { x: 1100 + 300, y: 200, z: -86000 };
    const far = await move(1, 3);
    assert.deepEqual([far.ok, far.code], [false, "TOO_FAR"]);
    assert.equal(require("../server/codes").toWire(far.code), "CLOSED");
    assert.equal(env.count("char:11", "potion"), 3);
  });
});

describe("personal stashes", () => {
  test("each character gets its own stash:<id>:char:<characterId> row; the points carry the stash key only", async () => {
    const env = makeEnv({ stashes: [{ ...VAULT, id: "locker", label: "Cacifo", personal: true }] });
    await env.join(1, "11", items([1, "potion", 2]), { open: true });
    await env.join(2, "22", items([1, "potion", 3]), { open: true });
    assert.deepEqual([env.shown(1).key, env.shown(2).key], ["stash:locker:char:11", "stash:locker:char:22"]);
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 2, rev: env.rev(1) })).ok, true);
    await env.flushNow();
    const rows = [...env.repo.rows.values()].filter(row => row.kind === "stash");
    assert.deepEqual(rows.map(row => [row.key, row.characterId]).sort(), [["stash:locker:char:11", "11"], ["stash:locker:char:22", "22"]]);
    assert.deepEqual(rows.find(row => row.characterId === "11").items, items([1, "potion", 2]));
    assert.deepEqual(rows.find(row => row.characterId === "22").items, []);
    assert.deepEqual(env.stashes.points(1).map(row => row.key), ["stash:locker"]);
    // openInventory resolves the personal stash to the caller's own character.
    await env.service.closeSecondary(1, "701");
    assert.equal((await env.api.openInventory(1, "stash:locker")).ok, true);
    assert.equal(env.shown(1).key, "stash:locker:char:11");
  });
});

describe("registerStash and the stash points", () => {
  const def = id => ({ id, label: "Cofre da casa", slots: 12, maxWeight: 30000, personal: false, coords: { x: 500, y: 200, z: -86000, areaId: "Overland" } });

  test("registration rules: the id starts with the resource slug and an underscore, no duplicates, the data file's validator", async () => {
    const env = makeEnv();
    const { api } = env;
    assert.deepEqual(api.registerStash("ms-housing", def("ms_housing_h1")), { ok: true });
    for (const [resource, definition] of [["ms-housing", def("other_h1")], ["ms-housing", def("ms_housing_")], ["ms-housing", def("ms_housing_h1")], ["ms-housing", def("vault")],
      ["ms-housing", { ...def("ms_housing_h2"), slots: 0 }], ["ms-housing", { ...def("ms_housing_h3"), extra: 1 }], ["Bad Name", def("bad_name_x")], ["ms-housing", null]]) {
      assert.deepEqual(api.registerStash(resource, definition), { ok: false, code: "INVALID_INPUT" }, JSON.stringify(definition)?.slice(0, 40));
    }
    assert.equal(env.registry.list().length, 2);
  });

  test("opening a registered stash works, and when its resource stops it is gone, its viewers go back to the Ground and its stored inventory stays", async () => {
    const env = makeEnv();
    await env.join(1, "11", items([1, "potion", 5]));
    const { coords, ...free } = def("ms_housing_h1");
    assert.deepEqual(env.api.registerStash("ms-housing", free), { ok: true });
    assert.deepEqual(await env.api.openInventory(1, "stash:ms_housing_h1"), { ok: true });
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 5, rev: env.rev(1) })).ok, true);
    await env.flushNow();
    assert.equal(env.repo.rows.get("stash:ms_housing_h1").items.length, 1);
    assert.equal(env.releaseResource("ms-housing"), 1);
    await settle();
    assert.equal(env.shown(1), null, "the viewer is back on the Ground");
    assert.equal(env.secondary(1).kind, "ground");
    assert.deepEqual(await env.api.openInventory(1, "stash:ms_housing_h1"), { ok: false, code: "UNKNOWN_INVENTORY" });
    assert.equal(env.repo.rows.get("stash:ms_housing_h1").items.length, 1, "the stored inventory stays");
    assert.deepEqual(env.api.registerStash("ms-housing", free), { ok: true }, "a restart of the resource registers it again");
    assert.deepEqual(await env.api.openInventory(1, "stash:ms_housing_h1"), { ok: true });
    assert.equal(env.secondary(1).items.length, 1);
  });

  test("ms-inventory:points merges the stash rows with the drops in one message, nearest first, with no contents, and only what the player can see", async () => {
    const env = makeEnv({ stashes: [VAULT, { ...VAULT, id: "prefects", label: "Prefeitos", roles: ["prefect"], coords: { ...VAULT.coords, x: 150 } }] });
    await env.drops.load();
    await env.join(1, "11", items([1, "potion", 5]), { open: true, at: { position: { x: 130, y: 200, z: -86000 } } });
    await env.service.closeSecondary(1, "701"); // the Ground: a move into it creates a drop
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: env.rev(1) })).ok, true);
    const last = env.seen(1, "points").at(-1);
    assert.deepEqual(last.map(row => row.kind), ["drop", "stash"], "one message, nearest first: the drop is under the player, the stash 30 cm away");
    assert.deepEqual(last[1], { key: "stash:vault", kind: "stash", label: "Cofre", x: 100, y: 200, z: -86000, radius: 200 });
    for (const row of last) assert.deepEqual(Object.keys(row).filter(key => !["key", "kind", "label", "x", "y", "z", "radius", "objectId"].includes(key)), []);
    assert.equal(JSON.stringify(last).includes("potion"), false);
    await env.join(2, "22", [], { roles: ["player", "prefect"] });
    assert.deepEqual(env.stashes.points(2).map(row => row.key), ["stash:vault", "stash:prefects"]);
    assert.deepEqual(env.stashes.points(1).map(row => row.key), ["stash:vault"]);
  });

  test("a stash registered later reaches the players that are in game, and the refresh tick runs without any drop", async () => {
    const env = makeEnv({ stashes: [] });
    await env.drops.load();
    await env.join(1, "11", [], { open: false });
    await env.flushNow(); // the flush timer of the new inventory is gone
    const idle = env.sched.count();
    assert.deepEqual(env.api.registerStash("ms-housing", def("ms_housing_h1")), { ok: true });
    await settle();
    assert.equal(env.sched.count(), idle + 1, "no drop and no stash: nothing ticks; the stash starts the refresh tick");
    assert.deepEqual(env.seen(1, "points").at(-1).map(row => row.key), ["stash:ms_housing_h1"]);
    env.player(1).position = { x: 90000, y: 0, z: -86000 };
    env.player(1).area = "Dungeon_A";
    await env.sched.advance(6000);
    assert.deepEqual(env.seen(1, "points").at(-1), [], "a player who changed map loses the rows at the next tick");
  });

  test("the cap of 1024 rows applies to the merged list", async () => {
    const many = Array.from({ length: 1030 }, (_, n) => ({ ...VAULT, id: "s" + n, coords: { ...VAULT.coords, x: 100 + n } }));
    const env = makeEnv({ stashes: many });
    await env.join(1, "11");
    const rows = env.drops.points(1);
    assert.equal(rows.length, 1024);
    assert.equal(rows[0].key, "stash:s0");
  });
});

describe("backpacks", () => {
  const BACKPACK = items([1, "backpack", 1], [2, "potion", 4], [3, "letter", 1]);
  const openPack = (env, playerId, slot = 1, rev = env.rev(playerId)) => env.call(playerId, "container:open", { reqId: "c" + slot, slot, rev });

  test("the first open creates container:<uuid>, stores the uuid in the item's metadata, and the backpack becomes the secondary", async () => {
    const env = makeEnv({ stashes: [] });
    await env.join(1, "11", BACKPACK, { open: true });
    await openPack(env, 1);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c1", ok: true });
    const key = env.shown(1).key;
    assert.match(key, UUID_KEY);
    assert.equal(env.shown(1).kind, "container");
    assert.deepEqual([env.secondary(1).key, env.secondary(1).kind, env.secondary(1).label, env.secondary(1).slots, env.secondary(1).maxWeight], [key, "container", "Mochila", 6, 5000]);
    const row = env.service.getSlot("char:11", 1).item;
    assert.equal(row.metadata.container, key.slice("container:".length));
    await env.flushNow();
    assert.ok(env.repo.rows.has(key));
    // The second open reuses the same inventory: what was put in stays in.
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 2 }, to: { inv: "secondary", slot: 1 }, count: 4, rev: env.rev(1) })).ok, true);
    await env.call(1, "secondary:close", {});
    assert.equal(env.shown(1), null);
    await openPack(env, 1);
    assert.equal(env.shown(1).key, key);
    assert.deepEqual(env.secondary(1).items.map(item => [item.slot, item.name, item.count]), [[1, "potion", 4]]);
  });

  test("a container never nests: the backpack cannot go into its own contents or into another backpack", async () => {
    const env = makeEnv({ stashes: [] });
    await env.join(1, "11", items([1, "backpack", 1], [2, "satchel", 1], [3, "potion", 2]), { open: true });
    await openPack(env, 1, 1);
    const into = (slot, to = 4) => env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot }, to: { inv: "secondary", slot: to }, count: 1, rev: env.rev(1) });
    for (const slot of [1, 2]) {
      const refused = await into(slot);
      assert.deepEqual([refused.ok, refused.code], [false, "CONTAINER_NESTING"]);
    }
    assert.equal(env.count("char:11", "backpack"), 1);
    assert.equal((await into(3)).ok, true);
  });

  test("the definition's own allow / deny lists are kept, and a stale revision or a locked slot is refused without creating anything", async () => {
    const env = makeEnv({ stashes: [] });
    await env.join(1, "11", items([1, "satchel", 1], [2, "letter", 1], [3, "backpack", 1]), { open: true });
    await openPack(env, 1, 1);
    const refused = await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 2 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: env.rev(1) });
    assert.deepEqual([refused.ok, refused.code], [false, "VETOED"]);
    await openPack(env, 1, 3, env.rev(1) - 1);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c3", ok: false, code: "STALE" });
    assert.equal(env.service.getSlot("char:11", 3).item.metadata.container, undefined);
    const lock = env.service.lockSlot("char:11", 3);
    await openPack(env, 1, 3);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c3", ok: false, code: "STALE" });
    lock.release();
    await openPack(env, 1, 2);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c2", ok: false, code: "ITEM_NOT_USABLE" });
    await openPack(env, 1, 9);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c9", ok: false, code: "INSUFFICIENT_COUNT" });
    await env.flushNow();
    assert.equal([...env.repo.rows.keys()].filter(key => key.startsWith("container:")).length, 1, "only the satchel's row exists");
  });

  test("while the database is unavailable a never-opened backpack is not opened (its uuid could not be stored); nothing is left in memory", async () => {
    const env = makeEnv({ stashes: [] });
    await env.join(1, "11", BACKPACK, { open: true });
    env.state.ready = false;
    env.flush.notifyDown();
    await openPack(env, 1);
    assert.equal(env.results(1).at(-1).ok, false);
    assert.equal(env.service.getSlot("char:11", 1).item.metadata.container, undefined);
    assert.equal(env.shown(1)?.kind === "container", false);
    assert.equal(env.service.snapshotDirty().filter(entry => entry.key.startsWith("container:")).length, 0);
  });

  test("the contents are closed to the player once the backpack leaves their inventory: a move through the secondary is refused, nothing moves or duplicates", async () => {
    const env = makeEnv({ stashes: [] });
    await env.join(1, "11", BACKPACK, { open: true });
    await openPack(env, 1);
    const key = env.shown(1).key;
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 2 }, to: { inv: "secondary", slot: 1 }, count: 4, rev: env.rev(1) })).ok, true);
    // The backpack is taken out of the player's grid (here removed through the export, as a give or a trade would).
    assert.equal((await env.api.removeItem(1, "backpack", 1)).ok, true);
    const refused = await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "secondary", slot: 1 }, to: { inv: "player", slot: 5 }, count: 4, rev: env.service.inspect(key).rev });
    assert.deepEqual([refused.ok, refused.code], [false, "ACCESS_DENIED"]);
    assert.equal(env.service.count(key, "potion").count, 4, "the potions stay in the backpack's inventory, none was lost or copied");
    assert.equal(env.count("char:11", "potion"), 0);
  });

  test("only a backpack of the player's own open grid: a closed inventory, a malformed payload and a plain item are refused", async () => {
    const env = makeEnv({ stashes: [] });
    await env.join(1, "11", BACKPACK, { open: false });
    await openPack(env, 1);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c1", ok: false, code: "CLOSED" });
    await env.open(1);
    await env.call(1, "container:open", { reqId: "m", slot: 1, rev: env.rev(1), extra: 1 });
    await env.call(1, "container:open", { reqId: "n", slot: "1", rev: env.rev(1) });
    assert.deepEqual(env.results(1).slice(-2).map(body => body.code), ["INVALID_INPUT", "INVALID_INPUT"]);
    await openPack(env, 1, 2);
    assert.deepEqual(env.results(1).at(-1), { reqId: "c2", ok: false, code: "ITEM_NOT_USABLE" });
    assert.equal(env.service.getSlot("char:11", 1).item.metadata.container, undefined);
  });
});

describe("the drop route (Largar while something else is open)", () => {
  const DROP = (env, slot, count) => env.call(1, "drop", { reqId: "d" + slot, slot, count, rev: env.rev(1) });

  test("creates a new drop from the player's own grid and leaves the open stash on the right", async () => {
    const env = makeEnv();
    await env.drops.load();
    const key = await env.join(1, "11", items([1, "potion", 5], [2, "letter", 1]), { open: true });
    assert.equal(env.shown(1).kind, "stash");
    await DROP(env, 1, 3);
    assert.deepEqual(env.results(1).at(-1), { reqId: "d1", ok: true });
    assert.equal(env.count(key, "potion"), 2);
    assert.equal(env.drops.size(), 1);
    assert.equal(env.shown(1).key, "stash:vault", "the stash is still the secondary");
    const dropKey = [...env.drops.points(1)].find(row => row.kind === "drop").key;
    assert.equal(env.service.count(dropKey, "potion").count, 3, "items are conserved: 2 here + 3 in the drop");
    // The 3 s rate per character still applies.
    await DROP(env, 2, 1);
    assert.deepEqual(env.results(1).at(-1), { reqId: "d2", ok: false, code: "RATE_LIMITED" });
    assert.equal(env.count(key, "letter"), 1);
  });

  test("refusals change nothing: stale revision, more than carried, an empty slot, a closed inventory, a malformed payload", async () => {
    const env = makeEnv();
    await env.drops.load();
    const key = await env.join(1, "11", items([1, "potion", 2]), { open: true });
    await env.call(1, "drop", { reqId: "a", slot: 1, count: 1, rev: env.rev(1) - 1 });
    await env.call(1, "drop", { reqId: "b", slot: 1, count: 3, rev: env.rev(1) });
    await env.call(1, "drop", { reqId: "c", slot: 9, count: 1, rev: env.rev(1) });
    await env.call(1, "drop", { reqId: "d", slot: 1, count: 1, rev: env.rev(1), extra: true });
    assert.deepEqual(env.results(1).map(body => body.code), ["STALE", "INSUFFICIENT_COUNT", "INSUFFICIENT_COUNT", "INVALID_INPUT"]);
    assert.equal(env.count(key, "potion"), 2);
    assert.equal(env.drops.size(), 0);
    await env.service.close(1, "701");
    await env.call(1, "drop", { reqId: "e", slot: 1, count: 1, rev: env.rev(1) });
    assert.deepEqual(env.results(1).at(-1), { reqId: "e", ok: false, code: "CLOSED" });
    assert.equal(env.count(key, "potion"), 2);
  });

  test("a dead player's drop and container:open are locked like every other route not listed", async () => {
    const env = makeEnv();
    await env.drops.load();
    const key = await env.join(1, "11", items([1, "potion", 2], [2, "backpack", 1]), { open: true });
    env.player(1).dead = true;
    await env.call(1, "drop", { reqId: "a", slot: 1, count: 1, rev: env.rev(1) });
    await env.call(1, "container:open", { reqId: "b", slot: 2, rev: env.rev(1) });
    assert.deepEqual(env.results(1).map(body => body.code), ["DEAD", "DEAD"]);
    assert.equal(env.count(key, "potion"), 2);
  });

  test("both events are client events, so they pass the rate limit and the session guard", () => {
    assert.ok(CLIENT_EVENTS.includes("ms-inventory:drop") && CLIENT_EVENTS.includes("ms-inventory:container:open"));
    assert.ok(HELD_ROUTES.includes("ms-inventory:drop"), "a drop waits for the death drop in progress, like a move");
  });
});

describe("idle unload", () => {
  test("a stash with no viewer for 5 minutes and not dirty leaves memory; one with a viewer or unsaved changes stays", async () => {
    const env = makeEnv({ stashes: [VAULT, { ...VAULT, id: "second", coords: { ...VAULT.coords, x: 9000 } }] });
    env.stashes.start();
    await env.join(1, "11", items([1, "potion", 2]), { open: false });
    assert.equal((await env.api.openInventory(1, "stash:vault")).ok, true);
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: env.rev(1) })).ok, true);
    await env.service.closeSecondary(1, "701"); // back to the Ground: no viewer
    await env.flushNow(); // an inventory with unsaved changes is never unloaded; this one is written now
    await env.sched.advance(SWEEP_MS * 2);
    assert.equal(env.service.inspect("stash:vault").ok, true, "not yet 5 minutes");
    await env.sched.advance(5 * 60 * 1000);
    assert.equal(env.service.inspect("stash:vault").ok, false, "unloaded");
    // Its row is still there and it loads again with its contents.
    assert.equal(env.repo.rows.get("stash:vault").items.length, 1);
    assert.equal((await env.api.openInventory(1, "stash:vault")).ok, true);
    assert.equal(env.secondary(1).items.length, 1);
    // A viewer keeps it.
    await env.sched.advance(10 * 60 * 1000);
    assert.equal(env.service.inspect("stash:vault").ok, true, "still shown to its viewer");
  });

  test("a stash with unsaved changes stays loaded however long it is idle", async () => {
    const env = makeEnv();
    env.stashes.start();
    await env.join(1, "11", items([1, "potion", 2]), { open: false });
    assert.equal((await env.api.openInventory(1, "stash:vault")).ok, true);
    assert.equal((await env.service.moveFromClient(1, "701", { reqId: "r", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 1, rev: env.rev(1) })).ok, true);
    env.state.ready = false; // the database goes away before the flush: the change cannot be written
    await env.service.closeSecondary(1, "701");
    await env.sched.advance(20 * 60 * 1000);
    const state = env.service.inspect("stash:vault");
    assert.deepEqual([state.ok, state.dirty], [true, true]);
  });

  test("shutdown stops the sweep timer", async () => {
    const env = makeEnv();
    env.stashes.start();
    assert.equal(env.sched.count() >= 1, true);
    env.stashes.shutdown();
    const before = env.sched.count();
    await env.sched.advance(SWEEP_MS * 3);
    assert.equal(env.sched.count() <= before, true);
  });
});
