"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createUtils, createPlayerRequester, createWaitFor, runtimeFromGlobals, math, getRelativeCoords, NEARBY_OBJECTS_LIMIT, RAYCAST_MAX_DISTANCE, CLIENT_MAX_RADIUS, DEFAULT_DISTANCE, PLAYER_QUERY_EVENT, PLAYER_RESULT_EVENT } = require("../shared/utils");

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

// ---- getNearbyObjects ----------------------------------------------------------------------------------------------------------

test("getNearbyObjects server: every world object in range, nearest first, ties in list order", () => {
  const a = object(1, { x: 300, y: 0, z: 0 }), b = object(2, { x: 100, y: 0, z: 0 }), c = object(3, { x: 0, y: 100, z: 0 }), far = object(4, { x: 900, y: 0, z: 0 });
  const rows = serverUtils([a, b, c, far, object(5, null)]).getNearbyObjects({ x: 0, y: 0, z: 0 }, 300);
  assert.deepEqual(rows.map(row => [row.handle.id, row.distance]), [[2, 100], [3, 100], [1, 300]]);
  assert.deepEqual(serverUtils([]).getNearbyObjects({ x: 0, y: 0, z: 0 }, 100), []);
  assert.throws(() => serverUtils([]).getNearbyObjects({ x: 0, y: 0 }, 100), TypeError);
});

test("getNearbyObjects client: LevelObjects.near with a 100 limit and a capped radius, rows without key or position skipped", () => {
  const calls = [];
  const rows = clientUtils([
    { key: "L:B", position: { x: 50, y: 0, z: 0 }, distance: 20 },
    { key: "L:A", position: { x: 10, y: 0, z: 0 }, distance: 5 },
    { key: 7, position: { x: 1, y: 0, z: 0 }, distance: 1 },
    { key: "L:C", position: null, distance: 1 },
  ], calls).getNearbyObjects({ x: 0, y: 0, z: 0 }, 99999);
  assert.deepEqual(rows.map(row => [row.handle, row.distance]), [["L:A", 5], ["L:B", 20]]);
  assert.deepEqual(calls, [{ center: { x: 0, y: 0, z: 0 }, radius: CLIENT_MAX_RADIUS, limit: NEARBY_OBJECTS_LIMIT }]);
});

// ---- raycastFromCamera ---------------------------------------------------------------------------------------------------------

function raycastUtils({ view = { position: { x: 0, y: 0, z: 100 }, rotation: { pitch: 0, yaw: 90, roll: 0 } }, hit = null } = {}) {
  const traces = [];
  const utils = createUtils({ side: "client", levelObjectsNear: () => [], captureCamera: () => view,
    lineTrace: (start, end, options) => { traces.push({ start, end, options }); return typeof hit === "function" ? hit(start, end) : hit; } });
  return { utils, traces };
}
const near = (a, b) => ["x", "y", "z"].every(k => Math.abs(a[k] - b[k]) < 1e-9);

test("raycastFromCamera: traces along the camera view for 1000 cm by default and returns a plain hit", () => {
  const { utils, traces } = raycastUtils({ hit: {
    location: { x: 0, y: 400, z: 100 }, impactPoint: { x: 0, y: 401, z: 100 }, impactNormal: { x: 0, y: -1, z: 0 }, normal: { x: 9, y: 9, z: 9 },
    distance: 401, objectType: "worldStatic", surface: "Stone", levelObject: "Hogwarts:Door_1", entity: null, actor: { name: "local", class: "X" } } });
  const hit = utils.raycastFromCamera();
  assert.equal(traces.length, 1);
  assert.deepEqual(traces[0].start, { x: 0, y: 0, z: 100 });
  assert.ok(near(traces[0].end, { x: 0, y: 1000, z: 100 }));
  assert.deepEqual(traces[0].options, {});
  assert.deepEqual({ ...hit, end: undefined }, { coords: { x: 0, y: 401, z: 100 }, normal: { x: 0, y: -1, z: 0 }, distance: 401, entity: null,
    levelObject: "Hogwarts:Door_1", surface: "Stone", objectType: "worldStatic", start: { x: 0, y: 0, z: 100 }, end: undefined });
  assert.equal("actor" in hit, false); // client-local names are never passed on
});

