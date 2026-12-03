"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createMenu } = require("../server/menu");

const server = f => path.join(__dirname, "..", "server", f);
const MAIN = server("main.js");

// Loads main.js against fake runtime globals and stubbed collaborators (config, repository, game, core).
async function boot({ customMenu = true, exportsMap = {}, users = new Set([1]), worldNow = { hour: 7, minute: 30 } } = {}) {
  const handlers = new Map(), clientHandlers = new Map(), calls = [], timers = [], cleared = [], emitted = [];
  const saved = { Events: global.Events, Exports: global.Exports, PlayerManager: global.PlayerManager, World: global.World, setInterval: global.setInterval, clearInterval: global.clearInterval };
  const stubs = {};
  const fakeCore = {
    api: Object.freeze({ Menu: Object.freeze({ enabled: customMenu, isOpen: () => false }), Users: { get: id => users.has(id) ? { id } : null } }),
    menuRequest: (...a) => { calls.push(["request", ...a]); return fakeCore.requestResult; },
    menuAction: (...a) => { calls.push(["action", ...a]); },
    menuClosed: (...a) => { calls.push(["closed", ...a]); },
    menuTick: () => { calls.push(["tick"]); },
    tick: async () => {}, attach: async () => {}, disconnect: async () => {}, guard: () => () => true, stop: async () => { calls.push(["stop"]); },
    requestResult: { ok: true },
  };
  let createCoreOptions;
  const inject = (file, exported) => { stubs[file] = exported; require.cache[server(file)] = { id: server(file), filename: server(file), loaded: true, exports: exported }; };
  const originals = {};
  for (const f of ["config.js", "database/repository.js", "core.js", "game.js"]) originals[f] = require.cache[server(f)];
  inject("config.js", { loadConfig: () => ({ accessPollMs: 5000, customMenu, spawn: {}, admission: { concurrency: 1, maxQueue: 1, taskTimeoutMs: 1000 },
    menu: { ingressBurst: 6, ingressRefillMs: 500, closedBurst: 4, closedRefillMs: 500, refreshMs: 1000 } }) });
  inject("database/repository.js", { Repository: class { async createTables() {} async endAbandonedSessions() {} } });
  inject("game.js", { createGameAdapter: () => ({}) });
  inject("core.js", { createCore: options => { createCoreOptions = options; return fakeCore; } });
  const sql = { isReady: () => true, awaitConnection: async () => {}, dialect: "postgres" };
  global.Events = { on: (n, f) => handlers.set(n, f), onClient: (n, f) => clientHandlers.set(n, f), emit: (n, p) => emitted.push([n, p]) };
  global.Exports = { get: (r, n) => { const key = r + ":" + n; if (key === "ms-sql:Sql") return sql; const v = exportsMap[key]; return typeof v === "function" ? v() : v; }, register: () => true };
  global.PlayerManager = { getAll: () => [] };
  global.World = worldNow;
  global.setInterval = (fn, ms) => { const t = { fn, ms, unrefd: false, unref() { this.unrefd = true; return this; } }; timers.push(t); return t; };
  global.clearInterval = t => { cleared.push(t); };
  delete require.cache[MAIN];
  require(MAIN);
  await handlers.get("resourceStart")("ms-core");
  const player = (id = 1) => { const sent = []; return { id, sent, emit: (n, p) => sent.push([n, JSON.parse(p)]), kick() {} }; };
  const restore = () => {
    Object.assign(global, saved);
    for (const f of Object.keys(originals)) { if (originals[f]) require.cache[server(f)] = originals[f]; else delete require.cache[server(f)]; }
    delete require.cache[MAIN];
  };
  return { handlers, clientHandlers, calls, timers, cleared, emitted, player, restore, core: fakeCore, options: () => createCoreOptions };
}

const fire = (env, name, p, payload) => env.clientHandlers.get(name)(p, payload);
const forwarded = env => env.calls.filter(c => c[0] !== "tick" && c[0] !== "stop");

test("malformed client payloads never throw, never reach menu.js", async () => {
  const env = await boot();
  try {
    const p = env.player();
    const bad = {
      "ms-core:menu:open": [null, undefined, "x", 1, [], [1], { a: 1 }, Object.create({ id: 1 })],
      "ms-core:menu:action": [null, "map", [], {}, { id: "inventory" }, { id: 1 }, { id: "map", extra: 1 }, { id: "map", keyLabel: 5 }, { id: "map", keyLabel: "x".repeat(65) }, { keyLabel: "M" }],
      "ms-core:menu:closed": [null, [], {}, { reason: "SESSION_LOST" }, { reason: "NOPE" }, { reason: 7 }, { reason: "USER", extra: true }],
    };
    for (const [name, list] of Object.entries(bad)) {
      for (const payload of list) {
        // fresh bucket per attempt so the rate limit does not hide a shape bug
        env.handlers.get("playerDisconnect")(p);
        assert.doesNotThrow(() => fire(env, name, p, payload));
      }
    }
    assert.deepEqual(forwarded(env), []);
    assert.deepEqual(p.sent, []);
  } finally { env.restore(); }
});

test("valid payloads are forwarded unchanged", async () => {
  const env = await boot();
  try {
    const p = env.player();
    fire(env, "ms-core:menu:open", p, {});
    fire(env, "ms-core:menu:action", p, { id: "map", keyLabel: "M" });
    fire(env, "ms-core:menu:action", p, { id: "settings" });
    fire(env, "ms-core:menu:closed", p, { reason: "ACTION" });
    assert.deepEqual(forwarded(env), [["request", 1], ["action", 1, { id: "map", keyLabel: "M" }], ["action", 1, { id: "settings" }], ["closed", 1, { reason: "ACTION" }]]);
  } finally { env.restore(); }
});

