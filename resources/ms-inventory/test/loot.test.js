"use strict";

// STORY-04.14: native loot adoption (server/loot.js) through the single adoptNative call site of server/game.js. The REAL service, hooks and
// catalog (test/helpers/inventory-env.js), the real game adapter over a FAKE player whose `inventory.adoptNative` answers like the spike saw
// (a few ms later, through its callback; NATIVE_DELTA_NOT_FOUND / NOT_ALLOWED / STALE on demand), fake session views and a fake clock. The
// drop-cap test runs the real drops.js. Nothing here talks to ArcaneMP or a database: it verifies the logic, not the game.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeEnv, item } = require("./helpers/inventory-env");
const { createLoot, MAX_IDS_PER_SESSION } = require("../server/loot");
const { createDrops, PLAYER_RATE_MS } = require("../server/drops");
const { loadConfig } = require("../server/config");
const game = require("../server/game");

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "server");
const TOADSTOOL = "LeapingToadstool_Byproduct";
// maxPerDelta 10 (the default is 1, SEC-02): the tests below use deltas of up to 4 units; the bounds themselves have their own tests at the end.
// maxPerSession is mandatory (SEC-16) and set high so only the quota tests reach it.
const NATIVE_MAP = Object.freeze([Object.freeze({ nativeId: TOADSTOOL, item: "potion", ratio: 1, maxPerDelta: 10, maxPerSession: 100000 }), Object.freeze({ nativeId: "Moonstone", item: "scroll", ratio: 1, maxPerDelta: 10, maxPerSession: 100000 })]);
const settle = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
const stripComments = source => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

// A delta as the spike logged it: { adoptionId, sequence, item: <the native row after the change>, change, reason: "unknown" }.
const delta = (adoptionId, itemId = TOADSTOOL, change = 1) => ({
  adoptionId, sequence: Number(adoptionId.split("-")[0]), change, reason: "unknown",
  item: { itemId, holder: "ResourceInventory", variation: "", count: change, kind: "item", unique: false, identified: false, equipped: false, hoodUp: false, appearanceOverride: "", stats: null },
});

function makeWorld({ nativeMap = NATIVE_MAP, systemDrop = null } = {}) {
  const env = makeEnv();
  const state = { active: new Set(), connections: new Map(), writable: null, ready: true, inHandler: false, lateCalls: 0, drops: [], retired: [], logs: [], retireAnswer: true, audit: [], auditAnswer: true };
  // The real service with the audit seam of the flush replaced by a recorder (the test env has no persistence log).
  const service = { ...env.service, log: row => { if (state.auditAnswer) state.audit.push(structuredClone(row)); return state.auditAnswer; } };
  // The fake connection: adoptNative records whether it ran inside the handler's synchronous run, and answers ~3 ms later (a macrotask).
  function connect(playerId) {
    const answers = [];
    const player = {
      id: playerId, connected: true, position: { x: 100, y: 200, z: 300 }, virtualWorld: 0, location: () => ({ areaId: "Overland" }), calls: [], answers,
      inventory: {
        adoptNative(...args) {
          const [adoptionId, options, callback] = args;
          player.calls.push({ adoptionId, options: structuredClone(options), arity: args.length, inHandler: state.inHandler });
          if (!state.inHandler) state.lateCalls += 1;
          const answer = answers.shift() || null;
          setImmediate(() => (answer ? callback(Object.assign(new Error(answer), { code: answer }), null)
            : callback(null, { revision: 7, rows: 1, item: { itemId: options.itemIds[0], holder: "ResourceInventory", variation: "", count: 1, kind: "item" } })));
        },
      },
    };
    state.connections.set(playerId, player);
    return player;
  }
  const loot = createLoot({
    nativeMap, service, getDefinition: name => env.catalog.get(name), isReady: () => state.ready,
    isActive: playerId => state.active.has(playerId), sessionOf: playerId => env.state.players.get(playerId)?.sessionId,
    isConnected: player => state.connections.get(player.id) === player, writable: () => state.writable,
    adopt: (player, adoptionId, itemIds) => game.adopt(player, adoptionId, itemIds), placement: player => game.placement(player),
    systemDrop: systemDrop || (async ({ committed, ...request }) => { state.drops.push(structuredClone(request)); if (committed) committed("drop:1"); return { ok: true, key: "drop:1" }; }),
    retire: (info, row) => { state.retired.push([structuredClone(info), structuredClone(row)]); return state.retireAnswer; },
    clock: () => env.state.now, logger: { error: line => state.logs.push(line) },
  });
  // The handler of main.js, with the flag the fake adoptNative reads.
  const handle = (player, body) => { state.inHandler = true; try { return loot.nativeDelta(player, body); } finally { state.inHandler = false; } };
  async function join(playerId, characterId, options) {
    const p = await env.join(playerId, characterId, options);
    state.active.add(playerId);
    return { ...p, player: connect(playerId) };
  }
  const count = (p, name = "potion") => env.service.count(p.key, name).count;
  return { env, state, loot, handle, join, connect, count };
}

