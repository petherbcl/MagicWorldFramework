"use strict";

// STORY-04.03: the item catalog (server/catalog.js) and the use / action handler registry (server/handlers.js) on their own.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCatalog, MAX_ITEMS_PER_CALL, MAX_ITEMS_PER_RESOURCE } = require("../server/catalog");
const { createHandlers, MAX_HANDLERS_PER_RESOURCE } = require("../server/handlers");
const { resourceSlug, isResourceName } = require("../server/resources");
const { validateItems } = require("../server/items");

const def = (name, extra = {}) => ({ name, label: name, weight: 1, ...extra });

test("resource names and slugs", () => {
  for (const name of ["shop", "ms-shop", "a", "my-gamemode", "x1_y"]) assert.equal(isResourceName(name), true, name);
  for (const name of ["", "Shop", "-shop", "shop!", "a".repeat(49), 5, null, undefined, {}]) assert.equal(isResourceName(name), false, String(name));
  assert.equal(resourceSlug("ms-shop"), "ms_shop");
  assert.equal(resourceSlug("shop"), "shop");
});

test("construction validates its options and setBase takes frozen, unique definitions", () => {
  assert.throws(() => createCatalog({ nativeCatalog: 5 }), TypeError);
  assert.throws(() => createCatalog({ onChange: 5 }), TypeError);
  const catalog = createCatalog();
  assert.throws(() => catalog.setBase("nope"), TypeError);
  assert.throws(() => catalog.setBase([{ name: "potion" }]), TypeError, "not frozen: not validated");
  const base = validateItems([def("potion")]);
  assert.throws(() => catalog.setBase([...base, ...base]), TypeError, "duplicate");
  catalog.setBase(base);
  assert.equal(catalog.get("potion"), base[0]);
  assert.equal(catalog.get("toString"), undefined, "no prototype keys");
  assert.equal(catalog.get(5), undefined);
  assert.equal(catalog.has("potion"), true);
});

test("a base definition cannot take the name of a registered item", () => {
  const catalog = createCatalog();
  assert.deepEqual(catalog.register("shop", [def("shop_a")]), { ok: true, names: ["shop_a"] });
  assert.throws(() => catalog.setBase(validateItems([def("shop_a")])), TypeError);
});

test("register: shape, prefix, duplicates and limits", () => {
  const catalog = createCatalog();
  catalog.setBase(validateItems([def("potion")]));
  const reason = (resource, defs) => { const result = catalog.register(resource, defs); return result.ok ? "ok" : result.code + ":" + result.reason; };
  assert.equal(reason("Shop", [def("shop_a")]), "INVALID_INPUT:RESOURCE");
  assert.equal(reason("shop", []), "INVALID_INPUT:DEFINITIONS");
  assert.equal(reason("shop", {}), "INVALID_INPUT:DEFINITIONS");
  assert.equal(reason("shop", Array.from({ length: MAX_ITEMS_PER_CALL + 1 }, (_, i) => def("shop_i" + i))), "INVALID_INPUT:DEFINITIONS");
  assert.equal(reason("shop", [def("potion")]), "INVALID_INPUT:PREFIX");
  assert.equal(reason("shop", [def("shopx_a")]), "INVALID_INPUT:PREFIX");
  assert.equal(reason("shop", [def("shop_a"), def("shop_a")]), "INVALID_INPUT:DUPLICATE");
  assert.equal(reason("shop", [def("shop_a", { image: "x.gif" })]), "INVALID_INPUT:ITEM_IMAGE_INVALID");
  assert.equal(reason("shop", [def("shop_a", { surprise: 1 })]), "INVALID_INPUT:ITEM_UNKNOWN_KEY");
  assert.equal(reason("shop", [null]), "INVALID_INPUT:ITEM_NOT_OBJECT");
  assert.equal(reason("shop", [{ get name() { throw new Error("hostile"); } }]), "INVALID_INPUT:DEFINITION_UNREADABLE");
  assert.equal(reason("shop", [def("shop_a")]), "ok");
  assert.equal(reason("shop", [def("shop_a")]), "INVALID_INPUT:DUPLICATE");
  assert.equal(reason("ms-shop", [def("ms_shop_a")]), "ok");
  assert.equal(reason("shop2", [def("shop2_a")]), "ok");
  assert.equal(catalog.all().length, 4);
  const many = createCatalog();
  for (let batch = 0; batch < MAX_ITEMS_PER_RESOURCE / MAX_ITEMS_PER_CALL; batch++) {
    assert.equal(many.register("bulk", Array.from({ length: MAX_ITEMS_PER_CALL }, (_, i) => def(`bulk_${batch}_${i}`))).ok, true);
  }
  assert.equal(many.register("bulk", [def("bulk_more")]).reason, "LIMIT");
});

