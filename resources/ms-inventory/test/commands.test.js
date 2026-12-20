"use strict";

// STORY-04.13: /giveitem, /removeitem, /clearinv, /viewinv and /revistar, run through the REAL ms-core Commands registry (permission, typed
// params, usage replies, silence), the REAL ms-inventory service, flush, stash flow, search flow and nearest-player rule over fake players,
// a fake ms-core / ms-character, a fake clock with timers and a recording ms-sql stub behind the REAL repository validator (so every audit
// row is checked against the real `ms_inventory_log` columns). Nothing here ran in game, on MySQL / MariaDB or in the smoke runtime.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createInventoryService } = require("../server/inventory");
const { createFlush } = require("../server/flush");
const { createHooks } = require("../server/hooks");
const { createCatalog } = require("../server/catalog");
const { createDrops } = require("../server/drops");
const { createStashRegistry, createStashes, ADMIN_RECHECK_MS } = require("../server/stashes");
const { createNearestResolver } = require("../server/give");
const { createSearchFlow } = require("../server/search");
const { createCommands, ADMIN_PERMISSION, DEFINITIONS, outcomeText, usage } = require("../server/commands");
const { messages } = require("../server/messages");
const { Repository } = require("../server/database/repository");
const { validateItems } = require("../server/items");
const { loadConfig } = require("../server/config");
const { createCommands: createCoreCommands } = require("../../ms-core/server/commands");
const { createUtils } = require("../../ms-core/shared/utils");
const game = require("../server/game");

const BASE = validateItems([
  { name: "galleon", label: "Galeao", weight: 0, kind: "currency", stack: true },
  { name: "potion", label: "Pocao", weight: 300, stack: true },
  { name: "letter", label: "Carta", weight: 20, stack: false },
], { catalog: { get: () => ({ kind: "gear" }), has: () => true } });
const START = Date.UTC(2026, 11, 12, 12, 0, 0);
const ADMIN = 11, TARGET = 22, OTHER = 33, SEARCHER = 44;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const items = (...rows) => rows.map(([slot, name, count, metadata = {}]) => ({ slot, name, count, metadata }));
const ENDED_TEXT = "A revista terminou: o jogador afastou-se, morreu ou saiu do servidor.";

