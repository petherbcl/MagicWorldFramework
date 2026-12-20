"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createController, CLIENT_EVENTS, UNLIMITED_EVENTS, readReqId } = require("../server/controller");

function setup({ limits = { burst: 3, refillMs: 1000 }, ready = true, routes = {}, playing = true, userReady = true } = {}) {
  const state = { now: 0, ready, sessions: new Map(), playing: new Set(), sent: [], notices: [], errors: [], userReady };
  const player = id => ({ id, connected: true, kicked: false, kick() { this.kicked = true; } });
  const core = { Users: { get: id => state.sessions.get(id) ?? null, isReady: id => state.userReady && state.sessions.has(id) } };
  const characters = { isPlaying: id => state.playing.has(id) };
  const controller = createController({
    routes, limits, core, characters, isReady: () => state.ready, clock: () => state.now,
    send: (p, name, body) => state.sent.push([p.id, name, body]),
    notify: (playerId, sessionId, code) => state.notices.push([playerId, sessionId, code]),
    logger: { error: line => state.errors.push(line) },
  });
  const join = (id, sessionId = "700" + id) => { state.sessions.set(id, { sessionId }); if (playing) state.playing.add(id); return player(id); };
  return { controller, state, join, player };
}
const results = state => state.sent.filter(([, name]) => name === "ms-inventory:result").map(([id, , body]) => [id, body]);

test("CLIENT_EVENTS lists the events of plan 4.3 and is frozen", () => {
  assert.equal(Object.isFrozen(CLIENT_EVENTS), true);
  assert.equal(new Set(CLIENT_EVENTS).size, CLIENT_EVENTS.length);
  assert.deepEqual([...CLIENT_EVENTS].sort(), ["open", "close", "move", "use", "use:cancel", "give:peek", "give", "action", "secondary:close", "search:answer", "search:end", "container:open", "drop", "drop:spawnfailed"]
    .map(name => "ms-inventory:" + name).sort());
});

test("readReqId accepts only a string of 1..24 characters", () => {
  assert.equal(readReqId({ reqId: "a" }), "a");
  assert.equal(readReqId({ reqId: "x".repeat(24) }), "x".repeat(24));
  for (const input of [{ reqId: "" }, { reqId: "x".repeat(25) }, { reqId: 5 }, { reqId: null }, {}, null, undefined, "reqId", [], [{ reqId: "a" }]]) {
    assert.equal(readReqId(input), null);
  }
});

test("invalid limits fail closed at construction", () => {
  const base = { core: {}, characters: {}, isReady: () => true, send() {}, notify() {} };
  for (const limits of [undefined, null, {}, { burst: 0, refillMs: 100 }, { burst: 5 }, { burst: 5, refillMs: 0 }, { burst: "5", refillMs: 100 }, []]) {
    assert.throws(() => createController({ ...base, limits }), TypeError);
  }
  assert.throws(() => createController({ ...base, limits: { burst: 1, refillMs: 1 }, isReady: undefined }), TypeError);
});

test("rate limit per player: the excess is answered RATE_LIMITED and never reaches the route", async () => {
  const calls = [];
  const { controller, state, join } = setup({ routes: { "ms-inventory:move": async (ctx) => { calls.push(ctx.reqId); return { ok: true }; } } });
  const a = join(1), b = join(2);
  for (let i = 0; i < 5; i++) await controller.handle("ms-inventory:move", a, { reqId: "r" + i });
  assert.deepEqual(calls, ["r0", "r1", "r2"]);
  assert.deepEqual(results(state).slice(3), [[1, { reqId: "r3", ok: false, code: "RATE_LIMITED" }], [1, { reqId: "r4", ok: false, code: "RATE_LIMITED" }]]);
  // another player has their own bucket
  await controller.handle("ms-inventory:move", b, { reqId: "b0" });
  assert.deepEqual(calls, ["r0", "r1", "r2", "b0"]);
  // the bucket refills with the injected clock
  state.now += 1000;
  await controller.handle("ms-inventory:move", a, { reqId: "r5" });
  assert.equal(calls.at(-1), "r5");
});

test("the rate limit applies before the session guard and before readiness, to every event", async () => {
  const { controller, state, player } = setup({ ready: false });
  const stranger = player(9); // no session at all
  for (const name of CLIENT_EVENTS) await controller.handle(name, stranger, { reqId: "q" });
  const codes = results(state).map(([, body]) => body.code);
  assert.equal(codes.length, CLIENT_EVENTS.length - UNLIMITED_EVENTS.length); // `close` never gets a result
  assert.deepEqual(codes.slice(0, 3), ["SESSION_MISMATCH", "SESSION_MISMATCH", "SESSION_MISMATCH"]);
  assert.ok(codes.slice(3).every(code => code === "RATE_LIMITED"));
});

