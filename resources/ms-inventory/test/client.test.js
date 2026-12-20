"use strict";

// Loads client/main.js in a vm sandbox with fake ArcaneMP client globals (Events, Web, Hud, Key, Game, World, Exports with a fake ms-core
// Points). No game, no database. Scenarios of STORY-06.01 plus the facts of docs/ms-inventory-runtime-findings.md. Nothing here proves
// in-game behaviour: the client side stays unverified until the 08.01 checklist.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "client", "main.js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), plain(expected));

const ITEM = { name: "potion", label: "Poção de Wiggenweld", description: "Cura.", weight: 120, stack: true, kind: "item", image: "potion.svg", usable: true, actions: [{ id: "drink", label: "Beber" }] };
const GEAR = { name: "cloak", label: "Capa", description: "", weight: 900, stack: false, kind: "gear", image: "cloak.webp", usable: false, actions: [], gearSlot: "Back", hooded: true, rarity: "rare" };
const CATALOG = { hash: "h1", items: [ITEM, GEAR], openKey: "i", distances: { interact: 300, give: 300, search: 300 } };
const OPENED = { player: { slots: 50, maxWeight: 30000, items: [{ slot: 1, name: "potion", count: 2, metadata: {} }], equipment: {}, rev: 1 }, secondary: null };
const STASH = { key: "stash:vault", kind: "stash", label: "Cofre", x: 100, y: 200, z: 300, radius: 200 };
const DROP = { key: "drop:abc", kind: "drop", label: "Pertences", x: 110, y: 200, z: 300, radius: 200 };

function harness({ createView = true, focusTrue = true, focusFalse = true, labels = {}, points = true, locked = false, spawnFailed = false, hood = true } = {}) {
  const calls = [], handlers = {}, viewHandlers = new Map(), bound = [], logs = [], pointList = [];
  let timers = [], nextTimer = 1, now = 1000, nextView = 1;
  const state = { locked, spawnFailed, points, emitThrows: false };
  const rec = (name, ...args) => calls.push([name, ...args]);
  const sandbox = {
    console: { log: line => logs.push(String(line)) }, Date: { now: () => now },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.push({ id, fn, at: now + ms }); return id; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
    Events: { on: (name, fn) => { handlers[name] = fn; },
      emitServer: (name, payload) => { if (state.emitThrows) throw new Error("boom"); rec("emitServer", name, payload); } },
    Web: {
      createView: (url, options) => { if (createView === "throw") throw new Error("boom"); if (!createView) return undefined; const id = nextView++; rec("createView", url, options, id); return id; },
      destroyView: id => { rec("destroyView", id); return true; },
      focusView: (id, focused) => { rec("focusView", id, focused); return focused ? focusTrue : focusFalse; },
      on: (id, name, fn) => { if (!viewHandlers.has(id)) viewHandlers.set(id, {}); viewHandlers.get(id)[name] = fn; },
      emit: (id, name, payload) => { rec("emit", name, payload); return true; },
    },
    Hud: { showPrompt: (...args) => rec("showPrompt", ...args), hidePrompt: () => rec("hidePrompt") },
    Key: {
      bind: (key, mode, handler) => { rec("bind", key, mode); bound.push({ key, handler }); return true; },
      unbind: (key, mode, handler) => { rec("unbind", key, mode, handler !== undefined); for (let i = bound.length - 1; i >= 0; i--) if (bound[i].key === key && (!handler || bound[i].handler === handler)) bound.splice(i, 1); return true; },
      getLabel: key => { const v = key in labels ? labels[key] : key.toUpperCase(); if (v instanceof Error) throw v; return v; },
    },
    Game: { areControlsLocked: () => { if (state.locked === "throw") throw new Error("boom"); return state.locked; } },
    World: { worldObjectState: id => { rec("worldObjectState", id); return state.spawnFailed ? { spawnFailed: true } : { spawnFailed: false }; } },
    LocalPlayer: { setHood: up => { if (hood === "throw") throw new Error("boom"); rec("setHood", up); return hood; } },
    Exports: { get: (resource, name) => {
      rec("exportsGet", resource, name);
      if (resource !== "ms-core" || name !== "Points" || !state.points) return undefined;
      return { add: options => {
        const point = { id: pointList.length + 1, inside: false, currentDistance: null, data: options.data, removed: 0, remove() { point.removed++; return true; } };
        pointList.push({ options, point });
        rec("pointAdd", options.coords, options.distance, options.resource);
        return point;
      } };
    } },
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
  const server = name => calls.filter(call => call[0] === "emitServer" && call[1] === name).map(call => call[2]);
  const toPage = name => calls.filter(call => call[0] === "emit" && call[1] === name).map(call => call[2]);
  const currentView = () => [...viewHandlers.keys()].at(-1);
  const h = { calls, logs, state, handlers, advance, named, server, toPage, bound, pointList,
    get timerCount() { return timers.length; },
    clear: () => { calls.length = 0; },
    emit: (name, payload) => handlers[name](typeof payload === "string" || payload === undefined ? payload : JSON.stringify(payload)),
    native: (name, payload) => handlers[name](payload),
    page: (name, payload, id = currentView()) => viewHandlers.get(id)[name](payload === undefined ? undefined : JSON.stringify(payload)),
    pageHandler: name => viewHandlers.get(currentView())?.[name],
    ready: () => h.page("ready"),
    catalog: (payload = CATALOG) => h.emit("ms-inventory:catalog", payload),
    boot: (payload = CATALOG) => { h.catalog(payload); h.ready(); },
    open: (payload = OPENED) => h.emit("ms-inventory:opened", payload),
    press: key => { const found = bound.find(entry => entry.key === key); assert.ok(found, "key " + key + " is bound"); found.handler(); },
    names: name => calls.filter(call => call[0] === name).map(call => call.slice(1)),
    enter: (index, distance = 100) => { const { options, point } = pointList[index]; point.inside = true; point.currentDistance = distance; options.onEnter(point); },
    near: (index, distance) => { const { options, point } = pointList[index]; if (distance !== undefined) point.currentDistance = distance; options.nearby(point); },
    leave: index => { const { options, point } = pointList[index]; point.inside = false; options.onExit(point); },
  };
  return h;
}

// ---- Scenarios ------------------------------------------------------------------------------------------------------------------

test("startup binds nothing and creates no view until a valid catalog arrives", () => {
  const h = harness();
  assert.equal(h.bound.length, 0);
  assert.equal(h.named("createView", "bind").length, 0);
  h.catalog();
  assert.equal(h.bound.length, 1);
  assert.equal(h.names("createView").length, 1);
  assert.equal(h.names("createView")[0][0], "fw://resources/ms-inventory/client/ui/index.html");
  same(h.names("createView")[0][1], { focus: false, zIndex: 20 });
});

test("open key: the catalog's openKey opens the inventory and nothing else does (f6)", () => {
  const h = harness();
  h.boot({ ...CATALOG, openKey: "f6" });
  same(h.names("bind"), [["f6", "down"]]);
  h.clear();
  h.press("f6");
  same(h.server("ms-inventory:open"), [{}]);
});

test("before any valid catalog arrives pressing the default key sends nothing (no binding exists)", () => {
  const h = harness();
  assert.equal(h.bound.length, 0);
  assert.equal(h.server("ms-inventory:open").length, 0);
});

test("the catalog gives the label (Key.getLabel as returned) and the distances to the page", () => {
  const h = harness({ labels: { numpad1: "Numpad 1", lshift: "Left Shift" } });
  h.boot({ ...CATALOG, openKey: "numpad1", distances: { interact: 400, give: 350, search: 300 }, house: "Slytherin" });
  const [catalog] = h.toPage("catalog");
  assert.equal(catalog.openKey, "numpad1");
  assert.equal(catalog.openKeyLabel, "Numpad 1");
  same(catalog.distances, { interact: 400, give: 350, search: 300 });
  assert.equal(catalog.house, "Slytherin");
  assert.equal(catalog.hash, "h1");
  assert.equal(catalog.items.length, 2);
  assert.equal(catalog.items[1].hooded, true);
  assert.equal(catalog.items[1].gearSlot, "Back");
});

test("a new catalog with another key rebinds: the old binding is removed, the new one fires", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.catalog({ ...CATALOG, hash: "h2", openKey: "f6" });
  assert.deepEqual(h.bound.map(entry => entry.key), ["f6"]);
  h.press("f6");
  assert.equal(h.server("ms-inventory:open").length, 1);
  // the same key again does not rebind
  h.clear();
  h.catalog({ ...CATALOG, hash: "h3", openKey: "f6" });
  assert.equal(h.names("bind").length, 0);
  assert.equal(h.toPage("catalog").length, 1);
});

