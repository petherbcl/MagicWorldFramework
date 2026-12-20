"use strict";

// STORY-04.03: the hook registry (server/hooks.js) and its veto seam in the real service. Fake clock and logger, no timers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHooks, HOOK_EVENTS, MAX_HOOKS_PER_RESOURCE, FILTER_MAX, LOG_THROTTLE_MS } = require("../server/hooks");
const { makeEnv, item } = require("./helpers/inventory-env");

function registry() {
  const state = { now: 0, logs: [] };
  const hooks = createHooks({ clock: () => state.now, logger: { error: line => state.logs.push(line) } });
  return { hooks, state };
}
const UUID = "c0f8c0f8-1234-4abc-8def-0123456789ab";

test("construction needs a clock; the registry is frozen", () => {
  assert.throws(() => createHooks({}), TypeError);
  assert.equal(Object.isFrozen(registry().hooks), true);
});

test("register validates the resource, the event, the handler and the filter", () => {
  const { hooks } = registry();
  const bad = { ok: false, code: "INVALID_INPUT" };
  assert.deepEqual(hooks.register("Shop", "move", () => {}), bad); // resource name shape
  assert.deepEqual(hooks.register("shop", "teleport", () => {}), bad);
  assert.deepEqual(hooks.register("shop", "move", "nope"), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, null), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, []), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, { other: ["potion"] }), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, { items: [] }), bad, "an empty list is ambiguous and refused");
  assert.deepEqual(hooks.register("shop", "move", () => {}, { items: ["Potion"] }), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, { items: "potion" }), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, { inventories: ["char:5"] }), { ok: true, id: 1 }, "a player key is a valid filter shape");
  assert.deepEqual(hooks.register("shop", "move", () => {}, { inventories: ["nowhere"] }), bad);
  assert.deepEqual(hooks.register("shop", "move", () => {}, { items: Array.from({ length: FILTER_MAX + 1 }, (_, i) => "item" + i) }), bad);
  assert.equal(hooks.size(), 1);
  for (const event of HOOK_EVENTS) assert.equal(hooks.register("shop", event, () => {}).ok, true, event);
});

test("ids are unique and a resource holds a bounded number of hooks", () => {
  const { hooks } = registry();
  const ids = new Set();
  for (let i = 0; i < MAX_HOOKS_PER_RESOURCE; i++) { const result = hooks.register("shop", "move", () => {}); assert.equal(result.ok, true); ids.add(result.id); }
  assert.equal(ids.size, MAX_HOOKS_PER_RESOURCE);
  assert.deepEqual(hooks.register("shop", "move", () => {}), { ok: false, code: "INVALID_INPUT" });
  assert.equal(hooks.register("bank", "move", () => {}).ok, true, "the bound is per resource");
});

test("hooks run in registration order and the first false stops the chain", () => {
  const { hooks } = registry();
  const seen = [];
  hooks.register("a", "move", () => { seen.push("a"); });
  hooks.register("b", "move", () => { seen.push("b"); return false; });
  hooks.register("c", "move", () => { seen.push("c"); });
  hooks.register("d", "create", () => { seen.push("other event"); return false; });
  assert.equal(hooks.check("move", { name: "potion" }), false);
  assert.deepEqual(seen, ["a", "b"]);
});

test("only an explicit false vetoes: undefined, null, 0, empty string and true let the action through", () => {
  const { hooks } = registry();
  for (const value of [undefined, null, 0, "", true, {}, "no"]) {
    const local = registry().hooks;
    local.register("shop", "remove", () => value);
    assert.equal(local.check("remove", { name: "potion" }), true, String(value));
  }
  assert.equal(hooks.check("remove", {}), true, "no hook, no veto");
  assert.equal(hooks.check("unknown-event", {}), true);
});

test("a throw is a veto and writes one throttled error line without the message", () => {
  const { hooks, state } = registry();
  hooks.register("shop", "remove", () => { throw Object.assign(new Error("secret metadata 12345"), { code: "BOOM" }); });
  assert.equal(hooks.check("remove", { name: "potion" }), false);
  assert.equal(hooks.check("remove", { name: "potion" }), false);
  assert.equal(state.logs.length, 1, "throttled");
  assert.match(state.logs[0], /a remove hook of shop threw: BOOM; the action was vetoed/);
  assert.equal(state.logs[0].includes("secret"), false);
  state.now += LOG_THROTTLE_MS;
  hooks.check("remove", { name: "potion" });
  assert.equal(state.logs.length, 2, "logged again after the window");
});

test("a throw that is not an Error still vetoes and logs an unknown code", () => {
  const { hooks, state } = registry();
  hooks.register("shop", "open", () => { throw "plain string"; });
  assert.equal(hooks.check("open", {}), false);
  assert.match(state.logs[0], /threw: UNKNOWN/);
});

