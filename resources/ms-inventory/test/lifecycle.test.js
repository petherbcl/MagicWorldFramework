"use strict";

// STORY-04.05: the player inventory lifecycle (server/lifecycle.js) over the REAL service, the REAL flush, the real catalog and the real export, with
// a fake repository (an in-memory table that survives "relogs"), fake ms-core / ms-character views, a fake Hud, a fake clock and fake timers.
// No database, no real timers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createInventoryService } = require("../server/inventory");
const { createFlush } = require("../server/flush");
const { createLifecycle } = require("../server/lifecycle");
const { createCatalog } = require("../server/catalog");
const { createHooks } = require("../server/hooks");
const { createHandlers } = require("../server/handlers");
const { createInventoryApi } = require("../server/api");
const { validateItems } = require("../server/items");

const DEFINITIONS = validateItems([
  { name: "galleon", label: "Galeao", weight: 0, kind: "currency" },
  { name: "potion", label: "Pocao", weight: 300 },
  { name: "letter", label: "Carta", weight: 20, stack: false },
  { name: "scarf", label: "Cachecol", weight: 150, kind: "gear", native: { itemId: "Neck_1", slot: "Neck" }, hooded: true },
  { name: "cloak", label: "Capa", weight: 100, kind: "gear", native: { itemId: "Back_1", slot: "Back" } },
], { catalog: { get: id => ({ itemId: id, kind: "gear" }), has: () => true } });

const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const clone = value => JSON.parse(JSON.stringify(value));

function makeEnv({ kit = [], slots = 10, weight = 5000, hud = true, operational = true, mirror = null, onLeave = null, onActive = null } = {}) {
  const state = {
    now: 1000000, players: new Map(), rows: new Map(), nextId: 100, sqlReady: true, writeError: null, gate: null, loadError: null, loads: [], batches: [],
    listError: null, sent: [], emitted: [], logs: [], notices: [], hudCalls: [], hudResult: { ok: true }, timers: [], timerSeq: 0, hud: null, operational, changes: 0, left: [],
  };
  state.hud = hud ? { setMoney: (...args) => { state.hudCalls.push(args); return typeof state.hudResult === "function" ? state.hudResult(...args) : state.hudResult; }, setHidden: () => ({ ok: true }) } : null;
  const logger = { error: line => state.logs.push(line), info() {} };
  const clock = () => state.now;
  const repository = {
    async loadByKey(key) {
      state.loads.push(key);
      if (state.gate) await state.gate.promise;
      if (state.loadError) throw state.loadError;
      const row = state.rows.get(key);
      return row ? clone(row) : null;
    },
    async writeBatch({ creates = [], updates = [], deletes = [] }) {
      state.batches.push({ creates: creates.length, updates: updates.length, deletes: deletes.length });
      if (state.writeError) throw state.writeError;
      const created = [], updated = [], deleted = [];
      for (const input of creates) {
        const id = String(++state.nextId);
        state.rows.set(input.key, { id, key: input.key, kind: input.kind, characterId: input.characterId, slots: input.slots, maxWeight: input.maxWeight, items: clone(input.items), equipment: input.equipment === null ? null : clone(input.equipment),
          areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 0 });
        created.push({ key: input.key, id, version: 0 });
      }
      for (const input of updates) {
        const row = [...state.rows.values()].find(candidate => candidate.id === input.id);
        if (!row || row.version !== input.version) throw Object.assign(new Error("VERSION_CONFLICT"), { code: "VERSION_CONFLICT", inventoryKey: input.key });
        Object.assign(row, { slots: input.slots, maxWeight: input.maxWeight, items: clone(input.items), equipment: input.equipment === null ? null : clone(input.equipment), version: row.version + 1 });
        updated.push({ id: row.id, version: row.version });
      }
      for (const input of deletes) { deleted.push({ id: input.id }); }
      return { created, updated, deleted };
    },
  };
  const setTimer = (fn, ms) => { const id = ++state.timerSeq; state.timers.push({ id, at: state.now + ms, fn }); return id; };
  const clearTimer = id => { state.timers = state.timers.filter(timer => timer.id !== id); };
  async function advance(ms) {
    const until = state.now + ms;
    for (;;) {
      const due = state.timers.filter(timer => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      state.timers = state.timers.filter(timer => timer !== due);
      state.now = Math.max(state.now, due.at);
      due.fn();
      await settle();
    }
    state.now = until;
    await settle();
  }
  const core = {
    Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id) },
    // Core.Players.getAll() of ms-core lists the players in game; here every joined player (the late activation of STORY-05.03 re-checks each one itself).
    Players: { getAll: () => { if (state.listError) throw state.listError; return [...state.players.keys()].map(playerId => ({ playerId })); } },
  };
  // `phase` of a joined player: "playing" (default), "applying" (ms-character 0.9.1+: getSelected null, isPlaying false) or "lobby".
  // confirmApplying is lenient here (applying or playing, same ids): the strict rule lives in ms-character's own tests.
  const playing = id => state.players.has(id) && (state.players.get(id).phase ?? "playing") === "playing";
  const characters = {
    isPlaying: id => playing(id),
    confirmApplying: (id, sessionId, characterId) => {
      const entry = state.players.get(id);
      return Boolean(entry) && entry.sessionId === sessionId && entry.characterId === characterId && (entry.phase ?? "playing") !== "lobby";
    },
    getSelected: id => (playing(id) ? { characterId: state.players.get(id).characterId, firstName: "Nome" + state.players.get(id).characterId, lastName: "Teste", house: state.players.get(id).house ?? "Slytherin" } : null),
  };
  let lifecycle = null;
  const flush = createFlush({ repository, isReady: () => state.sqlReady, clock, setTimer, clearTimer, logger, onBlocked: info => { if (lifecycle) lifecycle.blocked(info); } });
  const catalog = createCatalog({ onChange: () => { state.changes += 1; if (lifecycle) lifecycle.catalogChanged(); } });
  catalog.setBase(DEFINITIONS);
  state.changes = 0;
  const hooks = createHooks({ clock, logger });
  const send = (playerId, name, body) => state.sent.push([playerId, name, clone(body)]);
  const service = createInventoryService({
    repository, core, characters, hud: () => state.hud, clock, send, emit: () => {}, getDefinition: name => catalog.get(name), hooks, logger,
    persistence: { markDirty: flush.markDirty, writable: flush.writable },
    onChange: changes => { if (lifecycle) lifecycle.inventoryChanged(changes); },
    selectSecondary: ctx => (state.selector ? state.selector(ctx) : null),
  });
  flush.bind(service);
  const config = { playerSlots: slots, playerWeight: weight, starterKit: kit, openKey: "i", interactDistance: 300 };
  lifecycle = createLifecycle({
    service, flush, core, characters, getHud: () => state.hud, catalog, config, send, emit: (name, payload) => state.emitted.push([name, payload]),
    notify: (playerId, sessionId, code) => state.notices.push([playerId, sessionId, code]), isOperational: () => state.operational, clock, setTimer, clearTimer, logger,
    mirrorRows: mirror, onLeave: onLeave || (info => state.left.push(info)), onActive: onActive || undefined,
  });
  const { api } = createInventoryApi({ version: "0.1.0", isReady: () => state.operational, getService: () => service, getLifecycle: () => lifecycle, core, characters, catalog, hooks, handlers: createHandlers(), clock, logger });
  const join = (playerId, characterId, house, phase = "playing") => {
    const player = { playerId, sessionId: "70" + playerId + "0" + state.players.size, characterId, house };
    state.players.set(playerId, { sessionId: player.sessionId, characterId, house, phase });
    return { playerId, sessionId: player.sessionId, characterId };
  };
  const key = id => "char:" + id;
  const seed = (characterId, items = [], extra = {}) => {
    const k = key(characterId);
    state.rows.set(k, { id: String(++state.nextId), key: k, kind: "player", characterId, slots, maxWeight: weight, items, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 3, ...extra });
  };
  const sentTo = (id, event) => state.sent.filter(([to, name]) => to === id && name === "ms-inventory:" + event).map(([, , body]) => body);
  const emitted = name => state.emitted.filter(([event]) => event === name).map(([, payload]) => payload);
  return { state, service, flush, lifecycle, catalog, api, join, key, seed, sentTo, emitted, advance, config };
}
const item = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });

// ---- prepare ----

test("prepare loads the inventory, creates it with the starter kit and returns the mirror rows (a copy)", async () => {
  const rows = [{ itemId: "Back_1", equipped: true }];
  const env = makeEnv({ kit: [{ name: "galleon", count: 50 }], mirror: () => rows });
  const p = env.join(1, "11");
  const result = await env.lifecycle.prepare(p);
  assert.deepEqual(result, { ok: true, rows });
  assert.notEqual(result.rows, rows);
  assert.equal(env.service.count(env.key("11"), "galleon").count, 50);
  assert.equal(env.emitted("ms:inventoryReady").length, 0, "prepare alone never announces the inventory");
  assert.equal(env.sentTo(1, "catalog").length, 0, "nothing is sent before the character entered");
  const again = await env.lifecycle.prepare(p); // idempotent for the same session and character
  assert.equal(again.ok, true);
  assert.equal(env.state.loads.length, 1);
});

test("prepare from anyone but ms-character: a character Characters.getSelected does not confirm answers SESSION_MISMATCH and loads nothing", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  for (const wrong of [{ ...p, characterId: "12" }, { ...p, sessionId: "other" }, { ...p, playerId: 2 }]) {
    const result = await env.lifecycle.prepare(wrong);
    assert.equal(result.ok, false);
    assert.equal(result.code, "SESSION_MISMATCH");
  }
  assert.deepEqual(env.state.loads, [], "the repository was never asked");
  assert.equal(env.service.inspect(env.key("12")).ok, false);
  assert.equal((await env.lifecycle.prepare({ playerId: 1, sessionId: p.sessionId, characterId: "x1" })).code, "INVALID_INPUT");
  assert.equal((await env.lifecycle.prepare(null)).code, "INVALID_INPUT");
});

test("prepare while ms-character is applying (getSelected null, isPlaying false) succeeds through Characters.confirmApplying, and activate later reuses it", async () => {
  const rows = [{ itemId: "Neck_1", equipped: true }];
  const env = makeEnv({ kit: [{ name: "galleon", count: 5 }], mirror: () => rows });
  const p = env.join(1, "11", "Slytherin", "applying");
  const result = await env.api.prepare(p); // through the export, like ms-character
  assert.deepEqual(result, { ok: true, rows });
  assert.equal(env.service.count(env.key("11"), "galleon").count, 5);
  assert.equal(env.lifecycle.isActive(1), false);
  assert.equal((await env.lifecycle.activate(p)).code, "SESSION_MISMATCH", "activate still requires isPlaying");
  env.state.players.get(1).phase = "playing"; // ms-character finished the apply
  assert.deepEqual(await env.lifecycle.activate(p), { ok: true });
  assert.equal(env.state.loads.length, 1, "the inventory prepared while applying is the one that is activated");
});

test("prepare answers SESSION_MISMATCH when the lobby is not applying that character and session, and loads nothing", async () => {
  const env = makeEnv();
  const lobby = env.join(1, "11", "Slytherin", "lobby");
  assert.equal((await env.lifecycle.prepare(lobby)).code, "SESSION_MISMATCH");
  const applying = env.join(2, "12", "Slytherin", "applying");
  for (const wrong of [{ ...applying, characterId: "13" }, { ...applying, sessionId: "other" }, { ...applying, playerId: 3 }]) {
    const refused = await env.lifecycle.prepare(wrong);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "SESSION_MISMATCH");
  }
  assert.deepEqual(env.state.loads, []);
  assert.equal(env.lifecycle.stats().records, 0);
});