test("a catalog with a missing, non-string or malformed openKey, or unknown keys, is ignored and the binding is unchanged", () => {
  const h = harness();
  h.boot({ ...CATALOG, openKey: "f6" });
  h.clear();
  const { openKey, ...noKey } = CATALOG;
  const bad = [noKey, { ...CATALOG, openKey: 5 }, { ...CATALOG, openKey: "" }, { ...CATALOG, openKey: "Left Shift" }, { ...CATALOG, openKey: "x".repeat(40) },
    { ...CATALOG, extra: 1 }, { ...CATALOG, distances: { interact: 300, give: 300 } }, { ...CATALOG, distances: { interact: 300, give: 300, search: 300, more: 1 } },
    { ...CATALOG, distances: { interact: "300", give: 300, search: 300 } }, { ...CATALOG, items: "nope" }, { ...CATALOG, items: [{ ...ITEM, image: "../x.png" }] },
    { ...CATALOG, items: [{ ...ITEM, weight: -1 }] }, { ...CATALOG, house: "no way!" }, "{", "[]", "null", "42"];
  for (const payload of bad) assert.doesNotThrow(() => h.catalog(payload));
  assert.equal(h.named("bind", "unbind", "emit").length, 0);
  assert.deepEqual(h.bound.map(entry => entry.key), ["f6"]);
});

test("an unknown key on a catalog row is dropped, an invalid known field rejects the catalog", () => {
  const h = harness();
  h.catalog({ ...CATALOG, items: [{ ...ITEM, secret: "x" }] });
  h.ready();
  assert.equal("secret" in h.toPage("catalog")[0].items[0], false);
});

test("the key is ignored while a consent request is pending, and works again after the answer (P16)", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:search:prompt", { requestId: "r-1", ms: 15000 });
  h.clear();
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 0);
  h.page("search:answer", { requestId: "r-1", accept: false });
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 1);
});

test("the key works again when the consent request expires locally", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:search:prompt", { requestId: 7, ms: 15000 });
  h.advance(14000);
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 0);
  h.advance(1500);
  same(h.names("focusView"), [[1, true], [1, false]], "the focus is given back at the expiry");
  h.clear();
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 1);
});