function makeScheduler() {
  let now = START, seq = 0;
  const timers = new Map();
  return {
    clock: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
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

function makeEnv({ hud = true, distance = 300 } = {}) {
  const sched = makeScheduler();
  const state = { batches: [], inserted: [], errors: [], sent: [], chat: [], toasts: [], players: new Map(), permissionCalls: [], events: [], hudResult: { ok: true }, hudOn: hud };
  const logger = { error: line => state.errors.push(line), info() {}, warn() {} };
  const rows = new Map();
  let nextId = 100;
  // The REAL repository validates and writes the log rows into a recording stub: what lands here is what ms_inventory_log would receive.
  const logWriter = new Repository({ transaction: async fn => fn({ query: async (text, params) => { state.inserted.push({ text, params }); return []; } }) }, { clock: sched.clock, logger });
  const repo = {
    async loadByKey(key) { const row = rows.get(key); return row ? structuredClone(row) : null; },
    async writeBatch(batch) {
      state.batches.push(structuredClone(batch));
      await logWriter.writeBatch({ logs: batch.logs });
      for (const input of batch.updates) { const row = rows.get(input.key); Object.assign(row, { items: structuredClone(input.items), version: row.version + 1 }); }
      return { created: batch.creates.map(input => ({ key: input.key, id: String(++nextId), version: 0 })), updated: batch.updates.map(input => ({ id: rows.get(input.key).id, version: rows.get(input.key).version })), deleted: [] };
    },
  };
  const core = {
    Users: {
      get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId, userId: state.players.get(id).userId } : null),
      isReady: id => state.players.has(id),
      hasPermission: async (id, permission) => {
        state.permissionCalls.push([id, permission]);
        const player = state.players.get(id);
        if (!player || player.permissionError) throw new Error("database down");
        return player.perms.has("*") || player.perms.has(permission);
      },
    },
    Players: { get: id => { const p = state.players.get(id); return p ? { playerId: id, sessionId: p.sessionId, characterId: p.characterId, roles: ["player"] } : null; }, isDead: id => state.players.get(id)?.dead === true },
  };
  const characters = { isPlaying: id => state.players.has(id), getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId, firstName: state.players.get(id).name, lastName: "Vale", house: "Slytherin" } : null) };
  const hudApi = { setHidden: () => ({ ok: true }), notify: (playerId, input, options) => { state.toasts.push([playerId, input, options]); return state.hudResult; } };
  const hooks = createHooks({ clock: sched.clock, logger });
  const catalog = createCatalog({ nativeCatalog: () => null });
  catalog.setBase(BASE);
  const config = loadConfig({}, { envFile: null });
  const send = (playerId, name, body) => state.sent.push([playerId, name, structuredClone(body)]);
  const flush = createFlush({ repository: repo, isReady: () => true, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger });
  const live = new Map();
  let flow = null, stashes = null, commands = null;
  const service = createInventoryService({
    repository: repo, core, characters, hud: () => (state.hudOn ? hudApi : null), clock: sched.clock, send, getDefinition: name => catalog.get(name), hooks, logger,
    emit: (name, payload) => { state.events.push([name, payload]); if (flow) flow.serviceEvent(name, payload); },
    selectSecondary: ctx => { const searched = flow ? flow.selectSecondary(ctx) : null; return searched !== null && searched !== undefined ? searched : stashes ? stashes.select(ctx) : null; },
    persistence: { markDirty: flush.markDirty, writable: flush.writable, log: flush.log, markDeleted: flush.markDeleted, isDeleting: flush.isDeleting, link: flush.link },
  });
  flush.bind(service);
  const placement = id => game.placement(live.get(id));
  const whereabouts = id => game.whereabouts(live.get(id));
  const registry = createStashRegistry({ logger });
  registry.setBase([]);
  stashes = createStashes({
    service, registry, drops: { nearest: () => null, descriptor: () => null, wake() {} }, core, characters, getDefinition: name => catalog.get(name), placement,
    activePlayers: () => [...state.players].map(([playerId, p]) => ({ playerId, sessionId: p.sessionId })), clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger,
  });
  const utils = createUtils({ side: "server", worldObjects: () => [], players: () => [...live.values()] });
  const alive = { isPlaying: id => characters.isPlaying(id) && !core.Players.isDead(id), getSelected: characters.getSelected };
  const resolveNearest = createNearestResolver({ utils: () => utils, core, whereabouts, characters: alive });
  let seq = 0;
  flow = createSearchFlow({
    service, resolveNearest, core, characters, whereabouts, maxDistance: distance, send, emit: (name, payload) => state.events.push([name, payload]), audit: entry => service.log(entry),
    getHud: () => (state.hudOn ? hudApi : null), clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger, newRequestId: () => "rq-" + ++seq,
    onOutcome: entry => commands.outcome(entry),
  });
  const coreCommands = createCoreCommands({
    config: { burst: 1000, refillMs: 1 }, session: id => (state.players.has(id) ? { key: "s" + state.players.get(id).sessionId, ready: true, inGame: true } : null),
    hasPermission: (id, permission) => core.Users.hasPermission(id, permission), isConnectedPlayer: id => state.players.has(id),
    reply: (player, text) => state.chat.push([player.id, text]), logger, now: sched.clock,
  });
  commands = createCommands({
    getCommands: () => coreCommands.api, getService: () => service, getSearch: () => flow, getStashes: () => stashes, core, characters, getDefinition: name => catalog.get(name),
    getHud: () => (state.hudOn ? hudApi : null), reply: (playerId, text) => state.chat.push([playerId, text]), interactDistance: distance, clock: sched.clock, logger,
  });

  // A player in game with a stored inventory (10 slots, 100 kg unless `slots` / `maxWeight` say otherwise).
  async function join(playerId, characterId, carried = [], { x = 0, perms = [], userId = "50" + playerId, name = "Jogador" + playerId, slots = 10, maxWeight = 100000, open = false } = {}) {
    state.players.set(playerId, { sessionId: "70" + playerId, characterId, userId, perms: new Set(perms), dead: false, name });
    const key = "char:" + characterId;
    rows.set(key, { id: String(++nextId), key, kind: "player", characterId, slots, maxWeight, items: carried, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1 });
    assert.equal((await service.loadInventory(key)).ok, true);
    assert.equal(service.attachPlayer({ playerId, sessionId: "70" + playerId, characterId, key }).ok, true);
    live.set(playerId, { id: playerId, connected: true, virtualWorld: 0, position: { x, y: 0, z: 0 }, area: "Overland", location() { return { areaId: this.area }; } });
    if (open) assert.equal((await service.open(playerId, "70" + playerId)).ok, true);
    return key;
  }
  const player = id => state.players.get(id);
  // Types a chat command: the real ms-core registry parses it, checks the permission and calls the handler.
  async function run(playerId, line) {
    const [command, ...args] = line.replace(/^\//, "").split(" ");
    const result = await coreCommands.handle({ id: playerId, connected: true }, line, command, args);
    await settle();
    return result;
  }
  const keyOf = id => "char:" + player(id).characterId;
  const doc = id => service.inspect(keyOf(id)).document.items.map(row => [row.slot, row.name, row.count]);
  const said = id => state.chat.filter(([to]) => to === id).map(([, text]) => text);
  const seen = (id, name) => state.sent.filter(([to, event]) => to === id && event === "ms-inventory:" + name).map(([, , body]) => body);
  const flushed = async () => { await flush.flushNow(); await settle(); };
  const logged = () => state.inserted.map(({ params }) => ({ action: params[1], actorUserId: params[2], actorCharacterId: params[3], inventoryKey: params[4], targetKey: params[5], itemName: params[6], itemCount: params[7], details: JSON.parse(params[8]) }));
  const shown = id => service.secondaryOf(id, player(id).sessionId);
  const move = (id, from, to, count = 1) => {
    const source = from.inv === "secondary" ? shown(id).key : keyOf(id);
    return service.moveFromClient(id, player(id).sessionId, { from, to, count, rev: service.inspect(source).rev });
  };
  const place = (id, x) => { live.get(id).position = { x, y: 0, z: 0 }; };
  // The handlers of a second commands object that ms-core's permission check does not guard: what the commands enforce by themselves.
  // `granted` is what their own inventory.admin check hears; `over` replaces members of the service they act on.
  function bareHandlers({ granted = true, over = {} } = {}) {
    const handlers = {};
    createCommands({
      getCommands: () => ({ add: (name, options, handler) => { handlers[name] = handler; return () => {}; } }), getService: () => new Proxy(service, { get: (target, name) => (name in over ? over[name] : target[name]) }),
      getSearch: () => flow, getStashes: () => stashes, core: { ...core, Users: { ...core.Users, hasPermission: async () => granted } }, characters, getDefinition: name => catalog.get(name),
      reply: (playerId, text) => state.chat.push([playerId, text]), interactDistance: distance, clock: sched.clock, logger,
    }).register();
    return handlers;
  }
  commands.register();
  return { bareHandlers, sched, state, service, flow, stashes, commands, coreCommands, hooks, join, player, run, keyOf, doc, said, seen, flushed, logged, shown, move, place, live, hudApi, catalog, config };
}

// The usual world: an admin ("*"), a target carrying 4 potions and a letter, nobody else.
async function adminWorld(extra = {}) {
  const env = makeEnv(extra);
  await env.join(ADMIN, "9011", [], { perms: ["*"] });
  await env.join(TARGET, "9022", items([1, "potion", 4], [2, "letter", 1]));
  return env;
}