test("a lobby that stops applying while prepare loads (back to the lobby) leaves nothing loaded", async () => {
  const env = makeEnv();
  const p = env.join(1, "11", "Slytherin", "applying");
  env.state.gate = deferred();
  const pending = env.lifecycle.prepare(p);
  await settle();
  env.state.players.get(1).phase = "lobby";
  env.state.gate.resolve();
  assert.equal((await pending).code, "SESSION_MISMATCH");
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.equal(env.lifecycle.stats().records, 0);
});

test("the export's prepare: shape check, NOT_READY, the rows, and the public refusal codes only", async () => {
  const env = makeEnv({ mirror: () => [{ itemId: "Neck_1" }] });
  const p = env.join(1, "11");
  assert.deepEqual(await env.api.prepare({ playerId: 1, sessionId: p.sessionId }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(await env.api.prepare({ ...p, extra: 1 }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(await env.api.prepare({ ...p, characterId: "12" }), { ok: false, code: "SESSION_MISMATCH" });
  assert.deepEqual(await env.api.prepare(p), { ok: true, rows: [{ itemId: "Neck_1" }] });
  env.state.operational = false;
  assert.deepEqual(await env.api.prepare(p), { ok: false, code: "NOT_READY" });
});

test("a session that ends during prepare leaves nothing loaded and announces nothing", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 5 }] });
  const p = env.join(1, "11");
  env.state.gate = deferred();
  const pending = env.lifecycle.prepare(p);
  await settle();
  env.state.players.delete(1); // the session ends while the repository is awaited
  env.lifecycle.sessionEnded(p.sessionId);
  env.state.gate.resolve();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, "SESSION_MISMATCH");
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false, "nothing stays loaded");
  assert.equal(env.emitted("ms:inventoryReady").length, 0);
  assert.equal(env.lifecycle.stats().records, 0);
  assert.equal(env.lifecycle.stats().holders, 0);
});

test("a session that ends during prepare without the end event is still cleaned up by the verification after the await", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  env.state.gate = deferred();
  const pending = env.lifecycle.prepare(p);
  await settle();
  env.state.players.set(1, { sessionId: "another", characterId: "11" }); // the id was reused: same player id, a different session
  env.state.gate.resolve();
  assert.equal((await pending).code, "SESSION_MISMATCH");
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
});

// ---- activation ----

test("activate: attaches, sends the catalog and the points, gives the HUD its galleons and emits ms:inventoryReady once", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 50 }] });
  const p = env.join(1, "11", "Gryffindor");
  const result = await env.lifecycle.activate(p);
  assert.deepEqual(result, { ok: true });
  assert.equal(env.lifecycle.isActive(1), true);
  const [catalog] = env.sentTo(1, "catalog");
  assert.deepEqual(Object.keys(catalog).sort(), ["distances", "hash", "house", "items", "openKey"]);
  assert.equal(catalog.openKey, "i");
  assert.equal(catalog.house, "Gryffindor");
  assert.deepEqual(env.sentTo(1, "points"), [[]]);
  assert.deepEqual(env.state.hudCalls, [[1, 50, { sessionId: p.sessionId }]]);
  assert.deepEqual(env.emitted("ms:inventoryReady"), [{ playerId: 1, sessionId: p.sessionId, characterId: "11" }]);
  const open = await env.service.open(1, p.sessionId); // the service knows the player: attach worked
  assert.equal(open.ok, true);
  const again = await env.lifecycle.activate(p); // a second ms:characterReady changes nothing
  assert.deepEqual(again, { ok: true, already: true });
  assert.equal(env.emitted("ms:inventoryReady").length, 1);
  assert.equal(env.sentTo(1, "catalog").length, 1);
  assert.equal(env.state.loads.length, 1);
});

test("activate runs the onActive seam of the native mirror (STORY-04.06) once, after ms:inventoryReady, and a throwing seam never fails the activation", async () => {
  const seen = [];
  const env = makeEnv({ onActive: info => { seen.push([info, env.emitted("ms:inventoryReady").length]); throw new Error("boom"); } });
  const p = env.join(1, "11");
  assert.deepEqual(await env.lifecycle.activate(p), { ok: true });
  assert.deepEqual(seen, [[{ playerId: 1, sessionId: p.sessionId, characterId: "11", key: "char:11" }, 1]]);
  assert.deepEqual(await env.lifecycle.activate(p), { ok: true, already: true });
  assert.equal(seen.length, 1, "an already active player is not announced again");
  assert.equal(env.lifecycle.isActive(1), true);
});

test("activate after prepare reuses the staged inventory (one load), and does not need prepare at all", async () => {
  const env = makeEnv();
  const a = env.join(1, "11");
  await env.lifecycle.prepare(a);
  assert.equal((await env.lifecycle.activate(a)).ok, true);
  assert.equal(env.state.loads.length, 1);
  const b = env.join(2, "12"); // never prepared (ms-inventory was not ready then, or ms-character does not call prepare yet)
  assert.equal((await env.lifecycle.activate(b)).ok, true);
  assert.equal(env.lifecycle.isActive(2), true);
});

test("activate verifies the whole session first and re-verifies after the load", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  assert.equal((await env.lifecycle.activate({ ...p, sessionId: "old" })).code, "SESSION_MISMATCH");
  assert.equal((await env.lifecycle.activate({ playerId: "1", sessionId: p.sessionId, characterId: "11" })).code, "INVALID_INPUT");
  assert.deepEqual(env.state.loads, []);
  env.state.gate = deferred();
  const pending = env.lifecycle.activate(p);
  await settle();
  env.state.players.delete(1);
  env.state.gate.resolve();
  assert.equal((await pending).code, "SESSION_MISMATCH");
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.equal(env.emitted("ms:inventoryReady").length, 0);
  assert.equal(env.sentTo(1, "catalog").length, 0);
});

