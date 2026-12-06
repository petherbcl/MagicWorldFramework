"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlayerQuery } = require("../server/playerQuery");
const { loadConfig } = require("../server/config");

const CONFIG = loadConfig({}).playerQuery;
const player = (id, position, { world = 0, area = "Overland" } = {}) => ({ id, position, virtualWorld: world, location: () => ({ areaId: area }) });
const query = (overrides = {}) => ({ requestId: 1, mode: "nearby", coords: { x: 0, y: 0, z: 0 }, maxDistance: 1000, includePlayer: false, ...overrides });

function setup(players, { inGame = () => true, config = CONFIG } = {}) {
  let clock = 0;
  const q = createPlayerQuery({ config, listPlayers: () => players, isInGame: inGame, now: () => clock });
  return { q, advance: ms => { clock += ms; } };
}

test("config: radius and offset capped at 50 m, bucket of 10 refilled every 200 ms", () => {
  assert.deepEqual({ ...CONFIG }, { burst: 10, refillMs: 200, maxDistance: 5000, maxOffset: 5000, maxResults: 32 });
});

test("nearby: in-game players of the same world and map near the coords, nearest first, requester left out", () => {
  const me = player(1, { x: 0, y: 0, z: 0 });
  const players = [me, player(2, { x: 300, y: 0, z: 0 }), player(3, { x: 100, y: 0, z: 0 }),
    player(4, { x: 50, y: 0, z: 0 }, { world: 7 }), player(5, { x: 60, y: 0, z: 0 }, { area: "Dungeon" }), player(6, { x: 70, y: 0, z: 0 }),
    player(7, { x: 2000, y: 0, z: 0 })];
  const { q } = setup(players, { inGame: id => id !== 6 });
  assert.deepEqual(q.handle(me, query()), { requestId: 1, ok: true, players: [
    { id: 3, coords: { x: 100, y: 0, z: 0 }, distance: 100 },
    { id: 2, coords: { x: 300, y: 0, z: 0 }, distance: 300 },
  ] });
});

test("includePlayer adds the requester; closest returns at most one row", () => {
  const me = player(1, { x: 0, y: 0, z: 0 });
  const { q } = setup([me, player(2, { x: 10, y: 0, z: 0 })]);
  assert.deepEqual(q.handle(me, query({ includePlayer: true })).players.map(row => row.id), [1, 2]);
  assert.deepEqual(q.handle(me, query({ requestId: 2, mode: "closest", includePlayer: true })).players.map(row => row.id), [1]);
  assert.deepEqual(q.handle(me, query({ requestId: 3, mode: "closest" })).players.map(row => row.id), [2]);
});

test("the radius is capped at maxDistance and the coords must stay within maxOffset of the requester", () => {
  const me = player(1, { x: 0, y: 0, z: 0 });
  const { q } = setup([me, player(2, { x: 6000, y: 0, z: 0 }), player(3, { x: 4900, y: 0, z: 0 })]);
  assert.deepEqual(q.handle(me, query({ maxDistance: 999999 })).players.map(row => row.id), [3]);
  assert.deepEqual(q.handle(me, query({ coords: { x: 5001, y: 0, z: 0 } })), { requestId: 1, ok: false, reason: "OUT_OF_RANGE" });
  assert.equal(q.handle(me, query({ coords: { x: 5000, y: 0, z: 0 } })).ok, true);
});

test("a requester who is not in game (or has no position) is refused", () => {
  const me = player(1, { x: 0, y: 0, z: 0 });
  assert.equal(setup([me], { inGame: () => false }).q.handle(me, query()).reason, "NOT_IN_GAME");
  const lost = player(1, null);
  assert.equal(setup([lost]).q.handle(lost, query()).reason, "NOT_IN_GAME");
});

test("malformed payloads: no valid requestId is dropped, anything else is INVALID", () => {
  const me = player(1, { x: 0, y: 0, z: 0 });
  const { q } = setup([me], { config: { ...CONFIG, burst: 100 } });
  for (const payload of [null, "x", [], {}, { requestId: 0 }, { requestId: 1.5 }, { requestId: 2147483648 }, { ...query(), requestId: "1" }]) {
    assert.equal(q.handle(me, payload), null);
  }
  for (const bad of [{ mode: "all" }, { coords: { x: 0, y: 0 } }, { coords: [0, 0, 0] }, { maxDistance: -1 }, { maxDistance: "10" },
    { maxDistance: Infinity }, { includePlayer: "no" }, { extra: true }]) {
    assert.deepEqual(q.handle(me, query(bad)), { requestId: 1, ok: false, reason: "INVALID" }, JSON.stringify(bad));
  }
  const missing = query(); delete missing.includePlayer;
  assert.equal(q.handle(me, missing).reason, "INVALID");
});

test("rate limit per player: the bucket runs out, refills, and forget() resets it", () => {
  const me = player(1, { x: 0, y: 0, z: 0 }), other = player(2, { x: 0, y: 0, z: 0 });
  const { q, advance } = setup([me, other]);
  for (let i = 0; i < 10; i++) assert.equal(q.handle(me, query()).ok, true);
  assert.equal(q.handle(me, query()).reason, "RATE_LIMITED");
  assert.equal(q.handle(other, query()).ok, true);
  advance(200);
  assert.equal(q.handle(me, query()).ok, true);
  assert.equal(q.handle(me, query()).reason, "RATE_LIMITED");
  q.forget(1);
  assert.equal(q.handle(me, query()).ok, true);
});

test("nearby results are bounded by maxResults; broken players are skipped", () => {
  const me = player(1, { x: 0, y: 0, z: 0 });
  const many = Array.from({ length: 40 }, (_, i) => player(10 + i, { x: i, y: 0, z: 0 }));
  const broken = { id: 99, virtualWorld: 0, location() { throw new Error("gone"); }, position: { x: 0, y: 0, z: 0 } };
  const { q } = setup([me, broken, ...many]);
  const rows = q.handle(me, query()).players;
  assert.equal(rows.length, 32);
  assert.ok(!rows.some(row => row.id === 99));
});
