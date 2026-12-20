"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCommands, TEXT } = require("../server/commands");
const { loadConfig } = require("../server/config");

const CONFIG = loadConfig({}).commands;
const inGame = key => ({ key, ready: true, inGame: true });

function setup({ sessions = {}, permissions = {}, connected = [1, 2, 3], config = CONFIG } = {}) {
  const replies = [], errors = [], calls = [];
  let clock = 0;
  const c = createCommands({
    config, session: id => sessions[id] ?? null,
    hasPermission: async (id, permission) => {
      calls.push([id, permission]);
      const value = permissions[id];
      if (value instanceof Error) throw value;
      return Array.isArray(value) && value.includes(permission);
    },
    isConnectedPlayer: id => connected.includes(id),
    reply: (player, text) => replies.push([player.id, text]),
    logger: { error: text => errors.push(text) }, now: () => clock,
  });
  const player = id => ({ id, connected: true });
  return { c, replies, errors, calls, sessions, player, advance: ms => { clock += ms; } };
}

test("config: 5 commands in a burst, then one per second", () => {
  assert.deepEqual({ ...CONFIG }, { burst: 5, refillMs: 1000 });
});

test("add validates names, options and params", () => {
  const { c } = setup();
  const ok = { resource: "res" };
  for (const names of [[], "", "Has Space", ["a", "a"], Array(9).fill("x").map((x, i) => x + i), 5]) assert.throws(() => c.api.add(names, ok, () => {}), TypeError, JSON.stringify(names));
  assert.throws(() => c.api.add("x", {}, () => {}), TypeError);
  assert.throws(() => c.api.add("x", ok, null), TypeError);
  assert.throws(() => c.api.add("x", { ...ok, access: "admin" }, () => {}), TypeError);
  assert.throws(() => c.api.add("x", { ...ok, permission: "Not Valid" }, () => {}), TypeError);
  for (const params of [[{ name: "1bad" }], [{ name: "a", type: "date" }], [{ name: "a", type: "longString" }, { name: "b" }],
    [{ name: "a", optional: true }, { name: "b" }], [{ name: "a" }, { name: "a" }], {}]) {
    assert.throws(() => c.api.add("x", { ...ok, params }, () => {}), TypeError, JSON.stringify(params));
  }
  assert.throws(() => c.api.add("id", ok, () => {}), error => error.code === "RESERVED");
  c.api.add(["Give", "g"], ok, () => {});
  assert.throws(() => c.api.add("g", ok, () => {}), error => error.code === "ALREADY_REGISTERED");
  assert.equal(c.api.has("GIVE"), true);
});

test("a command runs with parsed, typed arguments and the raw line", async () => {
  const s = setup({ sessions: { 1: inGame("a") } });
  const seen = [];
  s.c.api.add(["pay", "p"], { resource: "res", params: [{ name: "target", type: "playerId" }, { name: "amount", type: "integer" },
    { name: "id", type: "userId" }, { name: "rate", type: "number", optional: true }, { name: "note", type: "longString", optional: true }] },
  (playerId, args, raw) => seen.push([playerId, { ...args }, raw]));
  assert.equal(await s.c.handle(s.player(1), "/P me 50 12 1.5 for the bread", "P", ["me", "50", "12", "1.5", "for", "the", "bread"]), true);
  assert.equal(await s.c.handle(s.player(1), "/pay 2 -3 7", "pay", ["2", "-3", "7"]), true);
  assert.deepEqual(seen, [
    [1, { target: 1, amount: 50, id: "12", rate: 1.5, note: "for the bread" }, "/P me 50 12 1.5 for the bread"],
    [1, { target: 2, amount: -3, id: "7", rate: null, note: null }, "/pay 2 -3 7"],
  ]);
  assert.deepEqual(s.replies, []);
});

test("a playerId parameter accepts the large id of a reconnected player", async () => {
  const big = 12884901891;
  const s = setup({ sessions: { 1: inGame("a"), [big]: inGame("b") }, connected: [1, big] });
  const seen = [];
  s.c.api.add("poke", { resource: "res", params: [{ name: "target", type: "playerId" }] }, (id, args) => seen.push(args.target));
  await s.c.handle(s.player(1), "/poke " + big, "poke", [String(big)]);
  assert.deepEqual(seen, [big]);
});

test("wrong arguments answer the usage line; unknown commands are left to other listeners", async () => {
  const s = setup({ sessions: { 1: inGame("a") } });
  s.c.api.add("pay", { resource: "res", params: [{ name: "target", type: "playerId" }, { name: "amount", type: "integer", optional: true }] }, () => assert.fail("ran"));
  for (const args of [[], ["9"], ["1", "1.5"], ["1", "2", "3"], ["x"]]) await s.c.handle(s.player(1), "/pay", "pay", args);
  assert.equal(await s.c.handle(s.player(1), "/other", "other", []), false);
  assert.deepEqual(s.replies, Array(5).fill([1, "Uso: /pay <target> [amount]"]));
});

