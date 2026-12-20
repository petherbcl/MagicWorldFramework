"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ItemDefinitionError, loadDefinitions, validateItems, GEAR_SLOTS } = require("../server/items");
const items = require("../data/items");
const nativeMap = require("../data/native-map");
const stashes = require("../data/stashes");

const ROOT = path.join(__dirname, "..");
// The native ids the base data uses, with the catalog kind the TASK-01 spike reported for each.
const NATIVE_KINDS = { Back_002_Rare: "gear", BroomHouse: "mount", Back_014_Basic: "gear", Outfit_002_Basic: "gear" };
const catalog = {
  get: id => (Object.prototype.hasOwnProperty.call(NATIVE_KINDS, id) ? { itemId: id, kind: NATIVE_KINDS[id] } : null),
  has: id => Object.prototype.hasOwnProperty.call(NATIVE_KINDS, id),
};
const expectCode = (fn, code) => {
  let error = null;
  try { fn(); } catch (e) { error = e; }
  assert.ok(error instanceof ItemDefinitionError, `expected ${code}, got ${error}`);
  assert.equal(error.code, code);
  return error;
};

test("the shipped data files pass the validator against the catalog and come back frozen", () => {
  const loaded = loadDefinitions({ catalog });
  assert.equal(Object.isFrozen(loaded), true);
  assert.equal(Object.isFrozen(loaded.items), true);
  assert.deepEqual(loaded.items.map(item => item.name), ["galleon", "potion", "letter", "key", "backpack", "cloak", "broom", "starting_robes", "starting_uniform"]);
  assert.deepEqual([...loaded.nativeMap], []);
  assert.deepEqual([...loaded.stashes], []);
});

test("galleon is the currency: weight 0 g, stackable, no native data", () => {
  const galleon = loadDefinitions({ catalog }).items.find(item => item.name === "galleon");
  assert.equal(galleon.kind, "currency");
  assert.equal(galleon.weight, 0);
  assert.equal(galleon.stack, true);
  assert.equal("native" in galleon, false);
  assert.equal(items.filter(item => item.kind === "currency").length, 1);
});

test("the handoff examples exist with the right kinds", () => {
  const byName = Object.fromEntries(loadDefinitions({ catalog }).items.map(item => [item.name, item]));
  assert.equal(byName.potion.usable, true);
  assert.equal(byName.letter.stack, false);
  assert.equal(byName.key.stack, false);
  assert.equal(byName.backpack.kind, "container");
  assert.equal(byName.cloak.kind, "gear");
  assert.equal(byName.cloak.native.slot, "Back");
  assert.equal(byName.broom.kind, "mount");
});

test("the starting pieces are our own gear items: Back_014_Basic and Outfit_002_Basic, unstackable and not hooded (ruling 4.13-2, 4.13-3)", () => {
  const byName = Object.fromEntries(loadDefinitions({ catalog }).items.map(item => [item.name, item]));
  assert.deepEqual(byName.starting_robes.native, { itemId: "Back_014_Basic", slot: "Back" });
  assert.deepEqual(byName.starting_uniform.native, { itemId: "Outfit_002_Basic", slot: "Outfit" });
  for (const piece of [byName.starting_robes, byName.starting_uniform]) {
    assert.equal(piece.kind, "gear");
    assert.equal(piece.stack, false);
    assert.equal(piece.hooded, false);
  }
});

test("no base definition claims hooded: true, every gear slot is one of the six, and gear is never stackable", () => {
  const loaded = loadDefinitions({ catalog });
  for (const item of loaded.items) {
    assert.notEqual(item.hooded, true, `${item.name} must not claim a hood before it is tested in game`);
    if (item.kind === "gear") { assert.ok(GEAR_SLOTS.includes(item.native.slot)); assert.equal(item.stack, false); }
  }
  assert.ok(!items.some(item => item.hooded === true));
});

