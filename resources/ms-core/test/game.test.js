"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createGameAdapter } = require("../server/game");
const { loadConfig } = require("../server/config");

function nativePlayer() {
  const calls = [];
  const player = {
    id: 1, connected: true,
    isVisible: () => true, isInvulnerable: () => false, getFastTravelEnabled: () => true,
    setVirtualWorld(value) { calls.push(["world", value]); }, setVisible() {}, setInvulnerable() {}, setFastTravelEnabled() {},
    hold: () => true, release() {},
  };
  return { player, calls };
}

test("the adapter quarantines, releases and owns death and respawn; character restore lives elsewhere", () => {
  const game = createGameAdapter(loadConfig({}));
  assert.deepEqual(Object.keys(game).sort(), ["applyHealthRules", "cancel", "isDead", "kick", "kill", "release", "restrict", "revive", "send", "setCollision", "setVisible"]);
});

function mortalPlayer(extra = {}) {
  const calls = [];
  const player = { id: 1, dead: false, isDead() { return this.dead; },
    setKeepHealthOnTravel(v) { calls.push(["keep", v]); }, setHealthRecovery(v) { calls.push(["recovery", v]); },
    setAutoRespawn(v) { calls.push(["autoRespawn", v]); }, setHealth(v) { calls.push(["health", v]); },
    revive(o) { calls.push(["revive", o]); return this.dead; }, ...extra };
  return { player, calls };
}

test("MS_RESPAWN_ENABLED: default true, exact booleans, anything else fails closed", () => {
  assert.equal(loadConfig({}).respawn, true);
  assert.equal(loadConfig({ MS_RESPAWN_ENABLED: "false" }).respawn, false);
  assert.equal(loadConfig({ MS_RESPAWN_ENABLED: "true" }).respawn, true);
  for (const bad of ["1", "yes", "False", "banana"]) assert.throws(() => loadConfig({ MS_RESPAWN_ENABLED: bad }), /Invalid MS_RESPAWN_ENABLED/);
});

test("health rules: kept over travel, no natural recovery, auto respawn by the game's rule or off", () => {
  let r = mortalPlayer(); createGameAdapter(loadConfig({})).applyHealthRules(r.player);
  assert.deepEqual(r.calls, [["keep", true], ["recovery", false], ["autoRespawn", null]]);
  r = mortalPlayer(); createGameAdapter(loadConfig({ MS_RESPAWN_ENABLED: "false" })).applyHealthRules(r.player);
  assert.deepEqual(r.calls.at(-1), ["autoRespawn", false]);
});

test("revive, kill and isDead call the game; a native call that throws is logged once and never escapes", () => {
  const errors = [], game = createGameAdapter(loadConfig({}), { logger: { error: message => errors.push(message) } });
  const { player, calls } = mortalPlayer();
  assert.equal(game.revive(player, 50), false); player.dead = true;
  assert.equal(game.isDead(player), true);
  assert.equal(game.revive(player, "max"), true);
  game.kill(player);
  assert.deepEqual(calls, [["revive", { health: 50 }], ["revive", { health: "max" }], ["health", 0]]);
  const broken = mortalPlayer({ setHealthRecovery() { throw new Error("boom"); }, isDead() { throw new Error("boom"); } }).player;
  assert.doesNotThrow(() => { game.applyHealthRules(broken); game.applyHealthRules(broken); });
  assert.equal(game.isDead(broken), false);
  assert.deepEqual(errors, ["[ms-core] setHealthRecovery failed: boom", "[ms-core] isDead failed: boom"]);
});

test("effects: visibility is native, collision is sent to the player's client", () => {
  const game = createGameAdapter(loadConfig({})), shown = [], emitted = [];
  const player = { setVisible: v => shown.push(v), emit: (name, payload) => emitted.push([name, payload]) };
  game.setVisible(player, false, { previous: { visible: true } });
  game.setVisible(player, true, { previous: { visible: true } });
  assert.deepEqual(shown, [false, true]);
  game.setCollision(player, false);
  assert.deepEqual(emitted, [["ms-core:collision", JSON.stringify({ enabled: false })]]);
});

test("authentication uses a fixed hold compatible with the native anchor contract", () => {
  const game = createGameAdapter(loadConfig({})), { player, calls } = nativePlayer();
  let anchor;
  player.hold = options => { anchor = options; return !options.rigid || Number.isInteger(options.anchorId); };
  game.restrict(player, { world: 3000000001 });
  assert.equal(anchor.mode, "clamp");
  assert.equal(anchor.owner, "ms-core:authentication");
  assert.equal(anchor.rigid, undefined);
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === "world" && call[1] === 3000000001));
});
