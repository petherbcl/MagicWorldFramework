"use strict";

// Loads client/main.js in a vm sandbox with fake ArcaneMP client globals (Web, Key, Game, AvatarPreview, LocalPlayer, World, Events,
// fake timers and clock), like resources/ms-hud/test/client.test.js. No game, no database. STORY-05.01 scenarios.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const plain = value => JSON.parse(JSON.stringify(value));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), plain(expected));
const SOURCE = fs.readFileSync(path.join(__dirname, "..", "client", "main.js"), "utf8");

// "map" locked = the Map button and the pause hold of 0.9.0; without it the client is in ESC mode (see the ESC mode tests).
const SESSION = { sessionId: "s1", status: "ready", customMenu: true, lockedMenuPages: ["map"], disabledGameMenus: [], population: null };
const AVAIL = { sessionId: "s1", enabled: true, actions: { map: true, settings: true } };
const STATE = {
  v: 1, character: { name: "Elowen Ashby", house: "Ravenclaw", year: 5 }, account: { id: "1042", role: "player" }, money: 1250,
  clock: { h: 14, m: 35 }, playtime: { totalMinutes: 4325, sessionMinutes: 47 }, stats: [{ id: "lastSession", value: "2026-12-01T21:30:00.000Z" }],
};

function harness({ createView = null, previewId = 7, previewThrows = false, labels = {}, destroyViewThrows = false, emitServerThrows = false, foreign = {},
  mapCategories = ["fasttravel", "locationshogsmeade"], mapIcons = {} } = {}) {
  const calls = [], handlers = {}, viewHandlers = new Map(), keys = [], logs = [];
  let timers = [], nextTimer = 1, now = 10000, nextView = 1;
  const alive = new Set();
  const stats = { hp: 100, max: 100, kneeling: false, dead: false, throws: false, nulls: false };
  const preview = { ok: true, matchStatus: "converging", updateResult: true };
  const rec = (name, ...args) => calls.push([name, ...args]);
  const stat = value => { if (stats.throws) throw new Error("boom"); return stats.nulls ? null : value; };
  const sandbox = {
    console: { log: line => logs.push(String(line)) }, Date: { now: () => now },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.push({ id, fn, at: now + ms }); return id; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
    Events: {
      on: (name, fn) => { (handlers[name] ||= []).push(fn); },
      emit: (name, payload) => { rec("emit", name, payload); return Promise.resolve(); },
      emitServer: (name, payload) => { if (emitServerThrows && name === "ms-core:menu:open") throw new Error("boom"); rec("emitServer", name, payload); },
    },
    Web: {
      createView: (url, options) => { if (typeof createView === "function") return createView(url, options); const id = nextView++; alive.add(id); rec("createView", url, options, id); return id; },
      destroyView: id => { rec("destroyView", id); if (destroyViewThrows) throw new Error("boom"); alive.delete(id); return true; },
      focusView: (id, focused) => { rec("focusView", id, focused); return true; },
      on: (id, name, fn) => { if (!viewHandlers.has(id)) viewHandlers.set(id, {}); viewHandlers.get(id)[name] = fn; },
      emit: (id, name, payload) => { rec("webEmit", name, payload); return true; },
    },
    Key: {
      bind: (key, mode, handler) => { rec("bind", key, mode); keys.push({ key, handler }); return true; },
      unbind: (key, mode, handler) => { rec("unbind", key, mode); for (let i = keys.length - 1; i >= 0; i--) if (keys[i].key === key && (!handler || keys[i].handler === handler)) keys.splice(i, 1); return true; },
      getLabel: key => { if (key in labels) { if (labels[key] instanceof Error) throw labels[key]; return labels[key]; } return key === "escape" ? "Escape" : key.toUpperCase(); },
    },
    AvatarPreview: {
      create: options => { if (previewThrows) throw new Error("boom"); rec("pCreate", options); return previewId; },
      update: (id, options) => { rec("pUpdate", id, options); return preview.updateResult; },
      destroy: id => { rec("pDestroy", id); return true; },
      state: id => (id === 0 ? { ok: false, status: "REFUSED_TEST" } : { ok: preview.ok, match: { status: preview.matchStatus } }),
    },
    LocalPlayer: {
      stopPlayerInput: () => rec("stopInput"), restorePlayerInput: () => rec("restoreInput"),
      resetFall: () => {}, setCollision: () => true, suspendGravity: () => true, restoreGravity: () => true,
      stateInfo: { getHealth: () => stat(stats.hp), getMaxHealth: () => stat(stats.max), isNearDeathKneeling: () => stat(stats.kneeling), isDead: () => stat(stats.dead) },
    },
    Game: {
      setMenuPageEnabled: (page, on) => rec("page", page, on), setPauseMenuEnabled: on => rec("pause", on),
      setKeySwallowed: (key, on) => { rec("swallow", key, on); if (foreign.swallowThrows) throw new Error("boom"); },
      setActionScreenEnabled: () => {}, setToolWheelEnabled: () => {}, notify: () => {},
      // `foreign.pause` / `foreign.pages` model another resource keeping a hold shut (the native check then stays false).
      isPauseMenuEnabled: () => !foreign.pause, isMenuPageEnabled: page => !(foreign.pages || []).includes(page),
      pauseMenuState: () => ({ enabled: true, locked: false, holders: [] }),
    },
    World: { setAmbientPopulation: () => {}, setPopulationDensity: () => {} },
    // `mapIcons.categoriesThrows` / `mapIcons.failing` (category names whose setHidden throws) model engine failures.
    MapIcons: {
      categories: () => { rec("mapCategories"); if (mapIcons.categoriesThrows) throw new Error("boom"); return mapCategories; },
      setHidden: (target, hidden) => { rec("mapHidden", target, hidden); if ((mapIcons.failing || []).includes(target)) throw new Error("boom"); },
      reset: () => rec("mapReset"),
    },
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: "client/main.js" });
  const advance = ms => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter(timer => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      now = due.at; timers = timers.filter(timer => timer !== due); due.fn();
    }
    now = target;
  };
  const named = (...names) => calls.filter(call => names.includes(call[0]));
  const h = {
    calls, logs, stats, preview, alive, advance, named, keys,
    get timerCount() { return timers.length; },
    clear: () => { calls.length = 0; },
    // ms-core:menu:* arrive as JSON text; native events (browserLoadingFailed, ...) and local bus events as objects.
    fire: (name, payload) => (handlers[name] || []).forEach(fn => fn(typeof payload === "string" || payload === undefined || !name.startsWith("ms-core:menu:") ? payload : JSON.stringify(payload))),
    session: (value = SESSION) => (handlers["ms-core:session"] || []).forEach(fn => fn(value)),
    currentView: () => [...alive].at(-1),
    page: (name, payload, id = [...viewHandlers.keys()].at(-1)) => viewHandlers.get(id)[name](payload === undefined ? undefined : JSON.stringify(payload)),
    toPage: name => calls.filter(call => call[0] === "webEmit" && call[1] === name).map(call => call[2]),
    server: name => calls.filter(call => call[0] === "emitServer" && call[1] === name).map(call => call[2]),
    local: name => calls.filter(call => call[0] === "emit" && call[1] === name).map(call => call[2]),
    pressKey: key => { const found = keys.filter(entry => entry.key === key); assert.ok(found.length, key + " is bound"); found.forEach(entry => entry.handler()); },
    press: () => { const found = keys.find(entry => entry.key === "escape"); assert.ok(found, "escape is bound"); found.handler(); },
    names: name => calls.filter(call => call[0] === name).map(call => call.slice(1)),
    index: label => calls.findIndex(call => call.join(":").startsWith(label)),
  };
  h.ready = () => { h.session(); h.fire("ms-core:menu:availability", AVAIL); };
  h.openMenu = () => { h.ready(); h.press(); h.page("ms-menu:ready"); h.fire("ms-core:menu:state", STATE); };
  return h;
}