// ---- adoption ----

test("A mapped delta is adopted inside the handler's synchronous run, with the allowlist of the native map, and the mapped item is added once", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, delta("19-1")), "ADOPTING");
  // Before the handler returned: exactly one call, with the id and { itemIds: [<the mapped id>] } (no await, query or timer came first).
  assert.equal(p.player.calls.length, 1);
  assert.deepEqual(p.player.calls[0], { adoptionId: "19-1", options: { itemIds: [TOADSTOOL] }, arity: 3, inHandler: true });
  assert.equal(w.count(p), 0, "the item is credited only once the game answered");
  await settle();
  assert.equal(w.count(p), 1);
  assert.deepEqual(w.state.retired, [[{ playerId: 1, sessionId: p.sessionId }, { itemId: TOADSTOOL, variation: "", count: 1 }]], "the adopted native row is queued for removal");
  assert.equal(w.state.lateCalls, 0);
  assert.deepEqual(w.state.logs, []);
  assert.deepEqual(w.state.drops, []);
});

test("The allowlist is the canonical id of the native map, also when the game reports another casing; count x ratio is what is added", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, delta("3-1", "moonSTONE", 4)), "ADOPTING");
  assert.deepEqual(p.player.calls[0].options, { itemIds: ["Moonstone"] });
  await settle();
  assert.equal(w.count(p, "scroll"), 4);
  assert.equal(w.state.retired[0][1].count, 4, "the native row is removed by the adopted amount, not by the converted one");
});

test("The create veto hook runs on the converted item: a veto adds nothing, drops nothing and is logged", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  const seen = [];
  assert.equal(w.env.hooks.register("other-res", "create", ctx => { seen.push(ctx.name); return false; }).ok, true);
  w.handle(p.player, delta("8-1"));
  await settle();
  assert.deepEqual(seen.includes("potion"), true);
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.drops, []);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /potion from LeapingToadstool_Byproduct was not added \(VETOED\)/);
});

// ---- the security check: one call site, always an allowlist ----

function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "ui-src", "test", "ui"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out); else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

