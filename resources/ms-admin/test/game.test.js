"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGameAdapter } = require("../server/game");

// /health on a dead target goes through ms-core (death and respawn are ms-core's since 0.10.0), never ms-character.
test("setHealth revives a dead target through Core.Players.revive and sets a live one directly", t => {
  const revives = [], set = [], previous = globalThis.Exports;
  t.after(() => { globalThis.Exports = previous; });
  globalThis.Exports = { get: (resource, name) => (resource === "ms-core" && name === "Core"
    ? { Players: { revive: (id, value) => { revives.push([id, value]); return true; } } } : null) };
  const game = createGameAdapter({});
  const target = dead => ({ id: 7, isDead: () => dead, setHealth: value => set.push(value) });
  assert.equal(game.setHealth(target(true), 30), true);
  assert.equal(game.setHealth(target(true), "max"), true);
  assert.equal(game.setHealth(target(true), 0), false, "0 never revives");
  assert.deepEqual(revives, [[7, 30], [7, "max"]]);
  assert.equal(game.setHealth(target(false), 50), true);
  assert.deepEqual(set, [50]);
  globalThis.Exports = { get: () => null };
  assert.equal(game.setHealth(target(true), 30), false, "without ms-core nothing is revived");
});