test("a Promise result is a veto (hooks cannot await) and its rejection is swallowed", async () => {
  const { hooks, state } = registry();
  hooks.register("shop", "create", async () => { throw new Error("late"); });
  assert.equal(hooks.check("create", { name: "potion" }), false);
  assert.match(state.logs[0], /returned a Promise/);
  hooks.register("bank", "equip", () => Promise.resolve(true));
  assert.equal(hooks.check("equip", {}), false);
  hooks.register("odd", "drop", () => ({ then() { throw new Error("hostile"); } }));
  assert.equal(hooks.check("drop", {}), false);
  await new Promise(resolve => setImmediate(resolve)); // no unhandled rejection reaches the test runner
});

test("the handler gets a frozen deep copy of the context", () => {
  const { hooks } = registry();
  const ctx = { playerId: 3, name: "potion", from: { key: "char:5", slot: 2 }, to: { key: "stash:vault", slot: 1 } };
  let received;
  hooks.register("shop", "move", c => { received = c; });
  hooks.check("move", ctx);
  assert.notEqual(received, ctx);
  assert.equal(Object.isFrozen(received) && Object.isFrozen(received.from) && Object.isFrozen(received.to), true);
  assert.deepEqual(received, ctx);
  ctx.name = "changed"; // the caller's object stays its own
  assert.equal(received.name, "potion");
  hooks.register("evil", "move", c => { try { c.name = "x"; } catch { /* frozen */ } });
  hooks.check("move", ctx);
});

test("an uncopyable context is a veto, not a crash", () => {
  const { hooks, state } = registry();
  hooks.register("shop", "move", () => {});
  assert.equal(hooks.check("move", { fn() {} }), false);
  assert.match(state.logs[0], /could not be copied/);
});

test("filter items: a hook is not called for an unrelated item or for an event without an item", () => {
  const { hooks } = registry();
  let calls = 0;
  hooks.register("shop", "create", () => { calls += 1; return false; }, { items: ["potion"] });
  assert.equal(hooks.check("create", { name: "scroll", key: "stash:vault" }), true);
  assert.equal(calls, 0);
  assert.equal(hooks.check("create", { name: "potion", key: "stash:vault" }), false);
  assert.equal(calls, 1);
  hooks.register("shop", "open", () => false, { items: ["potion"] });
  assert.equal(hooks.check("open", { playerId: 1, key: "stash:vault" }), true);
});

test("filter inventories matches key, from.key and to.key; both filters must match", () => {
  const { hooks } = registry();
  hooks.register("shop", "move", () => false, { inventories: ["stash:vault"] });
  assert.equal(hooks.check("move", { name: "potion", from: { key: "char:5", slot: 1 }, to: { key: "char:5", slot: 2 } }), true);
  assert.equal(hooks.check("move", { name: "potion", from: { key: "char:5", slot: 1 }, to: { key: "stash:vault", slot: 2 } }), false);
  assert.equal(hooks.check("move", { name: "potion", from: { key: "stash:vault", slot: 1 }, to: { key: "char:5", slot: 2 } }), false);
  const both = registry().hooks;
  both.register("shop", "create", () => false, { items: ["potion"], inventories: [`container:${UUID}`] });
  assert.equal(both.check("create", { name: "potion", key: "stash:vault" }), true);
  assert.equal(both.check("create", { name: "scroll", key: `container:${UUID}` }), true);
  assert.equal(both.check("create", { name: "potion", key: `container:${UUID}` }), false);
});

test("remove(id) and removeResource drop hooks; a hook removed during a chain is skipped", () => {
  const { hooks } = registry();
  const seen = [];
  const first = hooks.register("a", "move", () => { seen.push("a"); hooks.remove(second.id); });
  const second = hooks.register("b", "move", () => { seen.push("b"); return false; });
  hooks.register("a", "create", () => false);
  assert.equal(hooks.check("move", {}), true);
  assert.deepEqual(seen, ["a"]);
  assert.equal(hooks.remove(second.id), false, "already gone");
  assert.equal(hooks.remove(first.id, "other"), false, "wrong owner");
  assert.equal(hooks.remove(first.id, "a"), true);
  assert.equal(hooks.removeResource("a"), 1);
  assert.equal(hooks.size(), 0);
  assert.equal(hooks.check("create", {}), true);
});

test("running() is true only while a hook runs, also after a throw", () => {
  const { hooks } = registry();
  const flags = [];
  hooks.register("a", "move", () => { flags.push(hooks.running()); throw new Error("x"); });
  assert.equal(hooks.running(), false);
  hooks.check("move", {});
  assert.deepEqual(flags, [true]);
  assert.equal(hooks.running(), false);
});

// ---- the seam in the real service ----

test("a remove hook that returns false vetoes removeItem and leaves the inventory unchanged", async () => {
  const env = makeEnv();
  const me = await env.join(1, "11", { items: [item(1, "potion", 3)] });
  const before = env.service.inspect(me.key);
  assert.equal(env.api.registerHook("shop", "remove", () => false).ok, true);
  assert.deepEqual(await env.api.removeItem(1, "potion", 1), { ok: false, code: "VETOED" });
  const after = env.service.inspect(me.key);
  assert.deepEqual(after.document, before.document);
  assert.equal(after.rev, before.rev);
  assert.equal(after.dirty, before.dirty);
});