test("the key sends one open request at a time and does nothing while the inventory is open or the controls are locked", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.press("i"); h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 1);
  h.advance(2100);
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 2);
  h.open();
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 2);
  const locked = harness({ locked: true });
  locked.boot();
  locked.press("i");
  assert.equal(locked.server("ms-inventory:open").length, 0);
  const unreadable = harness({ locked: "throw" });
  unreadable.boot();
  unreadable.press("i");
  assert.equal(unreadable.server("ms-inventory:open").length, 1, "an unreadable lock state must not lock the key");
});

test("opened is forwarded and takes the focus once the page is ready; closed gives it back", () => {
  const h = harness();
  h.catalog();
  h.open();                                   // the page is not ready: queued, no focus yet
  assert.equal(h.names("focusView").length, 0);
  h.ready();
  same(h.names("focusView"), [[1, true]]);
  const order = h.calls.filter(call => call[0] === "emit").map(call => call[1]);
  assert.deepEqual(order, ["catalog", "opened"]);
  h.emit("ms-inventory:closed", { reason: "DEAD" });
  same(h.toPage("closed"), [{ reason: "DEAD" }]);
  same(h.names("focusView"), [[1, true], [1, false]]);
});

test("the page closes itself: close is forwarded, focus released, a late message is dropped", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  h.page("close", {});
  same(h.server("ms-inventory:close"), [{}]);
  same(h.names("focusView"), [[1, false]]);
  h.page("move", { reqId: "a1", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: 1 });
  assert.equal(h.server("ms-inventory:move").length, 0);
});

test("close from the page is never gated by the client state (the server close is idempotent)", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.page("close", {});
  assert.equal(h.server("ms-inventory:close").length, 1);
});

test("a refused focus gives the inventory back to the server and tells the page", () => {
  const h = harness({ focusTrue: false });
  h.boot();
  h.clear();
  h.open();
  same(h.server("ms-inventory:close"), [{}]);
  same(h.toPage("closed"), [{ reason: "CLOSED" }]);
});

test("a failed focus release destroys the view (it drops the focus) and a later open recreates it", () => {
  const h = harness({ focusFalse: false });
  h.boot();
  h.open();
  h.clear();
  h.emit("ms-inventory:closed", { reason: "CLOSED" });
  assert.equal(h.names("destroyView").length, 1);
  h.clear();
  h.catalog({ ...CATALOG, hash: "h2" });
  assert.equal(h.names("createView").length, 1);
});

test("the view takes the focus only while the consent card needs it", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.emit("ms-inventory:search:prompt", { requestId: "q", ms: 15000 });
  same(h.names("focusView"), [[1, true]]);
  same(h.toPage("search:prompt"), [{ requestId: "q", ms: 15000 }]);
  h.page("search:answer", { requestId: "q", accept: true });
  same(h.server("ms-inventory:search:answer"), [{ requestId: "q", accept: true }]);
  same(h.names("focusView"), [[1, true], [1, false]]);
  // the focus stays when the inventory is open as well
  h.clear();
  h.open();
  h.emit("ms-inventory:search:prompt", { requestId: "q2", ms: 15000 });
  h.page("search:answer", { requestId: "q2", accept: false });
  assert.deepEqual(h.names("focusView").filter(call => call[1] === false), []);
});

test("a consent answer is forwarded only for the pending request, once, with exactly its fields", () => {
  const h = harness();
  h.boot();
  h.page("search:answer", { requestId: "x", accept: true });   // nothing pending
  assert.equal(h.server("ms-inventory:search:answer").length, 0);
  h.emit("ms-inventory:search:prompt", { requestId: "q", ms: 15000 });
  h.page("search:answer", { requestId: "other", accept: true });
  h.page("search:answer", { requestId: "q", accept: "yes" });
  assert.equal(h.server("ms-inventory:search:answer").length, 0);
  h.page("search:answer", { requestId: "q", accept: true, extra: 1 });
  h.page("search:answer", { requestId: "q", accept: true });
  same(h.server("ms-inventory:search:answer"), [{ requestId: "q", accept: true }]);
});