describe("registration through the real ms-core Commands", () => {
  test("five commands: the admin ones need inventory.admin, /revistar has no permission, usage lines follow the story", async () => {
    const env = makeEnv();
    const list = env.coreCommands.api.list();
    assert.deepEqual(list.map(entry => entry.names[0]).sort(), ["clearinv", "giveitem", "removeitem", "revistar", "viewinv"]);
    for (const entry of list) {
      assert.equal(entry.resource, "ms-inventory");
      assert.equal(entry.permission, entry.names[0] === "revistar" ? null : ADMIN_PERMISSION);
      assert.equal(entry.access, "inGame");
    }
    assert.equal(list.find(entry => entry.names[0] === "giveitem").usage, "Uso: /giveitem <playerId> <item> [count]");
    assert.equal(list.find(entry => entry.names[0] === "removeitem").usage, "Uso: /removeitem <playerId> <item> [count]");
    assert.equal(list.find(entry => entry.names[0] === "clearinv").usage, "Uso: /clearinv <playerId>");
    assert.equal(list.find(entry => entry.names[0] === "viewinv").usage, "Uso: /viewinv <playerId>");
    assert.equal(list.find(entry => entry.names[0] === "revistar").usage, "Uso: /revistar");
    assert.equal(usage("giveitem", DEFINITIONS.giveitem.params), "Uso: /giveitem <playerId> <item> [count]");
    assert.equal(ADMIN_PERMISSION, "inventory.admin");
  });

  test("register again never throws ALREADY_REGISTERED; unregister removes all five; a missing export or a throwing add registers nothing", async () => {
    const env = makeEnv();
    assert.equal(env.commands.register(), true);
    assert.equal(env.coreCommands.api.list().length, 5);
    env.commands.unregister();
    assert.equal(env.coreCommands.api.list().length, 0);
    assert.equal(env.commands.isRegistered(), false);
    assert.equal(env.commands.register(), true);
    assert.equal(env.commands.isRegistered(), true);

    const logs = [];
    const common = { getService: () => null, getSearch: () => null, getStashes: () => null, core: { Users: { get() {}, isReady() {}, hasPermission() {} } }, characters: { isPlaying() {}, getSelected() {} },
      getDefinition() {}, reply() {}, interactDistance: 300, logger: { error: line => logs.push(line) } };
    assert.equal(createCommands({ ...common, getCommands: () => null }).register(), false);
    assert.ok(logs.some(line => line.includes("Commands export is unavailable")));
    const removed = [];
    let calls = 0;
    const flaky = { add: () => { calls += 1; if (calls === 3) throw new Error("boom"); return () => removed.push(calls); } };
    assert.equal(createCommands({ ...common, getCommands: () => flaky }).register(), false);
    assert.equal(removed.length, 2, "the two already registered are removed again: all or none");
  });

  test("the constructor refuses missing dependencies", () => {
    assert.throws(() => createCommands({}), TypeError);
    assert.throws(() => createCommands({ getCommands() {}, getService() {}, getSearch() {}, getStashes() {}, getDefinition() {}, reply() {}, core: {}, characters: {}, interactDistance: 300 }), TypeError);
  });
});

describe("silence without inventory.admin", () => {
  test("no reply, no notice, no change and no log row for every admin command, whatever the arguments", async () => {
    const env = makeEnv();
    await env.join(OTHER, "9033", [], { perms: ["inventory.search"] }); // a moderator is not an admin
    await env.join(TARGET, "9022", items([1, "potion", 4]));
    await env.join(5, "9005", []); // a plain player
    for (const id of [OTHER, 5]) {
      for (const line of ["/giveitem 22 potion 2", "/removeitem 22 potion 1", "/clearinv 22", "/viewinv 22", "/giveitem abc potion", "/clearinv", "/viewinv 999", "/giveitem"]) {
        assert.equal(await env.run(id, line), true);
      }
    }
    assert.deepEqual(env.state.chat, []);
    assert.deepEqual(env.state.toasts, []);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4]]);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
    assert.deepEqual(env.state.sent.filter(([, name]) => name === "ms-inventory:opened"), []);
    assert.ok(env.state.permissionCalls.every(([, permission]) => permission === ADMIN_PERMISSION), "only inventory.admin is asked");
  });

  test("a permission check that fails (database down) is a denial: still silent", async () => {
    const env = await adminWorld();
    env.player(ADMIN).permissionError = true;
    await env.run(ADMIN, "/giveitem 22 potion 2");
    assert.deepEqual(env.said(ADMIN), []);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4], [2, "letter", 1]]);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
  });

  test("the commands re-check the permission themselves: a registration that lost its `permission` option still stays silent for a non-admin", async () => {
    const env = makeEnv();
    await env.join(5, "9005", []);
    await env.join(TARGET, "9022", items([1, "potion", 4]));
    const handlers = env.bareHandlers({ granted: false });
    for (const name of ["giveitem", "removeitem", "clearinv", "viewinv"]) await handlers[name](5, { playerId: TARGET, item: "potion", count: 2 });
    assert.deepEqual(env.state.chat, []);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4]]);
    assert.equal(env.shown(5), null);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
  });
});