test("adoptNative has a single call site, in game.js, and it always passes an options object with an itemIds allowlist", () => {
  const sites = [];
  for (const file of sourceFiles(ROOT)) {
    const code = stripComments(fs.readFileSync(file, "utf8"));
    for (const match of code.matchAll(/adoptNative\s*\(/g)) sites.push([path.relative(ROOT, file), code.slice(match.index, match.index + 80)]);
    // None of the forbidden shapes anywhere: adoptNative(id), adoptNative(id, undefined), adoptNative(id, {}), or an options object without itemIds.
    assert.equal(/adoptNative\s*\(\s*[^,()]*\)/.test(code), false, file + ": adoptNative(id)");
    assert.equal(/adoptNative\s*\([^,()]*,\s*(undefined|null|\{\s*\})/.test(code), false, file + ": adoptNative(id, undefined | null | {})");
  }
  assert.equal(sites.length, 1, JSON.stringify(sites));
  assert.equal(sites[0][0], path.join("server", "game.js"));
  assert.match(sites[0][1], /^adoptNative\(adoptionId, \{ itemIds: allow \}, done\)/);
});

test("game.adopt never calls the game without a non-empty allowlist of plain ids", async () => {
  const calls = [];
  const player = { id: 1, inventory: { adoptNative: (...args) => calls.push(args) } };
  for (const list of [undefined, null, [], [""], ["Moonstone", 5], ["Moon stone"], "Moonstone", {}]) {
    assert.deepEqual(await game.adopt(player, "1-1", list), { ok: false, code: "NO_ALLOWLIST" }, JSON.stringify(list));
  }
  assert.deepEqual(await game.adopt(player, "", ["Moonstone"]), { ok: false, code: "NO_ALLOWLIST" });
  assert.deepEqual(await game.adopt(player, undefined, ["Moonstone"]), { ok: false, code: "NO_ALLOWLIST" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await game.adopt({ id: 2 }, "1-1", ["Moonstone"]), { ok: false, code: "UNAVAILABLE" });
  // A throwing game is an answer too, never a throw.
  const broken = { id: 3, inventory: { adoptNative() { throw Object.assign(new Error("x"), { code: "PLAYER_DISCONNECTED" }); } } };
  assert.deepEqual(await game.adopt(broken, "1-1", ["Moonstone"]), { ok: false, code: "PLAYER_DISCONNECTED" });
});

test("main.js forwards the event in the handler itself: no await, promise or timer between the event and loot.nativeDelta", () => {
  const source = stripComments(fs.readFileSync(path.join(SERVER, "main.js"), "utf8"));
  const lines = source.split("\n").filter(line => line.includes("playerInventoryNativeDelta"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Events\.on\("playerInventoryNativeDelta", \(player, delta\) => \{ if \(loot\) loot\.nativeDelta\(player, delta\); \}\);$/);
  // loot.js's decision path is not async and holds no await.
  const loot = stripComments(fs.readFileSync(path.join(SERVER, "loot.js"), "utf8"));
  const decide = loot.slice(loot.indexOf("function decide("), loot.indexOf("function finish("));
  assert.ok(decide.length > 100);
  assert.equal(/\bawait\b|\basync\b|setTimeout|setImmediate|setTimer/.test(decide), false);
  assert.equal(/\basync\s+function\s+(nativeDelta|decide)\b/.test(loot), false);
});

// ---- foreign rows ----

test("An unmapped or foreign delta is not adopted: no call, no item, no removal, no drop, nothing logged", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, { ...delta("19-1", "BroomDarkWizard1"), item: { ...delta("19-1").item, itemId: "BroomDarkWizard1", holder: "BroomStorage", kind: "mount" } }), "FOREIGN");
  assert.equal(w.handle(p.player, delta("24-2", "Back_109_Legendary")), "FOREIGN");
  assert.equal(w.handle(p.player, delta("26-3", "Not An Id")), "FOREIGN");
  await settle();
  assert.equal(p.player.calls.length, 0);
  assert.deepEqual(w.env.service.inspect(p.key).document.items, []);
  assert.deepEqual(w.state.retired, []);
  assert.deepEqual(w.state.drops, []);
  assert.deepEqual(w.state.logs, []);
});

test("An empty native map adopts nothing at all", async () => {
  const w = makeWorld({ nativeMap: [] });
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, delta("19-1")), "FOREIGN");
  assert.equal(p.player.calls.length, 0);
});

test("A malformed delta is not adopted (bad adoptionId, zero or fractional change, no item)", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  for (const body of [{ ...delta("x"), adoptionId: 19 }, { ...delta("1-1"), adoptionId: "a b" }, { ...delta("1-1"), change: 0 }, { ...delta("1-1"), change: 1.5 }, { adoptionId: "1-1" }, null, "x"]) {
    assert.notEqual(w.handle(p.player, body), "ADOPTING", JSON.stringify(body));
  }
  assert.equal(w.handle(null, delta("1-1")), "INVALID");
  assert.equal(p.player.calls.length, 0);
});

// ---- idempotency ----

