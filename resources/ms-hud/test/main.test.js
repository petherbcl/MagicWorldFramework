"use strict";

// Loads server/main.js in a vm sandbox with fake ArcaneMP server globals. server/main.js requires its sibling modules through a
// custom require, so the real config, hud, game and bucket code runs; only the repository (database) is replaced by a fake.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SERVER = path.join(__dirname, "..", "server");
const SOURCE = fs.readFileSync(path.join(SERVER, "main.js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const DEFAULT_LAYOUT = () => plain(require("../server/layout").defaults());

function harness({ sql = true, core = true, characters = true, commands = true, config = {}, register = true } = {}) {
  const handlers = {}, clientHandlers = {}, registered = {}, serverEvents = [], logs = [], errors = [], warns = [], intervals = [];
  const state = { sql: null, core: null, characters: null, commands: null, chat: [], tablesCreated: 0, createTablesError: null, saveError: null, saved: [], repoSource: null, dbReady: true, awaitError: null, awaited: [] };
  const sessions = new Map(), characterRows = new Map(), players = new Map();
  const makeCore = () => ({
    Users: { get: id => sessions.get(id) || null, isReady: id => sessions.get(id)?.ready === true },
    Players: { get: id => (sessions.has(id) ? { playerId: id, characterId: "5", roles: ["player"] } : null) },
  });
  const makeCharacters = () => ({ isPlaying: id => characterRows.has(id), getSelected: id => characterRows.get(id) ?? null });
  if (sql) state.sql = { isReady: () => state.dbReady, awaitConnection: async ms => { state.awaited.push(ms); if (state.awaitError) throw state.awaitError; return true; } };
  if (core) state.core = makeCore();
  if (characters) state.characters = makeCharacters();
  // ms-core's Commands export: only what ms-hud uses (add -> remover). `run(name, playerId)` plays the role of chatCommand.
  const makeCommands = () => {
    const entries = new Map();
    return { entries,
      add: (names, options, handler) => {
        const name = String(names).toLowerCase();
        if (entries.has(name)) { const error = new Error("ALREADY_REGISTERED"); error.code = "ALREADY_REGISTERED"; throw error; }
        const entry = { options, handler }; entries.set(name, entry);
        return () => { if (entries.get(name) === entry) entries.delete(name); };
      },
      run: (name, playerId) => entries.get(name).handler(playerId, {}, "/" + name) };
  };
  if (commands) state.commands = makeCommands();

  class FakeRepository {
    constructor(source) { state.repoSource = source; }
    async createTables() { state.tablesCreated++; if (state.createTablesError) throw state.createTablesError; }
    async load() { return null; }
    async save(userId, layout) { state.saved.push([userId, layout]); if (state.saveError) throw state.saveError; return layout; }
  }
  const makePlayer = id => {
    const emitted = [], raw = [];
    const p = { id, connected: true, emitted, raw, emit: (name, payload) => { raw.push(payload); emitted.push([name, JSON.parse(payload)]); }, kick: () => { p.kicked = true; } };
    players.set(id, p); return p;
  };
  const sandbox = {
    console: { log: (...a) => logs.push(a.join(" ")), error: (...a) => errors.push(a.join(" ")), warn: (...a) => warns.push(a.join(" ")) },
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => { const rec = { fn, ms, unrefd: false, cleared: false }; intervals.push(rec); return { rec, unref() { rec.unrefd = true; } }; },
    clearInterval: handle => { if (handle?.rec) handle.rec.cleared = true; },
    Events: {
      on: (name, fn) => { handlers[name] = fn; },
      onClient: (name, fn) => { clientHandlers[name] = fn; },
      emit: (name, payload) => serverEvents.push({ name, payload }),
    },
    Exports: {
      get: (resource, name) => {
        if (resource === "ms-sql" && name === "Sql") return state.sql;
        if (resource === "ms-core" && name === "Core") return state.core;
        if (resource === "ms-character" && name === "Characters") return state.characters;
        if (resource === "ms-core" && name === "Commands") return state.commands;
        return registered[resource + ":" + name] || null;
      },
      register: (name, value) => { if (!register) return false; registered["ms-hud:" + name] = value; return true; },
    },
    Chat: { sendToPlayer: (player, text) => state.chat.push([player.id, text]) },
    PlayerManager: { getById: id => players.get(id) || null, getAll: () => [...players.values()] },
    World: { hour: 8, minute: 30, second: 15, timeScale: 1 },
    // Same loadConfig, but the real resources/ms-hud/.env is switched off so only process.env counts.
    require: request => {
      if (request === "./config") { const real = require("../server/config"); return { ...real, loadConfig: (env = process.env) => real.loadConfig(env, { envFile: null }) }; }
      if (request === "./database/repository") return { Repository: FakeRepository };
      return request.startsWith(".") ? require(path.join(SERVER, request)) : require(request);
    },
  };
  Object.assign(sandbox, config);
  vm.runInNewContext(SOURCE, sandbox, { filename: "server/main.js" });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };
  // A player that is in game: ms-core session ready, ms-character playing.
  const join = (id, { sessionId = "9100" + id, userId = "9200" + id } = {}) => {
    sessions.set(id, { sessionId, userId, ready: true });
    characterRows.set(id, { characterId: "5", firstName: "Harry", lastName: "Potter", house: "Gryffindor", state: { secret: true } });
    return players.get(id) || makePlayer(id);
  };
  const ready = id => ({ playerId: id, sessionId: sessions.get(id).sessionId, userId: sessions.get(id).userId, characterId: "5" });
  return { handlers, clientHandlers, registered, serverEvents, logs, errors, warns, intervals, state, sessions, characterRows, players, join, ready, flush, settle,
    makePlayer, sandbox, makeCommands,
    start: () => handlers.resourceStart("ms-hud"), stop: () => handlers.resourceStop("ms-hud"),
    api: () => registered["ms-hud:Hud"] };
}
const messages = (player, name) => player.emitted.filter(([n]) => n === name).map(([, payload]) => payload);
const names = player => player.emitted.map(([name]) => name);

async function started(options) { const h = harness(options); await h.start(); return h; }

test("resourceStart awaits ms-sql, creates tables, registers the frozen Hud export and starts an unref'd 250 ms tick", async () => {
  const h = await started();
  const api = h.api();
  assert.deepEqual(h.state.awaited, [10000]);
  assert.equal(h.state.tablesCreated, 1);
  assert.equal(typeof h.state.repoSource, "function"); // lazy: resolved on every use, never a stale export
  assert.equal(h.state.repoSource(), h.state.sql);
  assert.equal(Object.isFrozen(api), true);
  assert.deepEqual(Object.keys(api).sort(), ["getMoney", "isReady", "notify", "setHidden", "setMoney", "setWidgetHidden", "version"]);
  assert.equal(api.version, "0.3.0"); assert.equal(api.isReady(), true);
  assert.equal(h.intervals.length, 1); assert.equal(h.intervals[0].ms, 250); assert.equal(h.intervals[0].unrefd, true);
  assert.ok(h.logs.some(line => line.includes("HUD ready")));
  h.stop();
  assert.equal(api.isReady(), false); assert.equal(h.intervals[0].cleared, true);
  assert.equal(api.notify(1, { type: "info", text: "x" }).code, "NOT_READY");
});
test("the types in hud.d.ts declare exactly the members of the real export", async () => {
  const h = await started();
  const types = fs.readFileSync(path.join(__dirname, "..", "types", "hud.d.ts"), "utf8");
  const body = types.slice(types.indexOf("export interface Hud {"), types.indexOf("/** ms:hudReady"));
  const declared = [...body.matchAll(/^ {2}(?:readonly )?(\w+)\??[(:]/gm)].map(match => match[1]).sort();
  assert.deepEqual(declared, Object.keys(h.api()).sort());
  assert.match(types, /INVALID_INPUT/); assert.match(types, /setWidgetHidden\(/);
  h.stop();
});
test("an invalid configuration logs the code, registers no export, starts nothing and throws MS_HUD_STARTUP_FAILED", async t => {
  process.env.MS_HUD_EDIT_KEY = "f1"; t.after(() => { delete process.env.MS_HUD_EDIT_KEY; });
  const h = harness();
  await assert.rejects(() => h.start(), /MS_HUD_STARTUP_FAILED/);
  assert.equal(h.api(), undefined); assert.equal(h.intervals.length, 0); assert.equal(h.state.tablesCreated, 0);
  assert.ok(h.errors.some(line => line.includes("KEY_RESERVED")));
  assert.equal(h.errors.some(line => line.includes("f1")), false);
});
test("with ms-sql unavailable at start it logs and stays disabled", async () => {
  for (const options of [{ sql: false }]) {
    const h = harness(options); await h.start();
    assert.equal(h.api(), undefined); assert.equal(h.intervals.length, 0);
    assert.ok(h.errors.some(line => line.includes("ms-sql export is unavailable")));
  }
  for (const kind of ["NOT_READY", "TIMEOUT", "CONNECTION"]) {
    const h = harness(); h.state.awaitError = Object.assign(new Error("db"), { kind });
    await h.start();
    assert.equal(h.api(), undefined); assert.equal(h.state.tablesCreated, 0); assert.equal(h.intervals.length, 0);
    assert.ok(h.errors.some(line => line.includes("HUD disabled")));
    h.join(1); h.handlers["ms:characterReady"]({ playerId: 1 }); await h.settle(); // events are ignored while disabled
    assert.deepEqual(h.players.get(1)?.emitted ?? [], []);
  }
});
test("start fails closed when ms-core, ms-character or the schema is missing, or the registration is refused", async () => {
  for (const options of [{ core: false }, { characters: false }, { register: false }]) {
    const h = harness(options);
    await assert.rejects(() => h.start(), /MS_HUD_STARTUP_FAILED/);
    assert.equal(h.api(), undefined); assert.equal(h.intervals.length, 0);
    h.stop();
  }
  const h = harness(); h.state.createTablesError = Object.assign(new Error("x"), { code: "MS_CORE_SCHEMA_MISSING" });
  await assert.rejects(() => h.start(), /MS_HUD_STARTUP_FAILED/);
  assert.ok(h.errors.some(line => line.includes("MS_CORE_SCHEMA_MISSING")));
  assert.equal(h.api(), undefined);
});
test("ms:characterReady opens the HUD: a JSON string, whitelisted fields, then the client ack emits ms:hudReady once", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  assert.equal(typeof player.raw[0], "string");
  const open = messages(player, "ms-hud:open")[0];
  assert.deepEqual(open.identity, { name: "Harry Potter", house: "Gryffindor", role: null });
  assert.deepEqual(open.clock, { h: 8, m: 30, s: 15, scale: 1 });
  const text = JSON.stringify(open);
  for (const secret of ["92001", "91001", "secret", "userId", "sessionId", "characterId"]) assert.equal(text.includes(secret), false, secret);
  assert.deepEqual(h.serverEvents, []);
  h.clientHandlers["ms-hud:opened"](player, {}); h.clientHandlers["ms-hud:opened"](player, {});
  assert.deepEqual(plain(h.serverEvents), [{ name: "ms:hudReady", payload: { playerId: 1, sessionId: "91001", userId: "92001", characterId: "5" } }]);
  h.stop();
});
test("a stale or not-ready characterReady sends nothing", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"]({ ...h.ready(1), sessionId: "777" });
  h.handlers["ms:characterReady"](null); h.handlers["ms:characterReady"](undefined); h.handlers["ms:characterReady"]("x");
  h.sessions.get(1).ready = false; h.handlers["ms:characterReady"](h.ready(1));
  await h.settle();
  assert.deepEqual(player.emitted, []);
  h.stop();
});
test("malformed or oversized client payloads never throw, never reach hud.js and never change state", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  const before = player.emitted.length;
  const layout = DEFAULT_LAYOUT();
  const junk = [undefined, null, 5, "x", true, [], [{}], () => {}];
  const calls = [];
  for (const bad of junk) for (const name of ["ms-hud:opened", "ms-hud:failed", "ms-hud:save"]) calls.push([name, bad]);
  calls.push(["ms-hud:opened", { extra: 1 }], ["ms-hud:opened", { stage: "page" }],
    ["ms-hud:failed", {}], ["ms-hud:failed", { stage: "page", extra: 1 }], ["ms-hud:failed", { stage: 5 }], ["ms-hud:failed", { stage: ["page"] }], ["ms-hud:failed", { stage: "x".repeat(10000) }],
    ["ms-hud:save", {}], ["ms-hud:save", { layout }], ["ms-hud:save", { requestId: 1 }], ["ms-hud:save", { requestId: 1, layout, extra: true }],
    ["ms-hud:save", { requestId: 0, layout }], ["ms-hud:save", { requestId: -1, layout }], ["ms-hud:save", { requestId: 2147483648, layout }],
    ["ms-hud:save", { requestId: 1.5, layout }], ["ms-hud:save", { requestId: "1", layout }], ["ms-hud:save", { requestId: NaN, layout }],
    ["ms-hud:save", { requestId: 1, layout: [] }], ["ms-hud:save", { requestId: 1, layout: "x".repeat(100000) }], ["ms-hud:save", { requestId: 1, layout: null }]);
  // One player has 10 tokens: spread the calls over several player ids so the bucket is not what drops them.
  calls.forEach(([name, payload], index) => {
    const sender = h.players.get(100 + index) || h.makePlayer(100 + index);
    assert.doesNotThrow(() => h.clientHandlers[name](sender, payload));
  });
  await h.settle();
  assert.equal(player.emitted.length, before);
  assert.deepEqual(h.serverEvents, []); assert.deepEqual(h.state.saved, []);
  assert.deepEqual(h.errors, []); assert.deepEqual(h.warns, []);
  // The session is untouched: the genuine ack still works.
  h.clientHandlers["ms-hud:opened"](player, {});
  assert.equal(h.serverEvents.length, 1);
  assert.equal(player.kicked, undefined);
  h.stop();
});
test("a valid ms-hud:failed closes the session without a message back and without a kick", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  const before = player.emitted.length;
  h.clientHandlers["ms-hud:failed"](player, { stage: "page" });
  assert.ok(h.warns.some(line => line.includes("stage=page")));
  assert.equal(player.emitted.length, before); assert.equal(player.kicked, undefined);
  h.clientHandlers["ms-hud:opened"](player, {});
  assert.deepEqual(h.serverEvents, []); // closed: the ack is ignored
  h.stop();
});
test("ms-hud:save is forwarded with the player's own id; the reply is a JSON string and the normalised layout", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.clientHandlers["ms-hud:save"](player, { requestId: 7, layout: DEFAULT_LAYOUT() }); await h.settle();
  assert.deepEqual(messages(player, "ms-hud:saved").map(m => [m.requestId, m.ok]), [[7, true]]);
  assert.equal(h.state.saved.length, 1); assert.equal(h.state.saved[0][0], "92001");
  h.stop();
});
test("the ingress bucket drops the 11th event inside one burst", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  for (let i = 1; i <= 11; i++) h.clientHandlers["ms-hud:save"](player, { requestId: i, layout: DEFAULT_LAYOUT() });
  await h.settle();
  const replies = messages(player, "ms-hud:saved");
  assert.equal(replies.length, 10);
  assert.deepEqual(replies.map(m => m.requestId).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // Another player has its own bucket.
  const other = h.join(2); h.handlers["ms:characterReady"](h.ready(2)); await h.settle();
  h.clientHandlers["ms-hud:save"](other, { requestId: 1, layout: DEFAULT_LAYOUT() }); await h.settle();
  assert.equal(messages(other, "ms-hud:saved").length, 1);
  h.stop();
});
test("client events before the resource is ready or after it stops are ignored", async () => {
  const h = harness();
  const player = h.join(1);
  h.clientHandlers["ms-hud:opened"](player, {}); h.clientHandlers["ms-hud:save"](player, { requestId: 1, layout: DEFAULT_LAYOUT() });
  h.handlers["ms:characterReady"](h.ready(1)); h.handlers["ms:sessionEnded"]({ sessionId: "91001" }); await h.settle();
  assert.deepEqual([player.emitted.length, h.serverEvents.length], [0, 0]);
  await h.start(); h.stop();
  const after = player.emitted.length, events = h.serverEvents.length;
  h.clientHandlers["ms-hud:opened"](player, {}); h.clientHandlers["ms-hud:save"](player, { requestId: 1, layout: DEFAULT_LAYOUT() }); h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  assert.deepEqual([player.emitted.length, h.serverEvents.length], [after, events]);
});
test("unexpected errors are logged by code only, never kick, and the client is told to give the HUD back", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.state.saveError = Object.assign(new Error("secret table ms_hud_preferences"), { code: "BOOM" });
  h.clientHandlers["ms-hud:save"](player, { requestId: 1, layout: DEFAULT_LAYOUT() }); await h.settle();
  assert.deepEqual(messages(player, "ms-hud:saved"), [{ requestId: 1, ok: false, code: "INTERNAL" }]);
  assert.ok(h.errors.some(line => line.includes("BOOM")));
  assert.equal(h.errors.some(line => line.includes("secret")), false);
  assert.equal(player.kicked, undefined);
  // A failing tick is contained too.
  h.sandbox.World = undefined;
  assert.doesNotThrow(() => h.intervals[0].fn());
  // An unexpected error while opening closes with INTERNAL_ERROR (never a kick).
  const second = h.join(2);
  h.characterRows.get(2).firstName = 5;
  h.handlers["ms:characterReady"](h.ready(2)); await h.settle();
  assert.deepEqual(messages(second, "ms-hud:close"), [{ reason: "INTERNAL_ERROR" }]);
  assert.equal(second.kicked, undefined);
  h.stop();
});
test("session end closes with SESSION_ENDED, disconnect closes silently, resourceStop closes with STOPPED", async () => {
  const h = await started();
  const one = h.join(1), two = h.join(2), three = h.join(3);
  for (const id of [1, 2, 3]) h.handlers["ms:characterReady"](h.ready(id));
  await h.settle();
  h.handlers["ms:sessionEnded"]({ sessionId: "91001" });
  h.players.get(2).connected = false; h.handlers.playerDisconnect(two);
  h.handlers.playerDisconnect(null); h.handlers["ms:sessionEnded"](undefined); h.handlers["ms:sessionEnded"]({ sessionId: 5 });
  assert.deepEqual(messages(one, "ms-hud:close"), [{ reason: "SESSION_ENDED" }]);
  assert.deepEqual(messages(two, "ms-hud:close"), []);
  h.stop();
  assert.deepEqual(messages(three, "ms-hud:close"), [{ reason: "STOPPED" }]);
  assert.equal(h.api().notify(3, { type: "info", text: "x" }).code, "NOT_READY");
});
test("the api reaches the player: notify and setMoney go out as JSON strings after the ack", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.clientHandlers["ms-hud:opened"](player, {});
  assert.deepEqual(plain(h.api().notify(1, { type: "info", text: "Olá" })), { ok: true });
  assert.deepEqual(plain(h.api().setMoney(1, 10)), { ok: true });
  assert.deepEqual(plain(h.api().setWidgetHidden(1, "money", "shop", true)), { ok: true });
  assert.deepEqual(plain(h.api().setWidgetHidden(1, "health", "shop", true)), { ok: false, code: "WIDGET_LOCKED" });
  assert.deepEqual(plain(h.api().setWidgetHidden(1, "money", "shop", "yes")), { ok: false, code: "INVALID_INPUT" });
  assert.equal(messages(player, "ms-hud:toast").length, 1);
  assert.deepEqual(messages(player, "ms-hud:money"), [{ amount: 10 }]);
  assert.deepEqual(messages(player, "ms-hud:widgets"), [{ hidden: ["money"] }]);
  assert.ok(player.raw.every(payload => typeof payload === "string"));
  h.stop();
});
test("ms:menuOpened hides the HUD and ms:menuClosed shows it again; two owners do not cancel each other", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.clientHandlers["ms-hud:opened"](player, {});
  const menu = { playerId: 1, sessionId: "91001", userId: "92001", characterId: "5" };
  h.handlers["ms:menuOpened"](menu);
  assert.deepEqual(messages(player, "ms-hud:suppress"), [{ hidden: true }]);
  h.api().setHidden(1, "scene", true);
  h.handlers["ms:menuClosed"]({ ...menu, reason: "ESC", action: null });
  assert.deepEqual(messages(player, "ms-hud:suppress"), [{ hidden: true }]); // the scene still holds it
  h.api().setHidden(1, "scene", false);
  assert.deepEqual(messages(player, "ms-hud:suppress"), [{ hidden: true }, { hidden: false }]);
  h.stop();
});
test("ms:menuClosed without an open, malformed payloads and stale sessions are ignored without failing", async () => {
  const h = await started();
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.clientHandlers["ms-hud:opened"](player, {});
  const before = player.emitted.length;
  const menu = { playerId: 1, sessionId: "91001" };
  for (const name of ["ms:menuClosed", "ms:menuOpened"]) {
    for (const bad of [undefined, null, 5, "x", [], {}, { playerId: 1 }, { sessionId: "91001" }, { playerId: "1", sessionId: "91001" },
      { playerId: 0, sessionId: "91001" }, { playerId: 1, sessionId: 91001 }, { playerId: 1, sessionId: "999" }, { playerId: 77, sessionId: "91001" }]) {
      assert.doesNotThrow(() => h.handlers[name](bad));
    }
    if (name === "ms:menuClosed") h.handlers[name](menu);
  }
  assert.equal(player.emitted.length, before);
  assert.deepEqual(h.errors, []);
  h.stop();
  assert.doesNotThrow(() => h.handlers["ms:menuOpened"](menu)); // after stop: ignored
});
test("the tick broadcasts the world clock as one JSON string to active sessions", async () => {
  const h = await started();
  const one = h.join(1), two = h.join(2);
  for (const id of [1, 2]) { h.handlers["ms:characterReady"](h.ready(id)); }
  await h.settle();
  for (const player of [one, two]) h.clientHandlers["ms-hud:opened"](player, {});
  h.intervals[0].fn();
  const first = one.raw.at(-1), second = two.raw.at(-1);
  assert.equal(names(one).at(-1), "ms-hud:clock");
  assert.equal(first, second); assert.deepEqual(JSON.parse(first), { h: 8, m: 30, s: 15, scale: 1 });
  h.stop();
});
test("players already in game when the resource starts get their HUD", async () => {
  const h = harness();
  const ready = h.join(1), notYet = h.makePlayer(2);
  h.sessions.set(2, { sessionId: "91002", userId: "92002", ready: true }); // ready in ms-core but not playing a character
  await h.start(); await h.settle();
  assert.equal(messages(ready, "ms-hud:open").length, 1);
  assert.deepEqual(notYet.emitted, []);
  h.stop();
});
test("exports are resolved lazily: a reloaded ms-core or ms-character is used, not a stale reference", async () => {
  const h = await started();
  const player = h.join(1);
  // "ensure ms-core" / "ensure ms-character": brand new export objects with no memory of the old ones.
  const oldCore = h.state.core, oldCharacters = h.state.characters;
  h.state.core = { Users: { ...oldCore.Users }, Players: { ...oldCore.Players } };
  h.state.characters = { isPlaying: oldCharacters.isPlaying, getSelected: oldCharacters.getSelected };
  let used = 0; const real = h.state.core.Users.get; h.state.core.Users.get = id => { used++; return real(id); };
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  assert.ok(used > 0); assert.equal(messages(player, "ms-hud:open").length, 1);
  // While ms-core is gone nothing is sent and nothing throws.
  h.state.core = null;
  assert.doesNotThrow(() => h.intervals[0].fn());
  h.stop();
});
test("/hud is registered through ms-core's Commands (resource ms-hud, default inGame access) and sends ms-hud:toggle", async () => {
  const h = await started();
  const entry = h.state.commands.entries.get("hud");
  assert.ok(entry, "/hud is registered");
  assert.equal(entry.options.resource, "ms-hud");
  assert.equal(entry.options.access, undefined, "default access: a character in game");
  assert.equal(entry.options.permission, undefined, "every player may use it");
  const player = h.join(1);
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.clientHandlers["ms-hud:opened"](player, {});
  h.state.commands.run("hud", 1); h.state.commands.run("hud", 1);
  assert.deepEqual(messages(player, "ms-hud:toggle"), [{}, {}]);
  assert.deepEqual(h.state.chat, []);
  h.stop();
});
test("/hud without an active HUD answers in pt-PT and sends nothing", async () => {
  const h = await started();
  const player = h.join(1);
  h.state.commands.run("hud", 1); // no HUD opened yet
  h.handlers["ms:characterReady"](h.ready(1)); await h.settle();
  h.state.commands.run("hud", 1); // opening, not acked
  assert.deepEqual(messages(player, "ms-hud:toggle"), []);
  assert.deepEqual(h.state.chat, [[1, "O HUD não está disponível de momento."], [1, "O HUD não está disponível de momento."]]);
  h.stop();
});
test("/hud is removed on stop and registered again after a restart of ms-hud or of ms-core", async () => {
  const h = await started();
  h.stop();
  assert.equal(h.state.commands.entries.has("hud"), false);
  await h.start();
  assert.equal(h.state.commands.entries.has("hud"), true, "a second start does not throw ALREADY_REGISTERED");
  h.state.commands = h.makeCommands(); // "ensure ms-core": a brand new, empty registry
  h.handlers.resourceStart("ms-core");
  assert.equal(h.state.commands.entries.has("hud"), true);
  assert.equal(h.api() !== null, true);
  h.stop();
  h.handlers.resourceStart("ms-core"); // ms-hud is stopped: nothing is registered
  assert.equal(h.state.commands.entries.has("hud"), false);
});
test("without the Commands export (an older ms-core) ms-hud still starts, logs once and has no /hud", async () => {
  const h = await started({ commands: false });
  assert.ok(h.api());
  assert.ok(h.errors.some(line => line.includes("Commands export is unavailable")));
  assert.ok(h.logs.some(line => line.includes("HUD ready")));
  h.stop();
});
test("main.js holds no business logic: it neither reads the environment nor names a database variable", () => {
  assert.equal(/process\.env|MS_SQL|MS_DATABASE/.test(SOURCE), false);
  assert.equal(/require\("(pg|mysql2)"\)/.test(SOURCE), false);
});
