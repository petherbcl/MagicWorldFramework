"use strict";

// ms-character 0.10.0: the native inventory of a selected character comes from ms-inventory when it is present (STORY-05.01).
// Fake repository, game, core and Inventory: no database, no real ms-inventory. The absent path is the 0.9.1 behaviour.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLobby } = require("../server/lobby");
const { createGameAdapter } = require("../server/game");
const { loadConfig } = require("../server/config");

const config = loadConfig({}, { envFile: null });
const LEGACY = [{ itemId: "legacy-wand" }];
const LIVE = [{ itemId: "live-wand" }];
const ROWS = [{ itemId: "Neck_1", kind: "gear", equipped: true, variation: "AAAA" }, { itemId: "Broom_1", kind: "mount" }];
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// `mode`: "absent" | "notReady" | "ready". `prepare` replaces the fake's default answer. `real` runs the real game adapter's apply.
function fixture({ mode = "absent", prepare, probeThrows = false, real = false } = {}) {
  let now = 1000000;
  const character = { characterId: "1", userId: "1", firstName: "Ana", lastName: "Silva", house: "Ravenclaw", version: 0, lastPlayedAt: null, playSeconds: 0,
    state: { inventory: LEGACY, look: null, location: { areaId: "Overland", x: 10, y: 20, z: 30, yaw: 40 } } };
  const saved = [];
  const repository = { ensureHouseRole: async () => ["ravenclaw"], list: async () => [character], get: async () => structuredClone(character), touch: async () => {},
    save: async (characterId, userId, version, state) => { saved.push(structuredClone(state)); return { ...character, version: version + 1, state: structuredClone(state) }; },
    audit: async () => {} };
  const sessions = new Map([[1, { sessionId: "s1", userId: "1", ready: true }]]);
  const sent = [], applied = [], replaced = [], kicks = [], prepares = [], confirmations = [];
  const core = { Users: { get: id => sessions.get(id) || null, isReady: id => sessions.get(id)?.ready === true }, Players: { async enterGame() {} } };
  const game = { enterLobby(p, l) { l.previous = {}; }, async settleLobby() { return true; }, release() {}, cancel() {}, send(p, name, payload) { sent.push(payload.status); },
    kick(p, reason) { kicks.push(reason); }, async apply(p, c) { applied.push(structuredClone(c.state.inventory)); return { dead: false }; },
    capture: (p, previous) => ({ ...previous, inventory: structuredClone(LIVE) }) };
  const adapter = createGameAdapter(config);
  const nativePlayer = { id: 1, connected: true,
    inventory: { replace(rows, done) { replaced.push(structuredClone(rows)); done(null, { revision: 1 }); }, waitForRevision: () => Promise.resolve({}), list: () => structuredClone(LIVE) },
    location: () => ({ areaId: "Overland", x: 1, y: 2, z: 3, yaw: 4 }), release() {}, getLook: () => null, setSpawn() {},
    teleport() { setImmediate(() => adapter.complete(1, "teleport", 42, 0)); return 42; } };
  if (real) game.apply = (...args) => adapter.apply(...args);
  let lobby;
  const flags = { mode };
  const inventory = {
    present: () => { if (probeThrows) throw new Error("export gone"); return flags.mode !== "absent"; },
    isReady: () => flags.mode === "ready",
    prepare: async input => {
      prepares.push(input);
      confirmations.push(lobby.api.confirmApplying(input.playerId, input.sessionId, input.characterId)); // what ms-inventory asks while this runs
      return prepare ? prepare(input) : { ok: true, rows: structuredClone(ROWS) };
    },
  };
  lobby = createLobby({ repository, config, game, core, inventory, clock: () => (now += 1000), emit: () => {}, logger: { error() {} } });
  const player = real ? nativePlayer : { id: 1, connected: true };
  const open = () => lobby.open(player, { sessionId: "s1", userId: "1" });
  return { lobby, open, saved, sent, applied, replaced, kicks, prepares, confirmations, sessions, flags, character };
}

test("ms-inventory present and ready: replace receives the rows prepare returned, never the stored inventory", async () => {
  const f = fixture({ mode: "ready" }); await f.open();
  await f.lobby.select(1, "1");
  assert.deepEqual(f.prepares, [{ playerId: 1, sessionId: "s1", characterId: "1" }]);
  assert.deepEqual(f.confirmations, [true], "Characters.confirmApplying holds while prepare runs");
  assert.deepEqual(f.applied, [ROWS], "game.apply gets the two rows, not state.inventory");
  assert.equal(f.lobby.api.isPlaying(1), true);
  assert.deepEqual(f.saved[0].inventory, [], "the first save of the session writes inventory: []");
  await f.lobby.saveAll(); await f.lobby.api.save(1);
  assert.equal(f.saved.length, 3);
  assert.ok(f.saved.every(state => Array.isArray(state.inventory) && state.inventory.length === 0), "every later save writes inventory: []");
  await f.lobby.disconnect(1);
  assert.ok(f.saved.every(state => state.inventory.length === 0));
});

test("with the real game adapter player.inventory.replace gets exactly the rows of prepare (once) and nothing of the stored inventory", async () => {
  const f = fixture({ mode: "ready", real: true }); await f.open();
  await f.lobby.select(1, "1");
  assert.deepEqual(f.replaced, [ROWS]);
});