test("The idempotency key is playerId + sessionId + adoptionId: a relog may reuse an id once, a repeat in the same session is a no-op", async () => {
  const w = makeWorld();
  const a = await w.join(1, "11");
  assert.equal(w.handle(a.player, delta("5-1")), "ADOPTING");
  assert.equal(w.handle(a.player, delta("5-1")), "REPEATED");
  await settle();
  assert.equal(a.player.calls.length, 1);
  assert.equal(w.count(a), 1);
  // Session B: same player id and character, new ms-core session and a new connection.
  w.env.state.players.set(1, { sessionId: "9001", characterId: "11" });
  assert.equal(w.env.service.attachPlayer({ playerId: 1, sessionId: "9001", characterId: "11", key: a.key }).ok, true);
  const b = w.connect(1);
  assert.equal(w.handle(a.player, delta("7-2")), "INACTIVE", "the old connection is not this player any more");
  assert.equal(w.handle(b, delta("5-1")), "ADOPTING");
  assert.equal(w.handle(b, delta("5-1")), "REPEATED");
  await settle();
  assert.equal(b.calls.length, 1);
  assert.equal(w.count(a), 2);
  assert.deepEqual(w.state.retired.map(([info]) => info.sessionId), [a.sessionId, "9001"]);
});

test("The ids of one session are bounded: past the limit the oldest is forgotten and the game's own NOT_FOUND keeps it a no-op", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { maxWeight: 2147483647, slots: 10 });
  for (let n = 1; n <= MAX_IDS_PER_SESSION + 1; n++) assert.equal(w.handle(p.player, delta(n + "-" + n)), "ADOPTING");
  await settle(30);
  assert.equal(w.count(p), MAX_IDS_PER_SESSION + 1);
  assert.equal(w.loot.stats().players, 1);
  p.player.answers.push("NATIVE_DELTA_NOT_FOUND");
  assert.equal(w.handle(p.player, delta("1-1")), "ADOPTING", "the first id was forgotten");
  await settle();
  assert.equal(w.count(p), MAX_IDS_PER_SESSION + 1, "the game refused the reused id: nothing was added");
  assert.deepEqual(w.state.logs, []);
});

// ---- the game's answers ----

test("NATIVE_DELTA_NOT_FOUND (an id already used) adds nothing and is not logged as an error", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  p.player.answers.push("NATIVE_DELTA_NOT_FOUND");
  assert.equal(w.handle(p.player, delta("9-3")), "ADOPTING");
  await settle();
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.retired, []);
  assert.deepEqual(w.state.logs, []);
});

test("NATIVE_DELTA_NOT_ALLOWED and STALE_NATIVE_DELTA add nothing and are logged once each (throttled)", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  p.player.answers.push("NATIVE_DELTA_NOT_ALLOWED", "NATIVE_DELTA_NOT_ALLOWED", "STALE_NATIVE_DELTA", "STALE_NATIVE_DELTA");
  for (const id of ["1-1", "2-2", "3-3", "4-4"]) assert.equal(w.handle(p.player, delta(id)), "ADOPTING");
  await settle();
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.retired, []);
  assert.equal(w.state.logs.length, 2);
  assert.match(w.state.logs[0], /adopting LeapingToadstool_Byproduct failed \(NATIVE_DELTA_NOT_ALLOWED\); nothing was added/);
  assert.match(w.state.logs[1], /\(STALE_NATIVE_DELTA\)/);
  w.env.state.now += 61000;
  p.player.answers.push("STALE_NATIVE_DELTA");
  w.handle(p.player, delta("5-5"));
  await settle();
  assert.equal(w.state.logs.length, 3, "one line per minute and code");
});

test("The session re-check after the game's answer: an inventory that stopped being active in between gets nothing", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, delta("11-4")), "ADOPTING");
  w.env.state.players.delete(1); // the session ended while the game was answering
  await settle();
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.drops, []);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /adopted but the player's inventory is no longer active/);
});

test("A removal the mirror cannot queue is logged once and changes nothing else", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  w.state.retireAnswer = false;
  w.handle(p.player, delta("1-1"));
  await settle();
  assert.equal(w.count(p), 1);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /native row of LeapingToadstool_Byproduct could not be queued for removal/);
});

// ---- no space: the system drop ----

test("Converted loot without space becomes one system drop at the player's feet with the whole amount", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  assert.equal(w.handle(p.player, delta("12-1", TOADSTOOL, 3)), "ADOPTING");
  assert.equal(p.player.calls.length, 1);
  await settle();
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.drops, [{ position: { x: 100, y: 200, z: 300 }, virtualWorld: 0, areaId: "Overland", items: [{ name: "potion", count: 3 }], playerId: 1 }]);
  assert.equal(w.state.retired.length, 1);
  assert.deepEqual(w.state.logs, []);
});