test("parity with 0.8.1: customMenu false has no Key.bind, no view, no menu request", () => {
  const h = harness();
  h.session({ ...SESSION, customMenu: false });
  h.fire("ms-core:menu:availability", AVAIL);
  assert.equal(h.keys.length, 0);
  assert.equal(h.named("bind", "createView").length, 0);
  assert.equal(h.server("ms-core:menu:open").length, 0);
  h.session({ ...SESSION, customMenu: undefined });
  assert.equal(h.keys.length, 0);
});

test("ESC is only bound after availability.enabled and does nothing before it", () => {
  const h = harness();
  h.session();
  assert.equal(h.keys.length, 0);
  h.fire("ms-core:menu:availability", { ...AVAIL, sessionId: "other" });
  assert.equal(h.keys.length, 0, "availability of another session is ignored");
  h.fire("ms-core:menu:availability", { ...AVAIL, enabled: false });
  assert.equal(h.keys.length, 0);
  h.fire("ms-core:menu:availability", "{ not json");
  h.fire("ms-core:menu:availability", { sessionId: "s1", enabled: "yes", actions: {} });
  assert.equal(h.keys.length, 0);
  assert.equal(h.named("createView").length, 0);
  assert.equal(h.server("ms-core:menu:open").length, 0);
  h.fire("ms-core:menu:availability", AVAIL);
  assert.equal(h.keys.length, 1);
  h.fire("ms-core:menu:availability", AVAIL);
  assert.equal(h.keys.length, 1, "bound once");
});

test("ESC opens the view (focus, zIndex 20), a hidden preview and sends exactly one ms-core:menu:open {}", () => {
  const h = harness(); h.ready(); h.clear();
  h.press();
  same(h.named("createView")[0].slice(1, 3), ["fw://resources/ms-core/client/menu/index.html", { focus: true, zIndex: 20 }]);
  const create = h.named("pCreate")[0][1];
  same(create.anchor, { view: 1, rect: { x: 0, y: 0, w: 0, h: 0, visible: false } });
  same(create.camera, { framing: "full", yaw: -15 });
  same(create.backdrop, { color: "#1A2A37", gradient: "#0F1B25", match: true });
  same(create.light, { rig: "studio" });
  same(create.world, { margin: 4 });
  same(h.server("ms-core:menu:open"), [{}]);
  h.press(); h.press();
  assert.equal(h.server("ms-core:menu:open").length, 1, "ESC during opening/open is ignored");
  assert.equal(h.named("createView").length, 1);
  assert.equal(h.local("ms:menuOpened").length, 0, "the server has not accepted yet");
});

