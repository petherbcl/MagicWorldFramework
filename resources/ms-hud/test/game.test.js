"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createGameAdapter } = require("../server/game");

const fakePlayer = (id, extra = {}) => { const emitted = []; return { id, emitted, emit: (name, payload) => emitted.push([name, payload]), ...extra }; };
const adapterFor = (...players) => createGameAdapter({ getPlayer: id => players.find(p => p.id === id) ?? null });

test("send serialises the object into one JSON string and returns true", () => {
  const player = fakePlayer(1);
  const game = adapterFor(player);
  assert.equal(game.send(1, "ms-hud:money", { amount: 5 }), true);
  assert.equal(player.emitted.length, 1);
  assert.equal(player.emitted[0][0], "ms-hud:money");
  assert.equal(typeof player.emitted[0][1], "string");
  assert.deepEqual(JSON.parse(player.emitted[0][1]), { amount: 5 });
});
test("sendJson forwards the already serialised string untouched", () => {
  const player = fakePlayer(1);
  const game = adapterFor(player);
  const json = JSON.stringify({ h: 1, m: 2, s: 3, scale: 1 });
  assert.equal(game.sendJson(1, "ms-hud:clock", json), true);
  assert.deepEqual(player.emitted, [["ms-hud:clock", json]]);
});
test("a missing or disconnected player returns false and emits nothing", () => {
  const gone = fakePlayer(2, { connected: false });
  const game = adapterFor(gone);
  assert.equal(game.send(1, "ms-hud:close", { reason: "STOPPED" }), false);
  assert.equal(game.sendJson(1, "ms-hud:clock", "{}"), false);
  assert.equal(game.send(2, "ms-hud:close", {}), false);
  assert.equal(game.sendJson(2, "ms-hud:clock", "{}"), false);
  assert.deepEqual(gone.emitted, []);
});
test("getPlayer returns the native player or null, and the adapter is frozen with no other member", () => {
  const player = fakePlayer(1);
  const game = adapterFor(player);
  assert.equal(game.getPlayer(1), player);
  assert.equal(game.getPlayer(9), null);
  assert.equal(Object.isFrozen(game), true);
  assert.deepEqual(Object.keys(game).sort(), ["getPlayer", "send", "sendJson"]);
});