test("Too heavy is no space too: the whole amount goes to the ground, never a part", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { slots: 10, maxWeight: 700 }); // two potions fit (300 g each), three do not
  w.handle(p.player, delta("13-1", TOADSTOOL, 3));
  await settle();
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.drops.map(drop => drop.items), [[{ name: "potion", count: 3 }]]);
});

test("No space and no known position: nothing is adopted (the native row vanishes by itself), one throttled error", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  p.player.location = () => null;
  assert.equal(w.handle(p.player, delta("14-1")), "NO_ROOM");
  assert.equal(w.handle(p.player, delta("15-1")), "NO_ROOM");
  assert.equal(p.player.calls.length, 0);
  assert.equal(w.state.logs.length, 1);
});

test("A refused system drop is logged; nothing is invented", async () => {
  const w = makeWorld({ systemDrop: async () => ({ ok: false, code: "DATABASE_UNAVAILABLE" }) });
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  w.handle(p.player, delta("16-1"));
  await settle();
  assert.equal(w.count(p), 0);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /its ground drop was refused \(DATABASE_UNAVAILABLE\)/);
});

test("Converted loot is exempt from the drop caps (ruling 10): with a player drop 1 s ago and MS_INVENTORY_DROP_MAX live drops, the real system drop is still created", async () => {
  const world = { live: new Map() };
  const api = {
    create(key, model, options) { const object = { id: world.live.size + 1, position: { x: options.x, y: options.y, z: options.z }, setVirtualWorld() {}, getLinearVelocity: () => ({ x: 0, y: 0, z: 0 }) }; world.live.set(key, object); return object; },
    destroy(key) { return world.live.delete(key); },
  };
  let drops = null;
  const w = makeWorld({ systemDrop: request => drops.systemDrop(request) });
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter", 1)] });
  const config = { ...loadConfig({}, { envFile: null }), dropMax: 1, playerSlots: 5 };
  drops = createDrops({
    service: w.env.service, repository: { loadDrops: async () => [], loadExpiredDrops: async () => [] }, objects: game.worldObjects(() => api),
    placement: playerId => game.placement(w.state.connections.get(playerId)), send: () => {}, getDefinition: name => w.env.catalog.get(name),
    hooks: w.env.hooks, writable: () => w.env.state.writable, config, clock: () => w.env.state.now, setTimer: () => 0, clearTimer: () => {}, logger: { error: line => w.state.logs.push(line) },
  });
  await drops.load();
  // The player's own drop: it fills the global cap (1) and starts the player's 3 s rate.
  assert.equal((await w.env.service.open(1, p.sessionId)).ok, true);
  const own = await drops.playerDrop({ playerId: 1, sessionId: p.sessionId, characterId: "11", from: { key: p.key, slot: 1 }, toSlot: 1, count: 1, expectedRev: w.env.service.inspect(p.key).rev });
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.equal(drops.size(), 1);
  // Inventory full again (the only slot holds a letter), 1 s later.
  assert.equal(w.env.service.add(p.key, "letter", 1).ok, true);
  w.env.state.now += 1000;
  assert.equal(w.handle(p.player, delta("17-1", TOADSTOOL, 2)), "ADOPTING");
  await settle(20);
  assert.equal(drops.size(), 2, "the cap and the rate did not stop the system drop");
  const created = [...w.env.service.inspect(p.key).document.items];
  assert.deepEqual(created.map(row => row.name), ["letter"], "the player inventory is unchanged");
  const keys = [...world.live.keys()];
  assert.equal(keys.length, 2);
  const lootDrop = keys.map(key => "drop:" + key.slice("ms-inventory:drop:".length)).map(key => w.env.service.inspect(key)).find(view => view.ok && view.document.items.some(row => row.name === "potion"));
  assert.ok(lootDrop, "a drop holds the converted potions");
  assert.deepEqual(lootDrop.document.items.map(row => [row.name, row.count]), [["potion", 2]]);
  assert.deepEqual(w.state.logs, []);
  drops.stop();
});

// ---- OP-12: not active or degraded ----