test("ready handshake sends loading, then the validated server state, with labels and actions", () => {
  const h = harness(); h.ready(); h.press();
  assert.equal(h.toPage("ms-menu:state").length, 0, "Web.emit before ready would be lost");
  h.page("ms-menu:ready");
  let state = h.toPage("ms-menu:state").at(-1);
  assert.equal(state.load, "loading");
  assert.equal(state.character, null);
  h.fire("ms-core:menu:state", STATE);
  state = h.toPage("ms-menu:state").at(-1);
  assert.equal(state.load, "ready");
  same(state.character, { name: "Elowen Ashby", house: "Ravenclaw", year: 5 });
  same(state.account, { id: "1042", role: "player" });
  same(state.vitals, { health: { hp: 100, max: 100, downed: false, dead: false }, money: 1250, clock: { h: 14, m: 35 } });
  same(state.actions, { map: { enabled: true, keyLabel: "M" }, settings: { enabled: true, keyLabel: "Escape" } });
  assert.equal(state.pauseKeyLabel, "Escape");
  same(h.local("ms:menuOpened"), [{ sessionId: "s1" }]);
  same(h.toPage("ms-menu:preview").at(-1), { status: "ok" });
});

test("malformed server states are ignored", () => {
  const h = harness(); h.ready(); h.press(); h.page("ms-menu:ready");
  const before = h.toPage("ms-menu:state").length;
  for (const bad of [null, "{x", 5, { ...STATE, v: 2 }, { ...STATE, account: { id: "12;x", role: "player" } }, { ...STATE, money: -1 },
    { ...STATE, clock: { h: 25, m: 0 } }, { ...STATE, stats: "no" }, { ...STATE, character: { name: "", house: "x" } }]) h.fire("ms-core:menu:state", bad);
  assert.equal(h.toPage("ms-menu:state").length, before);
  assert.equal(h.local("ms:menuOpened").length, 0);
});

test("a second ESC is ignored 300 ms after a close and works afterwards", () => {
  const h = harness(); h.openMenu();
  h.page("ms-menu:close");
  h.advance(150);
  assert.equal(h.alive.size, 0);
  h.press();
  assert.equal(h.named("createView").length, 1, "within the cooldown");
  h.advance(299);
  h.press();
  assert.equal(h.named("createView").length, 1);
  h.advance(2);
  h.press();
  assert.equal(h.named("createView").length, 2);
});

test("denied closes silently with no ack, no local events and no notice", () => {
  const h = harness(); h.ready(); h.press();
  h.fire("ms-core:menu:denied", { reason: "NOT_AVAILABLE" });
  assert.equal(h.alive.size, 0);
  assert.equal(h.server("ms-core:menu:closed").length, 0);
  assert.equal(h.local("ms:menuOpened").length, 0);
  assert.equal(h.local("ms:menuClosed").length, 0);
  assert.ok(h.index("pDestroy") < h.index("destroyView"));
  h.fire("ms-core:menu:denied", { reason: "BOGUS" });
});

test("no state in 3 s gives load error and ms-menu:retry resends the request", () => {
  const h = harness(); h.ready(); h.press(); h.page("ms-menu:ready");
  h.advance(2999);
  assert.notEqual(h.toPage("ms-menu:state").at(-1).load, "error");
  h.advance(2);
  assert.equal(h.toPage("ms-menu:state").at(-1).load, "error");
  h.page("ms-menu:retry");
  assert.equal(h.server("ms-core:menu:open").length, 2);
  assert.equal(h.toPage("ms-menu:state").at(-1).load, "loading");
  h.page("ms-menu:retry");
  assert.equal(h.server("ms-core:menu:open").length, 2, "retry only from the error state");
  h.fire("ms-core:menu:state", STATE);
  assert.equal(h.toPage("ms-menu:state").at(-1).load, "ready");
  h.advance(10000);
  assert.equal(h.toPage("ms-menu:state").filter(s => s.load === "error").length, 1, "the state timer stopped");
});

test("ms-menu:hole with finite integers reaches AvatarPreview.update; malformed holes are ignored", () => {
  const h = harness(); h.openMenu(); h.clear();
  h.page("ms-menu:hole", { x: 393, y: 285, w: 311, h: 518, visible: true });
  same(h.named("pUpdate"), [["pUpdate", 7, { anchor: { view: 1, rect: { x: 393, y: 285, w: 311, h: 518, visible: true } } }]]);
  h.clear();
  for (const bad of [null, { x: 1.5, y: 0, w: 1, h: 1, visible: true }, { x: "1", y: 0, w: 1, h: 1, visible: true }, { x: 1, y: 0, w: 1, h: 1 },
    { x: -1, y: 0, w: 1, h: 1, visible: true }, { x: 1, y: 0, w: Infinity, h: 1, visible: true }, { x: 1, y: 0, w: 1, h: 1, visible: 1 }]) h.page("ms-menu:hole", bad);
  assert.equal(h.named("pUpdate").length, 0);
});

test("preview create returning 0 or throwing says unavailable REFUSED; HDR says HDR; a replaced preview says REFUSED", () => {
  let h = harness({ previewId: 0 }); h.openMenu();
  same(h.toPage("ms-menu:preview").at(-1), { status: "unavailable", reason: "REFUSED" });
  h.clear(); h.page("ms-menu:hole", { x: 1, y: 1, w: 2, h: 2, visible: true });
  assert.equal(h.named("pUpdate").length, 0, "no preview to update");
  h.page("ms-menu:close"); h.advance(150);
  assert.equal(h.named("pDestroy").length, 0);

  h = harness({ previewThrows: true }); h.openMenu();
  same(h.toPage("ms-menu:preview").at(-1), { status: "unavailable", reason: "REFUSED" });

  h = harness(); h.openMenu();
  h.preview.matchStatus = "unsupported"; h.advance(500);
  same(h.toPage("ms-menu:preview").at(-1), { status: "unavailable", reason: "HDR" });

  h = harness(); h.openMenu();
  h.preview.ok = false; h.advance(500);
  same(h.toPage("ms-menu:preview").at(-1), { status: "unavailable", reason: "REFUSED" });
  h.page("ms-menu:close"); h.advance(150);
  assert.equal(h.named("pDestroy").length, 0, "a replaced preview is not ours to destroy");
});

