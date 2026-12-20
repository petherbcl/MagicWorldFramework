"use strict";

// STORY-04.03: the frozen `Inventory` export (server/api.js) over the real service, hooks, catalog and handlers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createInventoryApi } = require("../server/api");
const { isServiceCode } = require("../server/codes");
const { makeEnv, item } = require("./helpers/inventory-env");

const UUID = "c0f8c0f8-1234-4abc-8def-0123456789ab";
const MEMBERS = ["version", "isReady", "items", "getItem", "registerItems", "registerUse", "registerAction", "registerHook", "registerStash",
  "addItem", "removeItem", "canCarry", "count", "search", "getSlot", "setMetadata", "setDurability", "getGalleons", "openInventory", "prepare"];
const WIRE_ONLY = ["OFFLINE", "STALE", "WEIGHT", "CLOSED", "BROKEN"];

test("the export is frozen, has exactly the 04.03 members and exposes no way around the service", () => {
  const env = makeEnv();
  assert.equal(Object.isFrozen(env.api), true);
  assert.deepEqual(Object.keys(env.api).sort(), [...MEMBERS].sort());
  assert.equal(env.api.version, "0.1.0");
  assert.equal(env.api.isReady(), true);
  assert.throws(() => { "use strict"; env.api.addItem = () => {}; }, TypeError);
  for (const forbidden of ["service", "loadInventory", "move", "add", "remove", "hooks", "catalog", "close", "shutdown", "snapshotDirty", "markFlushed"]) assert.equal(forbidden in env.api, false, forbidden);
});

test("construction refuses missing collaborators", () => {
  const env = makeEnv();
  const base = { version: "1", isReady: () => true, getService: () => env.service, core: { Users: { get() {}, isReady() {} } }, characters: { isPlaying() {}, getSelected() {} },
    catalog: env.catalog, hooks: env.hooks, handlers: env.handlers, clock: () => 0 };
  assert.doesNotThrow(() => createInventoryApi(base));
  for (const key of ["version", "isReady", "getService", "core", "characters", "catalog", "hooks", "handlers", "clock"]) assert.throws(() => createInventoryApi({ ...base, [key]: undefined }), TypeError, key);
});

test("isReady follows the injected flag and never throws", () => {
  const env = makeEnv({ ready: false });
  assert.equal(env.api.isReady(), false);
  env.state.ready = true;
  assert.equal(env.api.isReady(), true);
  const throwing = createInventoryApi({ version: "1", isReady: () => { throw new Error("x"); }, getService: () => null, core: { Users: { get() {}, isReady() {} } },
    characters: { isPlaying() {}, getSelected() {} }, catalog: env.catalog, hooks: env.hooks, handlers: env.handlers, clock: () => 0 });
  assert.equal(throwing.api.isReady(), false);
});

