"use strict";

// Loads server/main.js in a vm sandbox with fake ArcaneMP server globals. main.js requires its sibling modules through a custom
// require, so the real controller, codes, bucket and messages code runs. ./config (STORY-02.02) is served as a fake or a throwing one
// by default; harness({ realConfig: true }) loads the real server/config.js with an empty environment and no .env file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server");
const SOURCE = fs.readFileSync(path.join(SERVER, "main.js"), "utf8");
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const { CLIENT_EVENTS } = require("../server/controller");

// What the start of STORY-04.05 needs besides the limits: the capacity, the starter kit, the open key and the distance a lifecycle is built from.
const BASE_CONFIG = Object.freeze({ playerSlots: 50, playerWeight: 30000, starterKit: Object.freeze([]), openKey: "i", interactDistance: 300, dropTtlMinutes: 60, dropMax: 300, dropModel: null, deathMode: "none", logRetentionDays: 90 });
// The game's InventoryCatalog for the ids data/items.js uses (the real data files are validated by the start), canonical casing, like the real one.
const NATIVE = { Back_002_Rare: "gear", Back_014_Basic: "gear", Outfit_002_Basic: "gear", BroomHouse: "mount" };
const fakeNativeCatalog = () => ({
  get: id => { const found = Object.keys(NATIVE).find(key => key.toLowerCase() === String(id).toLowerCase()); return found ? { itemId: found, kind: NATIVE[found] } : null; },
  has: id => Object.keys(NATIVE).some(key => key.toLowerCase() === String(id).toLowerCase()),
});
// A fake ms-sql export that is ready and lets createTables run (the dependency check and the DDL are no-ops).
const fakeSql = (ready = true) => ({
  isReady: () => ready, dialect: "postgres", awaitConnection: async () => true, query: async () => [], // no stored drops
  withLock: async (name, fn) => fn({ single: async () => ({ present: 1 }), query: async () => [] }),
});

// ms-core's Commands export, only what ms-inventory uses (STORY-04.13): add -> remover. `table` is the registry a restarted ms-core empties.
const fakeCommands = () => {
  const table = new Map();
  return { table, add: (name, options, handler) => { if (table.has(name)) throw Object.assign(new Error("ALREADY_REGISTERED"), { code: "ALREADY_REGISTERED" }); const entry = { options, handler }; table.set(name, entry); return () => { if (table.get(name) === entry) table.delete(name); }; } };
};

function harness({ config = () => ({ limits: { burst: 3, refillMs: 100000 } }), register = true, sql = true, core = true, characters = true, hud = false, commands = true, realConfig = false, inventory = null, nativeCatalog = fakeNativeCatalog() } = {}) {
  const handlers = {}, clientHandlers = {}, registered = {}, order = [], logs = [], errors = [], players = new Map(), chat = [], toasts = [], events = [];
  const state = { sql: sql ? fakeSql() : null, core: null, characters: null, hud: null, commands: commands ? fakeCommands() : null, getCalls: [], configCalls: 0, toastResult: { ok: true } };
  const sessions = new Map(), playing = new Set();
  const makeCore = () => ({ Users: { get: id => sessions.get(id) ?? null, isReady: id => sessions.has(id) } });
  const makeCharacters = () => ({ isPlaying: id => playing.has(id) });
  if (core) state.core = makeCore();
  if (characters) state.characters = makeCharacters();
  if (hud) state.hud = { notify: (playerId, input, options) => { toasts.push([playerId, input, options]); return state.toastResult; } };
  const makePlayer = id => {
    const emitted = [];
    const p = { id, connected: true, emitted, kicked: false, emit: (name, payload) => emitted.push([name, JSON.parse(payload), payload]), kick() { p.kicked = true; } };
    players.set(id, p); return p;
  };
  const sandbox = {
    console: { log: (...a) => logs.push(a.join(" ")), error: (...a) => errors.push(a.join(" ")), warn() {} },
    Events: { on: (name, fn) => { handlers[name] = fn; }, onClient: (name, fn) => { clientHandlers[name] = fn; }, emit: (name, payload) => events.push([name, payload]) },
    Exports: {
      get: (resource, name) => {
        state.getCalls.push(resource + ":" + name);
        if (resource === "ms-sql" && name === "Sql") return state.sql;
        if (resource === "ms-core" && name === "Core") return state.core;
        if (resource === "ms-character" && name === "Characters") return state.characters;
        if (resource === "ms-hud" && name === "Hud") return state.hud;
        if (resource === "ms-core" && name === "Utils") return state.utils ?? null;
        if (resource === "ms-core" && name === "Commands") return state.commands;
        return null;
      },
      register: (name, value) => { order.push("register"); if (!register) return false; registered[name] = value; return true; },
    },
    Chat: { sendToPlayer: (player, text) => chat.push([player.id, text]) },
    setTimeout, clearTimeout,
    PlayerManager: { getById: id => players.get(id) || null },
    require: request => {
      if (request === "./inventory" && inventory) return { createInventoryService: inventory };
      if (request === "./config") {
        order.push("config"); state.configCalls++;
        if (realConfig) return { loadConfig: () => require(path.join(SERVER, "config")).loadConfig(realConfig === true ? {} : realConfig, { envFile: null }) };
        return { loadConfig: () => { const value = config(); return { ...BASE_CONFIG, ...value }; } };
      }
      return request.startsWith(".") ? require(path.join(SERVER, request)) : require(request);
    },
  };
  if (nativeCatalog !== null) sandbox.InventoryCatalog = nativeCatalog;
  vm.runInNewContext(SOURCE, sandbox, { filename: "server/main.js" });
  const join = id => { sessions.set(id, { sessionId: "800" + id }); playing.add(id); return players.get(id) || makePlayer(id); };
  const results = player => player.emitted.filter(([name]) => name === "ms-inventory:result").map(([, body]) => body);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { handlers, clientHandlers, registered, order, logs, errors, chat, toasts, events, state, sessions, playing, makePlayer, join, results, tick,
    start: () => handlers.resourceStart("ms-inventory"), stop: () => handlers.resourceStop("ms-inventory"), api: () => registered.Inventory };
}

test("manifest: version, dependency order, no ms-hud dependency, exports, scripts and engine", () => {
  assert.equal(PACKAGE.name, "ms-inventory");
  assert.equal(PACKAGE.version, "0.1.0");
  assert.deepEqual(PACKAGE.mafiahub.resourceDependencies, ["ms-sql", "ms-core", "ms-character"]);
  assert.equal(PACKAGE.mafiahub.resourceDependencies.includes("ms-hud"), false);
  assert.deepEqual(PACKAGE.mafiahub.exports, ["Inventory"]);
  assert.deepEqual(PACKAGE.mafiahub.serverScripts, ["server/main.js"]);
  assert.deepEqual(PACKAGE.mafiahub.clientScripts, ["client/main.js"]);
  assert.deepEqual(PACKAGE.mafiahub.files, ["client/ui/**"]);
  assert.equal(PACKAGE.engines.node, ">=22.13.0");
  assert.ok(PACKAGE.scripts.test && PACKAGE.scripts["build:ui"]);
  assert.deepEqual(Object.keys(PACKAGE.devDependencies).sort(), ["@electric-sql/pglite", "@electric-sql/pglite-socket"]);
  for (const file of [...PACKAGE.mafiahub.serverScripts, ...PACKAGE.mafiahub.clientScripts]) assert.ok(fs.existsSync(path.join(ROOT, file)), file + " must exist");
});

