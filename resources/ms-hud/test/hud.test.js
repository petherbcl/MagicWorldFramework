"use strict";
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createHud, VERSION } = require("../server/hud");
const { loadConfig } = require("../server/config");
const { Repository } = require("../server/database/repository");
const layoutLib = require("../server/layout");
const { DIALECTS, startDb } = require("./helpers/sql");

// hud.js over fake core/characters/world/game/clock and the REAL repository on PGlite (through the real ms-sql).
// Time is fake: `advance(ms)` moves the clock in 250 ms steps, fires fake timers and runs hud.tick() each step.
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
const until = async (condition, ms = 5000) => {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) assert.fail("condition not met in time"); await new Promise(resolve => setTimeout(resolve, 5)); }
};
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const custom = () => { const layout = layoutLib.defaults(); layout.widgets.identity = { anchor: "tr", dx: 1.5, dy: 2.25, scale: "lg", visible: true }; layout.toastDuration = 2; return layout; };

function makeEnv(db, { roleLabels = [], dbReady = true } = {}) {
  const t = { now: 1_000_000 };
  const timers = { list: [], seq: 0,
    setTimeout(fn, ms) { const id = ++timers.seq; timers.list.push({ id, at: t.now + ms, fn }); return id; },
    clearTimeout(id) { timers.list = timers.list.filter(item => item.id !== id); },
    fire() { const due = timers.list.filter(item => item.at <= t.now); timers.list = timers.list.filter(item => item.at > t.now); due.forEach(item => item.fn()); } };
  const players = new Map(); // playerId -> fake core/ms-character record
  const core = {
    Users: { get: id => { const p = players.get(id); return p ? { sessionId: p.sessionId, userId: p.userId } : null; }, isReady: id => players.get(id)?.ready === true },
    Players: { get: id => { const p = players.get(id); return p ? { characterId: p.characterId, roles: [...p.roles] } : null; } },
  };
  const characters = {
    isPlaying: id => players.get(id)?.playing === true,
    getSelected: id => { const p = players.get(id); return p ? { characterId: p.characterId, userId: p.userId, firstName: p.firstName, lastName: p.lastName, house: p.house,
      state: { inventory: ["SECRET_STATE"], look: null, location: null }, version: 3 } : null; },
  };
  const world = { base: 10 * 3600, since: t.now, scale: 1, bad: false,
    read() {
      if (world.bad) return { hour: Number.NaN, minute: 0, second: 0, timeScale: 1 };
      const total = (world.base + (t.now - world.since) / 1000 * world.scale * 60) % 86400;
      const hour = Math.floor(total / 3600), minute = Math.floor((total - hour * 3600) / 60);
      return { hour, minute, second: total - hour * 3600 - minute * 60, timeScale: world.scale, day: 3, month: 4, season: 1 };
    },
    jump(seconds) { world.base += seconds; },
    rescale(scale) { world.base = (world.base + (t.now - world.since) / 1000 * world.scale * 60) % 86400; world.since = t.now; world.scale = scale; } };
  const connected = new Set();
  const game = { sent: [],
    send(playerId, name, payload) { if (!connected.has(playerId)) return false; game.sent.push({ playerId, name, payload }); return true; },
    sendJson(playerId, name, json) { if (!connected.has(playerId)) return false; game.sent.push({ playerId, name, json, payload: JSON.parse(json) }); return true; } };
  const real = new Repository(db.sql);
  const repo = { calls: { load: 0, save: 0 }, loadImpl: null, saveImpl: null,
    load(id) { repo.calls.load++; return repo.loadImpl ? repo.loadImpl(id) : real.load(id); },
    save(id, layout) { repo.calls.save++; return repo.saveImpl ? repo.saveImpl(id, layout, () => real.save(id, layout)) : real.save(id, layout); },
    real };
  const events = [], logs = [];
  const logger = { info: m => logs.push(m), warn: m => logs.push(m), error: m => logs.push(m) };
  const database = { ready: dbReady };
  const config = loadConfig({ MS_HUD_ROLE_LABELS: JSON.stringify(roleLabels), MS_HUD_NATIVE_HIDE: "GroupA,GroupB" }, { envFile: null });
  const hud = createHud({ config, repository: repo, core, characters, world, game, logger, clock: () => t.now, timers,
    emit: (name, payload) => { events.push({ name, payload }); }, databaseReady: () => database.ready });
  const env = { t, hud, game, repo, events, logs, world, players, database, config, timers,
    join({ playerId = 1, sessionId = "555", userId = "1", characterId = "777", roles = ["player"], house = "Gryffindor", firstName = "Harry", lastName = "Potter" } = {}) {
      players.set(playerId, { sessionId, userId, characterId, roles, house, firstName, lastName, ready: true, playing: true });
      connected.add(playerId);
      return { playerId, sessionId, userId, characterId };
    },
    leave(playerId) { players.delete(playerId); },
    disconnectNative(playerId) { connected.delete(playerId); players.delete(playerId); },
    async advance(ms) { for (let done = 0; done < ms; done += 250) { t.now += 250; timers.fire(); hud.tick(); await flush(); } },
    named: (name, playerId) => game.sent.filter(m => m.name === name && (playerId === undefined || m.playerId === playerId)),
    // join + open + ack: an active session.
    async activate(options) { const payload = env.join(options); assert.equal(await hud.open(payload), true); assert.equal(hud.opened(payload.playerId), true); return payload; },
  };
  return env;
}