test("health reaches the page only on change, never with the menu closed, null keeps the last value", () => {
  const h = harness(); h.openMenu(); h.clear();
  h.advance(500);
  assert.equal(h.toPage("ms-menu:state").length, 0, "no change, nothing sent");
  h.stats.hp = 60; h.advance(500);
  same(h.toPage("ms-menu:state").at(-1).vitals.health, { hp: 60, max: 100, downed: false, dead: false });
  h.clear(); h.stats.nulls = true; h.advance(1000);
  assert.equal(h.toPage("ms-menu:state").length, 0, "null keeps the last value");
  h.stats.nulls = false; h.stats.throws = true; h.advance(1000);
  assert.equal(h.toPage("ms-menu:state").length, 0, "a throwing getter never reaches the page");
  assert.ok(h.logs.some(line => line.includes("stateInfo")));
  h.stats.throws = false; h.stats.kneeling = true; h.advance(500);
  const state = h.toPage("ms-menu:state").at(-1);
  assert.equal(state.actions.map.enabled, false);
  assert.equal(state.actions.map.reason, "DOWNED");
  h.stats.kneeling = false; h.stats.hp = 0; h.stats.dead = true; h.advance(500);
  assert.equal(h.toPage("ms-menu:state").at(-1).actions.map.reason, "BUSY");
  h.page("ms-menu:close"); h.advance(150); h.clear();
  h.stats.hp = 10; h.advance(5000);
  assert.equal(h.toPage("ms-menu:state").length, 0);
  assert.equal(h.timerCount, 0);
});

test("actions are LOCKED when the server says so and an action click gets a failed transition (hand-off is STORY-05.02)", () => {
  const h = harness(); h.ready();
  h.fire("ms-core:menu:availability", { ...AVAIL, actions: { map: false, settings: false } });
  h.press(); h.page("ms-menu:ready"); h.fire("ms-core:menu:state", STATE);
  const state = h.toPage("ms-menu:state").at(-1);
  same(state.actions.map, { enabled: false, reason: "LOCKED", keyLabel: "M" });
  h.page("ms-menu:action", { id: "map" });
  same(h.toPage("ms-menu:transition"), [{ id: "map", state: "failed" }]);
  h.page("ms-menu:action", { id: "bogus" });
  assert.equal(h.toPage("ms-menu:transition").length, 1);
  assert.equal(h.server("ms-core:menu:action").length, 0);
});

test("invalid key labels are omitted and a throwing Key.getLabel never blocks the menu", () => {
  const h = harness({ labels: { m: "a‮b", escape: new Error("boom") } }); h.openMenu();
  const state = h.toPage("ms-menu:state").at(-1);
  assert.equal(state.actions.map.keyLabel, undefined);
  assert.equal(state.pauseKeyLabel, undefined);
  assert.equal(h.alive.size, 1);
});