test("not operational (ms-inventory not ready): nothing is loaded and nothing is announced", async () => {
  const env = makeEnv({ operational: false });
  const p = env.join(1, "11");
  assert.equal((await env.lifecycle.activate(p)).code, "NOT_READY");
  assert.equal((await env.lifecycle.prepare(p)).code, "NOT_READY");
  assert.deepEqual(env.state.loads, []);
});

test("the database is down at activation: nothing loads, the player is told once, the resource does not stop", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  env.state.loadError = Object.assign(new Error("down"), { kind: "NOT_READY" });
  const result = await env.lifecycle.activate(p);
  assert.equal(result.code, "DATABASE_UNAVAILABLE");
  assert.deepEqual(env.state.notices, [[1, p.sessionId, "DATABASE_UNAVAILABLE"]]);
  assert.equal(env.lifecycle.isActive(1), false);
  assert.equal(env.lifecycle.stats().records, 0, "a failed load leaves no record");
  env.state.loadError = null; // the late activation (05.03) can run the same path again
  assert.equal((await env.lifecycle.activate(p)).ok, true);
});

// ---- late activation (STORY-05.03) ----

test("late activation: players who entered while ms-inventory was not ready load, are mirrored (onActive), go active and get the availability notice once", async () => {
  const seen = [];
  const env = makeEnv({ operational: false, onActive: info => seen.push(info) });
  const a = env.join(1, "11", "Gryffindor"), b = env.join(2, "12", "Slytherin");
  env.seed("11", [item(1, "potion", 3)]);
  env.seed("12", [item(1, "scarf", 1)]);
  assert.equal((await env.lifecycle.activate(a)).code, "NOT_READY"); // what ms:characterReady got at the time
  assert.equal((await env.lifecycle.activate(b)).code, "NOT_READY");
  assert.deepEqual(await env.lifecycle.activateAll(), { total: 0, activated: 0, already: 0, skipped: 0, failed: 0 }, "not operational: nothing is walked");
  assert.deepEqual(env.state.loads, []);
  env.state.operational = true;
  assert.deepEqual(await env.lifecycle.activateAll(), { total: 2, activated: 2, already: 0, skipped: 0, failed: 0 });
  assert.equal(env.lifecycle.isActive(1), true);
  assert.equal(env.lifecycle.isActive(2), true);
  assert.equal(env.service.count(env.key("11"), "potion").count, 3);
  assert.deepEqual(seen.map(info => [info.playerId, info.sessionId, info.characterId, info.key]), [[1, a.sessionId, "11", "char:11"], [2, b.sessionId, "12", "char:12"]]);
  assert.deepEqual(env.state.notices, [[1, a.sessionId, "INVENTORY_AVAILABLE"], [2, b.sessionId, "INVENTORY_AVAILABLE"]]);
  assert.equal(env.emitted("ms:inventoryReady").length, 2);
  assert.equal(env.sentTo(1, "catalog").length, 1);
  assert.equal(env.sentTo(2, "catalog").length, 1);
  assert.equal((await env.service.open(1, a.sessionId)).ok, true, "attached: the service knows the player");
});

test("late activation: a second ready signal loads nothing twice, adds nothing and sends no second notice", async () => {
  const seen = [];
  const env = makeEnv({ kit: [{ name: "galleon", count: 50 }], onActive: info => seen.push(info) });
  env.join(1, "11");
  env.join(2, "12");
  await env.lifecycle.activateAll();
  const before = { loads: env.state.loads.length, notices: env.state.notices.length, ready: env.emitted("ms:inventoryReady").length, catalogs: env.state.sent.length };
  assert.deepEqual(await env.lifecycle.activateAll(), { total: 2, activated: 0, already: 2, skipped: 0, failed: 0 });
  assert.equal(env.state.loads.length, before.loads);
  assert.equal(env.state.notices.length, before.notices);
  assert.equal(env.emitted("ms:inventoryReady").length, before.ready);
  assert.equal(env.state.sent.length, before.catalogs);
  assert.equal(seen.length, 2);
  assert.equal(env.service.count(env.key("11"), "galleon").count, 50, "the starter kit is not given again");
});

test("late activation: a session that ended while the walk was awaiting is skipped without error and never disturbs the others", async () => {
  const env = makeEnv();
  const a = env.join(1, "11"), b = env.join(2, "12"), c = env.join(3, "13");
  void a; void b;
  env.state.gate = deferred();
  const walking = env.lifecycle.activateAll();
  await settle();
  assert.deepEqual(env.state.loads, [env.key("11")], "the walk is awaiting the first load");
  env.state.players.delete(2); // ended before the walk reaches them
  env.state.players.delete(1); // ended during its own load
  env.state.gate.resolve();
  const summary = await walking;
  assert.deepEqual(summary, { total: 3, activated: 1, already: 0, skipped: 2, failed: 0 });
  await settle(30);
  assert.equal(env.lifecycle.isActive(3), true);
  assert.equal(env.lifecycle.isActive(1), false);
  assert.equal(env.lifecycle.isActive(2), false);
  assert.deepEqual(env.state.notices, [[3, c.sessionId, "INVENTORY_AVAILABLE"]], "no notice for a session that is gone");
  assert.equal(env.service.inspect(env.key("11")).ok, false, "the load of the gone session is not left behind");
  assert.deepEqual(env.state.logs, []);
});

test("late activation: only characters that are playing are activated (a lobby or an apply in progress is left alone)", async () => {
  const env = makeEnv();
  env.join(1, "11", "Slytherin", "lobby");
  env.join(2, "12", "Slytherin", "applying");
  env.join(3, "13");
  assert.deepEqual(await env.lifecycle.activateAll(), { total: 3, activated: 1, already: 0, skipped: 2, failed: 0 });
  assert.deepEqual(env.state.loads, [env.key("13")]);
});

