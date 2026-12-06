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
  game.complete(1, "teleport", 42, 0); return done;
}
const RULES = ["keep", "recovery", "autoRespawn", "revive"];

test("MS_RESPAWN_ENABLED moved to ms-core: no longer a setting here, only reported so main.js can warn", () => {
  assert.equal("respawn" in configOf({}), false);
  assert.deepEqual(configOf({}).moved, []);
  assert.deepEqual(configOf({ MS_RESPAWN_ENABLED: "false" }).moved, [{ key: "MS_RESPAWN_ENABLED", to: "ms-core" }]);
  assert.doesNotThrow(() => configOf({ MS_RESPAWN_ENABLED: "banana" }), "an ignored value never stops the start");
});
test("restore applies the stored health and leaves the health rules and respawn to ms-core", async () => {
  const game = createGameAdapter(configOf({}), { vitals: () => null }), { player, calls } = nativePlayer();
  assert.deepEqual(await restore(game, player, { health: 37 }), { dead: false });
  assert.deepEqual(calls.find(c => c[0] === "health"), ["health", 37]);
  assert.equal(calls.some(c => RULES.includes(c[0])), false);
  assert.equal("revive" in game, false);
});
test("a new character (no stored health) keeps the fresh body's health", async () => {
  const game = createGameAdapter(configOf({}), { vitals: () => null }), { player, calls } = nativePlayer();
  assert.deepEqual(await restore(game, player, {}), { dead: false });
  assert.equal(calls.some(c => c[0] === "health"), false);
});
test("a character saved dead is never killed here: apply reports it for ms-core to decide", async () => {
  const { player, calls } = nativePlayer();
  assert.deepEqual(await restore(createGameAdapter(configOf({}), { vitals: () => null }), player, { health: 0 }), { dead: true });
  assert.equal(calls.some(c => c[0] === "health"), false);
});
test("capture reads Pvp vitals, keeps the previous value without a report and rejects junk", () => {
  let report = { hp: 55.456, max: 200 };
  const game = createGameAdapter(configOf({}), { vitals: () => report }), { player } = nativePlayer();
  assert.equal(game.capture(player, {}).health, 55.46);
  report = null; assert.equal(game.capture(player, { health: 12 }).health, 12);
  assert.equal(game.capture(player, {}).health, null);
  for (const hp of [NaN, -5, 1e9, "9"]) { report = { hp }; assert.equal(game.capture(player, { health: 12 }).health, 12); }
});
test("a dead player is always saved as 0, whatever ms-core's respawn setting", () => {
  const { player } = nativePlayer(); player.dead = true;
  assert.equal(createGameAdapter(configOf({}), { vitals: () => ({ hp: 90 }) }).capture(player, { health: 90 }).health, 0);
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
test("after ms-core revives, stale vitals never overwrite the revived health", () => {
  let report = { hp: 0 };
  const game = createGameAdapter(configOf({}), { vitals: () => report }), { player, calls } = nativePlayer();
  game.revived(player, 50);
  assert.equal(game.capture(player, { health: 0 }).health, 0, "stale 0 report keeps the stored value");
  report = { hp: 50 }; assert.equal(game.capture(player, { health: 0 }).health, 50);
  game.revived(player, null); report = { hp: 0 };
  assert.equal(game.capture(player, { health: 50 }).health, 50, "a game respawn waits for a live report");
  report = { hp: 200 }; assert.equal(game.capture(player, { health: 50 }).health, 200);
  assert.equal(calls.some(c => c[0] === "revive"), false, "the native revive is ms-core's");
});
test("0.9.1: while a death is pending, the living body's vitals never save the character alive", () => {
  let t = 1000, report = { hp: 200 };
  const game = createGameAdapter(configOf({}), { vitals: () => report, now: () => t }), { player } = nativePlayer();
  game.deathPending(player);
  assert.equal(game.capture(player, { health: 0 }).health, 0, "fresh full-health body: the stored 0 is kept");
  t += 119000; assert.equal(game.capture(player, { health: 0 }).health, 0, "still pending");
  player.dead = true; assert.equal(game.capture(player, { health: 0 }).health, 0, "ms-core put it down");
  player.dead = false; game.revived(player, 40); report = { hp: 40 };
  assert.equal(game.capture(player, { health: 0 }).health, 40, "a revive replaces the pending death");
  const late = createGameAdapter(configOf({}), { vitals: () => ({ hp: 200 }), now: () => t }), other = nativePlayer().player;
  late.deathPending(other); t += 120001;
  assert.equal(late.capture(other, { health: 0 }).health, 200, "the wait is bounded");
});
test("a native health call that throws never stops the restore", async () => {
  const game = createGameAdapter(configOf({}), { vitals: () => null }), { player } = nativePlayer({ setHealth() { throw new Error("boom"); } });
  const logged = console.error; console.error = () => {};
  try { await restore(game, player, { health: 10 }); } finally { console.error = logged; }
});