test("user close: closing to the page, 150 ms, then timers, preview, view, local event, ms-core:menu:closed", () => {
  const h = harness(); h.openMenu(); h.clear();
  h.page("ms-menu:close");
  assert.equal(h.toPage("ms-menu:closing").length, 1);
  assert.equal(h.named("destroyView").length, 0, "the view stays for the exit fade");
  assert.equal(h.server("ms-core:menu:closed").length, 0);
  h.advance(149);
  assert.equal(h.named("destroyView").length, 0);
  h.advance(1);
  const order = ["webEmit:ms-menu:closing", "pDestroy", "destroyView", "emit:ms:menuClosed", "emitServer:ms-core:menu:closed"].map(h.index);
  assert.ok(order.every(i => i >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "teardown order");
  same(h.local("ms:menuClosed"), [{ sessionId: "s1", reason: "USER", action: null }]);
  same(h.server("ms-core:menu:closed"), [{ reason: "USER" }]);
  assert.equal(h.timerCount, 0);
  h.page("ms-menu:close");
  assert.equal(h.named("destroyView").length, 1, "idempotent");
});

test("every exit tears down once: preview before view, local events once, nothing throws", () => {
  const exits = {
    "server close SESSION_LOST": h => h.fire("ms-core:menu:close", { reason: "SESSION_LOST" }),
    "server close TIMEOUT": h => h.fire("ms-core:menu:close", { reason: "TIMEOUT" }),
    "server close STOPPED": h => h.fire("ms-core:menu:close", { reason: "STOPPED" }),
    "session not ready": h => h.session({ ...SESSION, status: "checkingAccess" }),
    "session customMenu off": h => h.session({ ...SESSION, customMenu: false }),
    "session of another id": h => h.session({ ...SESSION, sessionId: "s2" }),
    "worldReady": h => h.fire("worldReady"),
    "browserLoadingFailed": h => h.fire("browserLoadingFailed", { viewId: 1, isMainFrame: true }),
    "resourceStop": h => h.fire("resourceStop", "ms-core"),
    "max open": h => h.advance(10 * 60 * 1000 + 200),
  };
  for (const [label, exit] of Object.entries(exits)) {
    const h = harness(); h.openMenu(); h.clear();
    exit(h); h.advance(200);
    assert.ok(h.named("destroyView").some(call => call[1] === 1), label + ": menu view destroyed");
    assert.equal(h.named("pDestroy").length, 1, label + ": preview destroyed");
    assert.ok(h.index("pDestroy") < h.index("destroyView"), label + ": preview before view");
    assert.equal(h.local("ms:menuClosed").length, 1, label + ": one local closed");
    assert.equal(h.timerCount, 0, label + ": no timers left");
    assert.ok(h.server("ms-core:menu:closed").length <= 1, label);
  }
});

test("server-driven exits do not ack; client-driven exits send the exact wire reason", () => {
  const wire = (label, exit, expected) => {
    const h = harness(); h.openMenu(); h.clear(); exit(h); h.advance(200);
    same(h.server("ms-core:menu:closed"), expected === null ? [] : [{ reason: expected }]);
  };
  wire("close", h => h.fire("ms-core:menu:close", { reason: "TIMEOUT" }), null);
  wire("session", h => h.session({ ...SESSION, status: "waitingForWorld" }), null);
  wire("world", h => h.fire("worldReady"), "WORLD_CHANGED");
  wire("failed", h => h.fire("browserLoadingFailed", { viewId: 1 }), "PAGE_FAILED");
  wire("stop", h => h.fire("resourceStop", "ms-core"), "CLIENT_ERROR");
  wire("max", h => h.advance(10 * 60 * 1000), "CLIENT_ERROR");
});

test("watchdog: 10 s without ms-menu:ready closes with PAGE_FAILED; ready cancels it", () => {
  let h = harness(); h.ready(); h.press();
  h.advance(9999); assert.equal(h.alive.size, 1);
  h.advance(2);
  assert.equal(h.alive.size, 0);
  same(h.server("ms-core:menu:closed"), [{ reason: "PAGE_FAILED" }]);
  h = harness(); h.ready(); h.press(); h.page("ms-menu:ready");
  h.advance(60000);
  assert.equal(h.alive.size, 1);
});

test("browserLoadingFailed of another view or a sub-frame is ignored", () => {
  const h = harness(); h.openMenu();
  h.fire("browserLoadingFailed", { viewId: 99, isMainFrame: true });
  h.fire("browserLoadingFailed", { viewId: 1, isMainFrame: false });
  h.fire("browserLoadingFailed", null);
  assert.equal(h.alive.size, 1);
});

test("a throwing native call never escapes and a guarded error tears everything down", () => {
  const h = harness({ destroyViewThrows: true }); h.openMenu(); h.clear();
  assert.doesNotThrow(() => h.fire("ms-core:menu:close", { reason: "STOPPED" }));
  assert.equal(h.named("pDestroy").length, 1);
  assert.ok(h.named("focusView").some(c => c[2] === false), "focus released when destroyView fails");
  assert.equal(h.local("ms:menuClosed").length, 1);

  // A throw inside a guarded handler (the request to the server) tears the menu down and never escapes.
  const g = harness({ emitServerThrows: true }); g.ready();
  assert.doesNotThrow(() => g.press());
  assert.equal(g.alive.size, 0);
  assert.equal(g.named("pDestroy").length, 1);
  assert.ok(g.index("pDestroy") < g.index("destroyView"));
  assert.ok(g.logs.some(line => line.includes("crashed")));
});
test("a ms-core:session in the middle of an open menu does not close it", () => {
  const h = harness(); h.openMenu();
  h.session(); h.session({ ...SESSION, lockedMenuPages: ["map"] });
  assert.equal(h.alive.size, 1);
  h.fire("ms-core:menu:availability", { ...AVAIL, actions: { map: false, settings: true } });
  assert.equal(h.toPage("ms-menu:state").at(-1).actions.map.reason, "LOCKED");
});

test("ESC unbinds on session loss and rebinds with the next availability", () => {
  const h = harness(); h.ready();
  h.session({ ...SESSION, status: "checkingAccess" });
  assert.equal(h.keys.length, 0);
  h.session(); h.fire("ms-core:menu:availability", AVAIL);
  assert.equal(h.keys.length, 1);
  h.fire("resourceStop", "other");
  assert.equal(h.keys.length, 1, "another resource stopping changes nothing");
  h.fire("resourceStop", "ms-core");
  assert.equal(h.keys.length, 0);
});

test("local events: ms:menuQuery is answered with ms:menuState { open }, also at start", () => {
  const h = harness();
  same(h.local("ms:menuState"), [{ open: false }]);
  h.openMenu(); h.clear();
  h.fire("ms:menuQuery");
  same(h.local("ms:menuState"), [{ open: true }]);
  h.page("ms-menu:close"); h.advance(150); h.clear();
  h.fire("ms:menuQuery");
  same(h.local("ms:menuState"), [{ open: false }]);
});

test("a view that cannot be created sends nothing to the server", () => {
  const h = harness({ createView: () => { throw new Error("boom"); } });
  h.ready();
  assert.doesNotThrow(() => h.press());
  assert.equal(h.server("ms-core:menu:open").length, 0);
  const g = harness({ createView: () => undefined });
  g.ready(); g.press();
  assert.equal(g.server("ms-core:menu:open").length, 0);
});

test("the existing login flow is untouched: a not-ready session still creates the login page", () => {
  const h = harness();
  h.session({ ...SESSION, status: "registering", customMenu: true });
  same(h.named("createView")[0].slice(1, 3), ["fw://resources/ms-core/client/ui/index.html", { focus: true }]);
  assert.equal(h.keys.length, 0);
});

// ---- STORY-05.02: single holds controller and Map/Settings hand-off ---------------------------------------------------------------
const HELD = { ...SESSION, lockedMenuPages: ["map", "quests"], disabledGameMenus: [] };
const lastOf = (h, name, ...rest) => h.calls.filter(c => c[0] === name && rest.every((v, i) => c[i + 1] === v)).at(-1);
const pauseCalls = h => h.names("pause").map(c => c[0]);
function openWith(session, opts) {
  const h = harness(opts); h.session(session); h.fire("ms-core:menu:availability", { ...AVAIL, sessionId: session.sessionId });
  h.press(); h.page("ms-menu:ready"); h.fire("ms-core:menu:state", STATE); h.clear();
  return h;
}

test("holds: with customMenu the pause hold is on in every phase, with it off the holds are exactly the old ones", () => {
  const h = harness();
  for (const status of ["registering", "checkingAccess", "waitingForWorld", "ready"]) h.session({ ...SESSION, status });
  assert.deepEqual(pauseCalls(h), [false, false, false, false]);
  const off = harness();
  off.session({ ...SESSION, customMenu: false, status: "registering" });
  off.session({ ...SESSION, customMenu: false, disabledGameMenus: ["pauseMenu"] });
  assert.deepEqual(pauseCalls(off), [true, false]);
});

test("click Map: releases pause and the page hold, verifies, ready transition, ACTION close, native key bound", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" });
  same(h.names("pause"), [[true]]);
  same(h.names("page"), [["map", true]]);
  same(h.server("ms-core:menu:action"), [{ id: "map", keyLabel: "M" }]);
  same(h.toPage("ms-menu:transition"), [{ id: "map", state: "ready", keyLabel: "M" }]);
  assert.ok(h.named("bind").some(c => c[1] === "m"));
  h.advance(150);
  same(h.server("ms-core:menu:closed"), [{ reason: "ACTION" }]);
  same(h.local("ms:menuClosed"), [{ sessionId: "s1", reason: "ACTION", action: "map" }]);
});