test("raycastFromCamera: pitch tilts the line, roll is ignored, the range is capped and entity hits keep type and id", () => {
  const { utils, traces } = raycastUtils({ view: { position: { x: 0, y: 0, z: 0 }, rotation: { pitch: 90, yaw: 0, roll: 45 } },
    hit: { impactPoint: { x: 0, y: 0, z: 50 }, distance: 50, entity: { type: "npc", id: 12 } } });
  const hit = utils.raycastFromCamera(1e9, { channel: "camera", ignore: [3] });
  assert.ok(near(traces[0].end, { x: 0, y: 0, z: RAYCAST_MAX_DISTANCE }));
  assert.deepEqual(traces[0].options, { channel: "camera", ignore: [3] });
  assert.deepEqual([hit.entity, hit.levelObject, hit.surface, hit.normal], [{ type: "npc", id: 12 }, null, null, null]);
});

test("raycastFromCamera: a miss or no camera gives null; bad arguments throw; the server refuses", () => {
  assert.equal(raycastUtils().utils.raycastFromCamera(), null);
  const noCamera = raycastUtils({ view: null });
  assert.equal(noCamera.utils.raycastFromCamera(), null);
  assert.equal(noCamera.traces.length, 0);
  const { utils } = raycastUtils();
  for (const distance of [0, -1, NaN, "10"]) assert.throws(() => utils.raycastFromCamera(distance), TypeError);
  assert.throws(() => utils.raycastFromCamera(100, { chanel: "camera" }), /unknown option chanel/);
  assert.throws(() => utils.raycastFromCamera(100, []), TypeError);
  assert.throws(() => createUtils({ side: "client", levelObjectsNear: () => [] }).raycastFromCamera(), /native API unavailable/);
  assert.throws(() => serverUtils([]).raycastFromCamera(), error => error.code === "CLIENT_ONLY");
});

// ---- getRelativeCoords ---------------------------------------------------------------------------------------------------------

test("getRelativeCoords: offset x forward, y right, z up in the frame of a yaw or a Rotator", () => {
  const origin = { x: 1000, y: 2000, z: 300 };
  assert.ok(near(getRelativeCoords(origin, 0, { x: 100, y: 0, z: 0 }), { x: 1100, y: 2000, z: 300 }));
  assert.ok(near(getRelativeCoords(origin, 0, { x: 0, y: 100, z: 50 }), { x: 1000, y: 2100, z: 350 }));
  assert.ok(near(getRelativeCoords(origin, 90, { x: 100, y: 0, z: 0 }), { x: 1000, y: 2100, z: 300 }));
  assert.ok(near(getRelativeCoords(origin, -90, { x: 0, y: 100, z: 0 }), { x: 1100, y: 2000, z: 300 }));
  assert.ok(near(getRelativeCoords(origin, { yaw: 0, pitch: 90 }, { x: 100, y: 0, z: 0 }), { x: 1000, y: 2000, z: 400 }));
  assert.ok(near(getRelativeCoords(origin, { yaw: 0, roll: 90 }, { x: 0, y: 100, z: 0 }), { x: 1000, y: 2000, z: 200 }));
  assert.deepEqual(serverUtils([]).getRelativeCoords(origin, 45, { x: 0, y: 0, z: 0 }), origin);
  for (const args of [[null, 0, origin], [origin, "90", origin], [origin, { pitch: 1 }, origin], [origin, 0, { x: 1 }], [origin, { yaw: NaN }, origin]]) {
    assert.throws(() => getRelativeCoords(...args), TypeError, JSON.stringify(args));
  }
});

// ---- math ----------------------------------------------------------------------------------------------------------------------

test("math.round: half away from zero, exact decimals, never -0", () => {
  assert.deepEqual([math.round(2.5), math.round(-2.5), math.round(1.005, 2), math.round(1.234, 1), math.round(-0.4), math.round(1e-7, 3), math.round(123.456, 0)],
    [3, -3, 1.01, 1.2, 0, 0, 123]);
  assert.equal(Object.is(math.round(-0.4), -0), false);
  for (const args of [[NaN], [1, 1.5], [1, -1], [1, 16], ["1"]]) assert.throws(() => math.round(...args), TypeError);
});

test("math.clamp and math.lerp", () => {
  assert.deepEqual([math.clamp(5, 0, 3), math.clamp(-5, 0, 3), math.clamp(2, 0, 3), math.clamp(5, 0, Infinity)], [3, 0, 2, 5]);
  assert.throws(() => math.clamp(1, 3, 0), TypeError);
  assert.throws(() => math.clamp(NaN, 0, 1), TypeError);
  assert.deepEqual([math.lerp(0, 100, 0.25), math.lerp(10, 20, 1.5)], [25, 25]);
  assert.deepEqual(math.lerp({ x: 0, y: 0, z: 0 }, { x: 10, y: 20, z: -40 }, 0.5), { x: 5, y: 10, z: -20 });
  assert.throws(() => math.lerp(0, { x: 1, y: 1, z: 1 }, 0.5), TypeError);
  assert.throws(() => math.lerp(0, 1, Infinity), TypeError);
});