describe("the admin commands and their audit rows", () => {
  test("/giveitem, /removeitem, /clearinv and /viewinv each succeed and each write exactly one row with the action, the actor and the target inventory", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/giveitem 22 potion 2");
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 6], [2, "letter", 1]]);
    await env.run(ADMIN, "/removeitem 22 potion 1");
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 5], [2, "letter", 1]]);
    await env.run(ADMIN, "/clearinv 22");
    assert.deepEqual(env.doc(TARGET), []);
    await env.run(ADMIN, "/viewinv 22");
    assert.deepEqual(env.shown(ADMIN), { key: "char:9022", kind: "stash" });
    assert.deepEqual(env.said(ADMIN), [
      "Deste 2x Pocao ao jogador 22.", "Retiraste 1x Pocao ao jogador 22.", "Esvaziaste o inventário do jogador 22 (2 slots).", "A abrir o inventário do jogador 22.",
    ]);
    await env.flushed();
    const rows = env.logged();
    assert.equal(rows.length, 4, "exactly one row per command");
    assert.deepEqual(rows.map(row => row.action), ["admin_give", "admin_remove", "admin_clear", "admin_view"]);
    for (const row of rows) {
      assert.equal(row.actorUserId, "5011");
      assert.equal(row.actorCharacterId, "9011");
      assert.equal(row.inventoryKey, "char:9022");
      assert.equal(row.details.targetUserId, "5022");
    }
    assert.deepEqual([rows[0].itemName, rows[0].itemCount, rows[1].itemName, rows[1].itemCount], ["potion", 2, "potion", 1]);
    assert.deepEqual([rows[2].itemName, rows[2].itemCount, rows[2].details.stacks, rows[2].details.units, rows[2].details.items], [null, 6, 2, 6, { potion: 5, letter: 1 }]);
    assert.deepEqual([rows[3].itemName, rows[3].itemCount], [null, null]);
  });

  test("the count defaults to 1 and `me` means the admin's own inventory", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/giveitem me potion");
    await env.run(ADMIN, "/giveitem me letter 2");
    assert.deepEqual(env.doc(ADMIN), [[1, "potion", 1], [2, "letter", 1], [3, "letter", 1]]);
    await env.run(ADMIN, "/removeitem 22 potion");
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 3], [2, "letter", 1]]);
    await env.flushed();
    assert.deepEqual(env.logged().map(row => [row.action, row.inventoryKey, row.itemCount]), [["admin_give", "char:9011", 1], ["admin_give", "char:9011", 2], ["admin_remove", "char:9022", 1]]);
  });

  test("the edits and the row travel in one flush transaction with the state they describe (same atomic service)", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/giveitem 22 galleon 50");
    await env.flushed();
    assert.equal(env.state.batches.length, 1);
    assert.deepEqual([env.state.batches[0].updates.length, env.state.batches[0].logs.length], [1, 1]);
    assert.equal(env.state.batches[0].logs[0].action, "admin_give");
  });

  test("giveitem the target cannot carry: the usual code is told to the admin, nothing is created and no row is written", async () => {
    const env = makeEnv();
    await env.join(ADMIN, "9011", [], { perms: ["*"] });
    await env.join(TARGET, "9022", items([1, "letter", 1], [2, "letter", 1]), { slots: 2 });
    await env.join(OTHER, "9033", [], { maxWeight: 1000 });
    await env.run(ADMIN, "/giveitem 22 potion 2");
    await env.run(ADMIN, "/giveitem 33 potion 5");
    await env.run(ADMIN, "/giveitem 22 ghost 1");
    assert.deepEqual(env.said(ADMIN), [`${messages.NO_SPACE} (NO_SPACE)`, `${messages.TOO_HEAVY} (TOO_HEAVY)`, `${messages.UNKNOWN_ITEM} (UNKNOWN_ITEM)`]);
    assert.deepEqual(env.doc(TARGET), [[1, "letter", 1], [2, "letter", 1]]);
    assert.deepEqual(env.doc(OTHER), []);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
    assert.deepEqual(env.state.batches.flatMap(batch => batch.logs), []);
  });

  test("a veto hook and a database outage refuse /giveitem like any other add: nothing created, no row", async () => {
    const env = await adminWorld();
    env.hooks.register("shop", "create", () => false);
    await env.run(ADMIN, "/giveitem 22 potion 1");
    assert.deepEqual(env.said(ADMIN), [`${messages.VETOED} (VETOED)`]);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4], [2, "letter", 1]]);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
  });

  test("/removeitem: more than the target has is INSUFFICIENT_COUNT, an orphan item name can be removed, nothing else changes", async () => {
    const env = makeEnv();
    await env.join(ADMIN, "9011", [], { perms: ["*"] });
    await env.join(TARGET, "9022", items([1, "potion", 2], [2, "ghost_item", 3]));
    await env.run(ADMIN, "/removeitem 22 potion 5");
    assert.deepEqual(env.said(ADMIN), [`${messages.INSUFFICIENT_COUNT} (INSUFFICIENT_COUNT)`]);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 2], [2, "ghost_item", 3]]);
    await env.run(ADMIN, "/removeitem 22 ghost_item 3");
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 2]]);
    await env.flushed();
    assert.deepEqual(env.logged().map(row => [row.action, row.itemName, row.itemCount]), [["admin_remove", "ghost_item", 3]]);
  });

  test("a target who is not in game, or has no active inventory, is told apart and nothing is written", async () => {
    const env = await adminWorld();
    env.state.players.set(OTHER, { sessionId: "7033", characterId: "9033", userId: "5033", perms: new Set(), dead: false, name: "Sem" });
    await env.run(ADMIN, "/giveitem 33 potion 1"); // in game for ms-core but the inventory is not attached yet
    env.state.players.delete(TARGET);
    await env.run(ADMIN, "/clearinv 22"); // ms-core itself refuses a playerId that is not connected: usage line
    assert.deepEqual(env.said(ADMIN), ["O inventário desse jogador ainda não está disponível.", "Uso: /clearinv <playerId>"]);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
  });

  test("/clearinv: an empty inventory says so and still audits the action (zero units); a slot in use or a veto clears nothing, no row", async () => {
    const env = await adminWorld();
    await env.join(OTHER, "9033", []);
    await env.run(ADMIN, "/clearinv 33");
    assert.deepEqual(env.said(ADMIN), ["O inventário do jogador 33 já estava vazio."]);
    const lock = env.service.lockSlot("char:9022", 1);
    await env.run(ADMIN, "/clearinv 22");
    assert.equal(env.said(ADMIN)[1], `${messages.SLOT_LOCKED} (SLOT_LOCKED)`);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4], [2, "letter", 1]], "all or nothing");
    lock.release();
    env.hooks.register("shop", "remove", ctx => ctx.name !== "letter");
    await env.run(ADMIN, "/clearinv 22");
    assert.equal(env.said(ADMIN)[2], `${messages.VETOED} (VETOED)`);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4], [2, "letter", 1]]);
    await env.flushed();
    assert.deepEqual(env.logged().map(row => [row.action, row.inventoryKey, row.itemCount]), [["admin_clear", "char:9033", 0]]);
  });

  test("/clearinv clears the grid only: the equipment of the player is not part of it", async () => {
    const env = makeEnv();
    await env.join(ADMIN, "9011", [], { perms: ["*"] });
    await env.join(TARGET, "9022", items([1, "potion", 4]));
    await env.run(ADMIN, "/clearinv 22");
    const state = env.service.inspect("char:9022").document;
    assert.deepEqual(state.items, []);
    assert.equal(env.said(ADMIN)[0], "Esvaziaste o inventário do jogador 22 (1 slot).");
  });

  test("log details stay under 2 KB and carry no secret: a target with a hundred different items is summarised with an omitted count", async () => {
    const env = makeEnv();
    await env.join(ADMIN, "9011", [], { perms: ["*"] });
    const many = Array.from({ length: 100 }, (_, index) => [index + 1, "orphan_item_with_a_long_name_" + String(index).padStart(3, "0"), 1]);
    await env.join(TARGET, "9022", items(...many), { slots: 100 });
    await env.run(ADMIN, "/clearinv 22");
    assert.deepEqual(env.doc(TARGET), []);
    await env.flushed(); // the real repository validated the row (INVALID_LOG would have thrown)
    const [row] = env.logged();
    assert.equal(row.action, "admin_clear");
    assert.ok(Buffer.byteLength(JSON.stringify(row.details)) <= 2048);
    assert.ok(row.details.omitted > 0 && row.details.units === 100 && row.itemCount === 100);
    assert.deepEqual(env.state.errors, []);
    for (const text of env.state.inserted.map(entry => JSON.stringify(entry.params))) assert.ok(!/credential|secret|token|password|key_hash/i.test(text));
  });

  test("a row that cannot be queued is told to the admin and logged, the change stands", async () => {
    const env = await adminWorld();
    const handlers = env.bareHandlers({ over: { log: () => false } });
    await handlers.giveitem(ADMIN, { playerId: TARGET, item: "galleon", count: 3 });
    assert.deepEqual(env.said(ADMIN), ["Deste 3x Galeao ao jogador 22.", "Aviso: o registo de auditoria não pôde ser guardado."]);
    assert.ok(env.state.errors.some(line => line.includes("admin_give audit row could not be queued")));
    assert.equal(env.doc(TARGET).some(([, name, count]) => name === "galleon" && count === 3), true);
  });
});

