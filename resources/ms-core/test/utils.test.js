"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createUtils, createPlayerRequester, runtimeFromGlobals, CLIENT_MAX_RADIUS, DEFAULT_DISTANCE, PLAYER_QUERY_EVENT, PLAYER_RESULT_EVENT } = require("../shared/utils");

const root = path.join(__dirname, "..");
const object = (id, position) => ({ id, position });

function serverUtils(objects) { return createUtils({ side: "server", worldObjects: () => objects }); }
function clientUtils(rows, calls = []) {
  return createUtils({ side: "client", levelObjectsNear: options => { calls.push(options); return rows; } });
}

test("server: returns the nearest world object handle, a copy of its coords and the distance", () => {
  const far = object(1, { x: 300, y: 0, z: 0 }), near = object(2, { x: 0, y: 40, z: 30 });
  const result = serverUtils([far, near]).getClosestObject({ x: 0, y: 0, z: 0 }, 1000);
  assert.equal(result.handle, near);
  assert.deepEqual(result.coords, { x: 0, y: 40, z: 30 });
  assert.notEqual(result.coords, near.position);
  assert.equal(result.distance, 50);
});

test("server: maxDistance is inclusive; nothing in range or no objects gives null", () => {
  const utils = serverUtils([object(1, { x: 100, y: 0, z: 0 })]);
  assert.equal(utils.getClosestObject({ x: 0, y: 0, z: 0 }, 100).distance, 100);
  assert.equal(utils.getClosestObject({ x: 0, y: 0, z: 0 }, 99.9), null);
  assert.equal(serverUtils([]).getClosestObject({ x: 0, y: 0, z: 0 }, 1000), null);
  assert.equal(utils.getClosestObject({ x: 100, y: 0, z: 0 }, 0).distance, 0);
});

test("server: objects without a finite position, or whose position throws, are skipped", () => {
  const broken = { id: 9, get position() { throw new Error("gone"); } };
  const good = object(3, { x: 500, y: 0, z: 0 });
  const result = serverUtils([object(1, null), object(2, { x: NaN, y: 0, z: 0 }), broken, good])
    .getClosestObject({ x: 0, y: 0, z: 0 }, 1000);
  assert.equal(result.handle, good);
});

test("server: ties keep the first object listed", () => {
  const a = object(1, { x: 10, y: 0, z: 0 }), b = object(2, { x: -10, y: 0, z: 0 });
  assert.equal(serverUtils([a, b]).getClosestObject({ x: 0, y: 0, z: 0 }, 50).handle, a);
});

test("client: asks LevelObjects.near around coords and returns the first row with a key and position", () => {
  const calls = [];
  const rows = [
    { key: "L:NoPos", position: null, distance: 5 },
    { key: "L:Bench", position: { x: 10, y: 20, z: 30 }, distance: 12 },
    { key: "L:Far", position: { x: 1, y: 1, z: 1 }, distance: 40 },
  ];
  const result = clientUtils(rows, calls).getClosestObject({ x: 1, y: 2, z: 3 }, 500);
  assert.deepEqual(result, { handle: "L:Bench", coords: { x: 10, y: 20, z: 30 }, distance: 12 });
  assert.deepEqual(calls, [{ center: { x: 1, y: 2, z: 3 }, radius: 500, limit: 10 }]);
});

test("client: radius is capped at the platform limit and an empty result gives null", () => {
  const calls = [];
  assert.equal(clientUtils([], calls).getClosestObject({ x: 0, y: 0, z: 0 }, 999999), null);
  assert.equal(calls[0].radius, CLIENT_MAX_RADIUS);
});

test("client: without a platform distance it measures to the position", () => {
  const result = clientUtils([{ key: "L:A", position: { x: 3, y: 4, z: 0 } }]).getClosestObject({ x: 0, y: 0, z: 0 }, 100);
  assert.equal(result.distance, 5);
});

// ---- getClosestPed -------------------------------------------------------------------------------------------------------------

const entity = (id, position) => ({ id, position });
function pedServer(npcs, characters) { return createUtils({ side: "server", worldObjects: () => [], npcs: () => npcs, characters: () => characters }); }
function pedClient(entities) { return createUtils({ side: "client", levelObjectsNear: () => [], scheduledEntities: () => entities }); }
const native = (name, position, extra = {}) => ({ name, type: "T3Student", spawned: true, excluded: false, position, ...extra });