test("late activation after a resource reload: every playing character is activated through the same path from the stored inventory", async () => {
  const seen = [];
  const env = makeEnv({ onActive: info => seen.push(info.playerId) });
  env.join(5, "21");
  env.join(6, "22");
  env.seed("21", [item(1, "potion", 2), item(2, "letter", 1)]);
  const summary = await env.lifecycle.activateAll();
  assert.equal(summary.activated, 2);
  assert.deepEqual(seen, [5, 6]);
  assert.equal(env.service.count(env.key("21"), "potion").count, 2);
  assert.equal(env.service.inspect(env.key("22")).ok, true, "a character without an inventory gets one created");
  assert.deepEqual(env.emitted("ms:inventoryReady").map(payload => payload.playerId), [5, 6]);
});

test("late activation: a database that is still down fails quietly (no repeated notice), and a later signal activates and tells once", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  env.state.loadError = Object.assign(new Error("down"), { kind: "NOT_READY" });
  assert.deepEqual(await env.lifecycle.activateAll(), { total: 1, activated: 0, already: 0, skipped: 0, failed: 1 });
  assert.deepEqual(env.state.notices, [], "the walk never repeats the database notice");
  assert.equal(env.lifecycle.stats().records, 0);
  env.state.loadError = null;
  assert.equal((await env.lifecycle.activateAll()).activated, 1);
  assert.deepEqual(env.state.notices, [[1, p.sessionId, "INVENTORY_AVAILABLE"]]);
});

test("late activation: signals during a walk coalesce into one walk that runs once more, with one load and one notice per player", async () => {
  const env = makeEnv();
  env.join(1, "11");
  env.state.gate = deferred();
  const first = env.lifecycle.activateAll();
  const second = env.lifecycle.activateAll();
  assert.equal(first, second, "the walk in flight is shared");
  await settle();
  env.state.gate.resolve();
  const summary = await first;
  assert.equal(summary.activated, 1);
  assert.equal(env.state.loads.length, 1);
  assert.equal(env.state.notices.length, 1);
  assert.equal(env.lifecycle.stats().stopped, false);
  assert.equal((await env.lifecycle.activateAll()).already, 1, "the walk is over: the next signal starts a new one");
});

test("late activation never throws: a failing player list, no list at all, a stopped lifecycle", async () => {
  const env = makeEnv();
  env.join(1, "11");
  env.state.listError = Object.assign(new Error("secret-detail"), { code: "BOOM" });
  assert.deepEqual(await env.lifecycle.activateAll(), { total: 0, activated: 0, already: 0, skipped: 0, failed: 0 });
  assert.ok(env.state.logs.some(line => line.includes("BOOM")));
  assert.ok(env.state.logs.every(line => !line.includes("secret-detail")));
  env.state.listError = null;
  env.lifecycle.shutdown();
  assert.equal((await env.lifecycle.activateAll()).total, 0);
  assert.deepEqual(env.state.loads, []);
  // a lifecycle built over a core without Players has nothing to walk
  const bare = createLifecycle({
    service: env.service, flush: env.flush, core: { Users: { get: () => null, isReady: () => false } }, characters: { isPlaying: () => false, getSelected: () => null, confirmApplying: () => false },
    catalog: env.catalog, config: env.config, send() {}, emit() {}, clock: () => 0, setTimer: () => 0, clearTimer() {},
  });
  assert.equal((await bare.activateAll()).total, 0);
});

// ---- reused player ids, character changes ----

test("a reused playerId never sees the previous inventory", async () => {
  const env = makeEnv();
  env.seed("11", [item(1, "potion", 3)]);
  const a = env.join(7, "11");
  await env.lifecycle.activate(a);
  assert.equal((await env.service.open(7, a.sessionId)).ok, true);
  assert.deepEqual(env.sentTo(7, "opened")[0].player.items.map(row => row.name), ["potion"]);
  env.lifecycle.left({ playerId: 7, sessionId: a.sessionId }); // player 7 leaves ...
  const b = env.join(7, "12"); // ... another character connects with playerId 7
  await env.lifecycle.activate(b);
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false, "the first inventory is unloaded");
  assert.equal(env.sentTo(7, "catalog").length, 2, "one catalog per session");
  env.state.sent.length = 0;
  assert.equal((await env.service.open(7, b.sessionId)).ok, true);
  const opened = env.sentTo(7, "opened")[0];
  assert.deepEqual(opened.player.items, [], "the snapshot is the new character's");
  assert.equal(opened.player.label, "Nome12 Teste");
  assert.equal((await env.service.open(7, a.sessionId)).ok, false, "the old session has no record any more");
});

test("a stale ms:playerLeftGame of an old session does not touch the record of the new one", async () => {
  const env = makeEnv();
  const a = env.join(7, "11");
  await env.lifecycle.activate(a);
  env.lifecycle.left({ playerId: 7, sessionId: a.sessionId });
  const b = env.join(7, "12");
  await env.lifecycle.activate(b);
  assert.equal(env.lifecycle.left({ playerId: 7, sessionId: a.sessionId }), false);
  assert.equal(env.lifecycle.isActive(7), true);
});

test("another character on the same player id replaces the record: the old one is flushed and unloaded", async () => {
  const env = makeEnv();
  env.seed("11", [item(1, "potion", 1)]);
  const a = env.join(1, "11");
  await env.lifecycle.activate(a);
  await env.service.add(env.key("11"), "potion", 2);
  const b = env.join(1, "12"); // same player id, new session and character, no leave event
  await env.lifecycle.activate(b);
  await settle(30);
  assert.equal(env.lifecycle.isActive(1), true);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.equal(env.state.rows.get(env.key("11")).items[0].count, 3, "the change made just before was flushed, not lost");
});