test("Not active (OP-12): no adoption, nothing added, one throttled error", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  w.state.active.delete(1);
  assert.equal(w.handle(p.player, delta("19-1")), "INACTIVE");
  assert.equal(w.handle(p.player, delta("20-1")), "INACTIVE");
  const stranger = w.connect(2); // in game, no inventory at all
  assert.equal(w.handle(stranger, delta("21-1")), "INACTIVE");
  await settle();
  assert.equal(p.player.calls.length + stranger.calls.length, 0);
  assert.equal(w.count(p), 0);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /LeapingToadstool_Byproduct was picked up while the player's inventory is not active; it was not adopted/);
});

test("Not ready, or the service degraded (OP-12): no adoption, nothing added, one throttled error per cause", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  w.state.writable = "DATABASE_UNAVAILABLE";
  assert.equal(w.handle(p.player, delta("1-1")), "DEGRADED");
  assert.equal(w.handle(p.player, delta("2-1")), "DEGRADED");
  w.state.writable = "REVISION_CONFLICT"; // a blocked (read-only) inventory
  assert.equal(w.handle(p.player, delta("3-1")), "DEGRADED");
  w.state.writable = null;
  w.state.ready = false;
  assert.equal(w.handle(p.player, delta("4-1")), "INACTIVE");
  await settle();
  assert.equal(p.player.calls.length, 0);
  assert.equal(w.count(p), 0);
  assert.equal(w.state.logs.length, 2);
  assert.match(w.state.logs[0], /read-only \(DATABASE_UNAVAILABLE\); it was not adopted/);
  // Back to normal: the next delta is adopted.
  w.state.ready = true;
  assert.equal(w.handle(p.player, delta("5-1")), "ADOPTING");
  await settle();
  assert.equal(w.count(p), 1);
});

test("After shutdown nothing is adopted", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  w.loot.shutdown();
  assert.equal(w.handle(p.player, delta("1-1")), "INVALID");
  assert.equal(p.player.calls.length, 0);
});

test("createLoot refuses missing dependencies", () => {
  assert.throws(() => createLoot({}), TypeError);
  const w = makeWorld();
  assert.throws(() => createLoot({ nativeMap: [], service: w.env.service }), /must be a function/);
});

// ---- SEC-02 (STORY-04.21): bounded amounts, rate-limited fallback, audit rows ----

const UNBOUNDED = Object.freeze([Object.freeze({ nativeId: TOADSTOOL, item: "potion", maxPerSession: 100 })]); // no maxPerDelta: the default of 1 applies

test("SEC-02: the default maxPerDelta is 1: a delta of 2 or of 999999999 adds nothing, calls the game never and is logged once", async () => {
  const w = makeWorld({ nativeMap: UNBOUNDED });
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, delta("1-1", TOADSTOOL, 999999999)), "OVER_LIMIT");
  assert.equal(w.handle(p.player, delta("2-1", TOADSTOOL, 2)), "OVER_LIMIT");
  await settle();
  assert.equal(p.player.calls.length, 0, "the delta is not adopted: the native row vanishes by itself");
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.retired, []);
  assert.deepEqual(w.state.drops, []);
  assert.deepEqual(w.state.audit, []);
  assert.equal(w.state.logs.length, 1, "throttled");
  assert.match(w.state.logs[0], /exceeded its limit per delta \(1\); it was not adopted/);
  assert.equal(w.handle(p.player, delta("3-1", TOADSTOOL, 1)), "ADOPTING", "a delta within the limit still works");
  await settle();
  assert.equal(w.count(p), 1);
});

test("SEC-02: an explicit maxPerDelta is the ceiling: equal passes, one above does not (also with a full inventory, where it would be a system drop)", async () => {
  const map = [{ nativeId: TOADSTOOL, item: "potion", maxPerDelta: 3, maxPerSession: 100 }];
  const w = makeWorld({ nativeMap: map });
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  assert.equal(w.handle(p.player, delta("1-1", TOADSTOOL, 4)), "OVER_LIMIT");
  assert.equal(w.handle(p.player, delta("2-1", TOADSTOOL, 3)), "ADOPTING");
  await settle();
  assert.deepEqual(w.state.drops.map(drop => drop.items), [[{ name: "potion", count: 3 }]]);
});