test("getClosestPed server: nearest NPC or Character by network id, with coords, distance and kind", () => {
  const utils = pedServer([entity(11, { x: 150, y: 0, z: 0 })], [entity(22, { x: 0, y: 60, z: 80 })]);
  assert.deepEqual(utils.getClosestPed({ x: 0, y: 0, z: 0 }, 1000), { ped: 22, coords: { x: 0, y: 60, z: 80 }, distance: 100, kind: "character" });
  assert.deepEqual(utils.getClosestPed({ x: 160, y: 0, z: 0 }, 1000), { ped: 11, coords: { x: 150, y: 0, z: 0 }, distance: 10, kind: "npc" });
});

test("getClosestPed: maxDistance defaults to 200 cm (2.0 m)", () => {
  assert.equal(DEFAULT_DISTANCE, 200);
  const utils = pedServer([entity(1, { x: 200, y: 0, z: 0 })], [entity(2, { x: 201, y: 0, z: 0 })]);
  assert.equal(utils.getClosestPed({ x: 0, y: 0, z: 0 }).ped, 1);
  assert.equal(utils.getClosestPed({ x: -1, y: 0, z: 0 }), null);
  assert.equal(pedServer([], []).getClosestPed({ x: 0, y: 0, z: 0 }), null);
});

test("getClosestPed server: entities without a numeric id or a finite position are skipped", () => {
  const broken = { id: 5, get position() { throw new Error("gone"); } };
  const utils = pedServer([entity(undefined, { x: 1, y: 0, z: 0 }), entity(2, null), broken], [entity(7, { x: 50, y: 0, z: 0 })]);
  assert.equal(utils.getClosestPed({ x: 0, y: 0, z: 0 }, 100).ped, 7);
});

test("getClosestPed client: nearest spawned, not excluded native NPC, named by its scheduler name", () => {
  const utils = pedClient([
    native("Ghost", { x: 1, y: 0, z: 0 }, { spawned: false }),
    native("Excluded", { x: 2, y: 0, z: 0 }, { excluded: true }),
    native("Vendor", { x: 0, y: 30, z: 40 }, { type: "Vendor" }),
    native("Student", { x: 90, y: 0, z: 0 }),
  ]);
  assert.deepEqual(utils.getClosestPed({ x: 0, y: 0, z: 0 }), { ped: "Vendor", coords: { x: 0, y: 30, z: 40 }, distance: 50, kind: "native", type: "Vendor" });
  assert.equal(utils.getClosestPed({ x: 0, y: 0, z: 0 }, 49), null);
});

test("getClosestPed: a missing native source is an error, not an empty answer", () => {
  assert.throws(() => createUtils({ side: "server", worldObjects: () => [] }).getClosestPed({ x: 0, y: 0, z: 0 }), /native API unavailable/);
  assert.throws(() => createUtils({ side: "client", levelObjectsNear: () => [] }).getClosestPed({ x: 0, y: 0, z: 0 }), /native API unavailable/);
});

test("malformed arguments throw TypeError on both sides", () => {
  for (const utils of [pedServer([], []), pedClient([])]) {
    assert.throws(() => utils.getClosestPed(null), TypeError);
    for (const max of [null, -1, NaN, Infinity, "2"]) assert.throws(() => utils.getClosestPed({ x: 0, y: 0, z: 0 }, max), TypeError);
  }
  for (const utils of [serverUtils([]), clientUtils([])]) {
    for (const coords of [null, undefined, 5, {}, { x: 1, y: 2 }, { x: 1, y: 2, z: Infinity }, { x: "1", y: 2, z: 3 }]) {
      assert.throws(() => utils.getClosestObject(coords, 10), TypeError);
    }
    for (const max of [undefined, null, -1, NaN, Infinity, "10"]) {
      assert.throws(() => utils.getClosestObject({ x: 0, y: 0, z: 0 }, max), TypeError);
    }
  }
  assert.throws(() => createUtils({ side: "browser" }), TypeError);
});