test("bridge fidelity: every page message becomes the server event of plan 4.3 with exactly its fields", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  const move = { reqId: "m1", from: { inv: "player", slot: 3 }, to: { inv: "equipment", slot: "Head" }, count: 2, rev: 4 };
  h.page("move", { ...move, junk: true, from: { ...move.from, x: 1 } });
  same(h.server("ms-inventory:move"), [move]);
  h.page("use", { reqId: "u1", slot: 2, rev: 4, note: "free text" });
  same(h.server("ms-inventory:use"), [{ reqId: "u1", slot: 2, rev: 4 }]);
  h.page("use:cancel", { reqId: "u1", why: "x" });
  same(h.server("ms-inventory:use:cancel"), [{ reqId: "u1" }]);
  h.page("give:peek", { reqId: "g1", slot: 2 });
  same(h.server("ms-inventory:give:peek"), [{ reqId: "g1" }]);
  h.page("give", { reqId: "g2", slot: 2, count: 1, token: "tok_ABC-123", rev: 4 });
  same(h.server("ms-inventory:give"), [{ reqId: "g2", slot: 2, count: 1, token: "tok_ABC-123", rev: 4 }]);
  h.page("action", { reqId: "a1", slot: 2, actionId: "drink", rev: 4 });
  same(h.server("ms-inventory:action"), [{ reqId: "a1", slot: 2, actionId: "drink", rev: 4 }]);
  h.page("secondary:close", { x: 1 });
  same(h.server("ms-inventory:secondary:close"), [{}]);
  // STORY-04.12: «Abrir» a backpack and «Largar» while a stash, a backpack or a search is open: exact fields, nothing else, nothing malformed.
  h.page("container:open", { reqId: "c1", slot: 2, rev: 4, note: "free text" });
  same(h.server("ms-inventory:container:open"), [{ reqId: "c1", slot: 2, rev: 4 }]);
  h.page("drop", { reqId: "d1", slot: 2, count: 3, rev: 4, to: { inv: "secondary", slot: 1 } });
  same(h.server("ms-inventory:drop"), [{ reqId: "d1", slot: 2, count: 3, rev: 4 }]);
  for (const bad of [{ reqId: "c2", slot: 0, rev: 4 }, { reqId: "c2", slot: 2 }, { slot: 2, rev: 4 }, { reqId: "c2", slot: "2", rev: 4 }]) h.page("container:open", bad);
  for (const bad of [{ reqId: "d2", slot: 2, count: 0, rev: 4 }, { reqId: "d2", slot: 2, rev: 4 }, { reqId: "d2", slot: 2, count: 1000000000, rev: 4 }, { reqId: "d2", count: 1, rev: 4 }]) h.page("drop", bad);
  assert.equal(h.server("ms-inventory:container:open").length, 1);
  assert.equal(h.server("ms-inventory:drop").length, 1);
  h.page("search:end", { x: 1 });
  same(h.server("ms-inventory:search:end"), [{}]);
  h.page("close", { x: 1 });
  same(h.server("ms-inventory:close"), [{}]);
});

test("04.15 bridge: move forwards an optional toRev only when it is a valid rev; a malformed one drops the message", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  const move = { reqId: "m2", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 2 }, count: 1, rev: 4 };
  h.page("move", { ...move, toRev: 9 });
  same(h.server("ms-inventory:move"), [{ ...move, toRev: 9 }]);
  h.clear();
  h.page("move", move);
  same(h.server("ms-inventory:move"), [move]);
  h.clear();
  for (const toRev of [-1, 1.5, "9", null, {}]) h.page("move", { ...move, toRev });
  assert.equal(h.named("emitServer").length, 0);
});

test("bridge: malformed page messages send nothing and no free text passes", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  const bad = [
    ["move", { reqId: "m", from: { inv: "player", slot: 1 }, to: { inv: "bank", slot: 1 }, count: 1, rev: 1 }],
    ["move", { reqId: "m", from: { inv: "player", slot: 0 }, to: { inv: "player", slot: 1 }, count: 1, rev: 1 }],
    ["move", { reqId: "m", from: { inv: "equipment", slot: 3 }, to: { inv: "player", slot: 1 }, count: 1, rev: 1 }],
    ["move", { reqId: "m", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 0, rev: 1 }],
    ["move", { reqId: "m", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1.5, rev: 1 }],
    ["move", { reqId: "m", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1 }],
    ["move", { reqId: "a very long request id that is over the limit", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: 1 }],
    ["move", { reqId: "has space", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: 1 }],
    ["use", { reqId: "u", slot: "1", rev: 1 }],
    ["use", { slot: 1, rev: 1 }],
    ["give", { reqId: "g", slot: 1, count: 1, token: "tok with spaces", rev: 1 }],
    ["give", { reqId: "g", slot: 1, count: 1, rev: 1 }],
    ["action", { reqId: "a", slot: 1, actionId: "<script>alert(1) bad", rev: 1 }],
    ["action", { reqId: "a", slot: 1, actionId: 5, rev: 1 }],
  ];
  for (const [name, payload] of bad) assert.doesNotThrow(() => h.page(name, payload));
  h.page("use", "not json");
  h.page("use", null);
  assert.equal(h.named("emitServer").length, 0);
});

test("page messages other than close are dropped while the inventory is closed", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.page("use", { reqId: "u1", slot: 1, rev: 1 });
  h.page("secondary:close", {});
  h.page("search:end", {});
  assert.equal(h.named("emitServer").length, 0);
});

test("07.12: the page hood request calls LocalPlayer.setHood, answers the page and sends no server event", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  h.page("hood", { up: true });
  h.page("hood", { up: false, extra: 1 });
  same(h.names("setHood"), [[true], [false]]);
  same(h.toPage("hoodResult"), [{ ok: true, up: true }, { ok: true, up: false }]);
  assert.equal(h.named("emitServer", "focusView", "destroyView").length, 0);
});

test("07.12: setHood false or throwing answers ok false and nothing reaches the server", () => {
  for (const hood of [false, "throw"]) {
    const h = harness({ hood });
    h.boot();
    h.open();
    h.clear();
    assert.doesNotThrow(() => h.page("hood", { up: true }));
    same(h.toPage("hoodResult"), [{ ok: false, up: false }]);
    assert.equal(h.named("emitServer", "destroyView").length, 0);
  }
});

test("07.12: a malformed page hood message, or one while the inventory is closed, calls nothing", () => {
  const h = harness();
  h.boot();
  h.page("hood", { up: true });
  h.open();
  for (const payload of [{}, { up: "true" }, { up: 1 }, [true], "x", null, undefined]) assert.doesNotThrow(() => h.page("hood", payload));
  assert.equal(h.named("setHood").length, 0);
  assert.equal(h.toPage("hoodResult").length, 0);
  assert.equal(h.named("emitServer").length, 0);
});