test("click Settings: only the pause hold (page not kept by ms-core), ESC is the native key and is not rebound", () => {
  const h = openWith({ ...SESSION, lockedMenuPages: [] });
  h.page("ms-menu:action", { id: "settings" });
  same(h.names("pause"), [[true]]);
  assert.equal(h.names("page").length, 0);
  assert.equal(h.named("bind").length, 0);
  same(h.server("ms-core:menu:action"), [{ id: "settings", keyLabel: "Escape" }]);
});

test("a foreign hold makes the click fail: everything held again, the menu stays open", () => {
  for (const foreign of [{ pause: true }, { pages: ["map"] }]) {
    const h = openWith(HELD, { foreign });
    h.page("ms-menu:action", { id: "map" });
    same(h.toPage("ms-menu:transition"), [{ id: "map", state: "failed" }]);
    assert.equal(lastOf(h, "pause")[1], false);
    assert.equal(lastOf(h, "page", "map")[2], false);
    assert.equal(h.server("ms-core:menu:action").length, 0);
    assert.equal(h.alive.size, 1, "not closed");
    assert.equal(h.server("ms-core:menu:closed").length, 0);
    h.page("ms-menu:action", { id: "map" });   // not stuck in hand-off: a new attempt runs
    assert.equal(h.toPage("ms-menu:transition").length, 2);
  }
});

test("pauseMenu already in MS_DISABLED_GAME_MENUS: the menu wins, actions LOCKED, the hold never lifts", () => {
  const h = openWith({ ...HELD, disabledGameMenus: ["pauseMenu"] });
  h.page("ms-menu:action", { id: "map" });
  same(h.toPage("ms-menu:transition"), [{ id: "map", state: "failed" }]);
  assert.equal(h.names("pause").length, 0);
  assert.equal(h.names("page").length, 0);
});

test("re-hold 600 ms after the first native key press, once, restoring exactly what was released", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" }); h.advance(150); h.clear();
  h.advance(5000);
  assert.equal(h.names("pause").length, 0, "no re-hold before the press");
  h.pressKey("m"); h.pressKey("m");
  h.advance(599); assert.equal(h.names("pause").length, 0);
  h.advance(1);
  same(h.names("pause"), [[false]]);
  same(h.names("page"), [["map", false]]);
  assert.ok(h.named("unbind").some(c => c[1] === "m"));
  h.advance(20000);
  assert.equal(h.names("pause").length, 1, "idempotent");
  assert.equal(h.timerCount, 0);
});

test("re-hold after the 10 s window without a press", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" }); h.advance(150); h.clear();
  h.advance(9849); assert.equal(h.names("pause").length, 0, "window runs from the click");
  h.advance(1);
  same(h.names("pause"), [[false]]);
  assert.ok(h.named("unbind").some(c => c[1] === "m"));
});

