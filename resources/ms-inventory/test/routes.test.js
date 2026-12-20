"use strict";

// STORY-04.02: the routes of open, close, move and secondary:close between controller.js and the service.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRoutes } = require("../server/routes");
const { CLIENT_EVENTS } = require("../server/controller");

function setup(results = {}) {
  const calls = [], notices = [];
  const service = {};
  for (const name of ["open", "close", "closeSecondary", "moveFromClient"]) service[name] = (...args) => { calls.push([name, ...args]); return typeof results[name] === "function" ? results[name](...args) : results[name] ?? { ok: true }; };
  const routes = createRoutes({ service, notify: (...args) => notices.push(args) });
  return { routes, calls, notices, ctx: { playerId: 3, sessionId: "703", reqId: "r1" } };
}
const MOVE = { reqId: "r1", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 2 }, count: 3, rev: 4 };

test("the routes object owns exactly the four events of this story, is frozen and uses the event names of plan 4.3", () => {
  const { routes } = setup();
  assert.deepEqual(Object.keys(routes).sort(), ["ms-inventory:close", "ms-inventory:move", "ms-inventory:open", "ms-inventory:secondary:close"]);
  for (const name of Object.keys(routes)) assert.ok(CLIENT_EVENTS.includes(name), name);
  assert.equal(Object.isFrozen(routes), true);
});

test("createRoutes refuses a missing service or notifier", () => {
  assert.throws(() => createRoutes({ service: {}, notify() {} }), TypeError);
  assert.throws(() => createRoutes({ service: null, notify() {} }), TypeError);
  assert.throws(() => createRoutes({ service: { open() {}, moveFromClient() {} } }), TypeError);
});

test("open, close and secondary:close call the service with the guarded session and nothing from the payload", async () => {
  const { routes, calls, ctx } = setup();
  assert.deepEqual(await routes["ms-inventory:open"](ctx, {}), { ok: true });
  assert.deepEqual(await routes["ms-inventory:close"](ctx, {}), { ok: true });
  assert.deepEqual(await routes["ms-inventory:secondary:close"](ctx, {}), { ok: true });
  assert.deepEqual(calls, [["open", 3, "703"], ["close", 3, "703", "CLIENT"], ["closeSecondary", 3, "703"]]);
});

test("a malformed payload answers INVALID_INPUT without calling the service or notifying", async () => {
  const { routes, calls, notices, ctx } = setup();
  for (const name of ["open", "close", "secondary:close"]) assert.deepEqual(await routes["ms-inventory:" + name](ctx, { extra: 1 }), { ok: false, code: "INVALID_INPUT" });
  for (const bad of [{ ...MOVE, extra: 1 }, { ...MOVE, count: 1.5 }, { ...MOVE, to: { inv: "equipment", slot: "Extra1" } }, null, undefined, "x"]) {
    assert.deepEqual(await routes["ms-inventory:move"](ctx, bad), { ok: false, code: "INVALID_INPUT" });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(notices, []);
});

test("move passes the checked request and answers only { ok } or { ok: false, code }: a service reason never reaches the controller", async () => {
  const { routes, calls, ctx } = setup({ moveFromClient: () => ({ ok: true, op: "merge", rev: 9 }) });
  assert.deepEqual(await routes["ms-inventory:move"](ctx, MOVE), { ok: true });
  assert.deepEqual(calls[0], ["moveFromClient", 3, "703", MOVE]);
  const refused = setup({ moveFromClient: () => ({ ok: false, code: "TOO_HEAVY", reason: "WEIGHT_LIMIT", detail: "x", data: { leak: 1 } }) });
  assert.deepEqual(await refused.routes["ms-inventory:move"](refused.ctx, MOVE), { ok: false, code: "TOO_HEAVY" });
});

test("a refused open or secondary:close tells the player; a throwing notifier changes nothing; close is silent", async () => {
  const { routes, notices, ctx } = setup({ open: { ok: false, code: "DATABASE_UNAVAILABLE" }, closeSecondary: { ok: false, code: "ACCESS_DENIED" }, close: { ok: false, code: "SESSION_MISMATCH" } });
  assert.equal((await routes["ms-inventory:open"](ctx, {})).code, "DATABASE_UNAVAILABLE");
  assert.equal((await routes["ms-inventory:secondary:close"](ctx, {})).code, "ACCESS_DENIED");
  assert.equal((await routes["ms-inventory:close"](ctx, {})).code, "SESSION_MISMATCH");
  assert.deepEqual(notices, [[3, "703", "DATABASE_UNAVAILABLE"], [3, "703", "ACCESS_DENIED"]]);
  const loud = createRoutes({ service: { open: async () => ({ ok: false, code: "NOT_READY" }), moveFromClient() {} }, notify() { throw new Error("chat down"); } });
  assert.deepEqual(await loud["ms-inventory:open"]({ playerId: 1, sessionId: "1" }, {}), { ok: false, code: "NOT_READY" });
});