test("07.12: ms-inventory:hood { up } applies the stored hood, open or not, and a malformed one is ignored without throwing", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.emit("ms-inventory:hood", { up: true });
  same(h.names("setHood"), [[true]]);
  h.clear();
  for (const payload of [{ up: "true", extra: 1 }, {}, { up: 1 }, [], "{", "null", "7", undefined]) assert.doesNotThrow(() => h.emit("ms-inventory:hood", payload));
  assert.equal(h.calls.length, 0);
  h.emit("ms-inventory:hood", { up: false, extra: 1 });   // unknown keys are ignored
  same(h.names("setHood"), [[false]]);
  assert.equal(h.named("emitServer", "emit").length, 0);
});

test("07.12: setHood is the only LocalPlayer call and the HUD owner API is never used (ruling 4)", () => {
  const code = SOURCE.replace(/^\s*\/\/.*$/gm, "");
  same([...new Set(code.match(/LocalPlayer\.\w+\(/g))], ["LocalPlayer.setHood("]);
  assert.equal(/Hud\.setHidden/.test(code), false);
});

test("server payloads: malformed ones are ignored without throwing and leave the view state unchanged", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  const bad = {
    "ms-inventory:opened": [{ ...OPENED, extra: 1 }, { player: { ...OPENED.player, rev: -1 }, secondary: null }, { player: { ...OPENED.player, equipment: { "Bad Slot": null } }, secondary: null },
      { player: OPENED.player }, { player: { ...OPENED.player, slots: "50" }, secondary: null }, { player: OPENED.player, secondary: { key: "ground" } }, "{", "[]", "7"],
    "ms-inventory:update": [{ inv: "player", rev: 2 }, { inv: "player", rev: 2, slots: [{ slot: 1 }] }, { inv: "player", rev: 2, slots: [{ slot: 0, item: null }] },
      { inv: "player", rev: "2", slots: [] }, { inv: "player", rev: 2, slots: [], extra: 1 }, "{"],
    "ms-inventory:result": [{ reqId: "a", ok: "yes" }, { reqId: "", ok: true }, { reqId: "a", ok: false, code: "lower" }, { reqId: "a", ok: true, data: [] }, { reqId: "a", ok: true, junk: 1 }, "x"],
    "ms-inventory:use:ended": [{ reqId: "a", state: "weird", code: "OK" }, { reqId: "a", state: "done" }, { reqId: "a", state: "done", code: 5 }],
    "ms-inventory:closed": [{}, { reason: "lowercase" }, { reason: "DEAD", extra: 1 }, "{"],
    "ms-inventory:points": [{ rows: [] }, [{ ...STASH, kind: "vault" }], [{ ...STASH, radius: -5 }], [{ ...STASH, x: "1" }], [{ ...STASH, extra: 1 }], "{"],
    "ms-inventory:search:prompt": [{ requestId: "r" }, { requestId: "r", ms: 0 }, { requestId: "r", ms: 15000, who: "Harry" }, { requestId: {}, ms: 1000 }],
    "ms-inventory:search:searched": [{}, { active: "yes" }, { active: true, reason: "lower" }],
    "ms-inventory:search:outcome": [{ reason: "WHATEVER" }, {}, { reason: "SENT", extra: 1 }],
    "ms-inventory:search:cancel": [{}, { requestId: "" }, { requestId: {} }, { requestId: "r", extra: 1 }, { requestId: -1 }, "{"],
  };
  for (const [event, payloads] of Object.entries(bad)) {
    for (const payload of payloads) assert.doesNotThrow(() => h.emit(event, payload), event + " " + JSON.stringify(payload));
  }
  assert.equal(h.named("emit", "emitServer", "focusView", "destroyView", "bind", "pointAdd", "showPrompt").length, 0, "nothing changed");
  // still open: a valid update is forwarded
  h.emit("ms-inventory:update", { inv: "player", rev: 2, slots: [{ slot: 1, item: null }] });
  assert.equal(h.toPage("update").length, 1);
});

test("a valid result, use:ended and update reach the page while open and are dropped while closed", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.emit("ms-inventory:result", { reqId: "a", ok: true });
  assert.equal(h.toPage("result").length, 0);
  h.open();
  h.emit("ms-inventory:result", { reqId: "a", ok: false, code: "STALE" });
  h.emit("ms-inventory:result", { reqId: "g", ok: true, data: { token: "t", distanceM: 2 } });
  h.emit("ms-inventory:use:ended", { reqId: "u", state: "cancelled", code: "MOVED" });
  h.emit("ms-inventory:update", { inv: "equipment", rev: 3, slots: [{ slot: "Head", item: { name: "cloak", count: 1, metadata: {} } }] });
  same(h.toPage("result"), [{ reqId: "a", ok: false, code: "STALE" }, { reqId: "g", ok: true, data: { token: "t", distanceM: 2 } }]);
  same(h.toPage("use:ended"), [{ reqId: "u", state: "cancelled", code: "MOVED" }]);
  assert.equal(h.toPage("update").length, 1);
});

test("the banner and the searcher outcome are forwarded without taking the focus", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.emit("ms-inventory:search:searched", { active: true });
  h.emit("ms-inventory:search:searched", { active: false, reason: "ENDED" });
  h.emit("ms-inventory:search:outcome", { reason: "ACCEPTED" });
  same(h.toPage("searched"), [{ active: true }, { active: false, reason: "ENDED" }]);
  same(h.toPage("searchOutcome"), [{ reason: "ACCEPTED" }]);
  assert.equal(h.names("focusView").length, 0);
});