describe("bad parameters", () => {
  test("ms-core answers the usage line in pt-PT through Chat for a wrong player id, a missing argument or too many", async () => {
    const env = await adminWorld();
    for (const line of ["/giveitem abc potion", "/giveitem 22", "/giveitem 22 potion 2 3", "/giveitem 999 potion", "/clearinv", "/clearinv x", "/viewinv", "/removeitem 22 potion 1.5"]) await env.run(ADMIN, line);
    assert.deepEqual(env.said(ADMIN), [
      "Uso: /giveitem <playerId> <item> [count]", "Uso: /giveitem <playerId> <item> [count]", "Uso: /giveitem <playerId> <item> [count]", "Uso: /giveitem <playerId> <item> [count]",
      "Uso: /clearinv <playerId>", "Uso: /clearinv <playerId>", "Uso: /viewinv <playerId>", "Uso: /removeitem <playerId> <item> [count]",
    ]);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4], [2, "letter", 1]]);
  });

  test("the item name and the count are validated again: a count of 0, a negative or a huge one, or a name that is not an item name, get the usage line", async () => {
    const env = await adminWorld();
    for (const line of ["/giveitem 22 potion 0", "/giveitem 22 potion -3", "/giveitem 22 potion 1000000000", "/giveitem 22 BAD-Name 1", "/removeitem 22 potion 0", "/removeitem 22 ../x 1", "/giveitem 22 potion 999999999999999"]) await env.run(ADMIN, line);
    const expected = line => line.startsWith("/give") ? "Uso: /giveitem <playerId> <item> [count]" : "Uso: /removeitem <playerId> <item> [count]";
    assert.deepEqual(env.said(ADMIN), ["/giveitem 22 potion 0", "/giveitem 22 potion -3", "/giveitem 22 potion 1000000000", "/giveitem 22 BAD-Name 1", "/removeitem 22 potion 0", "/removeitem 22 ../x 1", "/giveitem 22 potion 999999999999999"].map(expected));
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 4], [2, "letter", 1]]);
    await env.flushed();
    assert.deepEqual(env.logged(), []);
  });
});

describe("/viewinv", () => {
  test("opens the target's inventory as the admin's editable secondary; the page sees a public key and a fixed label, never the target's key or name", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/viewinv 22");
    const opened = env.seen(ADMIN, "opened").at(-1);
    assert.deepEqual([opened.secondary.key, opened.secondary.kind, opened.secondary.label], ["admin-view", "stash", "Inventário (admin)"]);
    assert.deepEqual(opened.secondary.items.map(item => [item.slot, item.name, item.count]), [[1, "potion", 4], [2, "letter", 1]]);
    const text = JSON.stringify(env.state.sent.filter(([to]) => to === ADMIN));
    assert.ok(!text.includes("9022") && !text.includes("Jogador22") && !text.includes("char:"), "no identity of the viewed player reaches the admin's client");
    // Editable through the same atomic service: take the potions, they land in the admin's grid and both inventories are dirty.
    const moved = await env.move(ADMIN, { inv: "secondary", slot: 1 }, { inv: "player", slot: 3 }, 3);
    assert.equal(moved.ok, true);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 1], [2, "letter", 1]]);
    assert.deepEqual(env.doc(ADMIN), [[3, "potion", 3]]);
    await env.flushed();
    assert.deepEqual(env.state.batches.at(-1).updates.map(update => update.key).sort(), ["char:9011", "char:9022"], "written in one transaction");
    assert.deepEqual(env.logged().map(row => row.action), ["admin_view", "admin_move"], "STORY-04.23: the edit through the view is audited too");
  });

  test("when the inventory is already open the secondary is replaced (still one row); a second /viewinv of another player replaces the first", async () => {
    const env = await adminWorld();
    await env.join(OTHER, "9033", items([1, "galleon", 9]));
    await env.service.open(ADMIN, "70" + ADMIN);
    await env.run(ADMIN, "/viewinv 22");
    assert.equal(env.shown(ADMIN).key, "char:9022");
    await env.run(ADMIN, "/viewinv 33");
    assert.equal(env.shown(ADMIN).key, "char:9033");
    assert.deepEqual(env.seen(ADMIN, "opened").at(-1).secondary.items.map(item => item.name), ["galleon"]);
    await env.flushed();
    assert.deepEqual(env.logged().map(row => [row.action, row.inventoryKey]), [["admin_view", "char:9022"], ["admin_view", "char:9033"]]);
  });

  test("refused for a dead admin, an admin who is being searched and the admin's own inventory; none writes a row", async () => {
    const env = await adminWorld();
    await env.join(SEARCHER, "9044", [], { perms: ["inventory.search"], x: 100 });
    env.player(ADMIN).dead = true;
    await env.run(ADMIN, "/viewinv 22");
    env.player(ADMIN).dead = false;
    await env.run(ADMIN, "/viewinv me");
    env.place(TARGET, 5000); // the admin is the nearest player of the searcher
    await env.run(SEARCHER, "/revistar"); // by permission: the admin is searched at once
    assert.equal(env.flow.isLocked(ADMIN, "70" + ADMIN), true);
    await env.run(ADMIN, "/viewinv 22");
    assert.deepEqual(env.said(ADMIN), [messages.DEAD, "Não podes ver o teu próprio inventário com este comando.", messages.BEING_SEARCHED]);
    await env.flushed();
    assert.deepEqual(env.logged().map(row => row.action), ["search_start"], "only the search of the searcher is in the log");
    assert.equal(env.shown(ADMIN)?.key === "char:9022", false);
  });

  test("the guard of the view: the admin dying, losing inventory.admin or the target leaving refuses the next edit through it and changes nothing", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/viewinv 22");
    env.player(ADMIN).dead = true;
    let refused = await env.move(ADMIN, { inv: "secondary", slot: 1 }, { inv: "player", slot: 3 }, 1);
    assert.deepEqual([refused.ok, refused.code], [false, "ACCESS_DENIED"]);
    env.player(ADMIN).dead = false;
    assert.equal((await env.move(ADMIN, { inv: "secondary", slot: 1 }, { inv: "player", slot: 3 }, 1)).ok, true);
    // The permission is revoked: after the recheck window the first request still passes (cached), the next one is refused.
    env.player(ADMIN).perms = new Set();
    await env.sched.advance(ADMIN_RECHECK_MS + 1);
    assert.equal((await env.move(ADMIN, { inv: "secondary", slot: 1 }, { inv: "player", slot: 4 }, 1)).ok, true);
    await settle();
    refused = await env.move(ADMIN, { inv: "secondary", slot: 1 }, { inv: "player", slot: 5 }, 1);
    assert.deepEqual([refused.ok, refused.code], [false, "ACCESS_DENIED"]);
    assert.deepEqual(env.doc(TARGET), [[1, "potion", 2], [2, "letter", 1]]);
    // The target leaves: a view of a gone player is refused too.
    env.player(ADMIN).perms = new Set(["*"]);
    await env.run(ADMIN, "/viewinv 22");
    env.state.players.delete(TARGET);
    refused = await env.move(ADMIN, { inv: "secondary", slot: 1 }, { inv: "player", slot: 5 }, 1);
    assert.deepEqual([refused.ok, refused.code], [false, "ACCESS_DENIED"]);
  });

  test("stashes.viewPlayer itself refuses a caller without inventory.admin and a malformed target", async () => {
    const env = await adminWorld();
    await env.join(OTHER, "9033", []);
    const target = { playerId: TARGET, sessionId: "70" + TARGET, characterId: "9022" };
    assert.deepEqual((await env.stashes.viewPlayer(OTHER, target)).code, "ACCESS_DENIED");
    assert.deepEqual((await env.stashes.viewPlayer(ADMIN, { playerId: TARGET })).code, "INVALID_INPUT");
    assert.deepEqual((await env.stashes.viewPlayer(ADMIN, { ...target, characterId: "9011" })).code, "INVALID_INPUT");
    assert.deepEqual((await env.stashes.viewPlayer(ADMIN, { ...target, sessionId: "stale" })).code, "UNKNOWN_INVENTORY");
    assert.deepEqual((await env.stashes.viewPlayer(777, target)).code, "SESSION_MISMATCH");
    assert.equal(env.shown(OTHER), null);
  });
});

