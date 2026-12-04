"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGameAdapter } = require("../server/game");
const { loadConfig } = require("../server/config");

const configOf = env => loadConfig(env, { envFile: null });
function nativePlayer(extra = {}) {
  const calls = [];
  const player = {
    id: 1, connected: true, dead: false,
    inventory: { replace(rows, done) { done(null, { revision: 1 }); }, waitForRevision: () => Promise.resolve({}), list: () => [] },
    location: () => ({ areaId: "Overland", x: 1, y: 2, z: 3, yaw: 4 }),
    release() {}, getLook: () => null, setSpawn() {}, setLook(look, done) { done(null, {}); }, teleport: () => 42,
    isDead() { return this.dead; },
    setKeepHealthOnTravel(v) { calls.push(["keep", v]); }, setHealthRecovery(v) { calls.push(["recovery", v]); },
    setAutoRespawn(v) { calls.push(["autoRespawn", v]); }, setHealth(v) { calls.push(["health", v]); },
    revive(o) { calls.push(["revive", o]); return this.dead; }, ...extra,
  };
  return { player, calls };
}
async function restore(game, player, state) {
  const done = game.apply(player, { house: "Ravenclaw", state: { inventory: [], look: null, location: null, ...state } }, () => true, 1);
  await new Promise(resolve => setImmediate(resolve));
  game.complete(1, "teleport", 42, 0); await done;
}

test("MS_RESPAWN_ENABLED: default true, exact booleans, anything else fails closed", () => {
  assert.equal(configOf({}).respawn, true);
  assert.equal(configOf({ MS_RESPAWN_ENABLED: "false" }).respawn, false);
  assert.equal(configOf({ MS_RESPAWN_ENABLED: "true" }).respawn, true);
  for (const bad of ["1", "yes", "False", "banana"]) assert.throws(() => configOf({ MS_RESPAWN_ENABLED: bad }), /Invalid MS_RESPAWN_ENABLED/);
});
test("restore turns natural recovery off, keeps health over travel and applies the stored health", async () => {
  const game = createGameAdapter(configOf({}), { vitals: () => null }), { player, calls } = nativePlayer();
  await restore(game, player, { health: 37 });
  assert.deepEqual(calls.filter(c => ["keep", "recovery"].includes(c[0])), [["keep", true], ["recovery", false]]);
  assert.deepEqual(calls.find(c => c[0] === "autoRespawn"), ["autoRespawn", null]);
  assert.deepEqual(calls.find(c => c[0] === "health"), ["health", 37]);
});
test("a new character (no stored health) keeps the fresh body's health; recovery is still off", async () => {
  const game = createGameAdapter(configOf({}), { vitals: () => null }), { player, calls } = nativePlayer();
  await restore(game, player, {});
  assert.equal(calls.some(c => c[0] === "health"), false);
  assert.ok(calls.some(c => c[0] === "recovery" && c[1] === false));
});
test("without respawn: auto respawn off and a stored 0 is applied; with respawn a stored 0 is ignored", async () => {
  let r = nativePlayer(); await restore(createGameAdapter(configOf({ MS_RESPAWN_ENABLED: "false" }), { vitals: () => null }), r.player, { health: 0 });
  assert.deepEqual(r.calls.find(c => c[0] === "autoRespawn"), ["autoRespawn", false]);
  assert.deepEqual(r.calls.find(c => c[0] === "health"), ["health", 0]);
  r = nativePlayer(); await restore(createGameAdapter(configOf({}), { vitals: () => null }), r.player, { health: 0 });
  assert.equal(r.calls.some(c => c[0] === "health"), false);
});
test("capture reads Pvp vitals, keeps the previous value without a report and rejects junk", () => {
  let report = { hp: 55.456, max: 200 };
  const game = createGameAdapter(configOf({}), { vitals: () => report }), { player } = nativePlayer();
  assert.equal(game.capture(player, {}).health, 55.46);
  report = null; assert.equal(game.capture(player, { health: 12 }).health, 12);
  assert.equal(game.capture(player, {}).health, null);
  for (const hp of [NaN, -5, 1e9, "9"]) { report = { hp }; assert.equal(game.capture(player, { health: 12 }).health, 12); }
});
test("a dead player is saved as 0 without respawn and as null with respawn", () => {
  const { player } = nativePlayer(); player.dead = true;
  assert.equal(createGameAdapter(configOf({ MS_RESPAWN_ENABLED: "false" }), { vitals: () => ({ hp: 90 }) }).capture(player, { health: 90 }).health, 0);
  assert.equal(createGameAdapter(configOf({}), { vitals: () => ({ hp: 90 }) }).capture(player, { health: 90 }).health, null);
});
test("a stale report cannot overwrite a restored health until it matches or the wait ends", async () => {
  let t = 1000, report = { hp: 200 };
  const game = createGameAdapter(configOf({}), { vitals: () => report, now: () => t }), { player } = nativePlayer();
  await restore(game, player, { health: 30 });
  assert.equal(game.capture(player, { health: 30 }).health, 30, "stale full-health report ignored");
  report = { hp: 30 }; assert.equal(game.capture(player, { health: 30 }).health, 30);
  report = { hp: 12 }; assert.equal(game.capture(player, { health: 30 }).health, 12, "after confirmation the real value is used");
  const second = createGameAdapter(configOf({}), { vitals: () => ({ hp: 200 }), now: () => t }), other = nativePlayer().player;
  await restore(second, other, { health: 30 });
  t += 10001; assert.equal(second.capture(other, { health: 30 }).health, 200, "the wait is bounded");
});
test("revive calls the native revive with the given health and ignores stale vitals", () => {
  const game = createGameAdapter(configOf({ MS_RESPAWN_ENABLED: "false" }), { vitals: () => ({ hp: 0 }) }), { player, calls } = nativePlayer();
  assert.equal(game.revive(player, 50), false); player.dead = true;
  assert.equal(game.revive(player, 50), true); player.dead = false;
  assert.deepEqual(calls.filter(c => c[0] === "revive"), [["revive", { health: 50 }], ["revive", { health: 50 }]]);
  assert.equal(game.capture(player, { health: 0 }).health, 0, "stale 0 report keeps the stored value");
});
test("a native health call that throws never stops the restore", async () => {
  const game = createGameAdapter(configOf({}), { vitals: () => null }), { player } = nativePlayer({ setHealthRecovery() { throw new Error("boom"); } });
  const logged = console.error; console.error = () => {};
  try { await restore(game, player, { health: 10 }); } finally { console.error = logged; }
});