test("the same character on a new player id while the old session is still leaving: the new one takes the loaded inventory over", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 10 }] });
  const a = env.join(1, "11");
  await env.lifecycle.activate(a);
  env.state.writeError = Object.assign(new Error("down"), { kind: "CONNECTION" }); // the flush fails: the old record lingers with dirty memory
  env.lifecycle.left({ playerId: 1, sessionId: a.sessionId });
  await settle(20);
  assert.equal(env.service.inspect(env.key("11")).ok, true, "dirty memory is never unloaded");
  env.state.players.delete(1);
  const b = env.join(2, "11");
  assert.equal((await env.lifecycle.activate(b)).ok, true);
  assert.equal(env.service.count(env.key("11"), "galleon").count, 10, "the starter kit was not given a second time");
  env.state.writeError = null;
  await env.advance(40000); // the old record's retry runs: it must not unload what the new record holds
  assert.equal(env.service.inspect(env.key("11")).ok, true);
  assert.equal(env.lifecycle.isActive(2), true);
  assert.equal(env.state.rows.get(env.key("11")).items[0].count, 10, "persisted by the normal flush");
});

// ---- starter kit ----

test("starter kit exactly once: given when the character's inventory is created, not after a relog", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 50 }] });
  const p = env.join(1, "11");
  await env.lifecycle.prepare(p);
  assert.equal(env.service.count(env.key("11"), "galleon").count, 50);
  env.lifecycle.left({ playerId: 1, sessionId: p.sessionId });
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.equal(env.state.rows.get(env.key("11")).items[0].count, 50, "persisted by the final flush");
  const again = env.join(1, "11");
  await env.lifecycle.prepare(again);
  assert.equal(env.service.count(env.key("11"), "galleon").count, 50, "relog: the kit is not given again");
  assert.equal(env.state.rows.size, 1);
});

test("starter kit gear gives separate unequipped rows in separate slots, never stacked (ruling 4.13-2)", async () => {
  const env = makeEnv({ kit: [{ name: "scarf", count: 2 }, { name: "potion", count: 3 }] });
  const p = env.join(1, "11");
  await env.lifecycle.prepare(p);
  const doc = env.service.inspect(env.key("11")).document;
  assert.deepEqual(doc.items.map(row => [row.slot, row.name, row.count]), [[1, "scarf", 1], [2, "scarf", 1], [3, "potion", 3]]);
  assert.ok(Object.values(doc.equipment).every(piece => piece === null), "nothing is equipped by this story");
});

test("a starter kit that cannot be created fails the load closed and registers nothing", async () => {
  const env = makeEnv({ kit: [{ name: "potion", count: 999 }], weight: 100 }); // 999 potions do not fit 100 g
  const result = await env.lifecycle.prepare(env.join(1, "11"));
  assert.equal(result.ok, false);
  assert.equal(result.code, "INTERNAL_ERROR");
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.ok(env.state.logs.some(line => line.includes("seeding")));
});

// ---- the stored document ----

test("the capacity follows the configuration and an item above the stored slot count is kept by widening, never dropped", async () => {
  const env = makeEnv({ slots: 10, weight: 7000 });
  env.seed("11", [item(1, "potion", 2), item(12, "letter", 1)], { slots: 10, maxWeight: 5000 }); // slot 12 is above the 10 stored slots
  env.seed("12", [item(1, "potion", 1)], { slots: 30, maxWeight: 100000 }); // the operator lowered the configuration
  const a = env.join(1, "11");
  assert.equal((await env.lifecycle.prepare(a)).ok, true);
  const doc = env.service.inspect(env.key("11")).document;
  assert.equal(doc.slots, 12);
  assert.equal(doc.maxWeight, 7000);
  assert.deepEqual(doc.items.map(row => row.slot), [1, 12]);
  assert.ok(env.state.logs.some(line => line.includes("widened")));
  const b = env.join(2, "12");
  await env.lifecycle.prepare(b);
  assert.equal(env.service.inspect(env.key("12")).document.slots, 10, "an unoccupied grid shrinks to the configured size");
  await env.flush.flushNow();
  assert.equal(env.state.rows.get(env.key("11")).slots, 12, "the new size is stored by the next flush");
  assert.equal(env.state.rows.get(env.key("11")).maxWeight, 7000);
});

test("a stored document that is invalid in any other way is refused, with a logged code, and nobody is kicked", async () => {
  const env = makeEnv();
  env.seed("11", [item(1, "potion", 1), item(1, "potion", 1)]); // two rows in one slot
  const result = await env.lifecycle.activate(env.join(1, "11"));
  assert.equal(result.code, "INTERNAL_ERROR");
  assert.deepEqual(env.state.notices.map(entry => entry[2]), ["INTERNAL_ERROR"]);
  assert.equal(env.lifecycle.stats().records, 0);
  assert.ok(env.state.logs.some(line => line.includes("is invalid")));
});

// ---- galleons and the HUD ----

test("galleons feed the HUD on add, remove, move, give and steal", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 100 }] });
  const a = env.join(1, "11");
  const b = env.join(2, "12");
  await env.lifecycle.activate(a);
  await env.lifecycle.activate(b);
  const amounts = id => env.state.hudCalls.filter(([to]) => to === id).map(([, amount]) => amount);
  assert.deepEqual(amounts(1), [100]);
  await env.service.add(env.key("11"), "galleon", 25);
  assert.deepEqual(amounts(1), [100, 125]);
  env.service.remove(env.key("11"), "galleon", 5);
  assert.deepEqual(amounts(1), [100, 125, 120]);
  // a "give": units leave player 1 and arrive at player 2 in one move (the shape of 04.08 and of a steal in 04.09)
  const moved = env.service.move({ key: env.key("11"), slot: 1 }, { key: env.key("12"), slot: 5 }, 20);
  assert.equal(moved.ok, true);
  assert.deepEqual(amounts(1), [100, 125, 120, 100]);
  assert.deepEqual(amounts(2), [100, 120]);
  // moving a stack between two slots of the same inventory does not change the total: no call
  const before = env.state.hudCalls.length;
  env.service.move({ key: env.key("11"), slot: 1 }, { key: env.key("11"), slot: 7 }, 10);
  assert.equal(env.state.hudCalls.length, before);
  // an inventory that is not a player's (a stash) never feeds the HUD
  env.state.rows.set("stash:vault", { id: "900", key: "stash:vault", kind: "stash", characterId: null, slots: 5, maxWeight: 1000, items: [], equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1 });
  await env.service.withLoaded([{ key: "stash:vault" }], null, () => env.service.move({ key: env.key("11"), slot: 1 }, { key: "stash:vault", slot: 1 }, 40));
  assert.equal(amounts(1).at(-1), 60); // 100 - 40 into the stash
  assert.equal(amounts(2).length, 2);
});

