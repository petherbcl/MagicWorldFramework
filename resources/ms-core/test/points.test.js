"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createPoints, POINT_LIMITS } = require("../client/points");

function setup({ position = { x: 0, y: 0, z: 0 }, level = "Overland", limits } = {}) {
  const state = { position, level, timers: new Map(), logs: [] };
  let next = 0;
  const p = createPoints({
    getPosition: () => state.position, getLevel: () => state.level,
    setTimer: (fn, ms) => { const id = ++next; state.timers.set(id, { fn, ms }); return id; },
    clearTimer: id => state.timers.delete(id),
    logger: { log: text => state.logs.push(text) },
    ...(limits ? { limits } : {}),
  });
  return { p, state };
}
const base = (extra = {}) => ({ resource: "res", coords: { x: 0, y: 0, z: 0 }, distance: 100, ...extra });

test("limits: checks every 250 ms, at most 2048 points of up to 20000 cm", () => {
  assert.deepEqual({ ...POINT_LIMITS }, { intervalMs: 250, maxPoints: 2048, maxDistance: 20000 });
});

test("add validates its options", () => {
  const { p } = setup();
  for (const bad of [null, base({ coords: { x: 0 } }), base({ distance: 0 }), base({ distance: 20001 }), base({ resource: "Bad Name" }),
    { coords: { x: 0, y: 0, z: 0 }, distance: 10 }, base({ onEnter: "x" }), base({ level: 5 })]) {
    assert.throws(() => p.api.add(bad), TypeError, JSON.stringify(bad));
  }
  const point = p.api.add(base({ data: { shop: "ollivanders" } }));
  assert.deepEqual({ id: point.id, inside: point.inside, isClosest: point.isClosest, data: point.data, level: point.level }, { id: 1, inside: false, isClosest: false, data: { shop: "ollivanders" }, level: null });
});

test("the timer runs only while points exist", () => {
  const { p, state } = setup();
  assert.equal(p.running(), false);
  const a = p.api.add(base()), b = p.api.add(base());
  assert.equal(state.timers.size, 1);
  assert.equal([...state.timers.values()][0].ms, 250);
  a.remove();
  assert.equal(p.running(), true);
  assert.equal(p.api.remove(b.id), true);
  assert.equal(p.running(), false);
  assert.equal(p.api.remove(b), false);
});

test("onEnter, nearby and onExit follow the player's distance, with currentDistance and isClosest", () => {
  const { p, state } = setup({ position: { x: 500, y: 0, z: 0 } });
  const events = [];
  const track = name => point => events.push([name, point.id, point.isClosest]);
  const a = p.api.add(base({ onEnter: track("enter"), onExit: track("exit"), nearby: track("near") }));
  const b = p.api.add(base({ coords: { x: 60, y: 0, z: 0 }, onEnter: track("enter"), onExit: track("exit"), nearby: track("near") }));
  p.tick();
  assert.deepEqual(events, []);
  assert.equal(a.currentDistance, 500);
  state.position = { x: 40, y: 0, z: 0 }; // inside both, b nearer (20 vs 40)
  p.tick();
  assert.deepEqual(events, [["enter", 1, false], ["enter", 2, false], ["near", 1, false], ["near", 2, true]]);
  assert.equal(p.api.getClosest(), b);
  events.length = 0;
  state.position = { x: -50, y: 0, z: 0 }; // only a (50); b is 110 away
  p.tick();
  assert.deepEqual(events, [["exit", 2, false], ["near", 1, true]]);
  assert.equal(b.isClosest, false);
  assert.equal(p.api.getClosest(), a);
  events.length = 0;
  state.position = { x: 1000, y: 0, z: 0 };
  p.tick();
  assert.deepEqual(events, [["exit", 1, false]]);
  assert.equal(a.isClosest, false);
  assert.equal(p.api.getClosest(), null);
});

test("without a position nothing changes; a level filter keeps points to their map", () => {
  const { p, state } = setup({ position: null });
  const events = [];
  const point = p.api.add(base({ level: "Dungeon_A", onEnter: () => events.push("enter"), onExit: () => events.push("exit") }));
  p.tick();
  state.position = { x: 0, y: 0, z: 0 };
  p.tick(); // Overland: same coordinates, other map
  assert.deepEqual(events, []);
  state.level = "Dungeon_A";
  p.tick();
  state.position = null;
  p.tick();
  assert.deepEqual(events, ["enter"]);
  assert.equal(point.inside, true);
});

test("a throwing callback is logged once and the other points still run", () => {
  const { p, state } = setup();
  let good = 0;
  p.api.add(base({ nearby: () => { throw new Error("broken"); } }));
  p.api.add(base({ nearby: () => { good++; } }));
  p.tick(); p.tick(); p.tick();
  assert.equal(good, 3);
  assert.equal(state.logs.length, 1);
  assert.match(state.logs[0], /point 1 \(res\) nearby failed: broken/);
});

test("a callback may remove points during a check", () => {
  const { p } = setup();
  const seen = [];
  let second;
  p.api.add(base({ onEnter: point => { seen.push(point.id); point.remove(); second.remove(); } }));
  second = p.api.add(base({ onEnter: point => seen.push(point.id), nearby: point => seen.push("near" + point.id) }));
  p.tick();
  assert.deepEqual(seen, [1]);
  assert.equal(p.api.count(), 0);
  assert.equal(p.running(), false);
});

test("resourceStopped drops that resource's points without calling them; stop clears everything", () => {
  const { p } = setup();
  const exits = [];
  p.api.add(base({ resource: "a", onExit: () => exits.push("a") }));
  p.api.add(base({ resource: "b" }));
  p.tick();
  p.resourceStopped("a");
  assert.deepEqual([p.api.count(), exits], [1, []]);
  p.stop();
  assert.deepEqual([p.api.count(), p.running()], [0, false]);
  const { p: tiny } = setup({ limits: { ...POINT_LIMITS, maxPoints: 1 } });
  tiny.api.add(base());
  assert.throws(() => tiny.api.add(base()), error => error.code === "TOO_MANY_POINTS");
});

test("the client script registers Points inside ArcaneMP", () => {
  const registered = [], listeners = [];
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "client", "points.js"), "utf8"), vm.createContext({
    Exports: { register: (name, value) => { registered.push(name); return true; } },
    Events: { on: name => listeners.push(name) },
    LocalPlayer: { getPosition: () => null }, World: { currentLevelName: () => "Overland" },
    setInterval: () => 1, clearInterval: () => {}, console: { log: () => {} },
  }));
  assert.deepEqual([registered, listeners], [["Points"], ["resourceStop"]]);
});