test("malformed arguments answer INVALID_INPUT and nothing throws", async () => {
  const env = makeEnv();
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  const junk = [undefined, null, NaN, -1, 1.5, "", "x", {}, [], () => {}, Symbol("s"), 10n, Object.create({ polluted: true }), "char:11", "stash:", { toString() { throw new Error("hostile"); } }];
  const cases = [
    (a, b, c) => env.api.addItem(a, b, c), (a, b, c) => env.api.removeItem(a, b, c), (a, b, c) => env.api.canCarry(a, b, c),
    (a, b) => env.api.count(a, b), (a, b) => env.api.search(a, b), (a, b) => env.api.getSlot(a, b),
    (a, b, c) => env.api.setMetadata(a, b, c), (a, b, c) => env.api.setDurability(a, b, c), a => env.api.getGalleons(a), a => env.api.getItem(a),
  ];
  for (const call of cases) for (const a of junk) for (const b of junk) {
    let result;
    await assert.doesNotReject(async () => { result = await call(a, b, junk[2]); });
    assert.equal(result.ok === true || isServiceCode(result.code), true);
    if (result.ok === false) assert.equal(WIRE_ONLY.includes(result.code), false);
  }
  assert.deepEqual(await env.api.addItem(1, "potion", 0), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(await env.api.addItem(1, "Potion", 1), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(await env.api.addItem(1, "potion", 1, [1]), { ok: false, code: "INVALID_INPUT" }, "metadata is a plain object");
  assert.deepEqual(await env.api.addItem(1, "potion", 1, {}, 0), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(await env.api.addItem("char:11", "potion", 1), { ok: false, code: "INVALID_INPUT" }, "a player is addressed through a live session, not a char: key");
  assert.deepEqual(await env.api.setMetadata(1, "head", {}), { ok: false, code: "INVALID_INPUT" }, "gear slots are case-exact");
  assert.deepEqual(await env.api.setDurability(1, 1, 101), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.getGalleons("1"), { ok: false, code: "INVALID_INPUT" });
});

test("a not-ready service answers NOT_READY from every inventory member (registrations still work)", async () => {
  const env = makeEnv({ ready: false });
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  for (const result of [await env.api.addItem(1, "potion", 1), await env.api.removeItem(1, "potion", 1), await env.api.canCarry(1, "potion", 1), await env.api.count(1, "potion"),
    await env.api.search(1, "potion"), await env.api.getSlot(1, 1), await env.api.setMetadata(1, 1, {}), await env.api.setDurability(1, 1, 5), env.api.getGalleons(1)]) {
    assert.deepEqual(result, { ok: false, code: "NOT_READY" });
  }
  assert.equal(env.api.registerHook("shop", "move", () => {}).ok, true);
  assert.equal(env.api.registerItems("shop", [{ name: "shop_a", label: "A", weight: 1 }]).ok, true);
  assert.equal(env.api.items().ok, true);
  env.state.ready = true;
  assert.equal((await env.api.count(1, "potion")).count, 3);
  env.setService(null);
  assert.deepEqual(await env.api.count(1, "potion"), { ok: false, code: "NOT_READY" }, "no service yet");
});

test("a service without persistence refuses every mutation with NOT_READY even when the flag says ready", async () => {
  const env = makeEnv({ persistence: false });
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  assert.deepEqual(await env.api.addItem(1, "potion", 1), { ok: false, code: "NOT_READY" });
  assert.deepEqual(await env.api.removeItem(1, "potion", 1), { ok: false, code: "NOT_READY" });
  assert.equal((await env.api.count(1, "potion")).count, 3, "reads do not need persistence");
});

test("a service that throws inside a member is INTERNAL_ERROR with one throttled log, never an exception", async () => {
  const env = makeEnv();
  await env.join(1, "11");
  const broken = new Proxy(env.service, { get() { throw new Error("service exploded with data 4242"); } });
  env.setService(broken);
  assert.deepEqual(await env.api.addItem(1, "potion", 1), { ok: false, code: "INTERNAL_ERROR" });
  assert.deepEqual(await env.api.count(1, "potion"), { ok: false, code: "INTERNAL_ERROR" });
  assert.deepEqual(env.api.getGalleons(1), { ok: false, code: "INTERNAL_ERROR" });
  assert.equal(env.state.logs.filter(line => line.includes("Inventory.addItem")).length, 1);
  assert.equal(env.state.logs.some(line => line.includes("4242")), false);
});

test("unknown item and unknown target", async () => {
  const env = makeEnv();
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  assert.deepEqual(env.api.getItem("ghost"), { ok: false, code: "UNKNOWN_ITEM" });
  assert.deepEqual(await env.api.addItem(1, "ghost", 1), { ok: false, code: "UNKNOWN_ITEM" });
  assert.deepEqual(await env.api.canCarry(1, "ghost", 1), { ok: false, code: "UNKNOWN_ITEM" });
  assert.deepEqual(await env.api.addItem(99, "potion", 1), { ok: false, code: "UNKNOWN_INVENTORY" }, "a player that is not in game");
  assert.deepEqual(await env.api.count("stash:missing", "potion"), { ok: false, code: "UNKNOWN_INVENTORY" }, "a stash that is not stored");
  assert.deepEqual(await env.api.getSlot(`container:${UUID}`, 1), { ok: false, code: "UNKNOWN_INVENTORY" });
  assert.deepEqual(env.api.getGalleons(99), { ok: false, code: "UNKNOWN_INVENTORY" });
  env.state.players.set(5, { sessionId: "705", characterId: "55" });
  assert.deepEqual(await env.api.addItem(5, "potion", 1), { ok: false, code: "UNKNOWN_INVENTORY" }, "in game, but the inventory is not loaded (the lifecycle loads it)");
});

test("addItem, removeItem and the reads on a player inventory", async () => {
  const env = makeEnv();
  const me = await env.join(1, "11", { items: [item(1, "potion", 3, { tag: "a" })] });
  assert.deepEqual(await env.api.addItem(1, "potion", 2, { tag: "a" }), { ok: true, slots: [1] });
  assert.deepEqual(await env.api.addItem(1, "letter", 2), { ok: true, slots: [2, 3] }, "ordered, one slot per unit of an item that does not stack");
  assert.deepEqual(await env.api.count(1, "potion"), { ok: true, count: 5 });
  assert.deepEqual(await env.api.count(1, "potion", { tag: "b" }), { ok: true, count: 0 });
  const found = await env.api.search(1, "letter");
  assert.deepEqual(found.slots.map(row => row.slot), [2, 3]);
  found.slots[0].name = "tampered";
  assert.equal(env.service.getSlot(me.key, 2).item.name, "letter", "the answer is a copy");
  assert.deepEqual((await env.api.getSlot(1, 1)).item, { slot: 1, name: "potion", count: 5, metadata: { tag: "a" } });
  assert.deepEqual(await env.api.getSlot(1, 9), { ok: true, item: null });
  assert.deepEqual(await env.api.canCarry(1, "potion", 1), { ok: true, canCarry: true });
  assert.deepEqual(await env.api.canCarry(1, "potion", 100), { ok: false, code: "TOO_HEAVY" });
  assert.deepEqual(await env.api.addItem(1, "potion", 100), { ok: false, code: "TOO_HEAVY" });
  assert.deepEqual(await env.api.removeItem(1, "potion", 9), { ok: false, code: "INSUFFICIENT_COUNT" });
  assert.deepEqual(await env.api.removeItem(1, "potion", 4, { tag: "a" }), { ok: true });
  assert.deepEqual(await env.api.removeItem(1, "potion", 1, undefined, 1), { ok: true });
  assert.deepEqual(await env.api.count(1, "potion"), { ok: true, count: 0 });
  assert.equal(env.state.nudges.length > 0, true, "every mutation marks the inventory dirty");
});

test("setMetadata and setDurability", async () => {
  const env = makeEnv();
  await env.join(1, "11", { items: [item(1, "letter", 1, {}), item(2, "potion", 2)] });
  assert.deepEqual(await env.api.setMetadata(1, 1, { label: "Para o diretor" }), { ok: true });
  assert.deepEqual((await env.api.getSlot(1, 1)).item.metadata, { label: "Para o diretor" });
  assert.deepEqual(await env.api.setDurability(1, 1, 40), { ok: true });
  assert.equal((await env.api.getSlot(1, 1)).item.metadata.durability, 40);
  assert.deepEqual(await env.api.setMetadata(1, 2, { a: 1 }), { ok: false, code: "INVALID_INPUT" }, "a stack shares its metadata");
  assert.deepEqual(await env.api.setMetadata(1, 7, { a: 1 }), { ok: false, code: "INSUFFICIENT_COUNT" }, "an empty slot");
});

test("getGalleons counts the galleon item and is synchronous", async () => {
  const env = makeEnv();
  await env.join(1, "11", { items: [item(1, "galleon", 120), item(2, "potion", 1)] });
  assert.deepEqual(env.api.getGalleons(1), { ok: true, amount: 120 });
  await env.api.addItem(1, "galleon", 30);
  assert.deepEqual(env.api.getGalleons(1), { ok: true, amount: 150 });
});

test("a stored stash target is loaded on demand and mutated; a reused playerId never reaches the old character", async () => {
  const env = makeEnv();
  const key = env.stash("stash:vault", [item(1, "potion", 2)]);
  assert.deepEqual(await env.api.addItem(key, "potion", 1), { ok: true, slots: [1] });
  assert.deepEqual(await env.api.count(key, "potion"), { ok: true, count: 3 });
  await env.join(1, "11", { items: [item(1, "potion", 3)] });
  assert.equal((await env.api.count(1, "potion")).count, 3);
  env.state.players.set(1, { sessionId: "701", characterId: "12" }); // playerId 1 is now another character whose inventory is not loaded
  assert.equal((await env.api.count(1, "potion")).code, "UNKNOWN_INVENTORY");
});

test("the service gates travel through: DATABASE_UNAVAILABLE, SLOT_LOCKED", async () => {
  const env = makeEnv();
  const me = await env.join(1, "11", { items: [item(1, "potion", 3)] });
  env.state.writable = "DATABASE_UNAVAILABLE";
  assert.deepEqual(await env.api.addItem(1, "potion", 1), { ok: false, code: "DATABASE_UNAVAILABLE" });
  assert.equal((await env.api.count(1, "potion")).ok, true, "reads keep working");
  env.state.writable = null;
  const lock = env.service.lockSlot(me.key, 1);
  assert.deepEqual(await env.api.removeItem(1, "potion", 1), { ok: false, code: "SLOT_LOCKED" });
  lock.release();
});

test("items() and getItem() return frozen definitions; the catalog cannot be changed through them", () => {
  const env = makeEnv();
  const listed = env.api.items();
  assert.equal(listed.ok, true);
  assert.equal(Object.isFrozen(listed.items), true);
  assert.deepEqual(listed.items.map(def => def.name), ["galleon", "potion", "letter", "scroll", "scarf"]);
  const one = env.api.getItem("potion");
  assert.equal(Object.isFrozen(one.item), true);
  assert.throws(() => { "use strict"; one.item.weight = 0; }, TypeError);
  assert.equal(env.api.getItem("potion").item.weight, 300);
  assert.deepEqual(env.api.getItem(42), { ok: false, code: "INVALID_INPUT" });
});

test("registerItems follows P11 and the image rule, and the items follow their resource", async () => {
  const env = makeEnv();
  const scarf = { name: "shop_scarf", label: "Lenco", weight: 50, image: "shop_scarf.svg" };
  assert.deepEqual(env.api.registerItems("shop", [scarf]), { ok: true });
  assert.equal(env.api.getItem("shop_scarf").item.image, "shop_scarf.svg");
  assert.deepEqual(env.api.registerItems("shop", [{ name: "shop_gif", label: "Gif", weight: 1, image: "x.gif" }]), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerItems("shop", [{ name: "scarf", label: "Lenco", weight: 50 }]), { ok: false, code: "INVALID_INPUT" }, "no prefix");
  assert.deepEqual(env.api.registerItems("shop", [{ name: "shop_", label: "Vazio", weight: 1 }]), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerItems("bank", [{ name: "shop_hat", label: "Chapeu", weight: 1 }]), { ok: false, code: "INVALID_INPUT" }, "another resource's prefix");
  assert.deepEqual(env.api.registerItems("shop", [scarf]), { ok: false, code: "INVALID_INPUT" }, "already registered");
  assert.deepEqual(env.api.registerItems("ms-shop", [{ name: "ms_shop_cap", label: "Boina", weight: 5 }]), { ok: true }, "hyphen written as underscore");
  assert.deepEqual(env.api.registerItems("Shop", [scarf]), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerItems("shop", []), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerItems("shop", "nope"), { ok: false, code: "INVALID_INPUT" });
  // the registered item works in inventories
  await env.join(1, "11");
  assert.deepEqual(await env.api.addItem(1, "shop_scarf", 2), { ok: true, slots: [1] });
  // its resource stops: it leaves the catalog and its stored rows stay in place as orphans
  env.releaseResource("shop");
  assert.deepEqual(env.api.getItem("shop_scarf"), { ok: false, code: "UNKNOWN_ITEM" });
  assert.deepEqual(await env.api.addItem(1, "shop_scarf", 1), { ok: false, code: "UNKNOWN_ITEM" });
  assert.deepEqual(await env.api.count(1, "shop_scarf"), { ok: true, count: 2 });
  assert.equal(env.api.getItem("ms_shop_cap").ok, true, "other resources keep theirs");
});

test("registerUse, registerAction and registerHook validate and are dropped with their resource", () => {
  const env = makeEnv();
  const handler = () => true;
  assert.deepEqual(env.api.registerUse("shop", "potion", handler), { ok: true });
  assert.deepEqual(env.api.registerUse("bank", "potion", handler), { ok: false, code: "INVALID_INPUT" }, "one handler per item");
  assert.deepEqual(env.api.registerUse("shop", "Potion", handler), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerUse("shop", "scroll", "nope"), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerAction("shop", "potion", "drink", handler), { ok: true });
  assert.deepEqual(env.api.registerAction("shop", "potion", "drink", handler), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerAction("shop", "potion", "Drink", handler), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(env.api.registerHook("shop", "remove", () => false), { ok: true, id: 1 });
  assert.deepEqual(env.api.registerHook("shop", "bogus", () => false), { ok: false, code: "INVALID_INPUT" });
  assert.notEqual(env.handlers.getUse("potion"), null);
  assert.notEqual(env.handlers.getAction("potion", "drink"), null);
  assert.equal(env.releaseResource("shop"), 3);
  assert.equal(env.handlers.getUse("potion"), null);
  assert.equal(env.handlers.getAction("potion", "drink"), null);
  assert.equal(env.hooks.size(), 0);
  assert.equal(env.releaseResource("shop"), 0);
  assert.equal(env.api.registerUse("bank", "potion", handler).ok, true, "free again");
});

test("registering items from a gear definition needs the game catalog: NOT_READY without it, INVALID_INPUT for a wrong one", () => {
  const gear = { name: "shop_hat", label: "Chapeu", weight: 5, kind: "gear", native: { itemId: "Head_1", slot: "Head" } };
  const withoutCatalog = makeEnv();
  assert.deepEqual(withoutCatalog.api.registerItems("shop", [gear]), { ok: false, code: "NOT_READY" });
  const env = makeEnv({ nativeCatalog: () => ({ get: id => (id === "Head_1" ? { kind: "gear" } : null), has: id => id === "Head_1" }) });
  assert.deepEqual(env.api.registerItems("shop", [gear]), { ok: true });
  assert.deepEqual(env.api.registerItems("shop", [{ ...gear, name: "shop_hat2", native: { itemId: "Nope_1", slot: "Head" } }]), { ok: false, code: "INVALID_INPUT" });
});

test("a registration is all or nothing and the catalog listener hears one change per successful call", () => {
  const env = makeEnv();
  const before = env.state.changes;
  assert.equal(env.api.registerItems("shop", [{ name: "shop_a", label: "A", weight: 1 }, { name: "shop_b", label: "B", weight: -1 }]).ok, false);
  assert.equal(env.api.getItem("shop_a").ok, false);
  assert.equal(env.state.changes, before);
  assert.equal(env.api.registerItems("shop", [{ name: "shop_a", label: "A", weight: 1 }, { name: "shop_b", label: "B", weight: 1 }]).ok, true);
  assert.equal(env.state.changes, before + 1);
  env.releaseResource("shop");
  assert.equal(env.state.changes, before + 2);
});

test("releaseResource never throws, even when a registry does", () => {
  const env = makeEnv();
  const logs = [];
  const bad = { register() {}, removeResource() { throw new Error("boom"); }, get() {}, all() {}, running() {}, registerUse() {}, registerAction() {} };
  const { releaseResource } = createInventoryApi({ version: "1", isReady: () => true, getService: () => env.service, core: { Users: { get() {}, isReady() {} } },
    characters: { isPlaying() {}, getSelected() {} }, catalog: bad, hooks: bad, handlers: bad, clock: () => 0, logger: { error: line => logs.push(line) } });
  assert.doesNotThrow(() => releaseResource("shop"));
  assert.equal(logs.length, 3);
});