test("the HUD amount is clamped to what ms-hud accepts and carries the session id", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 999999999 }] });
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  await env.service.add(env.key("11"), "galleon", 500, undefined, 4);
  assert.deepEqual(env.state.hudCalls.at(-1), [1, 999999999, { sessionId: p.sessionId }]);
});

test("ms-hud absent: no error, the inventory works, and a later HUD gets the amount on ms:hudReady", async () => {
  const env = makeEnv({ hud: false, kit: [{ name: "galleon", count: 30 }] });
  const p = env.join(1, "11");
  assert.equal((await env.lifecycle.activate(p)).ok, true);
  assert.equal((await env.service.add(env.key("11"), "galleon", 5)).ok, true);
  env.state.hud = { setMoney: (...args) => { env.state.hudCalls.push(args); return { ok: true }; }, setHidden: () => ({ ok: true }) }; // "ensure ms-hud"
  assert.equal(env.lifecycle.hudReady({ playerId: 1, sessionId: p.sessionId, characterId: "11" }), true);
  assert.deepEqual(env.state.hudCalls, [[1, 35, { sessionId: p.sessionId }]]);
});

test("a HUD that has no session yet is retried on the next change and on ms:hudReady", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 10 }] });
  env.state.hudResult = { ok: false, code: "NO_HUD" };
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  assert.equal(env.state.hudCalls.length, 1);
  env.state.hudResult = { ok: true };
  assert.equal(env.lifecycle.hudReady({ playerId: 1, sessionId: p.sessionId, characterId: "11" }), true);
  assert.equal(env.state.hudCalls.length, 2);
  assert.equal(env.lifecycle.hudReady({ playerId: 1, sessionId: "old", characterId: "11" }), false);
  assert.equal(env.lifecycle.hudReady({ playerId: 1 }), false);
  assert.equal(env.state.hudCalls.length, 2);
});

test("a throwing Hud never reaches the inventory", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 10 }] });
  env.state.hudResult = () => { throw new Error("boom"); };
  const p = env.join(1, "11");
  assert.equal((await env.lifecycle.activate(p)).ok, true);
  assert.equal((await env.service.add(env.key("11"), "galleon", 1)).ok, true);
});

// ---- the catalog payload ----

test("the catalog is sent once per session, carries hash, items, openKey and the distances, and never an openKeyLabel", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  const [catalog] = env.sentTo(1, "catalog");
  assert.equal(typeof catalog.hash, "string");
  assert.deepEqual(catalog.distances, { interact: 300, give: 300, search: 300 });
  assert.equal("openKeyLabel" in catalog, false);
  const scarf = catalog.items.find(row => row.name === "scarf");
  const cloak = catalog.items.find(row => row.name === "cloak");
  assert.equal(scarf.gearSlot, "Neck");
  assert.equal(scarf.hooded, true);
  assert.equal(cloak.hooded, false);
  assert.equal("hooded" in catalog.items.find(row => row.name === "potion"), false);
  await env.lifecycle.activate(p);
  assert.equal(env.sentTo(1, "catalog").length, 1);
});

test("a catalog change re-sends the new catalog to the active players only, and an unchanged hash sends nothing", async () => {
  const env = makeEnv();
  const a = env.join(1, "11");
  await env.lifecycle.activate(a);
  const first = env.sentTo(1, "catalog")[0].hash;
  assert.equal(env.lifecycle.catalogChanged(), 0, "same catalog, same hash");
  assert.equal(env.catalog.register("ms-shop", [{ name: "ms_shop_hat", label: "Chapeu", weight: 10 }]).ok, true);
  const sent = env.sentTo(1, "catalog");
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1].hash, first);
  assert.ok(sent[1].items.some(row => row.name === "ms_shop_hat"));
  assert.equal(env.catalog.removeResource("ms-shop"), 1);
  assert.equal(env.sentTo(1, "catalog").length, 3);
  assert.equal(env.sentTo(1, "catalog")[2].hash, first, "back to the original catalog: the original hash");
});

// ---- leaving ----

test("leave: a final flush runs at once, the open secondary is closed, the HUD is given back and the inventory is unloaded", async () => {
  const env = makeEnv({ kit: [{ name: "potion", count: 2 }] });
  env.state.rows.set("stash:vault", { id: "900", key: "stash:vault", kind: "stash", characterId: null, slots: 5, maxWeight: 1000, items: [], equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1 });
  env.state.selector = () => ({ key: "stash:vault", kind: "stash", label: "Cofre", spec: { slots: 5, maxWeight: 1000 } });
  const hudSetHidden = [];
  env.state.hud.setHidden = (...args) => { hudSetHidden.push(args); return { ok: true }; };
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  assert.equal((await env.service.open(1, p.sessionId)).ok, true);
  await env.service.add(env.key("11"), "letter", 1);
  const batchesBefore = env.state.batches.length;
  env.lifecycle.left({ playerId: 1, sessionId: p.sessionId });
  await settle(30);
  assert.ok(env.state.batches.length > batchesBefore, "the leave flushed without waiting for the timer");
  assert.equal(env.state.rows.get(env.key("11")).items.length, 2);
  assert.equal(env.sentTo(1, "closed").length, 1);
  assert.deepEqual(hudSetHidden.map(call => call[2]), [true, false], "the HUD was hidden on open and given back");
  assert.equal(env.service.inspect(env.key("11")).ok, false, "unloaded");
  assert.deepEqual(env.state.left.map(info => [info.playerId, info.reason]), [[1, "LEFT_GAME"]], "the seam the search of 04.09 plugs into");
  assert.equal(env.lifecycle.stats().holders, 0);
});