for (const target of DIALECTS.filter(item => item.name === "postgres")) describe("createHud (" + target.name + ")", () => {
  let db, env;
  before(async () => { db = await startDb(target); await new Repository(db.sql).createTables(); });
  after(async () => { await db?.stop(); });
  beforeEach(async () => { await db.resetTables(); await db.seedUsers(3); env = makeEnv(db); });

  test("api is frozen, versioned like the package and exposes exactly the TASK-07 and TASK-08 members", () => {
    assert.ok(Object.isFrozen(env.hud.api));
    assert.deepEqual(Object.keys(env.hud.api).sort(), ["getMoney", "isReady", "notify", "setHidden", "setMoney", "setWidgetHidden", "version"]);
    assert.equal(env.hud.api.version, VERSION);
    assert.equal(VERSION, require("../package.json").version);
    assert.equal(env.hud.api.isReady(), true);
  });

  describe("(a) nothing before ms:characterReady, and session verification", () => {
    test("no open means no message and NO_HUD", () => {
      env.join();
      assert.deepEqual(env.game.sent, []);
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "x" }), { ok: false, code: "NO_HUD" });
      assert.deepEqual(env.hud.api.setMoney(1, 5), { ok: false, code: "NO_HUD" });
    });
    test("stale sessionId, not ready, not playing, wrong character or user, malformed payload send nothing", async () => {
      const p = env.join();
      for (const bad of [{ ...p, sessionId: "999" }, { ...p, characterId: "778" }, { ...p, userId: "2" }, null, "x", {}, { ...p, playerId: 0 }, { ...p, playerId: "1" }, { ...p, userId: "abc" }]) {
        assert.equal(await env.hud.open(bad), false);
      }
      env.players.get(1).ready = false;
      assert.equal(await env.hud.open(p), false);
      env.players.get(1).ready = true; env.players.get(1).playing = false;
      assert.equal(await env.hud.open(p), false);
      assert.equal(await env.hud.open({ ...p, playerId: 9 }), false);
      assert.deepEqual(env.game.sent, []);
      assert.equal(env.hud.has(1), false);
      assert.deepEqual(env.events, []);
    });
  });

  describe("(b) ms-hud:open payload whitelist", () => {
    test("contains exactly the whitelisted fields and nothing sensitive", async () => {
      // role "moderator" is held but not mapped: it must never appear
      const p = env.join({ roles: ["player", "moderator"] });
      assert.equal(await env.hud.open(p), true);
      const [message] = env.named("ms-hud:open");
      const widgetKeys = layoutLib.WIDGET_IDS.flatMap(id => ["anchor", "dx", "dy", "scale", "visible"].map(key => `layout.widgets.${id}.${key}`));
      const expected = ["v", "identity", "identity.name", "identity.house", "identity.role", "clock", "clock.h", "clock.m", "clock.s", "clock.scale", "money",
        "hiddenWidgets", "layout", "layout.version", "layout.toastDuration", "layout.widgets", ...layoutLib.WIDGET_IDS.map(id => `layout.widgets.${id}`), ...widgetKeys,
        "layoutSource", "keys", "keys.edit", "native", "native.hide", "native.keep"].sort();
      const allPaths = value => { const out = []; (function walk(v, at) { if (v !== null && typeof v === "object" && !Array.isArray(v)) { if (at) out.push(at); for (const k of Object.keys(v)) walk(v[k], at ? `${at}.${k}` : k); } else out.push(at); })(value, ""); return [...new Set(out)].sort(); };
      assert.deepEqual(allPaths(message.payload), expected);
      const json = JSON.stringify(message.payload);
      for (const secret of ["userId", "sessionId", "characterId", "SECRET_STATE", "moderator", "state", "\"555\"", "\"777\""]) assert.ok(!json.includes(secret), secret);
      assert.deepEqual(message.payload.identity, { name: "Harry Potter", house: "Gryffindor", role: null });
      assert.deepEqual(message.payload.keys, { edit: "f6" });
      assert.deepEqual(message.payload.native, { hide: ["GroupA", "GroupB"], keep: [] });
      assert.deepEqual(message.payload.hiddenWidgets, []);
      assert.equal(message.payload.v, 1);
      assert.equal(message.payload.money, null);
      assert.equal(env.named("ms-hud:open").length, 1);
    });
  });

  describe("(c) house and role", () => {
    test("a house outside HOUSES becomes Unaffiliated", async () => {
      await env.hud.open(env.join({ house: "Durmstrang" }));
      assert.equal(env.named("ms-hud:open")[0].payload.identity.house, "Unaffiliated");
    });
    test("role label follows the priority list, null without a match, and a role change sends ms-hud:identity within 5 s", async () => {
      env = makeEnv(db, { roleLabels: [{ role: "admin", label: "Admin" }, { role: "moderator", label: "Moderador" }] });
      await env.activate({ roles: ["player", "moderator", "admin"] });
      assert.equal(env.named("ms-hud:open")[0].payload.identity.role, "Admin");
      env.players.get(1).roles = ["player", "moderator"];
      await env.advance(4750);
      assert.equal(env.named("ms-hud:identity").length, 0);
      await env.advance(500);
      assert.deepEqual(env.named("ms-hud:identity").map(m => m.payload), [{ name: "Harry Potter", house: "Gryffindor", role: "Moderador" }]);
      env.players.get(1).roles = ["player"];
      await env.advance(5000);
      assert.equal(env.named("ms-hud:identity").at(-1).payload.role, null);
      assert.equal(env.named("ms-hud:identity").length, 2);
      await env.advance(10000); // unchanged: no repeat
      assert.equal(env.named("ms-hud:identity").length, 2);
    });
  });

  describe("(d) playerId reused during the layout await", () => {
    test("no message and no ms:hudReady for the new player", async () => {
      const pending = deferred();
      env.repo.loadImpl = () => pending.promise;
      const opening = env.hud.open(env.join({ sessionId: "555" }));
      await flush();
      env.leave(1);
      env.join({ playerId: 1, sessionId: "556", userId: "2", characterId: "778" });
      pending.resolve(null);
      assert.equal(await opening, false);
      assert.deepEqual(env.game.sent, []);
      assert.deepEqual(env.events, []);
      assert.equal(env.hud.opened(1), false);
      assert.equal(env.hud.has(1), false);
    });
  });

  describe("(e) end of session", () => {
    test("sessionEnded closes with SESSION_ENDED, later calls return NO_HUD", async () => {
      await env.activate();
      assert.equal(env.hud.sessionEnded({ sessionId: "555" }), 1);
      assert.deepEqual(env.named("ms-hud:close").map(m => m.payload), [{ reason: "SESSION_ENDED" }]);
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "x" }), { ok: false, code: "NO_HUD" });
      assert.deepEqual(env.hud.api.setMoney(1, 1), { ok: false, code: "NO_HUD" });
      assert.equal(env.hud.sessionEnded({ sessionId: "555" }), 0);
      assert.equal(env.hud.sessionEnded(null), 0);
    });
    test("disconnect closes without emitting to the gone client", async () => {
      await env.activate();
      env.disconnectNative(1);
      assert.equal(env.hud.disconnect(1), true);
      assert.equal(env.named("ms-hud:close").length, 0);
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "x" }), { ok: false, code: "NO_HUD" });
      assert.equal(env.hud.disconnect(1), false);
    });
    test("a tick whose validity check fails closes with SESSION_LOST where the client is still attached", async () => {
      await env.activate();
      env.players.get(1).playing = false; // ms-character reloaded without an event
      await env.advance(5000);
      assert.deepEqual(env.named("ms-hud:close").map(m => m.payload), [{ reason: "SESSION_LOST" }]);
      assert.equal(env.hud.has(1), false);
    });
    test("a tick that finds the native player gone or replaced sends no close", async () => {
      await env.activate({ playerId: 1 });
      await env.activate({ playerId: 2, sessionId: "600", userId: "2", characterId: "800" });
      env.leave(1); // session gone from ms-core, no event
      env.leave(2); env.join({ playerId: 2, sessionId: "601", userId: "3", characterId: "801" }); // playerId reused
      await env.advance(5000);
      assert.equal(env.named("ms-hud:close").length, 0);
      assert.equal(env.hud.has(1), false);
      assert.equal(env.hud.has(2), false);
    });
    test("a second characterReady for the player closes the first session first and opens the new one", async () => {
      await env.activate();
      const again = env.join({ characterId: "777" });
      assert.equal(await env.hud.open(again), true);
      assert.deepEqual(env.named("ms-hud:close").map(m => m.payload), [{ reason: "SESSION_LOST" }]);
      assert.equal(env.named("ms-hud:open").length, 2);
      assert.equal(env.hud.opened(1), true);
      assert.equal(env.events.filter(e => e.name === "ms:hudReady").length, 2);
    });
  });

  describe("(f) layout", () => {
    test("no row gives defaults with source default", async () => {
      await env.hud.open(env.join());
      const { payload } = env.named("ms-hud:open")[0];
      assert.equal(payload.layoutSource, "default");
      assert.deepEqual(payload.layout, layoutLib.defaults());
    });
    test("a saved row gives source saved", async () => {
      await env.repo.real.save("1", custom());
      await env.hud.open(env.join());
      const { payload } = env.named("ms-hud:open")[0];
      assert.equal(payload.layoutSource, "saved");
      assert.deepEqual(payload.layout, custom());
    });
    test("a corrupt row gives normalised defaults", async () => {
      await db.sql.query("INSERT INTO ms_hud_preferences(user_id,layout,layout_version) VALUES(?,?,?)", ["1", JSON.stringify({ version: 9, widgets: { identity: { anchor: "zz", dx: "x" }, evil: 1 }, toastDuration: 7 }), 1]);
      await env.hud.open(env.join());
      assert.deepEqual(env.named("ms-hud:open")[0].payload.layout, layoutLib.defaults());
    });
    test("a load slower than 2 s opens with defaults and ms-hud:layout follows when it finishes", async () => {
      const pending = deferred();
      env.repo.loadImpl = () => pending.promise;
      const opening = env.hud.open(env.join());
      await env.advance(1750);
      assert.equal(env.named("ms-hud:open").length, 0, "still waiting inside the 2 s window");
      await env.advance(250);
      assert.equal(await opening, true);
      assert.equal(env.named("ms-hud:open")[0].payload.layoutSource, "default");
      assert.equal(env.named("ms-hud:layout").length, 0);
      pending.resolve(custom());
      await flush();
      assert.deepEqual(env.named("ms-hud:layout").map(m => m.payload), [{ layout: custom(), source: "saved" }]);
    });
    test("a late load for a session that ended in the meantime sends nothing", async () => {
      const pending = deferred();
      env.repo.loadImpl = () => pending.promise;
      const opening = env.hud.open(env.join());
      await env.advance(2000);
      assert.equal(await opening, true);
      env.hud.sessionEnded({ sessionId: "555" });
      env.game.sent.length = 0;
      pending.resolve(custom());
      await flush();
      assert.deepEqual(env.game.sent, []);
    });
  });

  describe("(g) save", () => {
    const requestId = 7;
    const reply = () => env.named("ms-hud:saved").map(m => m.payload);
    test("an invalid layout replies INVALID_LAYOUT and writes nothing", async () => {
      await env.activate();
      const bad = custom(); bad.widgets.money.anchor = "nope";
      await env.hud.save(1, { requestId, layout: bad });
      assert.deepEqual(reply(), [{ requestId, ok: false, code: "INVALID_LAYOUT" }]);
      assert.equal(env.repo.calls.save, 0);
      assert.equal(await env.repo.real.load("1"), null);
    });
    test("a valid layout is written and the normalised layout is returned", async () => {
      await env.activate();
      const sent = custom(); sent.widgets.health.visible = false; // forced back to true
      await env.hud.save(1, { requestId, layout: sent });
      const expected = custom();
      assert.deepEqual(reply(), [{ requestId, ok: true, layout: expected }]);
      assert.deepEqual(await env.repo.real.load("1"), expected);
    });
    test("a second save within 1 s replies RATE_LIMITED, and works again after 1 s", async () => {
      await env.activate();
      await env.hud.save(1, { requestId: 1, layout: custom() });
      await env.advance(500);
      await env.hud.save(1, { requestId: 2, layout: custom() });
      assert.deepEqual(reply().map(r => r.code ?? "ok"), ["ok", "RATE_LIMITED"]);
      assert.equal(env.repo.calls.save, 1);
      await env.advance(500);
      await env.hud.save(1, { requestId: 3, layout: custom() });
      assert.equal(reply().at(-1).ok, true);
    });
    test("two quick valid saves are serialised and the last one is in the database", async () => {
      await env.activate();
      const first = deferred(), order = [];
      env.repo.saveImpl = (id, layout, real) => { order.push(layout.toastDuration); return order.length === 1 ? first.promise.then(real) : real(); };
      const a = custom(); a.toastDuration = 1; a.widgets.clock.anchor = "tl";
      const b = custom(); b.toastDuration = 2; b.widgets.clock.anchor = "br";
      const one = env.hud.save(1, { requestId: 1, layout: a });
      await env.advance(1000);
      const two = env.hud.save(1, { requestId: 2, layout: b });
      await flush();
      assert.deepEqual(order, [1], "the second write waits for the first");
      first.resolve();
      await Promise.all([one, two]);
      assert.deepEqual(order, [1, 2]);
      assert.equal((await env.repo.real.load("1")).widgets.clock.anchor, "br");
      assert.deepEqual(reply().map(r => r.requestId), [1, 2]);
    });
    test("the reply of a save whose session became stale is dropped", async () => {
      await env.activate();
      const slow = deferred();
      env.repo.saveImpl = (id, layout, real) => slow.promise.then(real);
      const saving = env.hud.save(1, { requestId, layout: custom() });
      await flush();
      env.leave(1); env.join({ playerId: 1, sessionId: "556", userId: "2", characterId: "778" });
      slow.resolve();
      await saving;
      assert.deepEqual(reply(), []);
      assert.equal(env.hud.has(1), false);
    });
    test("malformed requests never reply and never throw", async () => {
      await env.activate();
      for (const bad of [null, "x", {}, { requestId: 0, layout: custom() }, { requestId: 1.5, layout: custom() }, { requestId: 2147483648, layout: custom() }, { requestId: "1", layout: custom() }]) {
        assert.equal(await env.hud.save(1, bad), false);
      }
      assert.deepEqual(reply(), []);
      assert.equal(await env.hud.save(9, { requestId: 1, layout: custom() }), false);
    });
  });

  describe("(h) database down", () => {
    for (const error of [{ kind: "NOT_READY" }, { kind: "CONNECTION" }, { kind: "TIMEOUT" }, { code: "SQL_UNAVAILABLE" }]) {
      test("an outage (" + (error.kind || error.code) + ") opens with defaults, save replies UNAVAILABLE, nobody is closed, and the tick after recovery retries the load", async () => {
        await env.repo.real.save("1", custom());
        env.repo.loadImpl = () => Promise.reject(Object.assign(new Error("down"), error));
        env.repo.saveImpl = () => Promise.reject(Object.assign(new Error("down"), error));
        const p = env.join();
        assert.equal(await env.hud.open(p), true);
        assert.equal(env.named("ms-hud:open")[0].payload.layoutSource, "default");
        env.hud.opened(1);
        await env.hud.save(1, { requestId: 1, layout: custom() });
        assert.deepEqual(env.named("ms-hud:saved").map(m => m.payload), [{ requestId: 1, ok: false, code: "UNAVAILABLE" }]);
        await env.advance(5000);
        assert.equal(env.hud.has(1), true);
        assert.equal(env.named("ms-hud:close").length, 0);
        assert.equal(env.named("ms-hud:layout").length, 0);
        env.repo.loadImpl = null; // recovery
        const loadsBefore = env.repo.calls.load;
        await env.advance(5000);
        await until(() => env.named("ms-hud:layout").length === 1);
        assert.deepEqual(env.named("ms-hud:layout")[0].payload, { layout: custom(), source: "saved" });
        await env.advance(10000);
        assert.equal(env.repo.calls.load, loadsBefore + 1, "retries stop once the layout is loaded");
      });
    }
    test("isReady false: open skips the load, save replies UNAVAILABLE without calling the repository, api.isReady is false", async () => {
      env.database.ready = false;
      assert.equal(env.hud.api.isReady(), false);
      await env.hud.open(env.join());
      env.hud.opened(1);
      assert.equal(env.repo.calls.load, 0);
      await env.hud.save(1, { requestId: 1, layout: custom() });
      assert.deepEqual(env.named("ms-hud:saved").map(m => m.payload), [{ requestId: 1, ok: false, code: "UNAVAILABLE" }]);
      assert.equal(env.repo.calls.save, 0);
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "ok" }), { ok: true }); // the HUD still works
      await env.advance(10000);
      assert.equal(env.repo.calls.load, 0, "no retry while the database is not ready");
      assert.equal(env.hud.has(1), true);
      env.database.ready = true;
      await env.advance(5000);
      await until(() => env.repo.calls.load === 1);
    });
  });

  describe("(i) unexpected error", () => {
    test("an unexpected repository error during open closes with INTERNAL_ERROR, never kicks", async () => {
      env.repo.loadImpl = () => Promise.reject(Object.assign(new Error("boom with details"), { code: "WEIRD" }));
      assert.equal(await env.hud.open(env.join()), false);
      assert.deepEqual(env.named("ms-hud:close").map(m => m.payload), [{ reason: "INTERNAL_ERROR" }]);
      assert.equal(env.hud.has(1), false);
      assert.ok(!("kick" in env.game));
      assert.ok(env.logs.some(line => line.includes("WEIRD")) && !env.logs.some(line => line.includes("boom with details")));
    });
    test("an unexpected error of the late layout retry closes with INTERNAL_ERROR", async () => {
      env.repo.loadImpl = () => Promise.reject(Object.assign(new Error("x"), { kind: "CONNECTION" }));
      await env.activate();
      env.repo.loadImpl = () => Promise.reject(new HudErrorLike());
      await env.advance(5000);
      await until(() => env.named("ms-hud:close").length === 1);
      assert.deepEqual(env.named("ms-hud:close")[0].payload, { reason: "INTERNAL_ERROR" });
    });
    test("an unexpected error while saving replies INTERNAL and keeps the session", async () => {
      await env.activate();
      env.repo.saveImpl = () => Promise.reject(Object.assign(new Error("x"), { code: "INTERNAL_ERROR" }));
      await env.hud.save(1, { requestId: 4, layout: custom() });
      assert.deepEqual(env.named("ms-hud:saved").map(m => m.payload), [{ requestId: 4, ok: false, code: "INTERNAL" }]);
      assert.equal(env.hud.has(1), true);
    });
    test("an unreadable character closes with INTERNAL_ERROR", async () => {
      env.players.set(1, { sessionId: "555", userId: "1", characterId: "777", roles: [], house: "Gryffindor", firstName: 5, lastName: "x", ready: true, playing: true });
      assert.equal(await env.hud.open({ playerId: 1, sessionId: "555", userId: "1", characterId: "777" }), false);
      assert.equal(env.hud.has(1), false);
    });
  });
  class HudErrorLike extends Error { constructor() { super("x"); this.code = "INTERNAL_ERROR"; } }

  describe("(j) notify", () => {
    const text = (extra = {}) => ({ type: "info", text: "Olá", ...extra });
    test("every code of the contract", async () => {
      await env.activate();
      const { notify } = env.hud.api;
      for (const bad of [0, -1, 1.5, "1", null, undefined, NaN]) assert.deepEqual(notify(bad, text()), { ok: false, code: "INVALID_PLAYER" });
      for (const bad of [null, undefined, "x", [], new Date(), { type: "info", text: "x", extra: 1 }]) assert.deepEqual(notify(1, bad), { ok: false, code: "INVALID_INPUT" });
      assert.deepEqual(notify(1, { type: "loud", text: "x" }), { ok: false, code: "INVALID_TYPE" });
      assert.deepEqual(notify(1, text({ title: "" })), { ok: false, code: "INVALID_TITLE" });
      assert.deepEqual(notify(1, text({ text: "a\nb" })), { ok: false, code: "INVALID_TEXT" });
      assert.deepEqual(notify(1, text({ durationMs: 999 })), { ok: false, code: "INVALID_DURATION" });
      assert.deepEqual(notify(2, text()), { ok: false, code: "NO_HUD" });
      assert.deepEqual(notify(1, text(), { sessionId: "999" }), { ok: false, code: "SESSION_MISMATCH" });
      assert.deepEqual(notify(1, text(), { sessionId: 555 }), { ok: false, code: "SESSION_MISMATCH" });
      assert.deepEqual(notify(1, text(), { sessionId: "555" }), { ok: true });
      assert.equal(env.named("ms-hud:toast").length, 1);
    });
    test("delivers ms resolved on the server and a per-session id, with exactly the toast fields", async () => {
      await env.activate();
      const { notify } = env.hud.api;
      await env.advance(10000);
      for (const [type, ms] of [["info", 5000], ["success", 4000], ["warning", 7000], ["error", 10000]]) notify(1, { type, text: type });
      notify(1, { type: "info", title: "Título", text: "x", durationMs: 2500 });
      const toasts = env.named("ms-hud:toast").map(m => m.payload);
      assert.deepEqual(toasts.map(x => x.ms), [5000, 4000, 7000, 10000, 2500]);
      assert.deepEqual(toasts.map(x => x.id), [1, 2, 3, 4, 5]);
      assert.deepEqual(Object.keys(toasts[4]).sort(), ["id", "ms", "text", "title", "type"]);
      assert.equal(toasts[0].title, null);
      assert.equal(toasts[4].title, "Título");
    });
    test("an info flood is rate limited per player and does not block errors; errors have their own bucket", async () => {
      await env.activate({ playerId: 1 });
      await env.activate({ playerId: 2, sessionId: "600", userId: "2", characterId: "800" });
      const { notify } = env.hud.api;
      const results = Array.from({ length: 8 }, () => notify(1, text()).code ?? "ok");
      assert.deepEqual(results, ["ok", "ok", "ok", "ok", "ok", "ok", "RATE_LIMITED", "RATE_LIMITED"]);
      assert.deepEqual(notify(1, { type: "error", text: "e" }), { ok: true });
      assert.deepEqual(notify(2, text()), { ok: true }, "another player has its own bucket");
      notify(1, { type: "error", text: "e" }); notify(1, { type: "error", text: "e" });
      assert.deepEqual(notify(1, { type: "error", text: "e" }), { ok: false, code: "RATE_LIMITED" });
      await env.advance(500);
      assert.deepEqual(notify(1, text()), { ok: true }, "refills 1 per 500 ms");
    });
    test("while opening: queue of 8, QUEUE_FULL beyond, flushed in order on the ack; items expire after 15 s", async () => {
      assert.equal(await env.hud.open(env.join()), true); // opening, not acked
      const { notify } = env.hud.api;
      for (let i = 0; i < 6; i++) assert.deepEqual(notify(1, text({ text: "t" + i })), { ok: true });
      assert.deepEqual(notify(1, { type: "error", text: "e1" }), { ok: true });
      assert.deepEqual(notify(1, { type: "error", text: "e2" }), { ok: true });
      assert.deepEqual(notify(1, { type: "error", text: "e3" }), { ok: false, code: "QUEUE_FULL" });
      assert.deepEqual(notify(1, text()), { ok: false, code: "QUEUE_FULL" });
      assert.equal(env.named("ms-hud:toast").length, 0);
      assert.equal(env.hud.opened(1), true);
      assert.deepEqual(env.named("ms-hud:toast").map(m => m.payload.text), ["t0", "t1", "t2", "t3", "t4", "t5", "e1", "e2"]);
      assert.deepEqual(env.named("ms-hud:toast").map(m => m.payload.id), [1, 2, 3, 4, 5, 6, 7, 8]);
    });
    test("queued items older than 15 s are discarded and free the queue", async () => {
      assert.equal(await env.hud.open(env.join()), true);
      const { notify } = env.hud.api;
      notify(1, text({ text: "old" })); notify(1, text({ text: "old2" }));
      await env.advance(14750);
      notify(1, text({ text: "young" }));
      await env.advance(500); // old ones are now 15.25 s old, "young" is 0.5 s
      assert.equal(env.hud.opened(1), true);
      assert.deepEqual(env.named("ms-hud:toast").map(m => m.payload.text), ["young"]);
    });
  });

  describe("(k) setMoney", () => {
    test("coalesces to one send per 250 ms with the latest value as trailing send; null hides", async () => {
      await env.activate();
      const { setMoney } = env.hud.api;
      const amounts = () => env.named("ms-hud:money").map(m => m.payload.amount);
      assert.deepEqual(setMoney(1, 100), { ok: true });
      assert.deepEqual(amounts(), [100]);
      setMoney(1, 200); setMoney(1, 300);
      assert.deepEqual(amounts(), [100]);
      await env.advance(250);
      assert.deepEqual(amounts(), [100, 300]);
      setMoney(1, 300);
      await env.advance(1000);
      assert.deepEqual(amounts(), [100, 300], "same value sends nothing");
      setMoney(1, null);
      assert.deepEqual(amounts(), [100, 300, null]);
      setMoney(1, 5); setMoney(1, null); // back to the last sent value inside the gap
      await env.advance(500);
      assert.deepEqual(amounts(), [100, 300, null]);
      assert.deepEqual(Object.keys(env.named("ms-hud:money")[0].payload), ["amount"]);
    });
    test("invalid amounts return INVALID_AMOUNT without a message", async () => {
      await env.activate();
      for (const bad of [-1, 1.5, NaN, Infinity, "5", 10n, 1_000_000_000, undefined, {}, []]) assert.deepEqual(env.hud.api.setMoney(1, bad), { ok: false, code: "INVALID_AMOUNT" });
      assert.deepEqual(env.hud.api.setMoney(0, 5), { ok: false, code: "INVALID_PLAYER" });
      assert.equal(env.named("ms-hud:money").length, 0);
      assert.deepEqual(env.hud.api.setMoney(1, 0), { ok: true });
      assert.deepEqual(env.hud.api.setMoney(1, 999_999_999), { ok: true });
    });
    test("money set before open is inside ms-hud:open; money set while opening is sent on the ack", async () => {
      const early = env.join({ playerId: 2, sessionId: "600", userId: "2", characterId: "800" });
      const opening = env.hud.open(early);
      env.hud.api.setMoney(2, 40); // session registered, open not sent yet
      await opening;
      assert.equal(env.named("ms-hud:open", 2)[0].payload.money, 40);
      assert.equal(env.named("ms-hud:money", 2).length, 0);
      assert.equal(await env.hud.open(env.join()), true);
      env.hud.api.setMoney(1, 77);
      assert.equal(env.named("ms-hud:money", 1).length, 0, "nothing before the client ack");
      env.hud.opened(1);
      assert.deepEqual(env.named("ms-hud:money", 1).map(m => m.payload), [{ amount: 77 }]);
    });
  });

  describe("(l) session guard", () => {
    test("options.sessionId mismatch returns SESSION_MISMATCH for notify and setMoney", async () => {
      await env.activate();
      assert.deepEqual(env.hud.api.setMoney(1, 5, { sessionId: "1" }), { ok: false, code: "SESSION_MISMATCH" });
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "x" }, { sessionId: "1" }), { ok: false, code: "SESSION_MISMATCH" });
      assert.deepEqual(env.hud.api.setMoney(1, 5, { sessionId: "555" }), { ok: true });
      assert.equal(env.named("ms-hud:money").length, 1);
    });
    test("a session that is no longer valid in ms-core returns NO_HUD and is closed", async () => {
      await env.activate();
      env.players.get(1).ready = false;
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "x" }), { ok: false, code: "NO_HUD" });
      assert.equal(env.hud.has(1), false);
    });
  });

  describe("(m) clock broadcast", () => {
    const clocks = () => env.named("ms-hud:clock");
    test("one identical string for every active session; new sessions get the snapshot inside open", async () => {
      await env.activate({ playerId: 1 });
      await env.activate({ playerId: 2, sessionId: "600", userId: "2", characterId: "800" });
      await env.advance(500);
      assert.equal(clocks().length, 2);
      assert.equal(clocks()[0].json, clocks()[1].json);
      assert.deepEqual(Object.keys(clocks()[0].payload), ["h", "m", "s", "scale"]);
      assert.equal(clocks()[0].payload.h, 10);
      const opened = env.join({ playerId: 3, sessionId: "700", userId: "3", characterId: "900" });
      await env.hud.open(opened);
      const snapshot = env.named("ms-hud:open", 3)[0].payload.clock;
      assert.deepEqual(Object.keys(snapshot), ["h", "m", "s", "scale"]);
      assert.equal(clocks().length, 2, "the opening session is not part of the broadcast");
    });
    test("steady state: nothing before 30 s, then the resync; a jump or a scale change broadcasts at the next second", async () => {
      await env.activate();
      await env.advance(500);
      assert.equal(clocks().length, 1);
      await env.advance(28500);
      assert.equal(clocks().length, 1);
      await env.advance(1500);
      assert.equal(clocks().length, 2);
      env.world.jump(3600);
      await env.advance(1000);
      assert.equal(clocks().length, 3);
      assert.equal(clocks().at(-1).payload.h, 11);
      env.world.rescale(5);
      await env.advance(1000);
      assert.equal(clocks().length, 4);
      assert.equal(clocks().at(-1).payload.scale, 5);
    });
    test("an invalid world reading skips the tick; no day/month/season is ever sent", async () => {
      await env.activate();
      env.world.bad = true;
      await env.advance(2000);
      assert.equal(clocks().length, 0);
      env.world.bad = false;
      await env.advance(1000);
      assert.equal(clocks().length, 1);
      assert.ok(!/day|month|season/.test(JSON.stringify(env.game.sent.map(m => m.payload))));
    });
    test("a session that becomes active gets a fresh snapshot at the next second without a global broadcast", async () => {
      await env.activate({ playerId: 1 });
      await env.advance(500);
      assert.equal(clocks().length, 1);
      const p = env.join({ playerId: 2, sessionId: "600", userId: "2", characterId: "800" });
      await env.hud.open(p);
      env.hud.opened(2);
      await env.advance(1000);
      assert.deepEqual(clocks().map(m => m.playerId), [1, 2]);
    });
  });

  describe("(n) ms-hud:opened and PAGE_TIMEOUT", () => {
    test("opened is ignored outside opening and ms:hudReady is emitted exactly once", async () => {
      assert.equal(env.hud.opened(1), false);
      const p = env.join();
      assert.equal(env.hud.opened(1), false);
      assert.equal(await env.hud.open(p), true);
      assert.equal(env.events.length, 0);
      assert.equal(env.hud.opened(1), true);
      assert.equal(env.hud.opened(1), false);
      assert.equal(env.hud.opened(1), false);
      assert.deepEqual(env.events, [{ name: "ms:hudReady", payload: { playerId: 1, sessionId: "555", userId: "1", characterId: "777" } }]);
    });
    test("opened while the open is still loading is ignored", async () => {
      const pending = deferred();
      env.repo.loadImpl = () => pending.promise;
      const opening = env.hud.open(env.join());
      await flush();
      assert.equal(env.hud.opened(1), false);
      pending.resolve(null);
      assert.equal(await opening, true);
      assert.equal(env.events.length, 0);
    });
    test("a session never acked closes with PAGE_TIMEOUT after 30 s and emits no ms:hudReady", async () => {
      assert.equal(await env.hud.open(env.join()), true);
      await env.advance(29750);
      assert.equal(env.hud.has(1), true);
      await env.advance(250);
      assert.equal(env.hud.has(1), false);
      assert.deepEqual(env.named("ms-hud:close").map(m => m.payload), [{ reason: "PAGE_TIMEOUT" }]);
      assert.equal(env.hud.opened(1), false);
      assert.deepEqual(env.events, []);
    });
    test("an acked session is never closed by the page timeout", async () => {
      await env.activate();
      await env.advance(60000);
      assert.equal(env.hud.has(1), true);
      assert.equal(env.named("ms-hud:close").length, 0);
    });
    test("ms-hud:failed closes with no message back; an invalid stage is ignored", async () => {
      await env.activate();
      assert.equal(env.hud.failed(1, { stage: "bogus" }), false);
      assert.equal(env.hud.failed(1, null), false);
      assert.equal(env.hud.has(1), true);
      assert.equal(env.hud.failed(1, { stage: "native" }), true);
      assert.equal(env.hud.has(1), false);
      assert.equal(env.named("ms-hud:close").length, 0);
      assert.equal(env.hud.failed(1, { stage: "native" }), false);
      assert.ok(env.logs.some(line => line.includes("stage=native")));
    });
  });

  describe("(p2) setHidden (whole HUD)", () => {
    test("validation: bad owner, bad flag, bad player; nothing is sent", async () => {
      await env.activate();
      const { setHidden } = env.hud.api;
      for (const o of ["", "a b", "x".repeat(65), null, 5, "a/b"]) assert.deepEqual(setHidden(1, o, true), { ok: false, code: "INVALID_OWNER" });
      for (const h of ["true", 1, null, undefined]) assert.deepEqual(setHidden(1, "a", h), { ok: false, code: "INVALID_INPUT" });
      assert.deepEqual(setHidden(0, "a", true), { ok: false, code: "INVALID_PLAYER" });
      assert.equal(env.named("ms-hud:suppress").length, 0);
    });
    test("hidden while any owner holds it; ms-hud:suppress only on a change", async () => {
      await env.activate();
      const { setHidden } = env.hud.api;
      assert.deepEqual(setHidden(1, "a", true), { ok: true });
      setHidden(1, "b", true); setHidden(1, "a", true);
      setHidden(1, "a", false); // b still holds it
      setHidden(1, "zzz", false); // never held
      assert.deepEqual(env.named("ms-hud:suppress").map(m => m.payload), [{ hidden: true }]);
      setHidden(1, "b", false);
      assert.deepEqual(env.named("ms-hud:suppress").map(m => m.payload), [{ hidden: true }, { hidden: false }]);
    });
    test("a hold taken while opening is flushed on the ack and cleared with the session", async () => {
      const payload = env.join();
      assert.equal(await env.hud.open(payload), true);
      assert.deepEqual(env.hud.api.setHidden(1, "scene", true), { ok: true });
      assert.equal(env.named("ms-hud:suppress").length, 0);
      assert.equal(env.hud.opened(1), true);
      assert.deepEqual(env.named("ms-hud:suppress").map(m => m.payload), [{ hidden: true }]);
      env.hud.sessionEnded({ sessionId: "555" });
      assert.deepEqual(env.hud.api.setHidden(1, "scene", false), { ok: false, code: "NO_HUD" });
    });
  });

  describe("(p4) toggle (/hud, 0.3.0)", () => {
    test("an active session gets one empty ms-hud:toggle per call; the server keeps no hidden state", async () => {
      await env.activate();
      assert.equal(env.hud.toggle(1), true);
      assert.equal(env.hud.toggle(1), true);
      assert.deepEqual(env.named("ms-hud:toggle", 1).map(m => m.payload), [{}, {}]);
      assert.equal(env.named("ms-hud:suppress").length, 0, "independent of setHidden");
    });
    test("nothing is sent without a session, while opening, after the end or to a stale session", async () => {
      assert.equal(env.hud.toggle(1), false);
      assert.equal(await env.hud.open(env.join()), true);
      assert.equal(env.hud.toggle(1), false, "still opening (no ack)");
      assert.equal(env.hud.opened(1), true);
      env.players.get(1).playing = false; // ms-character no longer has the character in play
      assert.equal(env.hud.toggle(1), false);
      assert.equal(env.hud.has(1), false, "the stale session is closed");
      await env.activate({ playerId: 2, sessionId: "556", userId: "2" });
      env.hud.sessionEnded({ sessionId: "556" });
      assert.equal(env.hud.toggle(2), false);
      assert.equal(env.named("ms-hud:toggle").length, 0);
    });
  });

  describe("(p3) getMoney (STORY-04.01)", () => {
    test("returns the last setMoney value, or null; never throws", async () => {
      await env.activate();
      const { getMoney, setMoney } = env.hud.api;
      assert.deepEqual(getMoney(1, { sessionId: "555" }), { ok: true, amount: null });
      setMoney(1, 150);
      assert.deepEqual(getMoney(1, { sessionId: "555" }), { ok: true, amount: 150 });
      setMoney(1, 0);
      assert.deepEqual(getMoney(1), { ok: true, amount: 0 });
      setMoney(1, null);
      assert.deepEqual(getMoney(1), { ok: true, amount: null });
    });
    test("NO_HUD without a session, SESSION_MISMATCH with another sessionId, INVALID_PLAYER, NOT_READY after stop", async () => {
      const { getMoney } = env.hud.api;
      assert.deepEqual(getMoney(1, { sessionId: "555" }), { ok: false, code: "NO_HUD" });
      await env.activate();
      assert.deepEqual(getMoney(1, { sessionId: "556" }), { ok: false, code: "SESSION_MISMATCH" });
      for (const bad of [0, "1", null, undefined, 1.5]) assert.doesNotThrow(() => getMoney(bad));
      assert.deepEqual(getMoney(0), { ok: false, code: "INVALID_PLAYER" });
      assert.doesNotThrow(() => getMoney(1, null));
      assert.doesNotThrow(() => getMoney(1, "x"));
      env.hud.stop();
      assert.deepEqual(getMoney(1), { ok: false, code: "NOT_READY" });
    });
  });

  describe("(p) setWidgetHidden (TASK-08)", () => {
    const owners = n => Array.from({ length: n }, (_, i) => "owner" + i);
    test("health and toasts are WIDGET_LOCKED, others INVALID_WIDGET, bad owner INVALID_OWNER, bad hidden INVALID_INPUT", async () => {
      await env.activate();
      const { setWidgetHidden } = env.hud.api;
      for (const w of ["health", "toasts"]) assert.deepEqual(setWidgetHidden(1, w, "a", true), { ok: false, code: "WIDGET_LOCKED" });
      for (const w of ["layout", "", null, 5, {}, "Clock"]) assert.deepEqual(setWidgetHidden(1, w, "a", true), { ok: false, code: "INVALID_WIDGET" });
      for (const o of ["", "a b", "x".repeat(65), null, 5, "a/b"]) assert.deepEqual(setWidgetHidden(1, "clock", o, true), { ok: false, code: "INVALID_OWNER" });
      for (const h of ["true", 1, null, undefined]) assert.deepEqual(setWidgetHidden(1, "clock", "a", h), { ok: false, code: "INVALID_INPUT" });
      assert.deepEqual(setWidgetHidden(0, "clock", "a", true), { ok: false, code: "INVALID_PLAYER" });
      assert.equal(env.named("ms-hud:widgets").length, 0);
    });
    test("the widget stays hidden until every owner released; ms-hud:widgets only on a change", async () => {
      await env.activate();
      const { setWidgetHidden } = env.hud.api;
      assert.deepEqual(setWidgetHidden(1, "clock", "a", true), { ok: true });
      assert.deepEqual(env.named("ms-hud:widgets").map(m => m.payload), [{ hidden: ["clock"] }]);
      setWidgetHidden(1, "clock", "b", true); setWidgetHidden(1, "clock", "a", true); // no change
      assert.equal(env.named("ms-hud:widgets").length, 1);
      setWidgetHidden(1, "clock", "a", false); // b still holds it
      assert.equal(env.named("ms-hud:widgets").length, 1);
      setWidgetHidden(1, "clock", "zzz", false); // never held: no-op
      assert.equal(env.named("ms-hud:widgets").length, 1);
      setWidgetHidden(1, "money", "a", true);
      setWidgetHidden(1, "identity", "a", true);
      setWidgetHidden(1, "clock", "b", false);
      assert.deepEqual(env.named("ms-hud:widgets").map(m => m.payload.hidden), [["clock"], ["clock", "money"], ["identity", "clock", "money"], ["identity", "money"]]);
      setWidgetHidden(1, "money", "a", false); setWidgetHidden(1, "identity", "a", false);
      assert.deepEqual(env.named("ms-hud:widgets").at(-1).payload, { hidden: [] });
    });
    test("the 17th owner is INVALID_OWNER, an existing owner may repeat and any owner may release when full", async () => {
      await env.activate();
      const { setWidgetHidden } = env.hud.api;
      for (const o of owners(16)) assert.deepEqual(setWidgetHidden(1, "money", o, true), { ok: true });
      assert.deepEqual(setWidgetHidden(1, "money", "owner16", true), { ok: false, code: "INVALID_OWNER" });
      assert.deepEqual(setWidgetHidden(1, "money", "owner3", true), { ok: true });
      assert.deepEqual(setWidgetHidden(1, "clock", "owner16", true), { ok: true }); // the limit is per widget
      assert.deepEqual(setWidgetHidden(1, "money", "owner0", false), { ok: true });
      assert.deepEqual(setWidgetHidden(1, "money", "owner16", true), { ok: true });
    });
    test("ms-hud:open carries hiddenWidgets set while opening; owners are cleared with the session", async () => {
      const payload = env.join();
      assert.equal(await env.hud.open(payload), true); // opening, not yet acked
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "money", "cut", true), { ok: true });
      assert.equal(env.named("ms-hud:widgets").length, 0); // never before the ack
      assert.equal(env.hud.opened(1), true);
      assert.deepEqual(env.named("ms-hud:widgets").map(m => m.payload), [{ hidden: ["money"] }]); // flushed on the ack
      env.hud.sessionEnded({ sessionId: "555" });
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "money", "cut", true), { ok: false, code: "NO_HUD" });
      env.game.sent.length = 0;
      env.leave(1); env.join({ sessionId: "556" });
      assert.equal(await env.hud.open({ playerId: 1, sessionId: "556", userId: "1", characterId: "777" }), true);
      assert.deepEqual(env.named("ms-hud:open")[0].payload.hiddenWidgets, []);
    });
    test("ms-hud:open lists the widgets already hidden when owners were set before the page opened", async () => {
      const payload = env.join();
      const pending = deferred();
      env.repo.loadImpl = () => pending.promise;
      const opening = env.hud.open(payload);
      await flush();
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "identity", "a", true), { ok: true });
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "clock", "b", true), { ok: true });
      pending.resolve(null);
      assert.equal(await opening, true);
      assert.deepEqual(env.named("ms-hud:open")[0].payload.hiddenWidgets, ["identity", "clock"]);
      env.hud.opened(1);
      assert.equal(env.named("ms-hud:widgets").length, 0); // already known to the page
    });
    test("session errors: NO_HUD, SESSION_MISMATCH, NOT_READY after stop", async () => {
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "clock", "a", true), { ok: false, code: "NO_HUD" });
      await env.activate();
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "clock", "a", true, { sessionId: "1" }), { ok: false, code: "SESSION_MISMATCH" });
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "clock", "a", true, { sessionId: "555" }), { ok: true });
      env.players.get(1).ready = false;
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "clock", "b", true), { ok: false, code: "NO_HUD" });
      env.hud.stop();
      assert.deepEqual(env.hud.api.setWidgetHidden(1, "clock", "a", false), { ok: false, code: "NOT_READY" });
    });
  });

  describe("(o) stop", () => {
    test("closes every session with STOPPED and the api returns NOT_READY afterwards", async () => {
      await env.activate({ playerId: 1 });
      await env.activate({ playerId: 2, sessionId: "600", userId: "2", characterId: "800" });
      assert.equal(await env.hud.open(env.join({ playerId: 3, sessionId: "700", userId: "3", characterId: "900" })), true); // still opening
      env.hud.stop();
      assert.deepEqual(env.named("ms-hud:close").map(m => [m.playerId, m.payload.reason]), [[1, "STOPPED"], [2, "STOPPED"], [3, "STOPPED"]]);
      assert.deepEqual(env.hud.api.notify(1, { type: "info", text: "x" }), { ok: false, code: "NOT_READY" });
      assert.deepEqual(env.hud.api.setMoney(1, 1), { ok: false, code: "NOT_READY" });
      assert.equal(env.hud.api.isReady(), false);
      assert.equal(await env.hud.open(env.join({ playerId: 4, sessionId: "800", userId: "3", characterId: "901" })), false);
      const count = env.game.sent.length;
      env.hud.tick(); env.hud.stop();
      assert.equal(env.game.sent.length, count);
    });
    test("an open that is awaiting its layout when stop runs sends nothing", async () => {
      const pending = deferred();
      env.repo.loadImpl = () => pending.promise;
      const opening = env.hud.open(env.join());
      await flush();
      env.hud.stop();
      pending.resolve(null);
      assert.equal(await opening, false);
      assert.equal(env.named("ms-hud:open").length, 0);
    });
  });

  describe("logs", () => {
    test("never carry notification text, amounts or layouts", async () => {
      await env.activate();
      env.hud.api.notify(1, { type: "info", text: "SECRET_TOAST_TEXT", title: "SECRET_TITLE" });
      env.hud.api.setMoney(1, 987654321);
      env.repo.saveImpl = () => Promise.reject(Object.assign(new Error("SECRET_TOAST_TEXT 987654321"), { code: "WEIRD" }));
      await env.hud.save(1, { requestId: 1, layout: custom() });
      env.hud.failed(1, { stage: "page" });
      const all = env.logs.join("\n");
      for (const secret of ["SECRET_TOAST_TEXT", "SECRET_TITLE", "987654321", "anchor", "toastDuration"]) assert.ok(!all.includes(secret), secret);
    });
  });
});