test("STORY-04.18: close is never rate limited and takes no token; every other route stays limited", async () => {
  assert.deepEqual([...UNLIMITED_EVENTS], ["ms-inventory:close"]);
  const calls = [];
  const route = name => async () => { calls.push(name); return { ok: true }; };
  const routes = Object.fromEntries(CLIENT_EVENTS.map(name => [name, route(name)]));
  const { controller, state, join } = setup({ routes, limits: { burst: 1, refillMs: 100000 } });
  const p = join(1);
  for (let i = 0; i < 5; i++) await controller.handle("ms-inventory:close", p, {});
  await controller.handle("ms-inventory:move", p, { reqId: "m1" }); // the one token is still there
  await controller.handle("ms-inventory:move", p, { reqId: "m2" });
  await controller.handle("ms-inventory:close", p, { reqId: "c1" }); // exhausted bucket: still runs, and a forged reqId gets no result
  assert.deepEqual(calls, [...Array(5).fill("ms-inventory:close"), "ms-inventory:move", "ms-inventory:close"]);
  assert.deepEqual(results(state), [[1, { reqId: "m1", ok: true }], [1, { reqId: "m2", ok: false, code: "RATE_LIMITED" }]]);
  for (const name of CLIENT_EVENTS.filter(name => name !== "ms-inventory:close")) await controller.handle(name, p, { reqId: "z" });
  assert.equal(results(state).slice(2).length, CLIENT_EVENTS.length - 1);
  assert.ok(results(state).slice(2).every(([, body]) => body.code === "RATE_LIMITED"));
});

test("events without a usable reqId are dropped silently when refused (nothing to echo)", async () => {
  const { controller, state, join } = setup({ limits: { burst: 1, refillMs: 1000 }, ready: false });
  const p = join(1);
  await controller.handle("ms-inventory:open", p, {});
  await controller.handle("ms-inventory:open", p, {});
  await controller.handle("ms-inventory:close", p, null);
  assert.deepEqual(state.sent, []);
});

test("session guard: needs a ready core session and a character in game", async () => {
  const calls = [];
  const routes = { "ms-inventory:use": ctx => { calls.push(ctx.sessionId); } };
  const { controller, state, join, player } = setup({ routes, limits: { burst: 50, refillMs: 10 } });
  await controller.handle("ms-inventory:use", player(1), { reqId: "a" }); // no session
  const p2 = join(2);
  state.playing.delete(2);
  await controller.handle("ms-inventory:use", p2, { reqId: "b" }); // session but no character
  const p3 = join(3);
  state.userReady = false;
  await controller.handle("ms-inventory:use", p3, { reqId: "c" }); // session not ready
  state.userReady = true;
  assert.deepEqual(calls, []);
  assert.deepEqual(results(state).map(([, body]) => body.code), ["SESSION_MISMATCH", "SESSION_MISMATCH", "SESSION_MISMATCH"]);
  await controller.handle("ms-inventory:use", p3, { reqId: "d" });
  assert.deepEqual(calls, ["7003"]);
});

test("a core that throws counts as no session", async () => {
  const { controller, state, player } = setup();
  state.sessions.get = () => { throw new Error("boom"); };
  await controller.handle("ms-inventory:use", player(1), { reqId: "a" });
  assert.deepEqual(results(state), [[1, { reqId: "a", ok: false, code: "SESSION_MISMATCH" }]]);
});

test("not ready, or no route yet, answers NOT_READY as the OFFLINE wire code", async () => {
  const { controller, state, join } = setup({ ready: false, routes: { "ms-inventory:use": () => ({ ok: true }) }, limits: { burst: 50, refillMs: 10 } });
  const p = join(1);
  await controller.handle("ms-inventory:use", p, { reqId: "a" });
  state.ready = true;
  await controller.handle("ms-inventory:move", p, { reqId: "b" }); // no route registered
  await controller.handle("ms-inventory:toString", p, { reqId: "c" }); // never resolved through the prototype
  assert.deepEqual(results(state).map(([, body]) => body.code), ["OFFLINE", "OFFLINE", "OFFLINE"]);
});

test("a route result is echoed with its reqId and mapped through codes.js", async () => {
  const { controller, state, join } = setup({
    limits: { burst: 50, refillMs: 10 },
    routes: {
      "ms-inventory:move": () => ({ ok: false, code: "TOO_HEAVY" }),
      "ms-inventory:use": async () => ({ ok: true, data: { ms: 800 } }),
      "ms-inventory:give": () => ({ ok: false, code: "TARGET_CHANGED", data: { token: "t2" } }),
      "ms-inventory:action": () => ({ ok: false, code: "NOT-A-CODE" }),
      "ms-inventory:close": () => ({ ok: true }),
    },
  });
  const p = join(1);
  await controller.handle("ms-inventory:move", p, { reqId: "m" });
  await controller.handle("ms-inventory:use", p, { reqId: "u" });
  await controller.handle("ms-inventory:give", p, { reqId: "g" });
  await controller.handle("ms-inventory:action", p, { reqId: "a" });
  await controller.handle("ms-inventory:close", p, {}); // no reqId: nothing to answer
  assert.deepEqual(results(state).map(([, body]) => body), [
    { reqId: "m", ok: false, code: "WEIGHT" },
    { reqId: "u", ok: true, data: { ms: 800 } },
    { reqId: "g", ok: false, code: "TARGET_CHANGED", data: { token: "t2" } },
    { reqId: "a", ok: false, code: "INTERNAL_ERROR" },
  ]);
});