test("ms-inventory present but not ready (D18): prepare is not called, the native inventory becomes [], [] is saved and the character enters", async () => {
  const f = fixture({ mode: "notReady", real: true }); await f.open();
  await f.lobby.select(1, "1");
  assert.deepEqual(f.prepares, []);
  assert.deepEqual(f.replaced, [[]]);
  assert.equal(f.lobby.api.isPlaying(1), true);
  assert.deepEqual(f.saved.map(state => state.inventory), [[]]);
  await f.lobby.saveAll();
  assert.deepEqual(f.saved.map(state => state.inventory), [[], []]);
  assert.deepEqual(f.kicks, []);
});

test("ms-inventory absent: exactly the 0.9.1 behaviour (the stored native inventory is restored and the live one is saved)", async () => {
  const f = fixture({ mode: "absent", real: true }); await f.open();
  await f.lobby.select(1, "1");
  assert.deepEqual(f.prepares, []);
  assert.deepEqual(f.replaced, [LEGACY]);
  assert.deepEqual(f.saved.map(state => state.inventory), [LIVE]);
  await f.lobby.saveAll();
  assert.deepEqual(f.saved.map(state => state.inventory), [LIVE, LIVE]);
});

test("a probe that throws counts as absent", async () => {
  const f = fixture({ mode: "ready", probeThrows: true, real: true }); await f.open();
  await f.lobby.select(1, "1");
  assert.deepEqual(f.replaced, [LEGACY]);
  assert.deepEqual(f.prepares, []);
});

test("a refused or crashing prepare enters without a native inventory and still saves []", async () => {
  for (const prepare of [async () => ({ ok: false, code: "SESSION_MISMATCH" }), async () => ({ ok: false, code: "NOT_READY" }), async () => ({ ok: true, rows: "no" }), async () => { throw new Error("boom"); }]) {
    const f = fixture({ mode: "ready", prepare, real: true }); await f.open();
    await f.lobby.select(1, "1");
    assert.deepEqual(f.replaced, [[]]);
    assert.equal(f.lobby.api.isPlaying(1), true);
    assert.deepEqual(f.saved.map(state => state.inventory), [[]]);
  }
});

test("a session that ends while prepare is pending aborts: nothing is applied and nothing is saved", async () => {
  const gate = deferred();
  const f = fixture({ mode: "ready", prepare: () => gate.promise }); await f.open();
  const selecting = f.lobby.select(1, "1"); await tick(); await tick();
  assert.equal(f.prepares.length, 1);
  f.sessions.delete(1); f.lobby.sessionEnded("s1");
  gate.resolve({ ok: true, rows: ROWS });
  await assert.rejects(selecting, { code: "SESSION_EXPIRED" });
  assert.deepEqual(f.applied, []);
  assert.deepEqual(f.saved, []);
  assert.equal(f.lobby.api.isPlaying(1), false);
  assert.equal(f.lobby.api.confirmApplying(1, "s1", "1"), false);
});

test("an ms-core session replaced without the end event while prepare is pending also aborts before apply", async () => {
  const gate = deferred();
  const f = fixture({ mode: "ready", prepare: () => gate.promise }); await f.open();
  const selecting = f.lobby.select(1, "1"); await tick(); await tick();
  f.sessions.set(1, { sessionId: "other", userId: "1", ready: true });
  gate.resolve({ ok: true, rows: ROWS });
  await assert.rejects(selecting, { code: "SESSION_EXPIRED" });
  assert.deepEqual(f.applied, []);
  assert.deepEqual(f.saved, []);
  assert.match(f.kicks.at(-1), /carregar a personagem/);
});

test("confirmApplying is true only for a valid lobby applying that session and character; isPlaying and getSelected keep their meaning", async () => {
  const gate = deferred();
  const f = fixture({ mode: "ready", prepare: () => gate.promise }); await f.open();
  const api = f.lobby.api;
  assert.equal(api.confirmApplying(1, "s1", "1"), false, "in the lobby");
  const selecting = f.lobby.select(1, "1"); await tick(); await tick();
  assert.equal(api.confirmApplying(1, "s1", "1"), true);
  assert.equal(api.isPlaying(1), false); assert.equal(api.getSelected(1), null);
  assert.equal(api.confirmApplying(1, "s1", "2"), false, "another character");
  assert.equal(api.confirmApplying(1, "s2", "1"), false, "another session");
  assert.equal(api.confirmApplying(2, "s1", "1"), false, "another player");
  for (const bad of [["1", "s1", "1"], [1, 5, "1"], [1, "s1", 1], [1.5, "s1", "1"], [undefined, undefined, undefined]]) assert.equal(api.confirmApplying(...bad), false);
  f.sessions.set(1, { sessionId: "s1", userId: "1", ready: false });
  assert.equal(api.confirmApplying(1, "s1", "1"), false, "the ms-core session is not ready");
  f.sessions.set(1, { sessionId: "s1", userId: "1", ready: true });
  gate.resolve({ ok: true, rows: ROWS });
  await selecting;
  assert.equal(api.confirmApplying(1, "s1", "1"), false, "playing is not applying");
  assert.equal(api.isPlaying(1), true); assert.equal(api.getSelected(1).characterId, "1");
  await f.lobby.disconnect(1);
  assert.equal(api.confirmApplying(1, "s1", "1"), false, "closed");
});

test("ms-character does not depend on ms-inventory and its version agrees", () => {
  const pkg = require("../package.json");
  assert.equal(pkg.mafiahub.resourceDependencies.includes("ms-inventory"), false);
  assert.equal(JSON.stringify(pkg).includes("ms-inventory"), false);
  assert.equal(pkg.version, "0.10.0");
  assert.equal(fixture().lobby.api.version, "0.10.0");
});