test("ingress: the 7th event of a burst is dropped silently", async () => {
  const env = await boot();
  try {
    const p = env.player();
    for (let i = 0; i < 8; i++) fire(env, "ms-core:menu:open", p, {});
    assert.equal(forwarded(env).length, 6);
    assert.deepEqual(p.sent, []);
    // another player has their own bucket
    fire(env, "ms-core:menu:open", env.player(2), {});
    assert.equal(forwarded(env).length, 7);
  } finally { env.restore(); }
});

test("ingress: a burst of open does not drop a valid closed, and closed floods stay bounded (SEC-06)", async () => {
  const env = await boot();
  try {
    const p = env.player();
    for (let i = 0; i < 20; i++) fire(env, "ms-core:menu:open", p, { bad: true });
    fire(env, "ms-core:menu:closed", p, { reason: "USER" });
    assert.deepEqual(forwarded(env), [["closed", 1, { reason: "USER" }]]);
    for (let i = 0; i < 20; i++) fire(env, "ms-core:menu:closed", p, { reason: "USER" });
    assert.equal(forwarded(env).length, 4, "closed has its own burst of 4");
  } finally { env.restore(); }
});

test("a request without a session is answered with a denial", async () => {
  const users = new Set();
  const env = await boot({ users });
  try {
    const p = env.player(9);
    env.core.requestResult = { ok: false, reason: "NOT_AVAILABLE" };
    fire(env, "ms-core:menu:open", p, {});
    assert.deepEqual(p.sent, [["ms-core:menu:denied", { reason: "NOT_AVAILABLE" }]]);
    // with a session menu.js already answered: main.js stays quiet
    users.add(1);
    const q = env.player(1);
    fire(env, "ms-core:menu:open", q, {});
    assert.deepEqual(q.sent, []);
  } finally { env.restore(); }
});

test("flag off: no timer, events ignored", async () => {
  const env = await boot({ customMenu: false });
  try {
    assert.deepEqual(env.timers.map(t => t.ms), [5000]);
    fire(env, "ms-core:menu:open", env.player(), {});
    assert.deepEqual(forwarded(env), []);
  } finally { env.restore(); }
});

test("flag on: 1 s unref timer drives menuTick and resourceStop clears it", async () => {
  const env = await boot();
  try {
    const timer = env.timers.find(t => t.ms === 1000);
    assert.ok(timer);
    assert.equal(timer.unrefd, true);
    timer.fn();
    assert.deepEqual(env.calls.filter(c => c[0] === "tick").length, 1);
    await env.handlers.get("resourceStop")("ms-core");
    assert.ok(env.cleared.includes(timer));
  } finally { env.restore(); }
});

test("providers are resolved on every call and are optional", async () => {
  let character = null, hud = null;
  const env = await boot({ exportsMap: { "ms-character:Characters": () => character, "ms-hud:Hud": () => hud } });
  try {
    const providers = env.options().menu.providers;
    // missing exports: nothing, never an exception
    assert.equal(providers.character(1), undefined);
    assert.equal(providers.money(1, { sessionId: "5" }), undefined);
    assert.equal(providers.notify(1, {}, { sessionId: "5" }), undefined);
    assert.deepEqual(providers.clock(), { h: 7, m: 30 });
    // the export appears: used without restart
    character = { menuInfo: id => ({ characterId: "1", id }) };
    hud = { getMoney: (id, ctx) => ({ ok: true, amount: 5, id, ctx }), notify: () => "sent" };
    assert.deepEqual(providers.character(3), { characterId: "1", id: 3 });
    assert.equal(providers.money(3, { sessionId: "5" }).amount, 5);
    assert.deepEqual(providers.money(3, { sessionId: "5" }).ctx, { sessionId: "5" });
    assert.equal(providers.notify(3, {}, {}), "sent");
    // it disappears again (ensure): not stale
    character = null; hud = null;
    assert.equal(providers.character(3), undefined);
    assert.equal(providers.money(3, {}), undefined);
  } finally { env.restore(); }
});

test("clock provider rejects an unreadable world", async () => {
  const env = await boot({ worldNow: { hour: undefined, minute: NaN } });
  try { assert.equal(env.options().menu.providers.clock(), null); } finally { env.restore(); }
});

test("Core.Menu is frozen and matches the published types member by member", () => {
  const api = createMenu({ enabled: true, settings: {}, sessions: new Map(), current: () => false, send() {}, emit() {} }).api;
  assert.equal(Object.isFrozen(api), true);
  const dts = fs.readFileSync(path.join(__dirname, "..", "types", "core.d.ts"), "utf8");
  const block = dts.match(/readonly Menu: \{([\s\S]*?)\n  \};/)[1];
  const members = [...block.matchAll(/^\s*(?:readonly\s+)?(\w+)[(:]/gm)].map(m => m[1]).sort();
  assert.deepEqual(members, Object.keys(api).sort());
  for (const name of ["MenuOpened", "MenuClosed", "MenuCloseReason", "MenuAction"]) assert.match(dts, new RegExp("export (type|interface) " + name + "\\b"));
});

test("main.js carries no database imports", () => {
  const source = fs.readFileSync(MAIN, "utf8");
  assert.doesNotMatch(source, /require\(["'](pg|mysql2)["']\)/);
});