test("math.groupdigits: pt-PT grouping by default, numbers or decimal strings", () => {
  assert.deepEqual([math.groupdigits(1234567.5), math.groupdigits(-1000), math.groupdigits(999), math.groupdigits("12345678901234567890"), math.groupdigits(0)],
    ["1 234 567,5", "-1 000", "999", "12 345 678 901 234 567 890", "0"]);
  assert.equal(math.groupdigits(1234567.25, ",", "."), "1,234,567.25");
  for (const args of [[NaN], ["1e5"], ["12a"], [1e21], [1, 5], [1, "     "]]) assert.throws(() => math.groupdigits(...args), TypeError, JSON.stringify(args));
  assert.equal(Object.isFrozen(math), true);
});

// ---- waitFor -------------------------------------------------------------------------------------------------------------------

function fakeTimers() {
  let clock = 0;
  const queue = [];
  return {
    setTimer: (fn, ms) => { queue.push({ at: clock + ms, fn }); },
    now: () => clock,
    async run(ms) {
      const end = clock + ms;
      for (;;) {
        await new Promise(resolve => setImmediate(resolve));
        queue.sort((a, b) => a.at - b.at);
        if (!queue.length || queue[0].at > end) break;
        const next = queue.shift();
        clock = next.at;
        next.fn();
      }
      clock = end;
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("waitFor: resolves with the first value other than undefined, null or false, polling every interval", async () => {
  const timers = fakeTimers();
  const waitFor = createWaitFor(timers);
  let calls = 0;
  const values = [undefined, null, false, 0];
  const pending = waitFor(() => values[calls++]);
  await timers.run(1000);
  assert.equal(await pending, 0);
  assert.equal(calls, 4);
  assert.equal(await waitFor(async () => "now"), "now");
});

test("waitFor: times out with code TIMEOUT and the given message; false waits forever; check errors reject", async () => {
  const timers = fakeTimers();
  const waitFor = createWaitFor(timers);
  const timedOut = waitFor(() => null, "Sem personagem.", 200, 50);
  timedOut.catch(() => {});
  await timers.run(200);
  await assert.rejects(timedOut, error => error.code === "TIMEOUT" && error.message === "Sem personagem.");
  let ready = false;
  const forever = waitFor(() => ready, undefined, false, 1000);
  await timers.run(600000);
  ready = true;
  await timers.run(1000);
  assert.equal(await forever, true);
  await assert.rejects(waitFor(() => { throw new RangeError("boom"); }), RangeError);
  for (const args of [[null], [() => 1, 5], [() => 1, "", -1], [() => 1, "", 10, 60001]]) await assert.rejects(waitFor(...args), TypeError);
});

test("waitFor on the Utils export uses the runtime timers", async () => {
  const timers = fakeTimers();
  const utils = createUtils({ side: "server", worldObjects: () => [], setTimer: timers.setTimer, now: timers.now });
  let n = 0;
  const pending = utils.waitFor(() => (++n === 3 ? n : null), undefined, 1000, 10);
  await timers.run(100);
  assert.equal(await pending, 3);
});

test("as a sharedScript the client wires Camera.capture, World.lineTrace and setTimeout into Utils", async () => {
  const traces = [];
  let timers = 0;
  const client = runScript({ ExecutionEnvironment: { isClient: true }, LevelObjects: { near: () => [] },
    Camera: { capture: () => ({ position: { x: 0, y: 0, z: 0 }, rotation: { pitch: 0, yaw: 0, roll: 0 } }) },
    World: { scheduledEntities: () => [], lineTrace: (start, end, options) => { traces.push([start, end, options]); return { impactPoint: { x: 500, y: 0, z: 0 }, distance: 500 }; } } });
  const utils = client.registered[0][1];
  assert.equal(utils.raycastFromCamera(2000, { complex: true }).distance, 500);
  assert.deepEqual(JSON.parse(JSON.stringify(traces)), [[{ x: 0, y: 0, z: 0 }, { x: 2000, y: 0, z: 0 }, { complex: true }]]);
  assert.equal(await utils.waitFor(() => "ok"), "ok");
  const server = runtimeFromGlobals({ ExecutionEnvironment: { isServer: true }, WorldObjectManager: { getAll: () => [] }, setTimeout: (fn, ms) => { timers++; return setTimeout(fn, ms); } });
  let n = 0;
  assert.equal(await createUtils(server).waitFor(() => (++n > 1 ? n : null), undefined, 1000, 1), 2);
  assert.equal(timers, 1);
});