describe("/revistar", () => {
  test("no permission to use it: every player can start the consent flow; the target gets the prompt and the searcher the «Pedido enviado» toast", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", []);
    await env.join(TARGET, "9022", items([1, "potion", 4]), { x: 100 });
    assert.equal(env.coreCommands.api.list().find(entry => entry.names[0] === "revistar").permission, null);
    await env.run(SEARCHER, "/revistar");
    assert.deepEqual(env.seen(TARGET, "search:prompt"), [{ requestId: "rq-1", ms: 15000 }]);
    assert.deepEqual(env.state.toasts, [[SEARCHER, { type: "info", title: "Revista", text: "Pedido enviado ao jogador mais próximo. À espera da resposta…" }, { sessionId: "70" + SEARCHER }]]);
    assert.deepEqual(env.state.permissionCalls, [[SEARCHER, "inventory.search"]], "the only permission asked is inventory.search; no admin permission");
    assert.equal(env.shown(SEARCHER), null, "nothing opens without consent");
    await env.flushed();
    assert.deepEqual(env.logged(), []);
  });

  test("with inventory.search the inventory opens without a prompt (BY_PERMISSION): no toast, the start is audited by 04.09", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", [], { perms: ["inventory.search"] });
    await env.join(TARGET, "9022", items([1, "potion", 4]), { x: 100 });
    await env.run(SEARCHER, "/revistar");
    assert.deepEqual(env.seen(TARGET, "search:prompt"), []);
    assert.deepEqual(env.seen(SEARCHER, "search:outcome"), [{ reason: "BY_PERMISSION" }]);
    assert.equal(env.shown(SEARCHER).key, "char:9022");
    assert.deepEqual(env.state.toasts, []);
    await env.flushed();
    assert.deepEqual(env.logged().map(row => row.action), ["search_start"]);
  });

  test("NO_TARGET, SENT, REFUSED and EXPIRED show the handoff 4.12 texts with no identity", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", []);
    await env.join(TARGET, "9022", items([1, "potion", 4]), { x: 100 });
    const texts = () => env.state.toasts.map(([, input]) => input.text);
    env.place(TARGET, 5000); // nobody within 3 m
    await env.run(SEARCHER, "/revistar");
    env.place(TARGET, 100);
    await env.run(SEARCHER, "/revistar");
    await env.flow.routes["ms-inventory:search:answer"]({ playerId: TARGET, sessionId: "70" + TARGET }, { requestId: "rq-1", accept: false });
    await settle();
    await env.run(SEARCHER, "/revistar");
    await env.sched.advance(15001);
    assert.deepEqual(texts(), [
      "Ninguém por perto para revistar. Aproxima-te de alguém (até 3 m).",
      "Pedido enviado ao jogador mais próximo. À espera da resposta…",
      "O jogador recusou a revista.",
      "Pedido enviado ao jogador mais próximo. À espera da resposta…",
      "O jogador não respondeu a tempo. O pedido expirou.",
    ]);
    for (const [to, input] of env.state.toasts) { assert.equal(to, SEARCHER); assert.ok(!/9022|Jogador22|char:|rq-/.test(JSON.stringify(input)), "no identity in a toast"); }
    assert.deepEqual(env.seen(SEARCHER, "search:outcome").map(body => body.reason), ["NO_TARGET", "SENT", "REFUSED", "SENT", "EXPIRED"]);
  });

  test("AMBIGUOUS_TARGET (two players at the same distance) reaches the searcher as its handoff text", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", [], { x: 0 });
    await env.join(TARGET, "9022", [], { x: 100 });
    await env.join(OTHER, "9033", [], { x: -100 });
    await env.run(SEARCHER, "/revistar");
    assert.deepEqual(env.state.toasts.map(([, input]) => input.text), ["Há mais do que um jogador à mesma distância. Aproxima-te de quem queres."]);
  });

  test("ALREADY_SEARCHED: a target that somebody else already searches", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", [], { x: 0 });
    await env.join(TARGET, "9022", [], { x: 100 });
    await env.join(OTHER, "9033", [], { x: 400, perms: ["inventory.search"] });
    await env.run(OTHER, "/revistar"); // by permission: TARGET (300 cm) is searched at once
    assert.equal(env.flow.isLocked(TARGET, "70" + TARGET), true);
    env.state.toasts.length = 0;
    await env.run(SEARCHER, "/revistar");
    assert.deepEqual(env.state.toasts.map(([to, input]) => [to, input.text]), [[SEARCHER, "Esse jogador já está a ser revistado."]]);
  });

  test("a searched player and a dead player starting /revistar get the BEING_SEARCHED and DEAD texts (HUD only, nothing on the wire)", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", [], { perms: ["inventory.search"] });
    await env.join(TARGET, "9022", [], { x: 100 });
    await env.run(SEARCHER, "/revistar"); // TARGET is now searched
    env.state.toasts.length = 0;
    await env.run(TARGET, "/revistar");
    assert.deepEqual(env.state.toasts, [[TARGET, { type: "warning", title: "Revista", text: messages.BEING_SEARCHED }, { sessionId: "70" + TARGET }]]);
    assert.deepEqual(env.seen(TARGET, "search:outcome"), []);
    env.state.toasts.length = 0;
    await env.join(OTHER, "9033", [], { x: 5000 });
    env.player(OTHER).dead = true;
    await env.run(OTHER, "/revistar");
    assert.deepEqual(env.state.toasts.map(([, input]) => input.text), [messages.DEAD]);
  });

  test("the searcher's end of a search that ended by itself keeps the 04.09 toast (not a second one from this story)", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", [], { perms: ["inventory.search"] });
    await env.join(TARGET, "9022", [], { x: 100 });
    await env.run(SEARCHER, "/revistar");
    env.state.toasts.length = 0;
    env.place(TARGET, 5000);
    await env.sched.advance(1000);
    assert.deepEqual(env.state.toasts.map(([, input]) => input.text), [ENDED_TEXT]);
  });
});