test("only the three gear pieces name an icon design (STORY-07.13); every other image is the default <name>.webp", () => {
  const designs = { cloak: "ga_back_002.webp", starting_robes: "ga_back_014.webp", starting_uniform: "ga_outfit_002.webp" };
  for (const item of loadDefinitions({ catalog }).items) assert.equal(item.image, designs[item.name] ?? `${item.name}.webp`, item.name);
  assert.deepEqual(Object.fromEntries(items.filter(item => "image" in item).map(item => [item.name, item.image])), designs);
});

test("startup fails closed: one invalid definition in the items file stops the load with a named code", () => {
  const broken = [...items, { name: "bad item", label: "Mau", weight: 1 }];
  const error = expectCode(() => loadDefinitions({ catalog, items: broken }), "ITEM_NAME_INVALID");
  assert.equal(error.field, "name");
  assert.equal(error.index, broken.length - 1);
  expectCode(() => loadDefinitions({ catalog, items: [...items, { ...items[1], name: "other", rarity: "epic" }] }), "ITEM_RARITY_INVALID");
  expectCode(() => loadDefinitions({ catalog, items: [...items, items[0]] }), "ITEM_NAME_DUPLICATE");
});

test("startup fails closed: a native id the game catalog does not know rejects the load", () => {
  const emptyCatalog = { get: () => null, has: () => false };
  expectCode(() => loadDefinitions({ catalog: emptyCatalog }), "ITEM_NATIVE_UNKNOWN");
  expectCode(() => loadDefinitions({}), "CATALOG_UNAVAILABLE");
});

test("startup fails closed: a native map or stash entry that is invalid rejects the load", () => {
  expectCode(() => loadDefinitions({ catalog, nativeMap: [{ nativeId: "BroomHouse", item: "undefined_item" }] }), "NATIVE_MAP_ITEM_UNKNOWN");
  expectCode(() => loadDefinitions({ catalog, nativeMap: [{ nativeId: "Nope", item: "potion" }] }), "NATIVE_MAP_NATIVE_ID_UNKNOWN");
  expectCode(() => loadDefinitions({ catalog, stashes: [{ id: "a", label: "A", slots: 5, maxWeight: 100, personal: false, houses: ["Durmstrang"] }] }), "STASH_HOUSES_INVALID");
  const ok = loadDefinitions({ catalog, nativeMap: [{ nativeId: "BroomHouse", item: "broom", maxPerSession: 5 }], stashes: [{ id: "a", label: "A", slots: 5, maxWeight: 100, personal: false, houses: ["Slytherin"] }] });
  assert.equal(ok.nativeMap[0].item, "broom");
  expectCode(() => loadDefinitions({ catalog, nativeMap: [{ nativeId: "BroomHouse", item: "broom" }] }), "NATIVE_MAP_MAX_PER_SESSION_INVALID");
  assert.equal(ok.stashes[0].radius, undefined);
});

test("the shipped data files are plain arrays with no duplicate names", () => {
  for (const list of [items, nativeMap, stashes]) assert.ok(Array.isArray(list));
  assert.equal(new Set(items.map(item => item.name)).size, items.length);
  assert.equal(validateItems(items, { catalog }).length, items.length);
});

test("the six gear slot names are spelled out in server/items.js only and the Extra slots appear nowhere", () => {
  const productionFiles = [];
  for (const dir of ["server", "data"]) for (const file of fs.readdirSync(path.join(ROOT, dir))) if (file.endsWith(".js")) productionFiles.push([dir + "/" + file, fs.readFileSync(path.join(ROOT, dir, file), "utf8")]);
  for (const [file, source] of productionFiles) assert.ok(!/Extra ?[0-9]/i.test(source), `${file} must not mention the Extra slots`);
  const spelled = productionFiles.filter(([, source]) => /"Face"/.test(source) && /"Neck"/.test(source) && /"Hand"/.test(source)).map(([file]) => file);
  assert.deepEqual(spelled, ["server/items.js"]);
});

test("the definition validators do not read databases, the environment or the filesystem", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "items.js"), "utf8");
  assert.ok(!/process\.env|require\(["']node:fs["']\)|require\(["']fs["']\)|MS_SQL|MS_DATABASE/.test(source));
});