test("session end and disconnect take the same path", async () => {
  const env = makeEnv();
  const a = env.join(1, "11");
  const b = env.join(2, "12");
  await env.lifecycle.activate(a);
  await env.lifecycle.activate(b);
  assert.equal(env.lifecycle.sessionEnded(a.sessionId), true);
  assert.equal(env.lifecycle.disconnected(2), true);
  assert.equal(env.lifecycle.disconnected(2), false, "idempotent");
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.equal(env.service.inspect(env.key("12")).ok, false);
  assert.deepEqual(env.state.left.map(info => info.reason).sort(), ["DISCONNECT", "SESSION_END"]);
});

test("the database is down on leave: the dirty inventory stays in memory, nobody is kicked, and it is unloaded once a flush succeeds", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  await env.service.add(env.key("11"), "potion", 4);
  env.state.writeError = Object.assign(new Error("down"), { kind: "CONNECTION" });
  env.lifecycle.left({ playerId: 1, sessionId: p.sessionId });
  await settle(30);
  const info = env.service.inspect(env.key("11"));
  assert.equal(info.ok, true);
  assert.equal(info.dirty, true);
  assert.equal(env.lifecycle.stats().sleepers, 1, "one retry timer");
  await env.advance(3000);
  assert.equal(env.service.inspect(env.key("11")).ok, true, "still down: still in memory");
  env.state.writeError = null;
  await env.advance(40000);
  assert.equal(env.service.inspect(env.key("11")).ok, false);
  assert.equal(env.state.rows.get(env.key("11")).items[0].count, 4);
  assert.equal(env.lifecycle.stats().sleepers, 0);
});

test("a version conflict is read-only and never auto-reloaded: the memory is kept, the player is told once, a leave keeps the inventory loaded", async () => {
  const env = makeEnv({ kit: [{ name: "potion", count: 1 }] });
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  await env.flush.flushNow();
  env.state.rows.get(env.key("11")).version += 5; // an outside writer changed the row
  await env.service.add(env.key("11"), "potion", 2);
  await env.flush.flushNow();
  assert.deepEqual(env.state.notices, [[1, p.sessionId, "DATABASE_UNAVAILABLE"]], "the read-only text, once");
  const refused = await env.service.add(env.key("11"), "potion", 1);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "REVISION_CONFLICT");
  assert.equal(env.service.count(env.key("11"), "potion").count, 3, "nothing was reloaded: the unsaved memory is intact");
  await env.flush.flushNow();
  assert.equal(env.state.notices.length, 1);
  env.lifecycle.left({ playerId: 1, sessionId: p.sessionId });
  await settle(30);
  assert.equal(env.service.inspect(env.key("11")).ok, true, "kept in memory, not unloaded, not overwritten");
  assert.equal(env.state.rows.get(env.key("11")).items[0].count, 1, "the database row of the outside writer was not overwritten");
  assert.ok(env.state.logs.some(line => line.includes("unsaved changes")));
  assert.equal(env.lifecycle.stats().sleepers, 0, "no retry loop for a conflict");
});

test("shutdown stops the retry timers and every later call is refused", async () => {
  const env = makeEnv();
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  await env.service.add(env.key("11"), "potion", 1);
  env.state.writeError = Object.assign(new Error("down"), { kind: "CONNECTION" });
  env.lifecycle.left({ playerId: 1, sessionId: p.sessionId });
  await settle(30);
  assert.equal(env.lifecycle.stats().sleepers, 1);
  env.lifecycle.shutdown();
  assert.equal(env.lifecycle.stats().sleepers, 0);
  assert.equal((await env.lifecycle.activate(env.join(2, "12"))).code, "NOT_READY");
  assert.equal(env.service.inspect(env.key("11")).ok, true, "the registry is left for the final flush of the resource stop");
});

test("the constructor and every method are defensive: bad dependencies throw at build time, bad input never throws", async () => {
  const env = makeEnv();
  assert.throws(() => createLifecycle({}), /must provide|must be/);
  assert.equal(env.lifecycle.left(null), false);
  assert.equal(env.lifecycle.left({ playerId: "x" }), false);
  assert.equal(env.lifecycle.sessionEnded("nobody"), false);
  assert.equal(env.lifecycle.disconnected("x"), false);
  assert.equal(env.lifecycle.hudReady(null), false);
  assert.doesNotThrow(() => env.lifecycle.inventoryChanged(null));
  assert.doesNotThrow(() => env.lifecycle.inventoryChanged([null, { kind: "player", key: "char:99" }]));
  assert.doesNotThrow(() => env.lifecycle.blocked(null));
  assert.equal(Object.isFrozen(env.lifecycle), true);
});

test("nothing logged or sent by the lifecycle carries an item, metadata or a player identity", async () => {
  const env = makeEnv({ kit: [{ name: "galleon", count: 50 }] });
  const p = env.join(1, "11");
  await env.lifecycle.activate(p);
  env.state.writeError = Object.assign(new Error("secret-detail"), { kind: "CONNECTION" });
  env.lifecycle.left({ playerId: 1, sessionId: p.sessionId });
  await settle(30);
  for (const line of env.state.logs) assert.ok(!/secret-detail|Nome11|Teste/.test(line), line);
  for (const [, name, body] of env.state.sent) if (name === "ms-inventory:catalog") assert.ok(!/Nome11|Teste|"characterId"|"userId"|"sessionId"/.test(JSON.stringify(body)));
});