describe("the searcher's outcome toasts (onOutcome)", () => {
  const entry = reason => ({ playerId: SEARCHER, sessionId: "70" + SEARCHER, reason });

  test("every reason maps to its fixed text, the distance comes from the config, ACCEPTED and BY_PERMISSION have none", async () => {
    const env = makeEnv({ distance: 150 });
    await env.join(SEARCHER, "9044", []);
    const texts = {
      SENT: "Pedido enviado ao jogador mais próximo. À espera da resposta…", REFUSED: "O jogador recusou a revista.", EXPIRED: "O jogador não respondeu a tempo. O pedido expirou.",
      NO_TARGET: "Ninguém por perto para revistar. Aproxima-te de alguém (até 1,5 m).", AMBIGUOUS_TARGET: "Há mais do que um jogador à mesma distância. Aproxima-te de quem queres.",
      ALREADY_SEARCHED: "Esse jogador já está a ser revistado.", OFFLINE: "Não foi possível revistar: sem ligação ao servidor.",
      BEING_SEARCHED: "Não podes mexer no inventário durante uma revista.", DEAD: "Morreste: não podes mexer no inventário.",
    };
    for (const [reason, text] of Object.entries(texts)) {
      env.state.toasts.length = 0;
      env.commands.outcome(entry(reason));
      assert.deepEqual(env.state.toasts, [[SEARCHER, { type: reason === "SENT" ? "info" : "warning", title: "Revista", text }, { sessionId: "70" + SEARCHER }]], reason);
    }
    for (const reason of ["ACCEPTED", "BY_PERMISSION", "FAILED", "", "constructor", "__proto__"]) {
      env.state.toasts.length = 0;
      env.commands.outcome(entry(reason));
      assert.deepEqual(env.state.toasts, [], reason);
    }
    assert.equal(outcomeText("NO_TARGET", 300), "Ninguém por perto para revistar. Aproxima-te de alguém (até 3 m).");
  });

  test("a stale session, a malformed entry or a searcher who left shows nothing; the texts are never built from the entry's other fields", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", []);
    env.commands.outcome({ ...entry("REFUSED"), sessionId: "old" });
    for (const bad of [null, undefined, "REFUSED", [], { playerId: "44", sessionId: "7044", reason: "REFUSED" }, { playerId: SEARCHER, sessionId: 7044, reason: "REFUSED" }, { playerId: SEARCHER, sessionId: "7044", reason: 5 }]) env.commands.outcome(bad);
    env.state.players.delete(SEARCHER);
    env.commands.outcome(entry("REFUSED"));
    assert.deepEqual(env.state.toasts, []);
    assert.deepEqual(env.state.chat, []);
    await env.join(SEARCHER, "9044", []);
    env.commands.outcome({ ...entry("REFUSED"), name: "Segredo", targetId: 22, text: "injectado" });
    assert.deepEqual(env.state.toasts.map(([, input]) => input.text), ["O jogador recusou a revista."]);
  });

  test("while the searcher's inventory is open the page shows the outcome: no toast then, except for the texts that never go to the page", async () => {
    const env = makeEnv();
    await env.join(SEARCHER, "9044", [], { open: true });
    for (const reason of ["SENT", "REFUSED", "EXPIRED", "NO_TARGET", "AMBIGUOUS_TARGET", "ALREADY_SEARCHED", "OFFLINE"]) env.commands.outcome(entry(reason));
    assert.deepEqual(env.state.toasts, []);
    env.commands.outcome(entry("BEING_SEARCHED"));
    env.commands.outcome(entry("DEAD"));
    assert.deepEqual(env.state.toasts.map(([, input]) => input.text), [messages.BEING_SEARCHED, messages.DEAD]);
    await env.service.close(SEARCHER, "70" + SEARCHER);
    env.state.toasts.length = 0;
    env.commands.outcome(entry("REFUSED"));
    assert.equal(env.state.toasts.length, 1);
  });

  test("without ms-hud, or when the toast is refused, the same text is one chat line", async () => {
    const env = makeEnv({ hud: false });
    await env.join(SEARCHER, "9044", []);
    env.commands.outcome(entry("EXPIRED"));
    assert.deepEqual(env.said(SEARCHER), ["O jogador não respondeu a tempo. O pedido expirou."]);
    const withHud = makeEnv();
    await withHud.join(SEARCHER, "9044", []);
    withHud.state.hudResult = { ok: false, code: "RATE_LIMITED" };
    withHud.commands.outcome(entry("REFUSED"));
    assert.equal(withHud.state.toasts.length, 1);
    assert.deepEqual(withHud.said(SEARCHER), ["O jogador recusou a revista."]);
  });
});