test("a known service code thrown by a route answers its wire code, with no notice and no error log", async () => {
  const { controller, state, join } = setup({ routes: { "ms-inventory:move": () => { throw Object.assign(new Error("x"), { code: "REVISION_CONFLICT" }); } } });
  const p = join(1);
  await controller.handle("ms-inventory:move", p, { reqId: "m" });
  assert.deepEqual(results(state), [[1, { reqId: "m", ok: false, code: "STALE" }]]);
  assert.deepEqual(state.notices, []);
  assert.deepEqual(state.errors, []);
});

test("an unexpected error gives a pt-PT notice request and INTERNAL_ERROR, is logged by code, and never kicks", async () => {
  const secret = "metadata-with-secret-value";
  const routes = {
    "ms-inventory:move": () => { throw new TypeError(secret); },
    "ms-inventory:use": async () => { throw Object.assign(new Error(secret), { code: "ECONNRESET" }); },
    "ms-inventory:open": () => Promise.reject(new Error(secret)),
  };
  const { controller, state, join } = setup({ routes, limits: { burst: 50, refillMs: 10 } });
  const p = join(1);
  await controller.handle("ms-inventory:move", p, { reqId: "m" });
  await controller.handle("ms-inventory:use", p, { reqId: "u" });
  await controller.handle("ms-inventory:open", p, {});
  assert.equal(p.kicked, false);
  assert.deepEqual(state.notices, [[1, "7001", "INTERNAL_ERROR"], [1, "7001", "INTERNAL_ERROR"], [1, "7001", "INTERNAL_ERROR"]]);
  assert.deepEqual(results(state).map(([, body]) => body), [
    { reqId: "m", ok: false, code: "INTERNAL_ERROR" }, { reqId: "u", ok: false, code: "INTERNAL_ERROR" },
  ]);
  assert.deepEqual(state.errors, [
    "[ms-inventory] INTERNAL_ERROR in ms-inventory:move: TypeError",
    "[ms-inventory] INTERNAL_ERROR in ms-inventory:use: ECONNRESET",
    "[ms-inventory] INTERNAL_ERROR in ms-inventory:open: Error",
  ]);
  assert.ok(!state.errors.join("\n").includes(secret) && !JSON.stringify(state.sent).includes(secret));
});

test("a failing notice or send never turns into an unhandled error", async () => {
  const { controller, state, join } = setup({ routes: { "ms-inventory:move": () => { throw new Error("x"); } } });
  const p = join(1);
  const broken = createController({
    routes: { "ms-inventory:move": () => { throw new Error("x"); } }, limits: { burst: 3, refillMs: 100 },
    core: { Users: { get: () => ({ sessionId: "1" }), isReady: () => true } }, characters: { isPlaying: () => true },
    isReady: () => true, send: () => { throw new Error("gone"); }, notify: () => { throw new Error("no chat"); }, logger: { error() {} },
  });
  await broken.handle("ms-inventory:move", p, { reqId: "m" });
  await controller.handle("ms-inventory:move", p, { reqId: "m" });
  assert.equal(state.notices.length, 1);
});

test("staleness after an await: the answer is dropped when the session changed or the player left", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { controller, state, join } = setup({ routes: { "ms-inventory:use": async () => { await gate; return { ok: true }; } } });
  const p = join(1);
  const pending = controller.handle("ms-inventory:use", p, { reqId: "u" });
  state.sessions.set(1, { sessionId: "9999" }); // playerId reused by another session
  release();
  await pending;
  assert.deepEqual(results(state), []);

  let release2;
  const gate2 = new Promise(resolve => { release2 = resolve; });
  const second = setup({ routes: { "ms-inventory:use": async () => { await gate2; return { ok: true }; } } });
  const q2 = second.join(2);
  const pending2 = second.controller.handle("ms-inventory:use", q2, { reqId: "u" });
  q2.connected = false;
  release2();
  await pending2;
  assert.deepEqual(results(second.state), []);
});

test("release forgets the player's bucket, and malformed players are ignored", async () => {
  const calls = [];
  const { controller, state, join } = setup({ limits: { burst: 1, refillMs: 100000 }, routes: { "ms-inventory:use": () => { calls.push(1); return { ok: true }; } } });
  const p = join(1);
  await controller.handle("ms-inventory:use", p, { reqId: "a" });
  await controller.handle("ms-inventory:use", p, { reqId: "b" });
  assert.equal(calls.length, 1);
  controller.release(1);
  await controller.handle("ms-inventory:use", p, { reqId: "c" });
  assert.equal(calls.length, 2);
  controller.clear();
  await controller.handle("ms-inventory:use", p, { reqId: "d" });
  assert.equal(calls.length, 3);
  for (const bad of [null, undefined, {}, { id: "1" }, { id: 1.5 }, { id: NaN }]) await controller.handle("ms-inventory:use", bad, { reqId: "x" });
  assert.equal(calls.length, 3);
  assert.equal(state.errors.length, 0);
});