test("registered definitions are frozen normalized copies, listed after the base ones", () => {
  const catalog = createCatalog();
  catalog.setBase(validateItems([def("potion")]));
  const input = def("shop_a", { image: "shop_a.svg" });
  catalog.register("shop", [input]);
  input.weight = 999999; // the caller's object is not the registered one
  assert.equal(catalog.get("shop_a").weight, 1);
  assert.equal(Object.isFrozen(catalog.get("shop_a")), true);
  assert.equal(catalog.get("shop_a").stack, true, "defaults applied");
  assert.deepEqual(catalog.all().map(entry => entry.name), ["potion", "shop_a"]);
  assert.equal(Object.isFrozen(catalog.all()), true);
  assert.equal(catalog.ownerOf("shop_a"), "shop");
  assert.equal(catalog.ownerOf("potion"), null);
});

test("removeResource drops only that resource's items and tells the listener", () => {
  let changes = 0;
  const catalog = createCatalog({ onChange: () => { changes += 1; throw new Error("a listener must not break the registry"); } });
  catalog.register("shop", [def("shop_a"), def("shop_b")]);
  catalog.register("bank", [def("bank_a")]);
  assert.equal(changes, 2);
  assert.equal(catalog.removeResource("shop"), 2);
  assert.equal(catalog.has("shop_a"), false);
  assert.equal(catalog.has("bank_a"), true);
  assert.equal(changes, 3);
  assert.equal(catalog.removeResource("shop"), 0);
  assert.equal(changes, 3, "nothing changed, nothing heard");
  assert.deepEqual(catalog.register("shop", [def("shop_a")]), { ok: true, names: ["shop_a"] }, "the name is free again");
});

test("handlers: one per item and one per (item, action), bounded, dropped with the resource", () => {
  const registry = createHandlers();
  const fn = () => true;
  assert.deepEqual(registry.registerUse("shop", "potion", fn), { ok: true });
  assert.equal(registry.registerUse("bank", "potion", fn).reason, "DUPLICATE");
  assert.equal(registry.registerUse("Shop", "scroll", fn).reason, "ARGUMENTS");
  assert.equal(registry.registerUse("shop", "scroll", null).reason, "ARGUMENTS");
  assert.equal(registry.registerAction("shop", "potion", "drink", fn).ok, true);
  assert.equal(registry.registerAction("bank", "potion", "drink", fn).reason, "DUPLICATE");
  assert.equal(registry.registerAction("bank", "potion", "sip", fn).ok, true);
  assert.equal(registry.getUse("potion").resource, "shop");
  assert.equal(registry.getUse("scroll"), null);
  assert.equal(registry.getUse("Potion"), null);
  assert.equal(registry.getAction("potion", "sip").resource, "bank");
  assert.equal(registry.getAction("potion", "nope"), null);
  assert.equal(registry.removeResource("shop"), 2);
  assert.equal(registry.getUse("potion"), null);
  assert.equal(registry.getAction("potion", "drink"), null);
  assert.notEqual(registry.getAction("potion", "sip"), null);
  const bounded = createHandlers();
  for (let i = 0; i < MAX_HANDLERS_PER_RESOURCE; i++) assert.equal(bounded.registerUse("shop", "item" + i, fn).ok, true);
  assert.equal(bounded.registerUse("shop", "overflow", fn).reason, "LIMIT");
});