test("SEC-02: an entry with an invalid bound is never adopted (fail closed)", async () => {
  for (const extra of [{ maxPerDelta: 0, maxPerSession: 5 }, { maxPerDelta: 1.5, maxPerSession: 5 }, { maxPerDelta: "2", maxPerSession: 5 }, { maxPerSession: 0 }, { maxPerDelta: 5, maxPerSession: 4 },
    {}, { maxPerDelta: 3 }, { maxPerSession: undefined }, { maxPerSession: null }, { maxPerSession: "5" }, { maxPerSession: 1.5 }, { maxPerSession: 1000000000 }]) {
    const w = makeWorld({ nativeMap: [{ nativeId: TOADSTOOL, item: "potion", ...extra }] });
    const p = await w.join(1, "11");
    assert.equal(w.handle(p.player, delta("1-1")), "FOREIGN", JSON.stringify(extra));
    assert.equal(p.player.calls.length, 0);
  }
});

test("SEC-02: a burst of full-inventory deltas creates at most one system drop per window and character", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  const answers = [];
  for (let n = 1; n <= 6; n++) answers.push(w.handle(p.player, delta(n + "-1")));
  assert.deepEqual(answers, ["ADOPTING", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"]);
  await settle();
  assert.equal(p.player.calls.length, 1, "the refused deltas are not adopted either");
  assert.equal(w.state.drops.length, 1);
  assert.equal(w.state.retired.length, 1);
  assert.equal(w.state.logs.length, 1, "throttled");
  assert.match(w.state.logs[0], /a ground drop was already made for this character a moment ago; it was not adopted/);
  // Inside the window still refused, one window later the next one is allowed.
  w.env.state.now += PLAYER_RATE_MS - 1;
  assert.equal(w.handle(p.player, delta("7-1")), "RATE_LIMITED");
  w.env.state.now += 1;
  assert.equal(w.handle(p.player, delta("8-1")), "ADOPTING");
  await settle();
  assert.equal(w.state.drops.length, 2);
});

test("SEC-02: the drop window is per character: another character's full inventory is not held back, and room in the inventory never uses the window", async () => {
  const w = makeWorld();
  const a = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  const b = await w.join(2, "12", { slots: 1, items: [item(1, "letter")] });
  const c = await w.join(3, "13");
  assert.equal(w.handle(a.player, delta("1-1")), "ADOPTING");
  assert.equal(w.handle(b.player, delta("1-1")), "ADOPTING");
  for (let n = 1; n <= 5; n++) assert.equal(w.handle(c.player, delta(n + "-1")), "ADOPTING");
  await settle();
  assert.equal(w.state.drops.length, 2);
  assert.equal(w.count(c), 5);
});

test("SEC-02: every credited adoption writes exactly one loot_adopt row, in the same synchronous step as the add", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  assert.equal(w.handle(p.player, delta("19-1", TOADSTOOL, 3)), "ADOPTING");
  assert.deepEqual(w.state.audit, [], "nothing before the game answered");
  await settle();
  assert.equal(w.count(p), 3);
  assert.deepEqual(w.state.audit, [{
    action: "loot_adopt", inventoryKey: p.key, targetKey: null, actorCharacterId: "11", itemName: "potion", itemCount: 3,
    details: { nativeId: TOADSTOOL, change: 3, adoptionId: "19-1", via: "inventory" },
  }]);
  assert.deepEqual(w.state.logs, []);
});

test("SEC-02: a system drop writes its loot_adopt row inside the drop's commit step, with the drop key as target", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { slots: 1, items: [item(1, "letter")] });
  w.handle(p.player, delta("12-1", TOADSTOOL, 2));
  await settle();
  assert.deepEqual(w.state.audit, [{
    action: "loot_adopt", inventoryKey: p.key, targetKey: "drop:1", actorCharacterId: "11", itemName: "potion", itemCount: 2,
    details: { nativeId: TOADSTOOL, change: 2, adoptionId: "12-1", via: "drop" },
  }]);
});