test("runtimeFromGlobals picks the side from ExecutionEnvironment and the native API", () => {
  const server = runtimeFromGlobals({ ExecutionEnvironment: { isServer: true }, WorldObjectManager: { getAll: () => ["o"] } });
  assert.equal(server.side, "server");
  assert.deepEqual(server.worldObjects(), ["o"]);
  assert.equal(server.npcs, undefined);
  const full = runtimeFromGlobals({ ExecutionEnvironment: { isServer: true }, WorldObjectManager: { getAll: () => [] }, NPCManager: { getAll: () => ["n"] }, CharacterManager: { getAll: () => ["c"] } });
  assert.deepEqual([full.npcs(), full.characters()], [["n"], ["c"]]);
  const withPlayers = runtimeFromGlobals({ ExecutionEnvironment: { isServer: true }, WorldObjectManager: { getAll: () => [] }, PlayerManager: { getAll: () => ["p"] } });
  assert.deepEqual(withPlayers.players(), ["p"]);
  const client = runtimeFromGlobals({ ExecutionEnvironment: { isClient: true }, LevelObjects: { near: o => [o] } });
  assert.equal(client.side, "client");
  assert.deepEqual(client.levelObjectsNear({ radius: 1 }), [{ radius: 1 }]);
  const withWorld = runtimeFromGlobals({ ExecutionEnvironment: { isClient: true }, LevelObjects: { near: () => [] }, World: { scheduledEntities: () => ["s"] } });
  assert.deepEqual(withWorld.scheduledEntities(), ["s"]);
  // The server also has a LevelObjects global, without near: it must never be mistaken for the client.
  assert.equal(runtimeFromGlobals({ ExecutionEnvironment: { isServer: true }, LevelObjects: {} }), null);
  assert.equal(runtimeFromGlobals({}), null);
});

// ---- getNearbyPeds ---------------------------------------------------------------------------------------------------------------

test("getNearbyPeds: every ped in range, nearest first, on both sides (default 200 cm)", () => {
  const server = pedServer([entity(1, { x: 150, y: 0, z: 0 }), entity(2, { x: 500, y: 0, z: 0 })], [entity(3, { x: 50, y: 0, z: 0 })]);
  assert.deepEqual(server.getNearbyPeds({ x: 0, y: 0, z: 0 }), [
    { ped: 3, coords: { x: 50, y: 0, z: 0 }, distance: 50, kind: "character" },
    { ped: 1, coords: { x: 150, y: 0, z: 0 }, distance: 150, kind: "npc" },
  ]);
  assert.equal(server.getNearbyPeds({ x: 0, y: 0, z: 0 }, 1000).length, 3);
  assert.deepEqual(server.getNearbyPeds({ x: 0, y: 0, z: 0 }, 10), []);

  const client = pedClient([native("A", { x: 100, y: 0, z: 0 }), native("B", { x: 20, y: 0, z: 0 }), native("Off", { x: 1, y: 0, z: 0 }, { spawned: false })]);
  assert.deepEqual(client.getNearbyPeds({ x: 0, y: 0, z: 0 }).map(row => row.ped), ["B", "A"]);
  assert.throws(() => client.getNearbyPeds({ x: 0, y: 0 }), TypeError);
});

// ---- Players on the server -------------------------------------------------------------------------------------------------------

function playerServer(players, eligible) {
  return createUtils({ side: "server", worldObjects: () => [], players: () => players, isPlayerEligible: eligible });
}

test("server players: closest and nearby use the player id as ped and only eligible players", () => {
  const players = [entity(1, { x: 120, y: 0, z: 0 }), entity(2, { x: 30, y: 40, z: 0 }), entity(3, { x: 10, y: 0, z: 0 })];
  const utils = playerServer(players, player => player.id !== 3); // 3: not in game
  assert.deepEqual(utils.getClosestPlayer({ x: 0, y: 0, z: 0 }), { playerId: 2, playerPed: 2, playerCoords: { x: 30, y: 40, z: 0 }, distance: 50 });
  assert.deepEqual(utils.getNearbyPlayers({ x: 0, y: 0, z: 0 }).map(row => [row.id, row.ped, row.distance]), [[2, 2, 50], [1, 1, 120]]);
  assert.equal(utils.getClosestPlayer({ x: 0, y: 0, z: 0 }, 40), null);
  assert.deepEqual(utils.getNearbyPlayers({ x: 0, y: 0, z: 0 }, 40), []);
});