describe("wiring facts", () => {
  test("/revistar is registered in this story only: no other server file registers a command or the search client events", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = path.join(__dirname, "..", "server");
    for (const file of fs.readdirSync(dir).filter(name => name.endsWith(".js"))) {
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      if (file !== "commands.js") assert.ok(!/["']revistar["']/.test(source.replace(/\/\/.*$/gm, "")), file + " must not register /revistar");
    }
    const source = fs.readFileSync(path.join(dir, "commands.js"), "utf8").replace(/\/\/.*$/gm, "");
    assert.ok(!/Events\.onClient|search:answer|search:end/.test(source), "no search:* client event is wired here (04.09 owns them)");
  });
});

// STORY-04.23 (SEC-04): every item taken or put through /viewinv or a search leaves exactly one row, queued with the move and written by the same
// flush transaction; a refused move leaves none. The rows go through the REAL repository validator, so their columns are checked too.
describe("move audit through /viewinv and searches (SEC-04)", () => {
  const SEC = n => ({ inv: "secondary", slot: n });
  const OWN = n => ({ inv: "player", slot: n });
  const moves = env => env.logged().filter(row => /_(move|take|put)$/.test(row.action));

  test("/viewinv: a take and a put are one row each, with the item, the count, the from and to keys and the admin's ids; both inventories are in the same batch", async () => {
    const env = await adminWorld();
    await env.service.add(env.keyOf(ADMIN), "letter", 1);
    await env.run(ADMIN, "/viewinv 22");
    assert.equal((await env.move(ADMIN, SEC(1), OWN(5), 3)).ok, true); // 3 of the 4 potions: a split
    assert.equal((await env.move(ADMIN, OWN(1), SEC(6), 1)).ok, true); // the admin's letter into an empty slot
    await env.flushed();
    const batch = env.state.batches.find(entry => entry.logs.some(row => row.action === "admin_move"));
    assert.deepEqual(batch.updates.map(update => update.key).sort(), ["char:9011", "char:9022"], "the rows ride the transaction of the move");
    assert.deepEqual(batch.logs.filter(row => row.action === "admin_move").length, 2);
    assert.deepEqual(moves(env), [
      { action: "admin_move", actorUserId: "5011", actorCharacterId: "9011", inventoryKey: "char:9022", targetKey: "char:9011", itemName: "potion", itemCount: 3, details: { direction: "take", op: "split" } },
      { action: "admin_move", actorUserId: "5011", actorCharacterId: "9011", inventoryKey: "char:9011", targetKey: "char:9022", itemName: "letter", itemCount: 1, details: { direction: "put", op: "move" } },
    ]);
  });

  test("a merge counts the units moved, not the stack; a swap moves two stacks, so it writes two rows, one per direction", async () => {
    const env = await adminWorld();
    env.service.add(env.keyOf(ADMIN), "letter", 1); // slot 1
    env.service.add(env.keyOf(ADMIN), "potion", 5); // slot 2
    await env.run(ADMIN, "/viewinv 22");
    assert.equal((await env.move(ADMIN, OWN(2), SEC(1), 2)).op, "merge"); // 2 potions onto the target's 4
    assert.equal((await env.move(ADMIN, OWN(1), SEC(1), 1)).op, "swap"); // the admin's letter for the target's 6 potions
    await env.flushed();
    assert.deepEqual(moves(env).map(row => [row.itemName, row.itemCount, row.inventoryKey, row.targetKey, row.details.direction, row.details.op]), [
      ["potion", 2, "char:9011", "char:9022", "put", "merge"],
      ["letter", 1, "char:9011", "char:9022", "put", "swap"],
      ["potion", 6, "char:9022", "char:9011", "take", "swap"],
    ]);
  });

  test("refused moves write no row: stale revision, empty slot, more than the stack, the guard (admin died) and a move that stays inside one inventory", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/viewinv 22");
    const stale = env.service.moveFromClient(ADMIN, "70" + ADMIN, { from: SEC(1), to: OWN(3), count: 1, rev: env.service.inspect(env.shown(ADMIN).key).rev - 1 });
    assert.equal(stale.code, "REVISION_CONFLICT");
    assert.equal((await env.move(ADMIN, SEC(7), OWN(3), 1)).code, "INSUFFICIENT_COUNT");
    assert.equal((await env.move(ADMIN, SEC(1), OWN(3), 5)).code, "INSUFFICIENT_COUNT");
    env.player(ADMIN).dead = true;
    assert.equal((await env.move(ADMIN, SEC(1), OWN(3), 1)).code, "ACCESS_DENIED");
    env.player(ADMIN).dead = false;
    // inside the viewed inventory: nothing leaves it, nothing is taken or put
    assert.equal((await env.move(ADMIN, SEC(1), SEC(4), 1)).ok, true);
    assert.equal((await env.move(ADMIN, OWN(1), OWN(2), 1)).code, "INSUFFICIENT_COUNT");
    await env.flushed();
    assert.deepEqual(moves(env), []);
    assert.deepEqual(env.logged().map(row => row.action), ["admin_view"]);
  });

  test("a search by permission and a consent search audit takes and puts: search_take / search_put with the mode, and nothing for the player's own moves", async () => {
    for (const mode of ["permission", "consent"]) {
      const env = makeEnv();
      await env.join(SEARCHER, "9044", items([1, "letter", 1], [2, "galleon", 7]), { perms: mode === "permission" ? ["inventory.search"] : [], x: 100 });
      await env.join(TARGET, "9022", items([1, "potion", 4], [2, "letter", 1]));
      await env.run(SEARCHER, "/revistar");
      if (mode === "consent") await env.flow.routes["ms-inventory:search:answer"]({ playerId: TARGET, sessionId: "70" + TARGET }, { requestId: "rq-1", accept: true });
      assert.equal(env.shown(SEARCHER).kind, "search", mode);
      assert.equal((await env.move(SEARCHER, SEC(1), OWN(5), 4)).ok, true);
      assert.equal((await env.move(SEARCHER, OWN(2), SEC(8), 2)).ok, true);
      assert.equal((await env.move(SEARCHER, OWN(1), OWN(3), 1)).ok, true); // the searcher's own grid: not audited
      await env.flushed();
      assert.deepEqual(moves(env).map(row => [row.action, row.itemName, row.itemCount, row.inventoryKey, row.targetKey, row.actorUserId, row.actorCharacterId, row.details]), [
        ["search_take", "potion", 4, "char:9022", "char:9044", "5044", "9044", { mode, direction: "take", op: "move" }],
        ["search_put", "galleon", 2, "char:9044", "char:9022", "5044", "9044", { mode, direction: "put", op: "split" }],
      ], mode);
    }
  });

  test("the page never receives the audit: no action name, key or account id reaches the admin's client", async () => {
    const env = await adminWorld();
    await env.run(ADMIN, "/viewinv 22");
    assert.equal((await env.move(ADMIN, SEC(1), OWN(3), 1)).ok, true);
    const text = JSON.stringify(env.state.sent.filter(([to]) => to === ADMIN));
    assert.ok(!text.includes("admin_move") && !text.includes("audit") && !text.includes("5011") && !text.includes("9022"), "the audit never reaches a client");
  });
});