test("SEC-02: nothing credited, nothing audited: foreign, refused, vetoed, repeated, failed and stale deltas write no row", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  w.handle(p.player, delta("1-1", "Back_109_Legendary"));
  w.handle(p.player, delta("2-1", TOADSTOOL, 11)); // above maxPerDelta 10
  p.player.answers.push("NATIVE_DELTA_NOT_ALLOWED", "NATIVE_DELTA_NOT_FOUND");
  w.handle(p.player, delta("3-1"));
  w.handle(p.player, delta("4-1"));
  assert.equal(w.handle(p.player, delta("4-1")), "REPEATED");
  await settle();
  assert.equal(w.count(p), 0);
  assert.deepEqual(w.state.audit, []);
  assert.equal(w.env.hooks.register("other-res", "create", () => false).ok, true);
  w.handle(p.player, delta("5-1"));
  await settle();
  assert.deepEqual(w.state.audit, [], "a vetoed add credits nothing");
  w.env.state.players.delete(1);
  w.handle(p.player, delta("6-1"));
  await settle();
  assert.deepEqual(w.state.audit, [], "an inventory that is gone credits nothing");
});

test("SEC-02: an audit row that cannot be queued is logged; the credit that was already made stays", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11");
  w.state.auditAnswer = false;
  w.handle(p.player, delta("1-1"));
  await settle();
  assert.equal(w.count(p), 1);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /loot_adopt audit row of potion from LeapingToadstool_Byproduct could not be queued/);
});

test("SEC-02/SEC-16: the mandatory maxPerSession quota counts native units per player session and mapped id", async () => {
  const map = [{ nativeId: TOADSTOOL, item: "potion", maxPerDelta: 2, maxPerSession: 5 }, { nativeId: "Moonstone", item: "scroll", maxPerDelta: 2, maxPerSession: 100 }];
  const w = makeWorld({ nativeMap: map });
  const p = await w.join(1, "11", { slots: 10 });
  assert.equal(w.handle(p.player, delta("1-1", TOADSTOOL, 2)), "ADOPTING");
  assert.equal(w.handle(p.player, delta("2-1", TOADSTOOL, 2)), "ADOPTING");
  assert.equal(w.handle(p.player, delta("3-1", TOADSTOOL, 2)), "OVER_QUOTA", "2 + 2 + 2 > 5, claimed before the game answered");
  assert.equal(w.handle(p.player, delta("4-1", TOADSTOOL, 1)), "ADOPTING", "the 5th unit still fits");
  assert.equal(w.handle(p.player, delta("5-1", TOADSTOOL, 1)), "OVER_QUOTA");
  for (let n = 6; n < 12; n++) assert.equal(w.handle(p.player, delta(n + "-1", "Moonstone", 2)), "ADOPTING", "another mapped id has its own quota");
  await settle();
  assert.equal(w.count(p), 5);
  assert.equal(w.count(p, "scroll"), 12);
  assert.equal(w.state.logs.length, 1);
  assert.match(w.state.logs[0], /reached its limit per session \(5\)/);
  assert.equal(w.state.audit.filter(row => row.itemName === "potion").length, 3);
  // A new session starts a new quota.
  w.env.state.players.set(1, { sessionId: "9001", characterId: "11" });
  assert.equal(w.env.service.attachPlayer({ playerId: 1, sessionId: "9001", characterId: "11", key: p.key }).ok, true);
  const b = w.connect(1);
  assert.equal(w.handle(b, delta("1-1", TOADSTOOL, 2)), "ADOPTING");
});

test("SEC-02: units the game refused to adopt are free again for the quota", async () => {
  const w = makeWorld({ nativeMap: [{ nativeId: TOADSTOOL, item: "potion", maxPerDelta: 2, maxPerSession: 2 }] });
  const p = await w.join(1, "11");
  p.player.answers.push("STALE_NATIVE_DELTA");
  assert.equal(w.handle(p.player, delta("1-1", TOADSTOOL, 2)), "ADOPTING");
  assert.equal(w.handle(p.player, delta("2-1", TOADSTOOL, 2)), "OVER_QUOTA", "still reserved while the game has not answered");
  await settle();
  assert.equal(w.count(p), 0);
  assert.equal(w.handle(p.player, delta("3-1", TOADSTOOL, 2)), "ADOPTING");
  await settle();
  assert.equal(w.count(p), 2);
});