test("the bare ms-inventory:searched and ms-inventory:searchOutcome names are not registered (ruling 4.13-17)", () => {
  const h = harness();
  assert.equal("ms-inventory:searched" in h.handlers, false);
  assert.equal("ms-inventory:searchOutcome" in h.handlers, false);
  for (const name of ["ms-inventory:search:prompt", "ms-inventory:search:searched", "ms-inventory:search:outcome", "ms-inventory:search:cancel"]) {
    assert.equal(typeof h.handlers[name], "function", name + " is registered");
  }
});

test("search:cancel clears the pending consent request, tells the page and gives the focus back; the key works again", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:search:prompt", { requestId: "c-1", ms: 15000 });
  h.clear();
  h.emit("ms-inventory:search:cancel", { requestId: "c-1" });
  same(h.toPage("search:cancel"), [{ requestId: "c-1" }]);
  same(h.names("focusView"), [[1, false]]);
  h.page("search:answer", { requestId: "c-1", accept: true });   // too late: nothing is pending any more
  assert.equal(h.server("ms-inventory:search:answer").length, 0);
  h.press("i");
  assert.equal(h.server("ms-inventory:open").length, 1);
  h.advance(20000);   // the cancelled request's local timer was cleared: no second focus release
  assert.equal(h.names("focusView").length, 1);
});

test("search:cancel with another id, or with nothing pending, changes nothing; it keeps the focus while the inventory is open", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.emit("ms-inventory:search:cancel", { requestId: "none" });   // nothing pending
  assert.equal(h.named("emit", "focusView").length, 0);
  h.emit("ms-inventory:search:prompt", { requestId: "c-2", ms: 15000 });
  h.clear();
  h.emit("ms-inventory:search:cancel", { requestId: "stale" });
  assert.equal(h.named("emit", "focusView").length, 0, "a stale id does not cancel the live request");
  h.page("search:answer", { requestId: "c-2", accept: false });
  same(h.server("ms-inventory:search:answer"), [{ requestId: "c-2", accept: false }]);
  // inventory open: the cancel leaves the focus alone
  h.open();
  h.emit("ms-inventory:search:prompt", { requestId: "c-3", ms: 15000 });
  h.clear();
  h.emit("ms-inventory:search:cancel", { requestId: "c-3" });
  same(h.toPage("search:cancel"), [{ requestId: "c-3" }]);
  assert.equal(h.names("focusView").length, 0);
});

test("page messages queue until the page is ready, in order, and a snapshot supersedes older ones", () => {
  const h = harness();
  h.catalog();
  h.open();
  h.emit("ms-inventory:update", { inv: "player", rev: 2, slots: [] });
  h.open({ ...OPENED, player: { ...OPENED.player, rev: 9 } });
  h.emit("ms-inventory:search:prompt", { requestId: "p", ms: 5000 });
  assert.equal(h.toPage("opened").length, 0);
  h.ready();
  const names = h.calls.filter(call => call[0] === "emit").map(call => call[1]);
  assert.deepEqual(names, ["catalog", "opened", "search:prompt"]);
  assert.equal(h.toPage("opened")[0].player.rev, 9);
});

test("prompts: «[I] Abrir baú» near a stash, hidden on leaving, the game's label as returned", () => {
  const h = harness({ labels: { i: "I" } });
  h.boot();
  h.emit("ms-inventory:points", [STASH]);
  assert.equal(h.names("pointAdd").length, 1);
  same(h.names("pointAdd")[0][0], { x: 100, y: 200, z: 300 });
  assert.equal(h.names("pointAdd")[0][2], "ms-inventory");
  h.enter(0);
  same(h.names("showPrompt"), [["I", "Abrir baú", 100, 200, 300]]);
  h.near(0); h.near(0);
  assert.equal(h.names("showPrompt").length, 1, "an unchanged prompt is not shown again");
  h.leave(0);
  assert.equal(h.names("hidePrompt").length, 1);
});

test("prompts: a container reads «Abrir mochila» and the label is never reduced to one character", () => {
  const h = harness({ labels: { numpad1: "Numpad 1" } });
  h.boot({ ...CATALOG, openKey: "numpad1" });
  h.emit("ms-inventory:points", [{ ...STASH, key: "container:z", kind: "container" }]);
  h.enter(0);
  same(h.names("showPrompt"), [["Numpad 1", "Abrir mochila", 100, 200, 300]]);
});

test("prompts: the nearest point wins; a nearer drop has no prompt of its own (ruling 4.13-14) and hides the stash's", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:points", [STASH, DROP]);
  h.enter(0, 150);
  assert.equal(h.names("showPrompt").length, 1);
  h.enter(1, 50);
  h.near(1, 50);
  assert.equal(h.names("hidePrompt").length, 1, "the nearest is the drop: the stash prompt no longer applies");
  assert.equal(h.names("showPrompt").length, 1, "no Hud.showPrompt for a drop");
  h.leave(1);
  assert.equal(h.names("showPrompt").length, 2, "back to the stash");
});

test("prompts: none before the catalog (no key to name), hidden while the inventory is open, back after it closes", () => {
  const h = harness();
  h.emit("ms-inventory:points", [STASH]);
  h.enter(0);
  assert.equal(h.names("showPrompt").length, 0);
  h.boot();
  assert.equal(h.names("showPrompt").length, 1);
  h.open();
  assert.equal(h.names("hidePrompt").length, 1);
  h.emit("ms-inventory:closed", { reason: "CLOSED" });
  assert.equal(h.names("showPrompt").length, 2);
});