test("server players: includePlayer is ignored (but must be a boolean) and a throwing filter excludes the player", () => {
  const utils = playerServer([entity(1, { x: 0, y: 0, z: 0 }), entity(2, { x: 5, y: 0, z: 0 })], player => { if (player.id === 1) throw new Error("x"); return true; });
  assert.equal(utils.getClosestPlayer({ x: 0, y: 0, z: 0 }, 200, true).playerId, 2);
  assert.equal(utils.getNearbyPlayers({ x: 0, y: 0, z: 0 }, 200, false).length, 1);
  assert.throws(() => utils.getClosestPlayer({ x: 0, y: 0, z: 0 }, 200, "yes"), TypeError);
  assert.throws(() => createUtils({ side: "server", worldObjects: () => [] }).getNearbyPlayers({ x: 0, y: 0, z: 0 }), /native API unavailable/);
});

// ---- Players on the client (asked to the server) -----------------------------------------------------------------------------

function playerClient(answer) {
  const queries = [];
  const utils = createUtils({ side: "client", levelObjectsNear: () => [], scheduledEntities: () => [],
    requestPlayers: query => { queries.push(query); return answer(query); } });
  return { utils, queries };
}

test("client players: return Promises, ask the server with the validated query and sort the rows", async () => {
  const { utils, queries } = playerClient(() => Promise.resolve([
    { id: 4, coords: { x: 90, y: 0, z: 0 }, distance: 90 }, { id: 9, coords: { x: 10, y: 0, z: 0 }, distance: 10 }, { id: "x", coords: null }]));
  const closest = utils.getClosestPlayer({ x: 0, y: 0, z: 0 });
  assert.ok(closest instanceof Promise);
  assert.deepEqual(await closest, { playerId: 9, playerPed: 9, playerCoords: { x: 10, y: 0, z: 0 }, distance: 10 });
  assert.deepEqual((await utils.getNearbyPlayers({ x: 1, y: 2, z: 3 }, 500, true)).map(row => [row.id, row.ped]), [[9, 9], [4, 4]]);
  assert.deepEqual(queries, [
    { mode: "closest", coords: { x: 0, y: 0, z: 0 }, maxDistance: DEFAULT_DISTANCE, includePlayer: false },
    { mode: "nearby", coords: { x: 1, y: 2, z: 3 }, maxDistance: 500, includePlayer: true },
  ]);
});

test("client players: empty answers give null / [] and bad arguments reject without asking the server", async () => {
  const { utils, queries } = playerClient(() => Promise.resolve([]));
  assert.equal(await utils.getClosestPlayer({ x: 0, y: 0, z: 0 }), null);
  assert.deepEqual(await utils.getNearbyPlayers({ x: 0, y: 0, z: 0 }), []);
  await assert.rejects(utils.getClosestPlayer({ x: 0 }), TypeError);
  await assert.rejects(utils.getNearbyPlayers({ x: 0, y: 0, z: 0 }, -5), TypeError);
  await assert.rejects(utils.getNearbyPlayers({ x: 0, y: 0, z: 0 }, 200, 1), TypeError);
  assert.equal(queries.length, 2);
});

// ---- Client requester -------------------------------------------------------------------------------------------------------------

function requester(options = {}) {
  const sent = [], timers = new Map();
  let nextTimer = 0;
  const r = createPlayerRequester({
    emitServer: (name, payload) => sent.push([name, payload]),
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimer: id => timers.delete(id),
    ...options,
  });
  return { r, sent, timers };
}

test("requester: sends a numbered query and resolves with the matching answer only", async () => {
  const { r, sent, timers } = requester();
  const a = r.request({ mode: "nearby" }), b = r.request({ mode: "closest" });
  assert.deepEqual(sent, [[PLAYER_QUERY_EVENT, { requestId: 1, mode: "nearby" }], [PLAYER_QUERY_EVENT, { requestId: 2, mode: "closest" }]]);
  r.handleResult({ requestId: 99, ok: true, players: [] });                       // not ours: ignored
  r.handleResult(JSON.stringify({ requestId: 2, ok: true, players: [{ id: 5 }] })); // string payloads are parsed
  assert.deepEqual(await b, [{ id: 5 }]);
  r.handleResult({ requestId: 1, ok: false, reason: "NOT_IN_GAME" });
  await assert.rejects(a, error => error.code === "NOT_IN_GAME");
  assert.equal(r.pendingCount(), 0);
  assert.equal(timers.size, 0);
  assert.equal(PLAYER_RESULT_EVENT, "ms-core:utils:players:result");
});