test("a throwing hook vetoes the hooked action with one throttled log line", async () => {
  const env = makeEnv();
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  env.api.registerHook("shop", "remove", () => { throw new Error("nope"); });
  assert.equal((await env.api.removeItem(1, "potion", 1)).code, "VETOED");
  assert.equal((await env.api.removeItem(1, "potion", 1)).code, "VETOED");
  assert.equal(env.state.logs.filter(line => line.includes("hook")).length, 1);
});

test("hooks veto create and move (also across inventories) with the contexts the service builds", async () => {
  const env = makeEnv();
  const me = await env.join(1, "11", { items: [item(1, "potion", 3)] });
  const stashKey = env.stash();
  await env.service.loadInventory(stashKey);
  const seen = [];
  env.hooks.register("spy", "create", ctx => { seen.push(["create", ctx]); });
  env.hooks.register("spy", "move", ctx => { seen.push(["move", ctx]); });
  assert.equal((await env.api.addItem(1, "scroll", 2)).ok, true);
  assert.deepEqual(seen[0], ["create", { name: "scroll", count: 2, slot: undefined, key: me.key }]);
  const moved = env.service.move({ key: me.key, slot: 1 }, { key: stashKey, slot: 1 }, 1, { playerId: 1 });
  assert.equal(moved.ok, true);
  assert.deepEqual(seen[1], ["move", { playerId: 1, name: "potion", count: 1, from: { key: me.key, slot: 1 }, to: { key: stashKey, slot: 1 } }]);
  env.hooks.register("guard", "move", ctx => (ctx.to.key === stashKey ? false : undefined), { inventories: [stashKey] });
  const refused = env.service.move({ key: me.key, slot: 1 }, { key: stashKey, slot: 2 }, 1, { playerId: 1 });
  assert.equal(refused.code, "VETOED");
  assert.equal(env.service.count(me.key, "potion").count, 2);
});

test("an equip hook sees wearing a piece, a move hook does not", async () => {
  const env = makeEnv();
  const me = await env.join(1, "11", { items: [item(1, "scarf", 1), item(2, "potion", 1)] });
  const seen = [];
  env.hooks.register("spy", "move", () => { seen.push("move"); });
  env.hooks.register("spy", "equip", ctx => { seen.push(ctx.to.slot); return false; });
  assert.equal(env.service.move({ key: me.key, slot: 1 }, { key: me.key, slot: "Neck" }, 1, { playerId: 1 }).code, "VETOED");
  assert.deepEqual(seen, ["Neck"]);
  assert.equal(env.service.getSlot(me.key, "Neck").item, null);
  assert.equal(env.service.move({ key: me.key, slot: 2 }, { key: me.key, slot: 3 }, 1, { playerId: 1 }).ok, true);
  assert.deepEqual(seen, ["Neck", "move"]);
});

test("a hook of one event does not see another", async () => {
  const env = makeEnv();
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  env.api.registerHook("shop", "create", () => false);
  assert.equal((await env.api.removeItem(1, "potion", 1)).ok, true);
  assert.equal((await env.api.addItem(1, "potion", 1)).code, "VETOED");
});

test("a hook that calls a mutating member gets BUSY and cannot change the state under the mutation", async () => {
  const env = makeEnv();
  const me = await env.join(1, "11", { items: [item(1, "potion", 3)] });
  const answers = [];
  env.api.registerHook("shop", "remove", () => {
    answers.push(env.api.addItem(1, "scroll", 1), env.api.removeItem(1, "potion", 1), env.api.setMetadata(1, 1, { a: 1 }), env.api.setDurability(1, 1, 5));
  });
  assert.equal((await env.api.removeItem(1, "potion", 1)).ok, true);
  assert.deepEqual((await Promise.all(answers)).map(result => result.code), ["BUSY", "BUSY", "BUSY", "BUSY"]);
  assert.equal(env.service.count(me.key, "potion").count, 2);
  assert.equal(env.service.count(me.key, "scroll").count, 0);
});

test("04.15 the service transaction is not on the frozen export, and the real hooks keep BUSY for every step: inside a hook, no mutation and no transaction", async () => {
  const env = makeEnv();
  assert.equal(Object.prototype.hasOwnProperty.call(env.api, "transaction"), false);
  assert.equal(typeof env.service.transaction, "function");
  const me = await env.join(1, "11", { items: [item(1, "potion", 3), item(2, "scroll", 2)] });
  const answers = [];
  let nested = null;
  env.api.registerHook("shop", "remove", ctx => {
    if (ctx.name !== "scroll") return true;
    answers.push(env.api.addItem(1, "potion", 1), env.api.removeItem(1, "potion", 1));
    nested = env.service.transaction([{ op: "remove", key: me.key, name: "potion", count: 1 }]);
    return true;
  });
  const result = env.service.transaction([
    { op: "remove", key: me.key, name: "potion", count: 1 },
    { op: "remove", key: me.key, name: "scroll", count: 1 },
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual((await Promise.all(answers)).map(answer => answer.code), ["BUSY", "BUSY"]);
  assert.equal(nested.code, "BUSY");
  assert.equal(env.service.count(me.key, "potion").count, 2, "only the transaction's own removal happened");
  assert.equal(env.service.count(me.key, "scroll").count, 1);
});