test("points: a new list replaces the old (removed, changed and added), and a missing Points export never throws", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:points", [STASH, DROP]);
  h.emit("ms-inventory:points", [{ ...STASH, x: 999 }]);
  assert.equal(h.pointList[0].point.removed, 1, "changed point replaced");
  assert.equal(h.pointList[1].point.removed, 1, "dropped point removed");
  assert.equal(h.pointList.length, 3);
  const none = harness({ points: false });
  none.boot();
  assert.doesNotThrow(() => none.emit("ms-inventory:points", [STASH]));
  assert.equal(none.names("pointAdd").length, 0);
});

test("points: ms-core restarting drops the handles and registers them again from the last list", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:points", [STASH]);
  h.enter(0);
  h.native("resourceStop", "ms-core");
  assert.equal(h.names("hidePrompt").length, 1);
  h.native("resourceStart", "ms-core");
  assert.equal(h.pointList.length, 2);
});

test("a drop whose mesh failed to spawn is reported once per run when its point carries the world object id (ruling 4.13-14)", () => {
  const h = harness({ spawnFailed: true });
  h.boot();
  h.emit("ms-inventory:points", [{ ...DROP, objectId: 77 }]);
  h.enter(0);
  h.near(0);
  same(h.server("ms-inventory:drop:spawnfailed"), [{ key: DROP.key }]); // STORY-04.19: the payload names the drop
  h.advance(5000);
  h.near(0);
  assert.equal(h.server("ms-inventory:drop:spawnfailed").length, 1);
  // a healthy drop reports nothing, and a point without the id is never probed
  const ok = harness();
  ok.boot();
  ok.emit("ms-inventory:points", [{ ...DROP, objectId: 77 }, { ...DROP, key: "drop:z" }]);
  ok.enter(0); ok.near(0); ok.enter(1); ok.near(1);
  assert.equal(ok.server("ms-inventory:drop:spawnfailed").length, 0);
  assert.equal(ok.names("worldObjectState").length, 1);
});

test("page failure paths: the view is destroyed, the server is told to close, and the focus is gone", () => {
  for (const trigger of [
    h => h.page("failed"),
    h => h.native("browserLoadingFailed", { viewId: 1, isMainFrame: true }),
  ]) {
    const h = harness();
    h.boot();
    h.open();
    h.clear();
    trigger(h);
    same(h.server("ms-inventory:close"), [{}]);
    assert.equal(h.names("destroyView").length, 1);
  }
  const quiet = harness();
  quiet.boot();
  quiet.clear();
  quiet.page("failed");
  assert.equal(quiet.server("ms-inventory:close").length, 0, "nothing was open: no close");
  const sub = harness();
  sub.boot();
  sub.native("browserLoadingFailed", { viewId: 99 });
  sub.native("browserLoadingFailed", { viewId: 1, isMainFrame: false });
  assert.equal(sub.names("destroyView").length, 0, "an unrelated view or a sub-frame is not ours to fail");
});

test("a page that never becomes ready is torn down by the watchdog, and an open in flight is closed", () => {
  const h = harness();
  h.catalog();
  h.open();
  h.clear();
  h.advance(10001);
  assert.equal(h.names("destroyView").length, 1);
  same(h.server("ms-inventory:close"), [{}]);
});

test("an unexpected error in a handler fails the view instead of leaving the focus stuck", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  // a native call that throws is contained where it happens
  h.state.emitThrows = true;
  assert.doesNotThrow(() => h.page("use", { reqId: "u", slot: 1, rev: 1 }));
  h.state.emitThrows = false;
  // an error outside any native call (here a hostile getter on an object payload) reaches the guard: view destroyed, server told
  h.clear();
  const hostile = { rev: 2, slots: [] };
  Object.defineProperty(hostile, "inv", { enumerable: true, get() { throw new Error("boom"); } });
  assert.doesNotThrow(() => h.native("ms-inventory:update", hostile));
  same(h.server("ms-inventory:close"), [{}]);
  assert.equal(h.names("destroyView").length, 1);
  assert.ok(h.logs.some(line => line.includes("crashed")));
});

test("the view cannot be created: nothing throws, the server gets the inventory back", () => {
  const h = harness({ createView: false });
  assert.doesNotThrow(() => h.catalog());
  assert.equal(h.bound.length, 1, "the key is still bound");
  h.open();
  same(h.server("ms-inventory:close"), [{}]);
  const thrower = harness({ createView: "throw" });
  assert.doesNotThrow(() => thrower.catalog());
});

test("cleanup on resource stop removes every binding, point, prompt and view exactly once", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:points", [STASH]);
  h.enter(0);
  h.emit("ms-inventory:search:prompt", { requestId: "q", ms: 15000 });   // focused: a consent card is up
  h.clear();
  h.native("resourceStop", "ms-inventory");
  same(h.names("unbind"), [["i", "down", true]]);
  assert.equal(h.pointList[0].point.removed, 1);
  assert.equal(h.names("hidePrompt").length, 1);
  same(h.names("focusView"), [[1, false]]);
  assert.equal(h.names("destroyView").length, 1);
  assert.equal(h.bound.length, 0);
  assert.equal(h.timerCount, 0, "no timer is left running");
  // exactly once: a second stop and any later event do nothing
  h.clear();
  h.native("resourceStop", "ms-inventory");
  h.catalog();
  h.emit("ms-inventory:opened", OPENED);
  assert.equal(h.calls.length, 0);
});