test("access: inGame by default, ready and any on request, with pt-PT replies", async () => {
  const s = setup({ sessions: { 1: { key: "a", ready: true, inGame: false } } });
  const ran = [];
  s.c.api.add("game", { resource: "res" }, id => ran.push(["game", id]));
  s.c.api.add("ready", { resource: "res", access: "ready" }, id => ran.push(["ready", id]));
  s.c.api.add("any", { resource: "res", access: "any" }, id => ran.push(["any", id]));
  await s.c.handle(s.player(1), "/game", "game", []);
  await s.c.handle(s.player(1), "/ready", "ready", []);
  await s.c.handle(s.player(2), "/ready", "ready", []); // no session
  await s.c.handle(s.player(2), "/any", "any", []);
  assert.deepEqual(ran, [["ready", 1], ["any", 2]]);
  assert.deepEqual(s.replies, [[1, TEXT.notInGame], [2, TEXT.notReady]]);
});

test("permissions are checked against the core and a denial (or a failed check) stays silent", async () => {
  const s = setup({ sessions: { 1: inGame("a"), 2: inGame("b"), 3: inGame("c") }, permissions: { 1: ["money.give"], 3: new Error("db down") } });
  const ran = [];
  s.c.api.add("give", { resource: "res", permission: "money.give", params: [{ name: "n", type: "integer" }] }, id => ran.push(id));
  await s.c.handle(s.player(1), "/give 1", "give", ["1"]);
  await s.c.handle(s.player(2), "/give 1", "give", ["1"]);
  await s.c.handle(s.player(3), "/give 1", "give", ["1"]);
  await s.c.handle(s.player(2), "/give", "give", []); // no usage line either: the command stays hidden
  assert.deepEqual(ran, [1]);
  assert.deepEqual(s.replies, []);
  assert.deepEqual(s.calls.map(([id]) => id), [1, 2, 3, 2]);
});

test("a hidden command is silent when the caller is not in game or rate limited", async () => {
  const s = setup({ sessions: { 1: { key: "a", ready: true, inGame: false } } });
  s.c.api.add("staff", { resource: "res", permission: "x.y" }, () => {});
  for (let i = 0; i < 7; i++) await s.c.handle(s.player(1), "/staff", "staff", []);
  assert.deepEqual(s.replies, []);
});

test("staleness: nothing runs when the session changed while the permission was checked", async () => {
  const s = setup({ sessions: { 1: inGame("old") }, permissions: { 1: ["a.b"] } });
  s.c.api.add("x", { resource: "res", permission: "a.b" }, () => assert.fail("ran"));
  const pending = s.c.handle(s.player(1), "/x", "x", []);
  s.sessions[1] = inGame("new");
  await pending;
  const gone = s.player(1);
  s.sessions[1] = inGame("new");
  const second = s.c.handle(gone, "/x", "x", []);
  gone.connected = false;
  await second;
});

test("handler errors are logged by command and answered with a generic line", async () => {
  const s = setup({ sessions: { 1: inGame("a") } });
  s.c.api.add("boom", { resource: "res" }, async () => { throw Object.assign(new Error("secret"), { code: "NOPE" }); });
  await s.c.handle(s.player(1), "/boom", "boom", []);
  assert.deepEqual(s.errors, ["[ms-core] command /boom failed: NOPE"]);
  assert.deepEqual(s.replies, [[1, TEXT.failed]]);
});

test("rate limit per player: 5 in a burst, then one per second", async () => {
  const s = setup({ sessions: { 1: inGame("a") } });
  let ran = 0;
  s.c.api.add("x", { resource: "res" }, () => { ran++; });
  for (let i = 0; i < 6; i++) await s.c.handle(s.player(1), "/x", "x", []);
  assert.equal(ran, 5);
  assert.deepEqual(s.replies, [[1, TEXT.rateLimited]]);
  s.advance(1000);
  await s.c.handle(s.player(1), "/x", "x", []);
  assert.equal(ran, 6);
});

test("remove, the returned remover, list and resourceStopped", () => {
  const { c } = setup();
  const off = c.api.add(["a", "a2"], { resource: "res", help: "Faz A", params: [{ name: "n", type: "integer", optional: true }] }, () => {});
  c.api.add("b", { resource: "other" }, () => {});
  assert.deepEqual(c.api.list().map(e => [e.names, e.usage, e.help]), [[["a", "a2"], "Uso: /a [n]", "Faz A"], [["b"], "Uso: /b", ""]]);
  off();
  assert.equal(c.api.has("a2"), false);
  c.api.add("c", { resource: "res" }, () => {});
  c.resourceStopped("res");
  assert.deepEqual([c.api.has("b"), c.api.has("c")], [true, false]);
  assert.equal(c.api.remove("B"), true);
  assert.equal(c.api.remove("b"), false);
});

test("options made in another V8 context (another resource) are accepted; arrays and class instances are not", () => {
  const vm = require("node:vm");
  const { c } = setup();
  const foreign = vm.runInNewContext(`({ resource: "res", params: [{ name: "n", type: "integer" }] })`);
  c.api.add("foreign", foreign, () => {});
  assert.equal(c.api.has("foreign"), true);
  assert.throws(() => c.api.add("x", new (class Options { constructor() { this.resource = "res"; } })(), () => {}), TypeError);
  assert.throws(() => c.api.add("y", Object.assign(new Map(), { resource: "res" }), () => {}), TypeError);
});