test("requester: timeout, pending cap, malformed reasons and stop", async () => {
  const { r, timers } = requester({ maxPending: 2 });
  const a = r.request({}), b = r.request({});
  await assert.rejects(r.request({}), error => error.code === "TOO_MANY_PENDING");
  const [first] = timers.values();
  assert.equal(first.ms, 5000);
  first.fn();
  await assert.rejects(a, error => error.code === "TIMEOUT");
  r.handleResult({ requestId: 1, ok: true, players: [] }); // late answer after the timeout: ignored
  r.handleResult({ requestId: 2, ok: false, reason: "<script>" });
  await assert.rejects(b, error => error.code === "FAILED");
  const c = r.request({});
  r.cancelAll("STOPPED");
  await assert.rejects(c, error => error.code === "STOPPED");
});

// ---- Registration as a sharedScript -------------------------------------------------------------------------------------------

function runScript(globals) {
  const registered = [], errors = [], listeners = [], emitted = [];
  const context = vm.createContext({
    ...globals,
    Exports: { register: (name, value) => { registered.push([name, value]); return true; } },
    Events: { on: (name, fn) => listeners.push([name, fn]), emitServer: (name, payload) => emitted.push([name, payload]) },
    setTimeout: () => 1, clearTimeout: () => {},
    console: { error: message => errors.push(message) },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "shared", "utils.js"), "utf8"), context);
  return { registered, errors, listeners, emitted };
}

test("as a sharedScript it registers Utils on the client only (the server registers it from main.js)", async () => {
  const server = runScript({ ExecutionEnvironment: { isServer: true }, WorldObjectManager: { getAll: () => [] } });
  assert.deepEqual([server.registered, server.errors, server.listeners], [[], [], []]);

  const client = runScript({ ExecutionEnvironment: { isClient: true }, LevelObjects: { near: () => [{ key: "L:K", position: { x: 0, y: 0, z: 0 }, distance: 0 }] },
    World: { scheduledEntities: () => [native("FatLady", { x: 0, y: 0, z: 10 })] } });
  const utils = client.registered[0][1];
  assert.equal(utils.side, "client");
  assert.equal(utils.getClosestObject({ x: 0, y: 0, z: 0 }, 5).handle, "L:K");
  assert.equal(utils.getClosestPed({ x: 0, y: 0, z: 0 }).ped, "FatLady");
  assert.deepEqual(client.listeners.map(([name]) => name).sort(), [PLAYER_RESULT_EVENT, "resourceStop"]);

  // Round trip through the registered listener.
  const pending = utils.getClosestPlayer({ x: 0, y: 0, z: 0 }, 300, true);
  await new Promise(resolve => setImmediate(resolve));
  const [[event, query]] = client.emitted;
  assert.equal(event, PLAYER_QUERY_EVENT);
  assert.deepEqual(JSON.parse(JSON.stringify(query)), { requestId: 1, mode: "closest", coords: { x: 0, y: 0, z: 0 }, maxDistance: 300, includePlayer: true });
  client.listeners.find(([name]) => name === PLAYER_RESULT_EVENT)[1]({ requestId: 1, ok: true, players: [{ id: 3, coords: { x: 0, y: 0, z: 100 }, distance: 100 }] });
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { playerId: 3, playerPed: 3, playerCoords: { x: 0, y: 0, z: 100 }, distance: 100 });
});

test("a missing native API on the client is logged, never thrown (ms-core must keep starting)", () => {
  const result = runScript({ ExecutionEnvironment: { isClient: true } });
  assert.deepEqual(result.registered, []);
  assert.equal(result.errors.length, 1);
});

test("the manifest ships the shared script and declares the Utils export", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).mafiahub;
  assert.deepEqual(manifest.sharedScripts, ["shared/utils.js"]);
  assert.ok(manifest.exports.includes("Utils") && manifest.exports.includes("Core"));
});