test("no database library and no database variable anywhere in the resource sources (PR-1, PR-8)", () => {
  const files = [];
  const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full); else if (/\.(js|json)$/.test(entry.name) && full !== __filename) files.push(full);
  } };
  walk(ROOT);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (path.basename(file) === "package-lock.json") continue;
    assert.ok(!/require\(["'](pg|mysql2|mariadb)["']\)/.test(text), file + " imports a database driver");
    // MS_SQL_TEST_* only gates the engine matrix of the tests (same as ms-core and ms-character); product code never reads MS_SQL_*.
    // The database test helper feeds ms-sql's own loadConfig (as ms-character's helper does); nothing else may mention these.
    if (file.split(path.sep).slice(-3, -1).join("/") === "test/helpers") continue;
    assert.ok(!/MS_SQL_(?!TEST_)|MS_DATABASE_/.test(text), file + " mentions a database variable");
  }
});

test("the export is registered before the config is read, and isReady() is false when config loading throws", async () => {
  const h = harness({ config: () => { throw Object.assign(new Error("bad"), { code: "SLOTS_INVALID" }); }, sql: false });
  await assert.rejects(h.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.deepEqual(h.order, ["register", "config"]);
  const api = h.api();
  assert.ok(api, "Inventory must stay registered so ms-character sees it as present");
  assert.equal(api.isReady(), false);
  assert.equal(Object.isFrozen(api), true);
  assert.equal(api.version, "0.1.0");
  assert.ok(h.errors.some(line => line.includes("invalid configuration") && line.includes("SLOTS_INVALID")));
});

test("a missing ./config module fails closed the same way", async () => {
  const broken = harness({ config: () => { const e = new Error("Cannot find module './config'"); e.code = "MODULE_NOT_FOUND"; throw e; } });
  await assert.rejects(broken.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.equal(broken.api().isReady(), false);
  assert.ok(broken.errors.some(line => line.includes("MODULE_NOT_FOUND")));
});

test("an invalid config.limits stops the resource and installs no controller", async () => {
  for (const limits of [undefined, {}, { burst: 0, refillMs: 100 }, { burst: 5, refillMs: -1 }]) {
    const h = harness({ config: () => ({ limits }) });
    await assert.rejects(h.start(), /MS_INVENTORY_STARTUP_FAILED/);
    assert.equal(h.api().isReady(), false);
    const p = h.join(1);
    h.clientHandlers["ms-inventory:open"](p, { reqId: "a" });
    await h.tick();
    assert.deepEqual(p.emitted, []); // no controller: nothing is answered
  }
});

test("the real server/config.js: a valid or absent .env starts the resource (ready: the flush is its persistence), an invalid one stops it with the code", async () => {
  assert.ok(fs.existsSync(path.join(SERVER, "config.js")), "server/config.js must exist");
  const ok = harness({ realConfig: true });
  await ok.start();
  assert.equal(ok.api().isReady(), true); // STORY-04.04: the service has its persistence; 04.05 adds the lifecycle gates
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.logs.filter(line => !line.includes("audit log purge")), ["[ms-inventory] started"]); // STORY-04.19: the first purge logs its count
  assert.equal(ok.logs.filter(line => line === "[ms-inventory] audit log purge removed 0 row(s) older than 90 days").length, 1);
  const p = ok.join(1);
  ok.clientHandlers["ms-inventory:move"](p, { reqId: "a" });
  await ok.tick();
  assert.deepEqual(ok.results(p), [{ reqId: "a", ok: false, code: "INVALID_INPUT" }]); // the real limits (burst 10) drive the real controller; the payload has no move shape
  const bad = harness({ realConfig: { MS_INVENTORY_DEATH_MODE: "everything" } });
  await assert.rejects(bad.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.equal(bad.api().isReady(), false);
  assert.deepEqual(bad.errors, ["[ms-inventory] invalid configuration, inventory disabled: DEATH_MODE_INVALID"]);
});

// STORY-04.19: the audit-log purge is wired like this: once when the tables are ready, never while the database is down, never after a stop.
test("the audit-log purge runs once when the tables are ready, waits for a database that is down, and stops with the resource", async () => {
  const purges = [];
  let up = false;
  const sql = { ...fakeSql(), isReady: () => up, query: async text => { if (String(text).includes("ms_inventory_log")) purges.push(text); return []; } };
  const h = harness({ realConfig: true });
  h.state.sql = sql;
  await h.start();
  assert.equal(h.api().isReady(), false);
  assert.deepEqual(purges, [], "no purge while the database is down");
  up = true;
  h.handlers["ms-sql:ready"]();
  await h.tick(); await h.tick(); await h.tick();
  assert.equal(purges.length, 1);
  h.handlers["ms-sql:ready"](); // a later ready signal does not purge again
  await h.tick(); await h.tick();
  assert.equal(purges.length, 1);
  assert.equal(h.logs.filter(line => line.includes("audit log purge removed 0 row(s) older than 90 days")).length, 1);
  await h.stop();
  assert.deepEqual(h.errors, []);
});

test("a failing audit-log purge is logged by code, never throws and does not stop the resource", async () => {
  const sql = { ...fakeSql(), query: async text => { if (String(text).includes("ms_inventory_log")) throw Object.assign(new Error("secret detail"), { code: "TIMEOUT" }); return []; } };
  const h = harness({ realConfig: true });
  h.state.sql = sql;
  await h.start();
  await h.tick(); await h.tick();
  assert.equal(h.api().isReady(), true);
  assert.deepEqual(h.errors, ["[ms-inventory] purging the audit log failed (TIMEOUT); it is retried at the next tick"]);
  await h.stop();
});

test("a failed export registration stops before the config is read", async () => {
  const h = harness({ register: false });
  await assert.rejects(h.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.deepEqual(h.order, ["register"]);
  assert.equal(h.state.configCalls, 0);
});

test("another resource starting or stopping is ignored", async () => {
  const h = harness();
  await h.handlers.resourceStart("ms-hud");
  h.handlers.resourceStop("ms-hud");
  assert.deepEqual(h.order, []);
});

test("a valid start registers the frozen export, is ready once the flush is injected and logs it", async () => {
  const h = harness();
  await h.start();
  assert.deepEqual(h.order, ["register", "config"]);
  assert.equal(h.api().isReady(), true);
  assert.equal(Object.isFrozen(h.api()), true);
  assert.deepEqual(Object.keys(h.api()).sort(), ["addItem", "canCarry", "count", "getGalleons", "getItem", "getSlot", "isReady", "items", "openInventory", "prepare", "registerAction", "registerHook", "registerItems", "registerStash", "registerUse", "removeItem", "search", "setDurability", "setMetadata", "version"]); // 04.03; the full contract is in api-main.test.js
  assert.ok(h.logs.includes("[ms-inventory] started"));
  assert.deepEqual(h.errors, []);
});

test("a missing ms-sql export is logged but does not stop the skeleton", async () => {
  const h = harness({ sql: false });
  await h.start();
  assert.ok(h.errors.some(line => line.includes("ms-sql export is unavailable")));
});

test("every client event of plan 4.3 is registered through the guard", async () => {
  const h = harness();
  assert.deepEqual(Object.keys(h.clientHandlers).sort(), [...CLIENT_EVENTS].sort());
});

test("exports are resolved lazily: a reloaded ms-core is picked up on the next event", async () => {
  const h = harness({ config: () => ({ limits: { burst: 50, refillMs: 1000 } }), inventory: () => fakeService({ operational: false }) }); // a service that is not operational: every guarded event answers OFFLINE
  await h.start();
  const p = h.join(1);
  h.clientHandlers["ms-inventory:move"](p, { reqId: "a" });
  await h.tick();
  assert.deepEqual(h.results(p), [{ reqId: "a", ok: false, code: "OFFLINE" }]); // session ok, resource not ready
  const before = h.state.getCalls.filter(call => call === "ms-core:Core").length;
  // "ensure ms-core": a brand new export object that knows nobody
  h.state.core = { Users: { get: () => null, isReady: () => false } };
  h.clientHandlers["ms-inventory:move"](p, { reqId: "b" });
  await h.tick();
  assert.deepEqual(h.results(p).at(-1), { reqId: "b", ok: false, code: "SESSION_MISMATCH" });
  assert.ok(h.state.getCalls.filter(call => call === "ms-core:Core").length > before, "Exports.get('ms-core', 'Core') is called again");
  // ms-core absent altogether
  h.state.core = null;
  h.clientHandlers["ms-inventory:move"](p, { reqId: "c" });
  await h.tick();
  assert.deepEqual(h.results(p).at(-1), { reqId: "c", ok: false, code: "SESSION_MISMATCH" });
  // ms-character reloaded the same way
  h.state.core = { Users: { get: () => ({ sessionId: "1" }), isReady: () => true } };
  h.state.characters = { isPlaying: () => false };
  h.clientHandlers["ms-inventory:move"](p, { reqId: "d" });
  await h.tick();
  assert.deepEqual(h.results(p).at(-1), { reqId: "d", ok: false, code: "SESSION_MISMATCH" });
  h.state.characters = { isPlaying: () => true };
  h.clientHandlers["ms-inventory:move"](p, { reqId: "e" });
  await h.tick();
  assert.deepEqual(h.results(p).at(-1), { reqId: "e", ok: false, code: "OFFLINE" });
});

test("rate limit per player on every client event: the excess is answered RATE_LIMITED", async () => {
  const h = harness({ inventory: () => fakeService({ operational: false }) }); // burst 3, practically no refill; not operational, so every accepted event answers OFFLINE
  await h.start();
  const a = h.join(1), b = h.join(2);
  for (const name of CLIENT_EVENTS) h.clientHandlers[name](a, { reqId: "q" });
  await h.tick();
  const codes = h.results(a).map(body => body.code);
  // STORY-04.18: `close` is outside the limit and never gets a result.
  assert.deepEqual(codes, [...CLIENT_EVENTS.filter(name => name !== "ms-inventory:close").map((_, i) => (i < 3 ? "OFFLINE" : "RATE_LIMITED"))]);
  // the other player is not affected, and a disconnect resets the bucket
  h.clientHandlers["ms-inventory:move"](b, { reqId: "z" });
  await h.tick();
  assert.deepEqual(h.results(b), [{ reqId: "z", ok: false, code: "OFFLINE" }]);
  h.handlers.playerDisconnect(a);
  h.clientHandlers["ms-inventory:move"](a, { reqId: "again" });
  await h.tick();
  assert.deepEqual(h.results(a).at(-1), { reqId: "again", ok: false, code: "OFFLINE" });
});

test("server answers are JSON strings sent as ms-inventory:result", async () => {
  const h = harness();
  await h.start();
  const p = h.join(1);
  h.clientHandlers["ms-inventory:move"](p, { reqId: "a" });
  await h.tick();
  assert.equal(p.emitted[0][0], "ms-inventory:result");
  assert.equal(typeof p.emitted[0][2], "string");
});

test("the resource stop clears the controller: no event is answered afterwards, and a restart works", async () => {
  const h = harness({ inventory: () => fakeService({ operational: false }) });
  await h.start();
  const p = h.join(1);
  h.stop();
  assert.equal(h.api().isReady(), false);
  h.clientHandlers["ms-inventory:move"](p, { reqId: "a" });
  await h.tick();
  assert.deepEqual(p.emitted, []);
  await h.start();
  h.clientHandlers["ms-inventory:move"](p, { reqId: "b" });
  await h.tick();
  assert.deepEqual(h.results(p), [{ reqId: "b", ok: false, code: "OFFLINE" }]);
});

test("the main.js glue holds no rules: it only forwards globals (no SQL, no item logic)", () => {
  assert.ok(!/SELECT |INSERT |UPDATE |DELETE FROM/i.test(SOURCE));
  assert.ok(!/\.kick\(/.test(SOURCE), "unexpected errors never kick (PR-7)");
});

// ---- STORY-04.02: the wiring of open, close, move and secondary:close to the service ----

// A recording stand-in for the service (the real one has its own suite): operational, so the controller lets events through to the routes.
function fakeService(options = {}) {
  const calls = [];
  const record = name => (...args) => { calls.push([name, ...args]); return options[name] ? options[name](...args) : { ok: true }; };
  const service = { calls, isOperational: () => options.operational !== false };
  for (const name of ["open", "close", "closeSecondary", "moveFromClient", "detachPlayer", "sessionEnded", "shutdown"]) service[name] = record(name);
  // What the flush needs from the service it is bound to (STORY-04.04); a test can make the service look dirty with options.dirty.
  // What the lifecycle of STORY-04.05 needs from the service it is built over (it only runs when ms:characterReady arrives, tested in lifecycle.test.js).
  service.loadInventory = async (key, spec) => { calls.push(["loadInventory", key, spec]); return options.loadable ? { ok: true, key, token: 1, created: false } : { ok: false, code: "NOT_READY" }; };
  service.isLoaded = () => Boolean(options.loadable);
  service.unloadInventory = key => { calls.push(["unloadInventory", key]); return { ok: true, unloaded: true }; };
  service.attachPlayer = () => (options.loadable ? { ok: true } : { ok: false, code: "UNKNOWN_INVENTORY" });
  service.count = () => ({ ok: true, count: 0 });
  service.snapshotDirty = () => { calls.push(["snapshotDirty"]); return options.dirty ? options.dirty() : []; };
  service.markFlushed = () => true;
  service.inspect = () => ({ ok: false });
  // What the give of STORY-04.08 is built over (its rules are tested in give.test.js).
  service.viewOf = (playerId, sessionId) => (options.viewOf ? options.viewOf(playerId, sessionId) : null);
  service.move = record("move");
  // What the ground drops of STORY-04.11 are built over (their rules are tested in drops.test.js).
  service.getSlot = () => ({ ok: true, item: null });
  for (const name of ["transaction", "discard", "setDropPosition", "log"]) service[name] = record(name);
  // What the native loot of STORY-04.14 is built over (its rules are tested in loot.test.js).
  service.canCarry = () => ({ ok: true, canCarry: true });
  service.add = record("add");
  // What the stashes of STORY-04.12 are built over (their rules are tested in stashes.test.js).
  service.search = () => ({ ok: true, slots: [] });
  for (const name of ["setMetadata", "sweep"]) service[name] = record(name);
  service.isSlotLocked = () => false;
  service.secondaryOf = () => null;
  return service;
}
const wired = async (options = {}, harnessOptions = {}) => {
  const service = fakeService(options);
  const captured = {};
  const h = harness({ config: () => ({ limits: { burst: 50, refillMs: 100000 } }), inventory: deps => { captured.deps = deps; return service; }, ...harnessOptions });
  await h.start();
  return { h, service, captured };
};
const MOVE = { reqId: "m1", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: 3 };

test("04.02 wiring: the service is built with the injected collaborators and ready follows isOperational()", async () => {
  const { h, captured } = await wired();
  assert.equal(h.api().isReady(), true);
  assert.deepEqual(Object.keys(captured.deps).sort(), ["characters", "clock", "core", "emit", "getDefinition", "ground", "hooks", "hud", "logger", "onChange", "persistence", "repository", "selectSecondary", "send"]); // selectSecondary: the search of 04.09; ground: the drops of 04.11
  assert.equal(await captured.deps.selectSecondary({ playerId: 1, sessionId: "8001", characterId: "1" }), null); // nobody is searched and no stash is near (STORY-04.12)
  assert.equal(captured.deps.getDefinition("anything"), undefined); // an unknown name is an orphan
  assert.equal(captured.deps.getDefinition("galleon").kind, "currency"); // STORY-04.05: the base definitions of data/items.js are loaded at the start
  const idle = await wired({ operational: false });
  assert.equal(idle.h.api().isReady(), false);
});

test("04.02 wiring: open, close, move and secondary:close reach the service through the guard and the shape check", async () => {
  const { h, service } = await wired();
  const p = h.join(1);
  h.clientHandlers["ms-inventory:open"](p, {});
  h.clientHandlers["ms-inventory:close"](p, {});
  h.clientHandlers["ms-inventory:secondary:close"](p, {});
  h.clientHandlers["ms-inventory:move"](p, MOVE);
  await h.tick();
  assert.deepEqual(service.calls, [
    ["open", 1, "8001"], ["close", 1, "8001", "CLIENT"], ["closeSecondary", 1, "8001"],
    ["moveFromClient", 1, "8001", { reqId: "m1", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: 3 }],
  ]);
  assert.deepEqual(h.results(p), [{ reqId: "m1", ok: true }]); // only a move has a reqId, so only it gets a result
  assert.equal(p.emitted.filter(([name]) => name === "ms-inventory:result").length, 1);
});

test("04.02 wiring: a malformed payload is answered INVALID_INPUT and the service is never called", async () => {
  const { h, service } = await wired();
  const p = h.join(1);
  const bad = [
    { ...MOVE, extra: 1 }, { ...MOVE, count: 1.5 }, { ...MOVE, count: 0 }, { ...MOVE, rev: -1 }, { ...MOVE, from: { inv: "player", slot: 0 } },
    { ...MOVE, from: { inv: "player", slot: 1001 } }, { ...MOVE, to: { inv: "equipment", slot: "Extra1" } }, { ...MOVE, to: { inv: "equipment", slot: "head" } },
    { ...MOVE, to: { inv: "nowhere", slot: 1 } }, { ...MOVE, from: { inv: "player", slot: "1" } }, { reqId: "m1" },
  ];
  for (const payload of bad) h.clientHandlers["ms-inventory:move"](p, payload);
  h.clientHandlers["ms-inventory:open"](p, { extra: true });
  h.clientHandlers["ms-inventory:close"](p, { x: 1 });
  h.clientHandlers["ms-inventory:secondary:close"](p, { x: 1 });
  await h.tick();
  assert.deepEqual(service.calls, []);
  assert.deepEqual(h.results(p).map(body => body.code), bad.map(() => "INVALID_INPUT")); // every one carries a reqId, so each is answered
});

test("04.02 wiring: service refusals are answered through the wire-code table, and a refused open tells the player in pt-PT", async () => {
  const { h } = await wired({
    moveFromClient: () => ({ ok: false, code: "REVISION_CONFLICT", reason: "REV", secret: "never sent" }),
    open: () => ({ ok: false, code: "DATABASE_UNAVAILABLE", reason: "LOAD" }),
  }, { hud: true });
  const p = h.join(1);
  h.clientHandlers["ms-inventory:move"](p, MOVE);
  h.clientHandlers["ms-inventory:open"](p, {});
  await h.tick();
  assert.deepEqual(h.results(p), [{ reqId: "m1", ok: false, code: "STALE" }]);
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0][1].type, "error");
  assert.equal(h.toasts[0][1].text, "Sem ligação ao servidor. O inventário está só de leitura.");
});

test("04.09 wiring: search answer / end are routed (a malformed payload is INVALID_INPUT, a stray one is refused) and touch nothing", async () => {
  const { h, service } = await wired();
  const p = h.join(1);
  for (const name of ["search:answer", "search:end"]) h.clientHandlers["ms-inventory:" + name](p, { reqId: "x" });
  await h.tick();
  assert.deepEqual(h.results(p).map(body => body.code), Array(2).fill("INVALID_INPUT"));
  // No reqId: the controller sends no result; nobody is searched, so both are refused without a service call.
  h.clientHandlers["ms-inventory:search:answer"](p, { requestId: "forged", accept: true });
  h.clientHandlers["ms-inventory:search:end"](p, {});
  await h.tick();
  assert.deepEqual(service.calls, []);
  assert.equal(h.results(p).length, 2);
  assert.equal(p.emitted.some(([name]) => name.startsWith("ms-inventory:search:")), false);
});

test("04.08 wiring: give:peek resolves the nearest player through ms-core Utils and the players' positions; a disconnect drops the token", async () => {
  const { h } = await wired({ viewOf: () => ({ key: "char:1", characterId: "1", open: true }) });
  const a = h.join(1), b = h.join(2);
  for (const [player, x] of [[a, 0], [b, 120]]) Object.assign(player, { virtualWorld: 0, position: { x, y: 0, z: 0 }, location: () => ({ areaId: "Overland" }) });
  h.state.core = { ...h.state.core, Users: { get: id => h.sessions.get(id) ?? null, isReady: id => h.sessions.has(id) } };
  h.state.characters = { isPlaying: id => h.playing.has(id), getSelected: id => ({ characterId: String(id) }) };
  h.state.utils = { getNearbyPlayers: (coords, range) => { assert.equal(range, 350); return [{ id: 1, distance: 0 }, { id: 2, distance: 120 }]; } };
  h.clientHandlers["ms-inventory:give:peek"](a, { reqId: "p1" });
  h.clientHandlers["ms-inventory:give"](a, { reqId: "g0" });
  await h.tick();
  const [peeked, malformed] = h.results(a);
  assert.deepEqual([peeked.ok, peeked.data.distanceM, typeof peeked.data.token], [true, 1, "string"]);
  assert.equal(malformed.code, "INVALID_INPUT");
  h.handlers.playerDisconnect(a);
  h.clientHandlers["ms-inventory:give"](a, { reqId: "g1", slot: 1, count: 1, token: peeked.data.token, rev: 1 });
  await h.tick();
  assert.equal(h.results(a).at(-1).ok, false);
});

// A giver (player 1) with 5 potions and one receiver (player 2) next to it, over the real give flow and resolver; `dead` is what ms-core reports.
const giveScene = async () => {
  const dead = new Set();
  const { h, service } = await wired({ viewOf: playerId => ({ key: "char:" + playerId, characterId: String(playerId), open: true }) });
  service.inspect = key => ({ ok: true, rev: 1, document: { slots: 10, items: key === "char:1" ? [{ slot: 1, name: "potion", count: 5, metadata: {} }] : [] } });
  service.isSlotLocked = () => false;
  const a = h.join(1), b = h.join(2);
  for (const [player, x] of [[a, 0], [b, 120]]) Object.assign(player, { virtualWorld: 0, position: { x, y: 0, z: 0 }, location: () => ({ areaId: "Overland" }) });
  h.state.core = { Users: { get: id => h.sessions.get(id) ?? null, isReady: id => h.sessions.has(id) }, Players: { isDead: id => dead.has(id) } };
  h.state.characters = { isPlaying: id => h.playing.has(id), getSelected: id => ({ characterId: String(id) }) };
  h.state.utils = { getNearbyPlayers: () => [{ id: 1, distance: 0 }, { id: 2, distance: 120 }] };
  const request = async (name, body) => { h.clientHandlers[name](a, body); await h.tick(); return h.results(a).at(-1); };
  const peek = reqId => request("ms-inventory:give:peek", { reqId });
  const give = (reqId, token) => request("ms-inventory:give", { reqId, slot: 1, count: 1, token, rev: 1 });
  const moves = () => service.calls.filter(([name]) => name === "move");
  return { dead, peek, give, moves };
};

test("04.08 wiring: a dead player is not a receiver at give:peek (NO_TARGET); a living one is given to", async () => {
  const w = await giveScene();
  w.dead.add(2);
  const refused = await w.peek("p1");
  assert.deepEqual([refused.ok, refused.code, refused.data], [false, "NO_TARGET", undefined]);
  w.dead.delete(2);
  const peeked = await w.peek("p2");
  assert.equal((await w.give("g1", peeked.data.token)).ok, true);
  assert.equal(w.moves().length, 1);
});

test("04.08 wiring: a receiver who dies between peek and confirm receives nothing", async () => {
  const w = await giveScene();
  const peeked = await w.peek("p1");
  assert.equal(peeked.ok, true);
  w.dead.add(2);
  const result = await w.give("g1", peeked.data.token);
  assert.deepEqual([result.ok, result.code], [false, "TARGET_GONE"]);
  assert.deepEqual(w.moves(), []);
});

test("04.18 wiring: a dead sender's give:peek and give answer DEAD through main.js; alive again they work", async () => {
  const w = await giveScene();
  const peeked = await w.peek("p1");
  assert.equal(peeked.ok, true);
  w.dead.add(1);
  assert.deepEqual(await w.peek("p2"), { reqId: "p2", ok: false, code: "DEAD" });
  assert.deepEqual(await w.give("g1", peeked.data.token), { reqId: "g1", ok: false, code: "DEAD" });
  assert.deepEqual(w.moves(), []);
  w.dead.delete(1);
  assert.equal((await w.give("g2", (await w.peek("p3")).data.token)).ok, true);
  assert.equal(w.moves().length, 1);
});

test("04.07 wiring: use and action are routed (a malformed payload is INVALID_INPUT) and use:cancel gets no result", async () => {
  const { h, service } = await wired();
  const p = h.join(1);
  for (const name of ["use", "use:cancel", "action"]) h.clientHandlers["ms-inventory:" + name](p, { reqId: "x" });
  await h.tick();
  assert.deepEqual(service.calls, []);
  assert.deepEqual(h.results(p).map(body => body.code), ["INVALID_INPUT", "INVALID_INPUT"]);
});

test("04.02 wiring: disconnect, ended session, death and resource stop reach the close paths of the service", async () => {
  const { h, service } = await wired();
  const p = h.join(4);
  h.handlers.playerDisconnect(p);
  h.handlers["ms:sessionEnded"]({ sessionId: "8004", userId: "1", reason: "x" });
  h.handlers["ms:playerDied"]({ playerId: 4, sessionId: "8004", userId: "1" });
  h.handlers["ms:sessionEnded"]({ sessionId: 5 });   // malformed: ignored
  h.handlers["ms:playerDied"]({ playerId: "4" });    // malformed: ignored
  h.handlers["ms:playerDied"](null);
  h.stop();
  assert.deepEqual(service.calls, [["detachPlayer", 4, "DISCONNECT"], ["sessionEnded", "8004"], ["close", 4, "8004", "DEAD"], ["shutdown", "STOPPED"], ["snapshotDirty"]]); // the last one is the final flush of 04.04
  assert.equal(h.api().isReady(), false);
});

test("04.02 wiring: the service sends to a player id through JSON strings, a gone player is skipped", async () => {
  const { h, captured } = await wired();
  const p = h.join(2);
  captured.deps.send(2, "ms-inventory:update", { inv: "player", rev: 2, slots: [] });
  assert.deepEqual(p.emitted.at(-1)[1], { inv: "player", rev: 2, slots: [] });
  assert.equal(typeof p.emitted.at(-1)[2], "string");
  assert.doesNotThrow(() => captured.deps.send(99, "ms-inventory:update", {}));
  captured.deps.emit("ms:inventoryOpened", { playerId: 2 });
  assert.deepEqual(h.events, [["ms:inventoryOpened", { playerId: 2 }]]);
});

test("04.02 wiring: a service that cannot be built stops the resource closed", async () => {
  const h = harness({ inventory: () => { throw new TypeError("clock must be a function"); } });
  await assert.rejects(h.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.equal(h.api().isReady(), false);
  assert.ok(h.errors.some(line => line.includes("invalid configuration") && line.includes("TypeError")));
});

// ---- STORY-04.04: the flush wiring (the behaviour of the flush itself is in flush.test.js) ----

test("04.04 wiring: the service gets the flush as persistence and the degraded-mode gate follows Sql.isReady() of this very moment", async () => {
  const { h, captured } = await wired();
  const { persistence } = captured.deps;
  assert.deepEqual(Object.keys(persistence).sort(), ["isDeleting", "link", "log", "markDeleted", "markDirty", "writable"]); // link: STORY-04.17
  assert.equal(persistence.writable(["char:1"]), null);
  h.state.sql = { isReady: () => false }; // "ensure ms-sql": a new export that is not ready, resolved on the next call
  assert.equal(persistence.writable(["char:1"]), "DATABASE_UNAVAILABLE");
  h.state.sql = null; // ms-sql stopped: the export is gone
  assert.equal(persistence.writable(["char:1"]), "DATABASE_UNAVAILABLE");
  h.state.sql = { isReady: () => true };
  assert.equal(persistence.writable(["char:1"]), null);
});

test("04.04 wiring: ms-sql:ready wakes the flush, ms-sql:down never throws, and neither does anything before the resource started", async () => {
  const idle = harness({ inventory: () => fakeService() });
  assert.doesNotThrow(() => { idle.handlers["ms-sql:ready"](); idle.handlers["ms-sql:down"](); });
  const { h, service } = await wired();
  service.calls.length = 0;
  h.handlers["ms-sql:ready"]();
  await h.tick();
  assert.deepEqual(service.calls, [["snapshotDirty"]]);
  assert.doesNotThrow(() => h.handlers["ms-sql:down"]());
  h.stop();
  assert.doesNotThrow(() => { h.handlers["ms-sql:ready"](); h.handlers["ms-sql:down"](); }); // after the stop there is no flush to wake
});

test("04.04 wiring: a stop writes nothing while ms-sql is not ready, and flushes the dirty inventories while it is", async () => {
  const dirty = () => [{ key: "char:1", kind: "player", rev: 2, isNew: false, id: "7", version: 1, characterId: "1", areaId: null, virtualWorld: null, position: null, expiresAt: null,
    document: { kind: "player", slots: 5, maxWeight: 100, items: [], equipment: {} } }];
  const calls = [];
  const sqlWith = isReady => ({
    isReady: () => isReady, dialect: "postgres",
    transaction: async fn => { calls.push("transaction"); return fn({ update: async () => { calls.push("update"); return 1; }, query: async () => [], insert: async () => "1" }); },
  });
  const down = await wired({ dirty }, { });
  down.h.state.sql = sqlWith(false);
  down.h.stop(); await down.h.tick();
  assert.deepEqual(calls, [], "no write attempt while ms-sql is not ready");
  assert.ok(down.h.errors.some(line => line.includes("final flush incomplete")));
  const up = await wired({ dirty }, { });
  up.h.state.sql = sqlWith(true);
  up.h.stop(); await up.h.tick(); await up.h.tick();
  assert.deepEqual(calls, ["transaction", "update"], "one transaction with the one update");
});

// ---- STORY-04.05: the startup gates and the lifecycle wiring ----

test("04.05 startup: a starter kit naming an unknown item fails closed with the named code and isReady() stays false", async () => {
  const h = harness({ realConfig: { MS_INVENTORY_STARTER_KIT: '[{"name":"ghost","count":1}]' } });
  await assert.rejects(h.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.equal(h.api().isReady(), false);
  assert.deepEqual(h.errors, ["[ms-inventory] invalid configuration, inventory disabled: STARTER_KIT_ITEM_UNKNOWN"]);
});

test("04.05 startup: a starter kit of existing items starts the resource, and the definitions are loaded (no orphan galleon)", async () => {
  const h = harness({ realConfig: { MS_INVENTORY_STARTER_KIT: '[{"name":"galleon","count":50},{"name":"starting_robes","count":1}]' } });
  await h.start();
  assert.equal(h.api().isReady(), true);
  assert.equal(h.api().getItem("galleon").ok, true);
  assert.equal(h.api().getItem("starting_uniform").item.native.itemId, "Outfit_002_Basic");
  assert.deepEqual(h.errors, []);
});

test("04.05 startup: definitions that do not validate against the game catalog fail closed (a missing InventoryCatalog is a named code, not a crash)", async () => {
  const h = harness({ nativeCatalog: null });
  await assert.rejects(h.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.equal(h.api().isReady(), false);
  assert.deepEqual(h.errors, ["[ms-inventory] invalid configuration, inventory disabled: CATALOG_UNAVAILABLE"]);
  const unknown = harness({ nativeCatalog: { get: () => null, has: () => false } });
  await assert.rejects(unknown.start(), /MS_INVENTORY_STARTUP_FAILED/);
  assert.ok(unknown.errors[0].endsWith("ITEM_NATIVE_UNKNOWN"));
});

test("04.05 startup: the tables are created before the resource is ready; while ms-sql is not ready it stays not ready and ms-sql:ready finishes it", async () => {
  const h = harness();
  let created = 0;
  const sql = fakeSql(false);
  const lock = sql.withLock;
  sql.withLock = async (name, fn) => { created += 1; return lock(name, fn); };
  h.state.sql = sql;
  await h.start();
  assert.equal(created, 0, "no createTables while ms-sql is not ready");
  assert.equal(h.api().isReady(), false);
  assert.deepEqual(h.logs, ["[ms-inventory] service wired, not ready"]);
  const p = h.join(1);
  h.clientHandlers["ms-inventory:move"](p, { reqId: "a" });
  await h.tick();
  assert.deepEqual(h.results(p), [{ reqId: "a", ok: false, code: "OFFLINE" }], "client events wait for the tables");
  sql.isReady = () => true;
  h.handlers["ms-sql:ready"]();
  await h.tick(); await h.tick();
  assert.equal(created, 1);
  assert.equal(h.api().isReady(), true);
  h.handlers["ms-sql:ready"]();
  await h.tick();
  assert.equal(created, 1, "the gate stays open: tables are created once");
});

test("04.05 startup: a createTables failure is logged by its code, keeps the resource not ready, and is retried on ms-sql:ready", async () => {
  const h = harness();
  const sql = fakeSql(true);
  let attempts = 0;
  sql.withLock = async () => { attempts += 1; if (attempts === 1) throw Object.assign(new Error("detail"), { code: "MS_CHARACTER_SCHEMA_MISSING" }); };
  h.state.sql = sql;
  await h.start();
  assert.equal(h.api().isReady(), false);
  assert.ok(h.errors.some(line => line.includes("MS_CHARACTER_SCHEMA_MISSING") && !line.includes("detail")));
  h.handlers["ms-sql:ready"]();
  await h.tick(); await h.tick();
  assert.equal(h.api().isReady(), true);
});

test("04.05 the exported isReady() also asks Sql.isReady() of this moment, while the resource itself keeps serving reads (degraded mode, not a kick)", async () => {
  const h = harness();
  await h.start();
  assert.equal(h.api().isReady(), true);
  h.state.sql = fakeSql(false);
  assert.equal(h.api().isReady(), false, "ms-character takes the not-ready path (D18) during an outage");
  const p = h.join(1);
  h.clientHandlers["ms-inventory:move"](p, { reqId: "a" });
  await h.tick();
  assert.deepEqual(h.results(p), [{ reqId: "a", ok: false, code: "INVALID_INPUT" }], "the client event still reaches its route: the controller is not closed by an outage");
  h.state.sql = fakeSql(true);
  assert.equal(h.api().isReady(), true);
});

test("04.05 wiring: ms:characterReady activates through the lifecycle with the re-verification, and the other lifecycle events reach it", async () => {
  const { h, service } = await wired({ loadable: true });
  h.state.characters.getSelected = id => (h.playing.has(id) ? { characterId: "11", firstName: "A", lastName: "B", house: "Ravenclaw" } : null);
  const p = h.join(1);
  const identity = { playerId: 1, sessionId: "8001", characterId: "11" };
  await h.handlers["ms:characterReady"]({ ...identity, userId: "5" });
  await h.tick();
  const load = service.calls.find(call => call[0] === "loadInventory");
  assert.equal(load[1], "char:11");
  assert.deepEqual([load[2].create, load[2].fit, load[2].slots, load[2].maxWeight, load[2].characterId], [true, true, 50, 30000, "11"]);
  assert.deepEqual(h.events.filter(([name]) => name === "ms:inventoryReady").map(([, payload]) => payload), [identity]);
  const catalog = p.emitted.find(([name]) => name === "ms-inventory:catalog");
  assert.ok(catalog, "the catalog went to the player as a JSON string");
  assert.equal(catalog[1].house, "Ravenclaw");
  assert.equal(catalog[1].openKey, "i");
  assert.equal("openKeyLabel" in catalog[1], false);
  assert.deepEqual(p.emitted.find(([name]) => name === "ms-inventory:points")[1], []);
  // a stale or malformed event is ignored without a throw
  await h.handlers["ms:characterReady"]({ ...identity, sessionId: "old" });
  await h.handlers["ms:characterReady"](null);
  assert.equal(h.events.filter(([name]) => name === "ms:inventoryReady").length, 1);
  // leaving: the UI closes (by session), then the final flush and the unload
  service.calls.length = 0;
  h.handlers["ms:playerLeftGame"]({ ...identity, userId: "5", reason: "disconnect" });
  await h.tick(); await h.tick(); await h.tick();
  assert.ok(service.calls.some(call => call[0] === "sessionEnded" && call[1] === "8001"));
  assert.ok(service.calls.some(call => call[0] === "snapshotDirty"), "the final flush ran");
});

test("05.01 wiring: the export's prepare reaches the lifecycle through the lazy Characters.confirmApplying (an older ms-character has none and is refused)", async () => {
  const { h, service } = await wired({ loadable: true });
  h.sessions.set(1, { sessionId: "8001" }); // joined, not playing yet: ms-character is applying
  const input = { playerId: 1, sessionId: "8001", characterId: "11" };
  assert.equal(h.state.characters.confirmApplying, undefined, "the 0.9.1 export of the harness has no confirmApplying");
  assert.deepEqual(await h.api().prepare(input), { ok: false, code: "SESSION_MISMATCH" });
  const asked = [];
  h.state.characters.confirmApplying = (...args) => { asked.push(args); return args[0] === 1 && args[1] === "8001" && args[2] === "11"; };
  assert.deepEqual(await h.api().prepare({ ...input, characterId: "12" }), { ok: false, code: "SESSION_MISMATCH" });
  assert.equal(service.calls.some(call => call[0] === "loadInventory"), false);
  const result = await h.api().prepare(input);
  assert.equal(result.ok, true);
  assert.deepEqual(asked.at(-1), [1, "8001", "11"]);
  assert.equal(service.calls.filter(call => call[0] === "loadInventory").length, 1);
});

test("04.05 wiring: a stopped resource ignores the lifecycle events, and a session end reaches the lifecycle too", async () => {
  const { h, service } = await wired({ loadable: true });
  h.state.characters.getSelected = id => (h.playing.has(id) ? { characterId: "11" } : null);
  h.join(1);
  h.handlers["ms:characterReady"]({ playerId: 1, sessionId: "8001", characterId: "11" });
  await h.tick(); await h.tick();
  service.calls.length = 0;
  h.handlers["ms:sessionEnded"]({ sessionId: "8001", userId: "5", reason: "x" });
  assert.equal(service.calls.filter(call => call[0] === "sessionEnded").length >= 1, true);
  h.join(2);
  await h.stop();
  service.calls.length = 0;
  await h.handlers["ms:characterReady"]({ playerId: 2, sessionId: "8002", characterId: "12" });
  h.handlers["ms:playerLeftGame"]({ playerId: 2, sessionId: "8002" });
  h.handlers["ms:hudReady"]({ playerId: 2, sessionId: "8002", characterId: "12" });
  assert.deepEqual(service.calls, []);
});

test("04.05 wiring: a catalog change of another resource reaches an active player, and its stop removes the items again", async () => {
  const { h } = await wired({ loadable: true });
  h.state.characters.getSelected = id => (h.playing.has(id) ? { characterId: "11" } : null);
  const p = h.join(1);
  h.handlers["ms:characterReady"]({ playerId: 1, sessionId: "8001", characterId: "11" });
  await h.tick(); await h.tick();
  const catalogs = () => p.emitted.filter(([name]) => name === "ms-inventory:catalog");
  assert.equal(catalogs().length, 1);
  assert.equal(h.api().registerItems("ms-shop", [{ name: "ms_shop_hat", label: "Chapeu", weight: 10 }]).ok, true);
  assert.equal(catalogs().length, 2);
  assert.ok(catalogs()[1][1].items.some(row => row.name === "ms_shop_hat"));
  h.handlers.resourceStop("ms-shop");
  assert.equal(catalogs().length, 3);
});

// ---- STORY-04.06: the native mirror wiring ----

test("04.06 wiring: the game's native inventory reports reach the mirror without error, before and after the start, and main.js leaves player.emit to game.js", async () => {
  const h = harness({ config: () => ({ limits: { burst: 50, refillMs: 1000 } }) });
  assert.equal(typeof h.handlers.playerInventoryUpdated, "function");
  assert.equal(typeof h.handlers.playerInventoryChanged, "function");
  h.handlers.playerInventoryUpdated(h.makePlayer(1), [], 1); // before the start: nothing to wake, nothing thrown
  await h.start();
  h.handlers.playerInventoryUpdated(h.join(1), [], 2);
  h.handlers.playerInventoryChanged(h.players?.get?.(1) ?? h.join(1), []);
  h.handlers.playerInventoryChanged(null, []);
  await h.stop();
  h.handlers.playerInventoryChanged(h.makePlayer(2), []); // after the stop
  assert.deepEqual(h.errors.filter(line => /mirror|crashed/.test(line)), []);
  assert.equal(/\bplayer\.emit\(/.test(SOURCE.replace(/\/\/.*$/gm, "")), false, "the server to client emit lives in game.js");
});

// ---- STORY-05.03: late activation triggers (resource start / "ensure ms-inventory", ms-sql:ready) ----

// ms-core and ms-character fakes that carry what the late activation reads: the list of players in game and each one's selected character.
function lateHarness({ sqlReady = true } = {}) {
  const service = fakeService({ loadable: true });
  const h = harness({ config: () => ({ limits: { burst: 50, refillMs: 100000 } }), inventory: () => service, hud: true });
  h.state.sql = fakeSql(sqlReady);
  h.state.core = { Users: { get: id => h.sessions.get(id) ?? null, isReady: id => h.sessions.has(id) }, Players: { getAll: () => [...h.sessions.keys()].map(playerId => ({ playerId })) } };
  h.state.characters = { isPlaying: id => h.playing.has(id), confirmApplying: () => false, getSelected: id => (h.playing.has(id) ? { characterId: "1" + id, house: "Slytherin" } : null) };
  const settle = async () => { for (let i = 0; i < 15; i++) await h.tick(); };
  const loads = () => service.calls.filter(([name]) => name === "loadInventory").map(([, key]) => key);
  const ready = () => h.events.filter(([name]) => name === "ms:inventoryReady").map(([, payload]) => payload.playerId);
  return { h, service, settle, loads, ready };
}

test("05.03 trigger: a resource start with players in game activates them (once) and tells them in pt-PT; ms-sql:ready again changes nothing", async () => {
  const { h, loads, ready, settle } = lateHarness();
  h.join(1);
  h.join(2);
  await h.start();
  await settle();
  assert.deepEqual(loads(), ["char:11", "char:12"]);
  assert.deepEqual(ready(), [1, 2]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.toasts)), [
    [1, { type: "success", text: "O teu inventário já está disponível." }, { sessionId: "8001" }],
    [2, { type: "success", text: "O teu inventário já está disponível." }, { sessionId: "8002" }],
  ]);
  h.handlers["ms-sql:ready"]();
  await settle();
  assert.deepEqual(loads(), ["char:11", "char:12"], "a second ready signal loads nothing twice");
  assert.deepEqual(ready(), [1, 2]);
  assert.equal(h.toasts.length, 2, "and sends no second notice");
});

test("05.03 trigger: players who entered while the database was away are activated when ms-sql:ready comes", async () => {
  const { h, loads, ready, settle } = lateHarness({ sqlReady: false });
  h.join(1);
  await h.start();
  await settle();
  assert.equal(h.api().isReady(), false);
  assert.deepEqual(loads(), [], "not ready: nothing is walked");
  h.state.sql = fakeSql(true);
  h.handlers["ms-sql:ready"]();
  await settle();
  assert.equal(h.api().isReady(), true);
  assert.deepEqual(loads(), ["char:11"]);
  assert.deepEqual(ready(), [1]);
  assert.equal(h.toasts.length, 1);
});

test("05.03 trigger: a stopped resource ignores ms-sql:ready, and a player without a HUD gets one chat line instead of a toast", async () => {
  const noHud = lateHarness();
  noHud.h.state.hud = null;
  noHud.h.join(3);
  await noHud.h.start();
  await noHud.settle();
  assert.deepEqual(noHud.h.chat, [[3, "O teu inventário já está disponível."]]);
  noHud.h.stop();
  await noHud.settle();
  assert.doesNotThrow(() => noHud.h.handlers["ms-sql:ready"]());
  await noHud.settle();
  assert.deepEqual(noHud.loads(), ["char:13"]);
});

// STORY-04.13: the chat commands are registered through ms-core's Commands export and follow the resource and a restarted ms-core.
test("04.13: a valid start registers the five commands (admin ones with inventory.admin, /revistar with none); a stop removes them", async () => {
  const h = harness();
  await h.start();
  const table = h.state.commands.table;
  assert.deepEqual([...table.keys()].sort(), ["clearinv", "giveitem", "removeitem", "revistar", "viewinv"]);
  for (const [name, { options }] of table) {
    assert.equal(options.resource, "ms-inventory");
    assert.equal(options.permission, name === "revistar" ? undefined : "inventory.admin");
  }
  assert.deepEqual(h.errors, []);
  await h.stop();
  assert.equal(table.size, 0);
  await h.start();
  assert.equal(table.size, 5, "a restart registers them again without ALREADY_REGISTERED");
  assert.deepEqual(h.errors, []);
});

test("04.13: a restarted ms-core (empty Commands registry) gets the commands again; one that never started this resource gets nothing", async () => {
  const h = harness();
  await h.handlers.resourceStart("ms-core");
  assert.equal(h.state.commands.table.size, 0, "ms-inventory is not started: nothing to register");
  await h.start();
  h.state.commands = fakeCommands(); // ms-core restarted: a new export with an empty registry
  await h.handlers.resourceStart("ms-core");
  assert.equal(h.state.commands.table.size, 5);
});

test("04.13: without ms-core's Commands export the inventory still starts; only the commands are missing, with one error line", async () => {
  const h = harness({ commands: false });
  await h.start();
  assert.equal(h.api().isReady(), true);
  assert.deepEqual(h.errors, ["[ms-inventory] the ms-core Commands export is unavailable: the inventory commands are disabled"]);
});

test("04.13: a command run while the resource is stopped or the player is not in game does nothing and says nothing", async () => {
  const h = harness();
  await h.start();
  const { table } = h.state.commands;
  const handlers = Object.fromEntries([...table].map(([name, entry]) => [name, entry.handler]));
  await handlers.giveitem(1, { playerId: 2, item: "potion", count: 1 });
  await handlers.revistar(1);
  assert.deepEqual(h.chat, []);
  assert.deepEqual(h.toasts, []);
  await h.stop();
  await handlers.revistar(1);
  assert.deepEqual(h.chat, []);
});