test("re-hold on every other exit and only once", () => {
  const exits = {
    "session lost": h => h.session({ ...HELD, status: "checkingAccess" }),
    "other session": h => h.session({ ...HELD, sessionId: "s2" }),
    "server close": h => h.fire("ms-core:menu:close", { reason: "SESSION_LOST" }),
    "worldReady": h => h.fire("worldReady"),
    "resourceStop": h => h.fire("resourceStop", "ms-core"),
  };
  for (const [label, exit] of Object.entries(exits)) {
    const h = openWith(HELD);
    h.page("ms-menu:action", { id: "map" }); h.advance(150); h.clear();
    exit(h); h.advance(20000);
    assert.ok(h.names("pause").length >= 1, label + ": re-held");
    assert.equal(h.names("pause").filter(c => c[0] === false).length, 1, label + ": exactly one re-hold");
    assert.ok(h.named("unbind").some(c => c[1] === "m"), label + ": native key unbound");
    assert.equal(h.timerCount, 0, label + ": no timers left");
  }
});

test("a ms-core:session in the middle of the hand-off does not lock the menu again before the re-hold", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" }); h.advance(150); h.clear();
  h.session(HELD); h.session({ ...HELD, lockedMenuPages: ["map", "quests", "mail"] });
  assert.ok(pauseCalls(h).every(v => v === true), "pause stays released");
  assert.ok(!h.names("page").some(c => c[0] === "map" && c[1] === false), "map page stays released");
  assert.ok(h.names("page").some(c => c[0] === "mail" && c[1] === false), "other pages still follow the payload");
  h.pressKey("m"); h.advance(600);
  assert.equal(lastOf(h, "pause")[1], false);
  assert.equal(lastOf(h, "page", "map")[2], false);
});

test("ESC during the hand-off does not open the menu; swallowNextEscape eats one ESC for 120 s", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" }); h.advance(150); h.clear();
  h.press();
  assert.equal(h.named("createView").length, 0);
  h.pressKey("m"); h.advance(600);
  h.press();   // the ESC that closes the native menu
  assert.equal(h.named("createView").length, 0, "swallowed");
  h.press();
  assert.equal(h.named("createView").length, 1, "only one is swallowed");
});

test("swallowNextEscape expires after 120 s", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" }); h.advance(150);
  h.pressKey("m"); h.advance(600);
  h.advance(120000); h.clear();
  h.press();
  assert.equal(h.named("createView").length, 1);
});

test("Settings: the ESC press is the native key, then ESC is swallowed once", () => {
  const h = openWith({ ...SESSION, lockedMenuPages: [] });
  h.page("ms-menu:action", { id: "settings" }); h.advance(150); h.clear();
  h.press(); h.advance(600);
  same(h.names("pause"), [[false]]);
  h.press();
  assert.equal(h.named("createView").length, 0);
  h.press();
  assert.equal(h.named("createView").length, 1);
});

test("an action click during a hand-off, a closing menu or a dead state is ignored or failed, never doubled", () => {
  const h = openWith(HELD);
  h.page("ms-menu:action", { id: "map" });
  h.page("ms-menu:action", { id: "settings" });   // during the 150 ms fade
  assert.equal(h.server("ms-core:menu:action").length, 1);
  assert.equal(h.names("pause").length, 1);
});

test("a throwing Game.setPauseMenuEnabled fails the hand-off and never escapes", () => {
  const h = harness(); h.session(HELD);
  h.fire("ms-core:menu:availability", AVAIL); h.press(); h.page("ms-menu:ready"); h.fire("ms-core:menu:state", STATE);
  assert.doesNotThrow(() => h.page("ms-menu:action", { id: "map" }));
});

// ---- ESC mode (ms-core 0.11.0): "map" not in MS_LOCKED_MENU_PAGES keeps M with the game --------------------------------------------
const FREE = { ...SESSION, lockedMenuPages: [] };
const swallowCalls = h => h.names("swallow").map(c => c.join(":"));

test("ESC mode: availability swallows ESC instead of the pause hold, the Map button is hidden and M is never bound", () => {
  const h = harness();
  h.session(FREE);
  assert.deepEqual(pauseCalls(h), [false], "the pause hold of 0.9.0 until the menu is available");
  assert.equal(h.names("swallow").length, 0);
  h.clear(); h.fire("ms-core:menu:availability", { ...AVAIL, actions: { map: false, settings: true } });
  assert.deepEqual(swallowCalls(h), ["escape:true"]);
  assert.deepEqual(pauseCalls(h), [true], "M (and the native map) back to the game");
  h.session(FREE);   // repeated payloads keep it
  assert.deepEqual(swallowCalls(h), ["escape:true"]);
  assert.equal(pauseCalls(h).at(-1), true);
  h.press(); h.page("ms-menu:ready"); h.fire("ms-core:menu:state", STATE);
  const state = h.toPage("ms-menu:state").at(-1);
  same(state.actions, { map: { enabled: false, hidden: true }, settings: { enabled: true, keyLabel: "Escape" } });
  h.clear(); h.page("ms-menu:action", { id: "map" });
  same(h.toPage("ms-menu:transition"), [{ id: "map", state: "failed" }]);
  assert.equal(h.names("pause", "swallow", "bind").length, 0);
  assert.ok(!h.keys.some(entry => entry.key === "m"));
});