test("cleanup with the inventory open takes the focus back and leaves nothing running", () => {
  const h = harness();
  h.boot();
  h.open();
  h.clear();
  h.native("resourceStop", "ms-inventory");
  same(h.names("focusView"), [[1, false]]);
  assert.equal(h.names("destroyView").length, 1);
  assert.equal(h.timerCount, 0);
});

test("the resource stop of another resource changes nothing", () => {
  const h = harness();
  h.boot();
  h.clear();
  h.native("resourceStop", "ms-hud");
  assert.equal(h.calls.length, 0);
});

test("the script follows the plan's static rules: no hardcoded default key or distance, no pg or mysql", () => {
  const code = SOURCE.replace(/^\s*\/\/.*$/gm, "");
  assert.equal(/["']i["']/.test(code), false, "no hardcoded open key");
  assert.equal(/\b(interact|give|search)\b\s*[:=]\s*\d/.test(code), false, "no hardcoded distance");
  assert.equal(/require\(/.test(code), false);
});

test("the manifest lists the client script and the page files", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).mafiahub;
  assert.ok(manifest.clientScripts.includes("client/main.js"));
  assert.ok(manifest.files.includes("client/ui/**"));
  assert.ok(manifest.resourceDependencies.includes("ms-core"));
});

// ---- STORY-07.09 ----------------------------------------------------------------------------------------------------------------

test("07.09: offline and received reach the page only while open, exactly shaped, and a newer snapshot supersedes a queued one", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:offline", { value: true });
  h.emit("ms-inventory:received", { name: "potion", count: 1 });
  assert.equal(h.toPage("offline").length + h.toPage("received").length, 0);
  h.open();
  for (const bad of [{}, { value: "yes" }, { value: true, extra: 1 }]) h.emit("ms-inventory:offline", bad);
  for (const bad of [{}, { name: "potion" }, { name: "potion", count: 0 }, { name: "", count: 1 }, { name: "potion", count: 1, from: 7 }]) h.emit("ms-inventory:received", bad);
  assert.equal(h.toPage("offline").length + h.toPage("received").length, 0);
  h.emit("ms-inventory:offline", { value: true });
  h.emit("ms-inventory:received", { name: "potion", count: 3 });
  same(h.toPage("offline"), [{ value: true }]);
  same(h.toPage("received"), [{ name: "potion", count: 3 }]);

  const queued = harness();
  queued.catalog();
  queued.open();
  queued.emit("ms-inventory:offline", { value: true });
  queued.open();
  queued.ready();
  assert.equal(queued.toPage("offline").length, 0);
});

test("07.09: the page `open` (offline retry) asks the server again, only with the inventory open", () => {
  const h = harness();
  h.boot();
  h.page("open", {});
  assert.equal(h.server("ms-inventory:open").length, 0);
  h.open();
  h.clear();
  h.page("open", { extra: 1 });
  same(h.server("ms-inventory:open"), [{}]);
});

test("07.09: the server can withdraw an accepted request (failed accept): the page is told once; not after a refusal", () => {
  const h = harness();
  h.boot();
  h.emit("ms-inventory:search:prompt", { requestId: "q", ms: 15000 });
  h.page("search:answer", { requestId: "q", accept: true });
  h.clear();
  h.emit("ms-inventory:search:cancel", { requestId: "other" });
  h.emit("ms-inventory:search:cancel", { requestId: "q" });
  h.emit("ms-inventory:search:cancel", { requestId: "q" });
  same(h.toPage("search:cancel"), [{ requestId: "q" }]);
  assert.equal(h.names("focusView").length, 0);
  h.emit("ms-inventory:search:prompt", { requestId: "q2", ms: 15000 });
  h.page("search:answer", { requestId: "q2", accept: false });
  h.clear();
  h.emit("ms-inventory:search:cancel", { requestId: "q2" });
  assert.equal(h.toPage("search:cancel").length, 0);
});

test("07.09: every exit path releases the view, and the page's close and failure reach the server's close", () => {
  const exits = {
    "page close (I, Esc, X)": { run: h => h.page("close", {}), closes: 1 },
    "player death": { run: h => h.emit("ms-inventory:closed", { reason: "CLOSED" }), closes: 0 },
    "session end": { run: h => h.emit("ms-inventory:closed", { reason: "CLOSED" }), closes: 0 },
    "resource stop": { run: h => h.native("resourceStop", "ms-inventory"), closes: 0 }, // the server closes by itself on its stop
    "page failure": { run: h => h.page("failed"), closes: 1 },
  };
  for (const [name, { run, closes }] of Object.entries(exits)) {
    const h = harness();
    h.boot();
    h.open();
    h.clear();
    run(h);
    assert.equal(h.server("ms-inventory:close").length, closes, name);
    const released = h.names("destroyView").length === 1 || h.names("focusView").some(call => call[1] === false);
    assert.equal(released, true, name + ": the focus and the cursor are released");
  }
});

test("07.09: neither the client script nor the page sources call the HUD owner API (ruling 4)", () => {
  const strip = text => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const sources = [path.join(__dirname, "..", "client", "main.js")];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
      else if (/\.(js|jsx)$/.test(entry.name)) sources.push(path.join(dir, entry.name));
    }
  };
  walk(path.join(__dirname, "..", "ui-src", "src"));
  assert.ok(sources.length > 20);
  for (const file of sources) assert.equal(/setHidden/.test(strip(fs.readFileSync(file, "utf8"))), false, file);
});