test("ESC mode ends with the session, with map locked again or pauseMenu disabled, and on resource stop", () => {
  const exits = {
    "session lost": h => h.session({ ...FREE, status: "checkingAccess" }),
    "map locked": h => h.session(SESSION),
    "pauseMenu disabled": h => h.session({ ...FREE, disabledGameMenus: ["pauseMenu"] }),
    "unavailable": h => h.fire("ms-core:menu:availability", { ...AVAIL, enabled: false }),
    "resourceStop": h => h.fire("resourceStop", "ms-core"),
  };
  for (const [label, exit] of Object.entries(exits)) {
    const h = harness(); h.session(FREE); h.fire("ms-core:menu:availability", AVAIL); h.clear();
    exit(h);
    assert.deepEqual(swallowCalls(h), ["escape:false"], label + ": ESC given back once");
    if (label !== "resourceStop") assert.equal(pauseCalls(h).at(-1), false, label + ": pause hold again");
  }
});

test("ESC mode Settings: ESC goes back to the game, the pause hold follows the press, the next ESC or M restores ESC mode", () => {
  for (const next of ["escape", "m"]) {
    const h = openWith(FREE);
    h.page("ms-menu:action", { id: "settings" });
    assert.deepEqual(swallowCalls(h), ["escape:false"]);
    assert.deepEqual(pauseCalls(h), [true]);
    same(h.server("ms-core:menu:action"), [{ id: "settings", keyLabel: "Escape" }]);
    h.advance(150); h.clear();
    h.press(); h.advance(600);   // the native key: the game opens its pause menu
    assert.deepEqual(pauseCalls(h), [false], "held so ESC closes the native menu (S2)");
    assert.equal(h.names("swallow").length, 0, "ESC still reaches the game");
    assert.ok(h.named("bind").some(c => c[1] === "m"));
    h.clear();
    if (next === "escape") h.press(); else h.pressKey("m");
    assert.deepEqual(swallowCalls(h), ["escape:true"], next);
    assert.deepEqual(pauseCalls(h), [true], next);
    assert.ok(h.named("unbind").some(c => c[1] === "m"), next);
    assert.equal(h.named("createView").length, 0, next + ": that key never opens our menu");
    h.press();
    assert.equal(h.named("createView").length, 1, next + ": the ESC after it opens our menu (M clears swallowNextEscape)");
  }
});

test("ESC mode Settings without a press: the window ends the hand-off straight back to ESC mode", () => {
  const h = openWith(FREE);
  h.page("ms-menu:action", { id: "settings" }); h.clear();
  h.advance(10000);
  assert.deepEqual(swallowCalls(h), ["escape:true"]);
  assert.deepEqual(pauseCalls(h), [true]);
  assert.ok(!h.keys.some(entry => entry.key === "m"));
});

test("ESC mode: a throwing Game.setKeySwallowed falls back to the pause hold and never escapes", () => {
  const h = harness({ foreign: { swallowThrows: true } });
  assert.doesNotThrow(() => { h.session(FREE); h.fire("ms-core:menu:availability", AVAIL); });
  assert.equal(pauseCalls(h).at(-1), false, "ESC must not open the native menu and ours at once");
  h.press();
  assert.equal(h.named("createView").length, 1, "the menu still opens");
});

// ---- Native map icons (MS_HIDE_NATIVE_MAP_ICONS, ms-core 0.11.0) ----------------------------------------------------------------
test("map icons: flag off (or missing) never touches MapIcons", () => {
  const h = harness();
  h.session({ ...SESSION, hideNativeMapIcons: false });
  h.session(SESSION);
  same(h.named("mapCategories", "mapHidden", "mapReset"), []);
});
test("map icons: flag on hides every category once, also before ready, and repeated payloads do not repeat it", () => {
  const h = harness();
  h.session({ ...SESSION, status: "registering", hideNativeMapIcons: true });
  same(h.names("mapHidden"), [["fasttravel", true], ["locationshogsmeade", true]]);
  h.clear();
  h.session({ ...SESSION, hideNativeMapIcons: true });
  same(h.names("mapHidden"), []);
});
test("map icons: a later payload with the flag off gives back exactly what was hidden", () => {
  const h = harness();
  h.session({ ...SESSION, hideNativeMapIcons: true });
  h.clear();
  h.session({ ...SESSION, hideNativeMapIcons: false });
  same(h.names("mapHidden"), [["fasttravel", false], ["locationshogsmeade", false]]);
  h.clear();
  h.session({ ...SESSION, hideNativeMapIcons: false });
  same(h.named("mapCategories", "mapHidden"), []);
});
test("map icons: failures are logged, never block the session flow, and a failed category is retried on the next payload", () => {
  const broken = harness({ mapIcons: { categoriesThrows: true } });
  broken.session({ ...SESSION, hideNativeMapIcons: true });
  assert.ok(broken.logs.some(line => line.includes("map icon categories failed")));
  assert.ok(broken.names("restoreInput").length > 0);
  const failing = { failing: ["fasttravel"] };
  const h = harness({ mapIcons: failing });
  h.session({ ...SESSION, hideNativeMapIcons: true });
  assert.ok(h.logs.some(line => line.includes("'fasttravel' hide failed")));
  failing.failing = [];
  h.clear();
  h.session({ ...SESSION, hideNativeMapIcons: true });
  same(h.names("mapHidden"), [["fasttravel", true]]);
});
test("map icons: resource stop resets this resource's rules; another resource's stop does not", () => {
  const h = harness();
  h.session({ ...SESSION, hideNativeMapIcons: true });
  h.fire("resourceStop", "other");
  same(h.named("mapReset"), []);
  h.fire("resourceStop", "ms-core");
  same(h.named("mapReset"), [["mapReset"]]);
});
