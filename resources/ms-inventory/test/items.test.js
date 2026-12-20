"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ItemDefinitionError, validateItemDefinition, validateItems, validateNativeMap, validateStashDefinition, validateStashes,
  GEAR_SLOTS, HOUSES, MAX_STACK_COUNT, MAX_WEIGHT, GEAR_STAT_LIMITS,
} = require("../server/items");

// Fake of the game's InventoryCatalog (get / has), like the tests of ms-core fake the game adapter.
const CATALOG_ROWS = {
  Back_017_Legendary: "gear", Head_075_Rare: "gear", CaptureDevice: "tool", BroomHouse: "mount", LeapingToadstool_Byproduct: "item", Moonstone: "item",
};
const catalog = {
  get: id => { const key = Object.keys(CATALOG_ROWS).find(row => row.toLowerCase() === String(id).toLowerCase()); return key ? { itemId: key, kind: CATALOG_ROWS[key] } : null; },
  has: id => Object.keys(CATALOG_ROWS).some(row => row.toLowerCase() === String(id).toLowerCase()),
};

const item = (extra = {}) => ({ name: "potion", label: "Poção", weight: 300, ...extra });
const gear = (extra = {}) => ({ name: "scarf", label: "Cachecol", weight: 100, kind: "gear", native: { itemId: "Back_017_Legendary", slot: "Back" }, ...extra });
const validate = (def, options = { catalog }) => validateItemDefinition(def, options);
const rejection = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const expectReject = (fn, code, field) => {
  const error = rejection(fn);
  assert.ok(error instanceof ItemDefinitionError, `expected ${code}, got ${error}`);
  assert.equal(error.code, code);
  if (field !== undefined) assert.equal(error.field, field);
  return error;
};
const reject = (def, code, field) => expectReject(() => validate(def), code, field);

test("a minimal definition is accepted, frozen and normalized with the documented defaults", () => {
  const out = validate(item());
  assert.deepEqual(out, { name: "potion", label: "Poção", weight: 300, stack: true, kind: "item", image: "potion.webp", usable: false, consume: 0, keepOnDeath: false });
  assert.equal(Object.isFrozen(out), true);
  assert.equal("hooded" in out, false, "hooded exists only on gear");
});

test("a complete definition keeps every optional field and does not share references with its input", () => {
  const input = item({
    description: "Cura.\nSabe a hortelã.", stack: true, kind: "item", image: "potion.svg", usable: true, consume: 1, cooldownMs: 1000, useTimeMs: 3000,
    durability: { degradePerUse: 5, decayMinutes: 60, removeWhenBroken: true }, keepOnDeath: true, rarity: "rare", actions: [{ id: "drink", label: "Beber" }],
  });
  const out = validate(input);
  assert.equal(out.description, "Cura.\nSabe a hortelã.");
  assert.deepEqual(out.durability, { degradePerUse: 5, decayMinutes: 60, removeWhenBroken: true });
  assert.deepEqual(out.actions, [{ id: "drink", label: "Beber" }]);
  assert.equal(out.keepOnDeath, true);
  assert.notEqual(out.actions, input.actions);
  assert.equal(Object.isFrozen(out.actions[0]), true);
  input.actions[0].label = "changed";
  assert.equal(out.actions[0].label, "Beber");
});

test("name: pattern ^[a-z][a-z0-9_]{0,47}$ is required", () => {
  for (const name of ["Potion", "1potion", "_potion", "po-tion", "po tion", "", "a".repeat(49), 5, null, undefined, "poção"]) reject({ ...item(), name }, "ITEM_NAME_INVALID", "name");
  assert.equal(validate(item({ name: "a" })).name, "a");
  assert.equal(validate(item({ name: "a" + "b0_".repeat(15) + "c" })).name.length, 47);
  assert.equal(validate(item({ name: "a".repeat(48) })).name.length, 48);
});

test("label: 1 to 48 characters, no blank, no control characters", () => {
  for (const label of ["", "   ", "x".repeat(49), 5, undefined, "a\nb", "a‮b", "a\u0000b"]) reject(item({ label }), "ITEM_LABEL_INVALID", "label");
  assert.equal(validate(item({ label: "x" })).label, "x");
  assert.equal(validate(item({ label: "ç".repeat(48) })).label.length, 48);
});

test("description: at most 400 characters, text only", () => {
  assert.equal(validate(item({ description: "d".repeat(400) })).description.length, 400);
  for (const description of ["d".repeat(401), 5, null, "a\u0000b", "a‮b"]) reject(item({ description }), "ITEM_DESCRIPTION_INVALID", "description");
});

test("weight: integer grams 0..1 000 000, required", () => {
  assert.equal(validate(item({ weight: 0 })).weight, 0);
  assert.equal(validate(item({ weight: MAX_WEIGHT })).weight, 1000000);
  for (const weight of [1000001, -1, 1.5, "300", NaN, Infinity, null, undefined]) reject(item({ weight }), "ITEM_WEIGHT_INVALID", "weight");
  const missing = item(); delete missing.weight;
  reject(missing, "ITEM_WEIGHT_INVALID", "weight");
});

test("stack: boolean, default true", () => {
  assert.equal(validate(item({ stack: false })).stack, false);
  assert.equal(validate(item()).stack, true);
  for (const stack of ["yes", 1, null]) reject(item({ stack }), "ITEM_STACK_INVALID", "stack");
});

test("kind: the six kinds, default item; currency only for galleon", () => {
  assert.equal(validate(item()).kind, "item");
  assert.equal(validate(item({ kind: "tool", native: { itemId: "CaptureDevice" } })).kind, "tool");
  assert.equal(validate(item({ kind: "mount", native: { itemId: "BroomHouse" } })).kind, "mount");
  assert.equal(validate(item({ kind: "container", container: { slots: 1, maxWeight: 1 } })).kind, "container");
  assert.equal(validate(gear()).kind, "gear");
  for (const kind of ["weapon", "Item", "", null, 1]) reject(item({ kind }), "ITEM_KIND_INVALID", "kind");
});

test("currency is reserved for galleon", () => {
  assert.equal(validate({ name: "galleon", label: "Galeão", weight: 0, kind: "currency" }).kind, "currency");
  reject({ name: "ruby", label: "Rubi", weight: 0, kind: "currency" }, "ITEM_KIND_INVALID", "kind");
});

test("image: ^[a-z0-9_-]{1,64}\\.(webp|png|svg)$, default <name>.webp, SVG allowed (ruling 7)", () => {
  assert.equal(validate(item({ name: "scarf" })).image, "scarf.webp");
  for (const image of ["scarf.svg", "scarf.png", "scarf.webp", "a-b_c9.svg"]) assert.equal(validate(item({ name: "scarf", image })).image, image);
  assert.equal(validate(item({ image: "a".repeat(64) + ".png" })).image.length, 68, "the 1..64 limit is on the stem");
  for (const image of ["scarf.gif", "Scarf.png", "scarf.PNG", "scarf", ".png", "a/b.png", "..\\a.png", "a b.png", "scarf.png.exe", "a".repeat(65) + ".png", "", null, 5, "scarf.svgz"]) {
    reject(item({ image }), "ITEM_IMAGE_INVALID", "image");
  }
});

test("usable, keepOnDeath: booleans", () => {
  assert.equal(validate(item({ usable: true })).usable, true);
  assert.equal(validate(item({ keepOnDeath: true })).keepOnDeath, true);
  for (const value of ["true", 1, null]) {
    reject(item({ usable: value }), "ITEM_USABLE_INVALID", "usable");
    reject(item({ keepOnDeath: value }), "ITEM_KEEP_ON_DEATH_INVALID", "keepOnDeath");
  }
});

test("consume: integer 0..stack (0..999 999 999 stackable, 0..1 otherwise)", () => {
  assert.equal(validate(item({ consume: 0 })).consume, 0);
  assert.equal(validate(item({ consume: MAX_STACK_COUNT })).consume, 999999999);
  reject(item({ consume: 1000000000 }), "ITEM_CONSUME_INVALID", "consume");
  assert.equal(validate(item({ stack: false, consume: 1 })).consume, 1);
  reject(item({ stack: false, consume: 2 }), "ITEM_CONSUME_INVALID", "consume");
  assert.equal(validate(gear({ consume: 1 })).consume, 1);
  reject(gear({ consume: 2 }), "ITEM_CONSUME_INVALID", "consume");
  for (const consume of [-1, 1.5, "1", NaN, null]) reject(item({ consume }), "ITEM_CONSUME_INVALID", "consume");
});

test("cooldownMs 0..3 600 000 and useTimeMs 0..30 000: integers", () => {
  assert.equal(validate(item({ cooldownMs: 0, useTimeMs: 0 })).cooldownMs, 0);
  assert.equal(validate(item({ cooldownMs: 3600000, useTimeMs: 30000 })).useTimeMs, 30000);
  for (const value of [3600001, -1, 1.5, "5", null]) reject(item({ cooldownMs: value }), "ITEM_COOLDOWN_INVALID", "cooldownMs");
  for (const value of [30001, -1, 1.5, "5", null]) reject(item({ useTimeMs: value }), "ITEM_USE_TIME_INVALID", "useTimeMs");
});

test("durability: degradePerUse 1..100, decayMinutes 1..525 600, removeWhenBroken boolean, nothing else", () => {
  assert.deepEqual(validate(item({ durability: { degradePerUse: 1, decayMinutes: 1 } })).durability, { degradePerUse: 1, decayMinutes: 1 });
  assert.deepEqual(validate(item({ durability: { degradePerUse: 100, decayMinutes: 525600, removeWhenBroken: false } })).durability, { degradePerUse: 100, decayMinutes: 525600, removeWhenBroken: false });
  for (const value of [0, 101, 1.5, "1", null]) reject(item({ durability: { degradePerUse: value } }), "ITEM_DURABILITY_INVALID", "durability.degradePerUse");
  for (const value of [0, 525601, 1.5, "1", null]) reject(item({ durability: { decayMinutes: value } }), "ITEM_DURABILITY_INVALID", "durability.decayMinutes");
  reject(item({ durability: { removeWhenBroken: "yes" } }), "ITEM_DURABILITY_INVALID", "durability.removeWhenBroken");
  reject(item({ durability: { wear: 1 } }), "ITEM_UNKNOWN_KEY", "wear");
  for (const durability of [null, 5, [], "x"]) reject(item({ durability }), "ITEM_DURABILITY_INVALID", "durability");
});

test("rarity: common, uncommon, rare or legendary", () => {
  for (const rarity of ["common", "uncommon", "rare", "legendary"]) assert.equal(validate(item({ rarity })).rarity, rarity);
  for (const rarity of ["epic", "Rare", "", null, 1]) reject(item({ rarity }), "ITEM_RARITY_INVALID", "rarity");
});

test("actions: up to 8 unique { id, label } entries", () => {
  assert.deepEqual(validate(item({ actions: [] })).actions, []);
  assert.equal(validate(item({ actions: Array.from({ length: 8 }, (_, i) => ({ id: `act${i}`, label: "x" })) })).actions.length, 8);
  reject(item({ actions: Array.from({ length: 9 }, (_, i) => ({ id: `act${i}`, label: "x" })) }), "ITEM_ACTIONS_INVALID", "actions");
  reject(item({ actions: "drink" }), "ITEM_ACTIONS_INVALID", "actions");
  reject(item({ actions: [null] }), "ITEM_ACTIONS_INVALID", "actions");
  reject(item({ actions: [{ id: "Drink", label: "x" }] }), "ITEM_ACTIONS_INVALID", "actions.id");
  reject(item({ actions: [{ id: "a", label: "x" }, { id: "a", label: "y" }] }), "ITEM_ACTIONS_INVALID", "actions.id");
  reject(item({ actions: [{ id: "a", label: "" }] }), "ITEM_ACTIONS_INVALID", "actions.label");
  reject(item({ actions: [{ id: "a", label: "x", icon: "i" }] }), "ITEM_UNKNOWN_KEY", "icon");
});

test("unknown keys are rejected at every level and name the key", () => {
  reject({ ...item(), colour: "red" }, "ITEM_UNKNOWN_KEY", "colour");
  reject({ ...item(), unique: true }, "ITEM_UNKNOWN_KEY", "unique");
  reject(gear({ native: { itemId: "Back_017_Legendary", slot: "Back", extra: 1 } }), "ITEM_NATIVE_INVALID");
  reject(item({ kind: "container", container: { slots: 1, maxWeight: 1, nest: true } }), "ITEM_UNKNOWN_KEY", "nest");
  const odd = reject({ ...item(), ["bad key!"]: 1 }, "ITEM_UNKNOWN_KEY", "?");
  assert.ok(!odd.message.includes("bad key"), "an odd key is never echoed");
});

test("a non-object, an array and an own __proto__ key are rejected", () => {
  for (const value of [null, undefined, 5, "x", [], () => {}]) expectReject(() => validate(value), "ITEM_NOT_OBJECT");
  reject(JSON.parse('{"name":"potion","label":"P","weight":1,"__proto__":{"stack":false}}'), "ITEM_UNKNOWN_KEY");
  assert.equal(validate(Object.assign(Object.create(null), item())).name, "potion");
  expectReject(() => validate(Object.create({ name: "potion" })), "ITEM_NOT_OBJECT");
});

test("errors carry the code, the field and the item name but never a value", () => {
  const error = reject(item({ weight: 123456789, label: "secret-label" }), "ITEM_WEIGHT_INVALID", "weight");
  assert.equal(error.item, "potion");
  assert.equal(error.name, "ItemDefinitionError");
  assert.ok(!error.message.includes("123456789"));
  assert.equal(error.message, "ITEM_WEIGHT_INVALID: weight (potion)");
});

// ---- native-backed kinds ------------------------------------------------------------------------------------------------------------------

test("gear, tool and mount require native; every other kind rejects it", () => {
  for (const [kind, id] of [["gear", "Back_017_Legendary"], ["tool", "CaptureDevice"], ["mount", "BroomHouse"]]) {
    const base = { name: "thing", label: "Coisa", weight: 1, kind };
    reject(base, "ITEM_NATIVE_INVALID", "native");
    assert.equal(validate({ ...base, native: kind === "gear" ? { itemId: id, slot: "Back" } : { itemId: id } }).native.itemId, id);
  }
  reject(item({ native: { itemId: "Moonstone" } }), "ITEM_NATIVE_INVALID", "native");
  reject(item({ kind: "currency", name: "galleon", native: { itemId: "Moonstone" } }), "ITEM_NATIVE_INVALID", "native");
});

test("native.itemId is checked with InventoryCatalog.get and its kind", () => {
  reject(gear({ native: { itemId: "Back_999_Nope", slot: "Back" } }), "ITEM_NATIVE_UNKNOWN", "native.itemId");
  reject(gear({ native: { itemId: "Moonstone", slot: "Back" } }), "ITEM_NATIVE_KIND_MISMATCH", "native.itemId"); // an item, not gear
  reject(gear({ native: { itemId: "CaptureDevice", slot: "Back" } }), "ITEM_NATIVE_KIND_MISMATCH", "native.itemId"); // a tool, not gear
  reject(item({ kind: "tool", native: { itemId: "BroomHouse" } }), "ITEM_NATIVE_KIND_MISMATCH", "native.itemId");
  reject(item({ kind: "mount", native: { itemId: "CaptureDevice" } }), "ITEM_NATIVE_KIND_MISMATCH", "native.itemId");
  for (const itemId of ["", 5, null, undefined, "a".repeat(129), "a\nb"]) reject(gear({ native: { itemId, slot: "Back" } }), "ITEM_NATIVE_INVALID", "native.itemId");
  for (const native of [null, "Back_017_Legendary", [], 5]) reject(gear({ native }), "ITEM_NATIVE_INVALID", "native");
});

test("SEC-03: gear takes optional per-definition stat bounds (maxStats, maxStatStep); invalid ones and any on tool or mount are rejected", () => {
  const bounded = validate(gear({ native: { itemId: "Back_017_Legendary", slot: "Back", maxStats: { offense: 500, upgrades: 5 }, maxStatStep: 20 } }));
  assert.deepEqual(bounded.native, { itemId: "Back_017_Legendary", slot: "Back", maxStats: { offense: 500, upgrades: 5 }, maxStatStep: 20 });
  assert.equal(Object.isFrozen(bounded.native.maxStats), true);
  assert.deepEqual(validate(gear()).native, { itemId: "Back_017_Legendary", slot: "Back" }, "a definition without bounds is unchanged");
  const withNative = extra => gear({ native: { itemId: "Back_017_Legendary", slot: "Back", ...extra } });
  for (const maxStats of [null, [], 5, "x", { level: 0 }, { level: -1 }, { level: 1.5 }, { level: "9" }, { offense: 1000001 }, { upgrades: null }]) {
    assert.equal(rejection(() => validate(withNative({ maxStats })))?.code, "ITEM_NATIVE_INVALID", JSON.stringify(maxStats));
  }
  reject(withNative({ maxStats: { luck: 5 } }), "ITEM_NATIVE_INVALID", "luck");
  for (const maxStatStep of [0, -1, 1.5, "5", null, 1000001]) reject(withNative({ maxStatStep }), "ITEM_NATIVE_INVALID", "native.maxStatStep");
  reject(item({ kind: "tool", native: { itemId: "CaptureDevice", maxStats: { level: 5 } } }), "ITEM_NATIVE_INVALID");
  reject(item({ kind: "mount", native: { itemId: "BroomHouse", maxStatStep: 5 } }), "ITEM_NATIVE_INVALID");
  assert.equal(Object.isFrozen(GEAR_STAT_LIMITS), true);
});

test("tool and mount take { itemId } only: a slot is gear-only", () => {
  reject(item({ kind: "tool", native: { itemId: "CaptureDevice", slot: "Hand" } }), "ITEM_NATIVE_INVALID");
  reject(item({ kind: "mount", native: { itemId: "BroomHouse", slot: "Back" } }), "ITEM_NATIVE_INVALID");
});

test("a missing, broken or throwing catalog fails closed instead of accepting the definition", () => {
  for (const bad of [undefined, null, {}, { get: 5 }, { get() { throw new Error("secret detail"); } }]) {
    const error = expectReject(() => validate(gear(), { catalog: bad }), "CATALOG_UNAVAILABLE");
    assert.ok(!error.message.includes("secret"));
  }
  assert.equal(validate(item(), { catalog: undefined }).name, "potion", "a plain item never needs the catalog");
});

test("only the six spike gear slots exist (ruling 4.13-1)", () => {
  assert.deepEqual([...GEAR_SLOTS], ["Back", "Face", "Hand", "Head", "Neck", "Outfit"]);
  assert.equal(Object.isFrozen(GEAR_SLOTS), true);
  for (const slot of GEAR_SLOTS) assert.equal(validate(gear({ native: { itemId: "Back_017_Legendary", slot } })).native.slot, slot);
  for (const slot of ["Extra1", "Extra 2", "back", "BACK", "Back ", "", null, undefined, 3, ["Back"], "Hands", "Feet"]) {
    reject(gear({ native: { itemId: "Back_017_Legendary", slot } }), "ITEM_SLOT_INVALID", "native.slot");
  }
});

test("a gear definition without a slot is rejected naming the slot field", () => {
  reject(gear({ native: { itemId: "Back_017_Legendary" } }), "ITEM_SLOT_INVALID", "native.slot");
});

test("the hooded flag: gear only, boolean, default false (ruling 4.13-3)", () => {
  assert.equal(validate(gear({ hooded: true })).hooded, true);
  assert.equal(validate(gear({ hooded: false })).hooded, false);
  assert.equal(validate(gear()).hooded, false);
  reject(gear({ hooded: "yes" }), "ITEM_HOODED_INVALID", "hooded");
  reject(gear({ hooded: 1 }), "ITEM_HOODED_INVALID", "hooded");
  reject(item({ kind: "tool", native: { itemId: "CaptureDevice" }, hooded: true }), "ITEM_HOODED_INVALID", "hooded");
  reject(item({ hooded: false }), "ITEM_HOODED_INVALID", "hooded");
  reject(item({ kind: "mount", native: { itemId: "BroomHouse" }, hooded: true }), "ITEM_HOODED_INVALID", "hooded");
});

test("gear is never stackable (ruling 4.13-2)", () => {
  assert.equal(validate(gear()).stack, false);
  assert.equal(validate(gear({ stack: false })).stack, false);
  reject(gear({ stack: true }), "ITEM_STACK_INVALID", "stack");
  reject(gear({ stack: "no" }), "ITEM_STACK_INVALID", "stack");
});

// ---- containers ---------------------------------------------------------------------------------------------------------------------------

test("container: required for the container kind, { slots 1..100, maxWeight, allow?, deny? }", () => {
  const base = { name: "backpack", label: "Mochila", weight: 1200, kind: "container" };
  reject(base, "ITEM_CONTAINER_INVALID", "container");
  assert.deepEqual(validate({ ...base, container: { slots: 20, maxWeight: 15000 } }).container, { slots: 20, maxWeight: 15000 });
  assert.equal(validate({ ...base, container: { slots: 1, maxWeight: 1 } }).container.slots, 1);
  assert.equal(validate({ ...base, container: { slots: 100, maxWeight: 2147483647 } }).container.maxWeight, 2147483647);
  assert.deepEqual(validate({ ...base, container: { slots: 5, maxWeight: 10, allow: ["potion"], deny: ["letter"] } }).container, { slots: 5, maxWeight: 10, allow: ["potion"], deny: ["letter"] });
  for (const slots of [0, 101, 1.5, "5", undefined]) reject({ ...base, container: { slots, maxWeight: 10 } }, "ITEM_CONTAINER_INVALID", "container.slots");
  for (const maxWeight of [0, -1, 2147483648, 1.5, "5", undefined]) reject({ ...base, container: { slots: 5, maxWeight } }, "ITEM_CONTAINER_INVALID", "container.maxWeight");
  for (const key of ["allow", "deny"]) {
    for (const list of ["potion", [5], ["Potion"], [null], Array.from({ length: 101 }, () => "potion")]) reject({ ...base, container: { slots: 5, maxWeight: 10, [key]: list } }, "ITEM_CONTAINER_INVALID", `container.${key}`);
  }
  for (const container of [null, 5, [], "x"]) reject({ ...base, container }, "ITEM_CONTAINER_INVALID", "container");
  reject(item({ container: { slots: 1, maxWeight: 1 } }), "ITEM_CONTAINER_INVALID", "container"); // not a container kind
});

// ---- lists --------------------------------------------------------------------------------------------------------------------------------

test("validateItems: a frozen list, unique names, and the position of the bad entry", () => {
  const list = validateItems([item({ name: "a" }), item({ name: "b" })], { catalog });
  assert.equal(Object.isFrozen(list), true);
  assert.deepEqual(list.map(entry => entry.name), ["a", "b"]);
  const dup = expectReject(() => validateItems([item({ name: "a" }), item({ name: "b" }), item({ name: "a" })], { catalog }), "ITEM_NAME_DUPLICATE", "name");
  assert.equal(dup.index, 2);
  const bad = expectReject(() => validateItems([item({ name: "a" }), item({ name: "b", weight: -1 })], { catalog }), "ITEM_WEIGHT_INVALID", "weight");
  assert.equal(bad.index, 1);
  assert.equal(bad.item, "b");
  for (const value of [null, {}, "x", undefined]) expectReject(() => validateItems(value, { catalog }), "ITEMS_INVALID");
});

// ---- native map ---------------------------------------------------------------------------------------------------------------------------

const known = new Set(["moonstone_item", "potion"]);
const mapOf = (list) => validateNativeMap(list, { catalog, hasItem: name => known.has(name) });

test("native map: valid entries are frozen, ratio defaults to 1, an empty map is valid", () => {
  const out = mapOf([{ nativeId: "Moonstone", item: "moonstone_item", maxPerSession: 3 }, { nativeId: "LeapingToadstool_Byproduct", item: "potion", ratio: 1, maxPerSession: 4 }]);
  assert.deepEqual(out, [{ nativeId: "Moonstone", item: "moonstone_item", ratio: 1, maxPerDelta: 1, maxPerSession: 3 }, { nativeId: "LeapingToadstool_Byproduct", item: "potion", ratio: 1, maxPerDelta: 1, maxPerSession: 4 }]);
  assert.equal(Object.isFrozen(out), true);
  assert.equal(Object.isFrozen(out[0]), true);
  assert.deepEqual([...mapOf([])], []);
});

test("native map allowlist: a nativeId InventoryCatalog.has rejects, or an item that is not defined, is rejected", () => {
  expectReject(() => mapOf([{ nativeId: "Nope_001", item: "potion" }]), "NATIVE_MAP_NATIVE_ID_UNKNOWN", "nativeId");
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "undefined_item" }]), "NATIVE_MAP_ITEM_UNKNOWN", "item");
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "Potion" }]), "NATIVE_MAP_ITEM_UNKNOWN", "item");
  for (const nativeId of ["", 5, undefined, null, "a".repeat(129)]) expectReject(() => mapOf([{ nativeId, item: "potion" }]), "NATIVE_MAP_NATIVE_ID_INVALID", "nativeId");
  for (const item of [undefined, 5, null, ["potion"]]) expectReject(() => mapOf([{ nativeId: "Moonstone", item }]), "NATIVE_MAP_ITEM_UNKNOWN", "item");
});

test("native map: ratio is the literal 1, unknown keys, duplicates (case-insensitive) and bad shapes are rejected", () => {
  for (const ratio of [2, 0, "1", 1.5, null, true]) expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", ratio, maxPerSession: 5 }]), "NATIVE_MAP_RATIO_INVALID", "ratio");
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerSession: 5, extra: 1 }]), "NATIVE_MAP_UNKNOWN_KEY", "extra");
  const dup = expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerSession: 5 }, { nativeId: "moonstone", item: "potion", maxPerSession: 5 }]), "NATIVE_MAP_DUPLICATE", "nativeId");
  assert.equal(dup.index, 1);
  for (const value of [null, {}, "x", undefined]) expectReject(() => mapOf(value), "NATIVE_MAP_INVALID");
  expectReject(() => mapOf([null]), "NATIVE_MAP_INVALID", "entry");
  expectReject(() => mapOf(["Moonstone"]), "NATIVE_MAP_INVALID", "entry");
});

test("native map (SEC-02/SEC-16): maxPerDelta defaults to 1, maxPerSession is mandatory, both are bounded whole numbers and the entry stays frozen", () => {
  const out = mapOf([{ nativeId: "Moonstone", item: "potion", maxPerDelta: 5, maxPerSession: 20 }, { nativeId: "LeapingToadstool_Byproduct", item: "potion", maxPerSession: 1 }]);
  assert.deepEqual(out, [{ nativeId: "Moonstone", item: "potion", ratio: 1, maxPerDelta: 5, maxPerSession: 20 }, { nativeId: "LeapingToadstool_Byproduct", item: "potion", ratio: 1, maxPerDelta: 1, maxPerSession: 1 }]);
  assert.equal(Object.isFrozen(out[0]), true);
  assert.equal(Object.hasOwn(out[1], "maxPerSession"), true);
  assert.equal(mapOf([{ nativeId: "Moonstone", item: "potion", maxPerDelta: 999999999, maxPerSession: 999999999 }])[0].maxPerDelta, 999999999);
  for (const maxPerDelta of [0, -1, 1.5, "2", null, true, 1000000000, Infinity, NaN]) expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerDelta, maxPerSession: 5 }]), "NATIVE_MAP_MAX_PER_DELTA_INVALID", "maxPerDelta");
  for (const maxPerSession of [0, -1, 1.5, "2", null, true, 1000000000]) expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerSession }]), "NATIVE_MAP_MAX_PER_SESSION_INVALID", "maxPerSession");
  // SEC-16: a missing quota (or an explicit undefined) is invalid, with no default, and the error names the field.
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion" }]), "NATIVE_MAP_MAX_PER_SESSION_INVALID", "maxPerSession");
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerDelta: 3 }]), "NATIVE_MAP_MAX_PER_SESSION_INVALID", "maxPerSession");
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerSession: undefined }]), "NATIVE_MAP_MAX_PER_SESSION_INVALID", "maxPerSession");
  // A quota below one full delta could never adopt anything.
  expectReject(() => mapOf([{ nativeId: "Moonstone", item: "potion", maxPerDelta: 5, maxPerSession: 4 }]), "NATIVE_MAP_MAX_PER_SESSION_INVALID", "maxPerSession");
});

test("native map: a missing hasItem is a programming error, a missing or broken catalog fails closed", () => {
  assert.throws(() => validateNativeMap([], { catalog }), TypeError);
  expectReject(() => validateNativeMap([{ nativeId: "Moonstone", item: "potion" }], { catalog: undefined, hasItem: () => true }), "CATALOG_UNAVAILABLE");
  expectReject(() => validateNativeMap([{ nativeId: "Moonstone", item: "potion" }], { catalog: { has() { throw new Error("x"); } }, hasItem: () => true }), "CATALOG_UNAVAILABLE");
});

// ---- stashes ------------------------------------------------------------------------------------------------------------------------------

const stash = (extra = {}) => ({ id: "gryffindor_chest", label: "Baú", slots: 30, maxWeight: 50000, personal: false, ...extra });
const rejectStash = (def, code, field) => expectReject(() => validateStashDefinition(def), code, field);

test("stash: minimal and complete definitions are accepted, frozen and normalized", () => {
  const minimal = validateStashDefinition(stash());
  assert.deepEqual(minimal, { id: "gryffindor_chest", label: "Baú", slots: 30, maxWeight: 50000, personal: false });
  assert.equal(Object.isFrozen(minimal), true);
  const full = validateStashDefinition(stash({
    personal: true, coords: { x: 1.5, y: -2, z: 3, areaId: "Overland", virtualWorld: 0 }, radius: 300, roles: ["prefect"], houses: ["Slytherin", "Ravenclaw"],
  }));
  assert.deepEqual(full.coords, { x: 1.5, y: -2, z: 3, areaId: "Overland", virtualWorld: 0 });
  assert.equal(full.radius, 300);
  assert.deepEqual(full.houses, ["Slytherin", "Ravenclaw"]);
  assert.equal(Object.isFrozen(full.houses), true);
});

test("stash houses are validated (ruling 6): House values only, exact spelling, as a non-empty array", () => {
  assert.deepEqual(validateStashDefinition(stash({ houses: ["Slytherin"] })).houses, ["Slytherin"]);
  for (const house of HOUSES) assert.deepEqual(validateStashDefinition(stash({ houses: [house] })).houses, [house]);
  rejectStash(stash({ houses: ["Durmstrang"] }), "STASH_HOUSES_INVALID", "houses");
  rejectStash(stash({ houses: "Slytherin" }), "STASH_HOUSES_INVALID", "houses");
  for (const houses of [["slytherin"], [" Slytherin"], [5], [null], [["Slytherin"]], [], null, {}, 5, ["Slytherin", 3], Array.from({ length: 6 }, () => "Slytherin")]) {
    rejectStash(stash({ houses }), "STASH_HOUSES_INVALID", "houses");
  }
});

test("stash: id slug, label, slots 1..100, maxWeight, personal boolean", () => {
  for (const id of ["Chest", "-a", "a b", "", "a".repeat(49), 5, null, "a/b", "a:b"]) rejectStash(stash({ id }), "STASH_ID_INVALID", "id");
  assert.equal(validateStashDefinition(stash({ id: "9-chest_a" })).id, "9-chest_a");
  for (const label of ["", "  ", "x".repeat(49), 5, "a\nb"]) rejectStash(stash({ label }), "STASH_LABEL_INVALID", "label");
  assert.equal(validateStashDefinition(stash({ slots: 1 })).slots, 1);
  assert.equal(validateStashDefinition(stash({ slots: 100 })).slots, 100);
  for (const slots of [0, 101, 1.5, "30", undefined]) rejectStash(stash({ slots }), "STASH_SLOTS_INVALID", "slots");
  assert.equal(validateStashDefinition(stash({ maxWeight: 1 })).maxWeight, 1);
  assert.equal(validateStashDefinition(stash({ maxWeight: 2147483647 })).maxWeight, 2147483647);
  for (const maxWeight of [0, -5, 2147483648, 1.5, "5", undefined]) rejectStash(stash({ maxWeight }), "STASH_MAX_WEIGHT_INVALID", "maxWeight");
  for (const personal of ["true", 1, null, undefined]) rejectStash(stash({ personal }), "STASH_PERSONAL_INVALID", "personal");
});

test("stash coords and radius: bounded, radius defaults to 200 with coords and needs coords", () => {
  const coords = { x: 0, y: 0, z: 0, areaId: "Overland" };
  assert.equal(validateStashDefinition(stash({ coords })).radius, 200);
  assert.equal("radius" in validateStashDefinition(stash()), false);
  assert.equal(validateStashDefinition(stash({ coords, radius: 1 })).radius, 1);
  assert.equal(validateStashDefinition(stash({ coords, radius: 5000 })).radius, 5000);
  for (const radius of [0, 5001, 1.5, "200", null]) rejectStash(stash({ coords, radius }), "STASH_RADIUS_INVALID", "radius");
  rejectStash(stash({ radius: 200 }), "STASH_RADIUS_INVALID", "radius");
  for (const axis of ["x", "y", "z"]) for (const value of [NaN, Infinity, 1e7 + 1, "1", undefined]) rejectStash(stash({ coords: { ...coords, [axis]: value } }), "STASH_COORDS_INVALID", `coords.${axis}`);
  assert.equal(validateStashDefinition(stash({ coords: { ...coords, x: 1e7, y: -1e7 } })).coords.x, 1e7);
  for (const areaId of ["", 5, undefined, "a".repeat(129)]) rejectStash(stash({ coords: { ...coords, areaId } }), "STASH_COORDS_INVALID", "coords.areaId");
  for (const virtualWorld of [-1, 1.5, "0", null]) rejectStash(stash({ coords: { ...coords, virtualWorld } }), "STASH_COORDS_INVALID", "coords.virtualWorld");
  rejectStash(stash({ coords: { ...coords, w: 1 } }), "STASH_UNKNOWN_KEY", "w");
  for (const bad of [null, 5, [], "x"]) rejectStash(stash({ coords: bad }), "STASH_COORDS_INVALID", "coords");
});

test("stash roles: non-empty array of role slugs", () => {
  assert.deepEqual(validateStashDefinition(stash({ roles: ["prefect", "a-b_c"] })).roles, ["prefect", "a-b_c"]);
  for (const roles of ["prefect", [], [5], ["Prefect"], [""], ["x".repeat(33)], null, Array.from({ length: 33 }, () => "r")]) rejectStash(stash({ roles }), "STASH_ROLES_INVALID", "roles");
});

test("stash: unknown keys, non-objects and duplicate ids are rejected", () => {
  rejectStash(stash({ owner: "x" }), "STASH_UNKNOWN_KEY", "owner");
  for (const value of [null, undefined, 5, [], "x"]) expectReject(() => validateStashDefinition(value), "STASH_NOT_OBJECT");
  const list = validateStashes([stash({ id: "a" }), stash({ id: "b" })]);
  assert.equal(Object.isFrozen(list), true);
  assert.deepEqual([...validateStashes([])], []);
  const dup = expectReject(() => validateStashes([stash({ id: "a" }), stash({ id: "a" })]), "STASH_ID_DUPLICATE", "id");
  assert.equal(dup.index, 1);
  const bad = expectReject(() => validateStashes([stash({ id: "a" }), stash({ id: "b", houses: ["Durmstrang"] })]), "STASH_HOUSES_INVALID", "houses");
  assert.equal(bad.index, 1);
  expectReject(() => validateStashes({}), "STASHES_INVALID");
});

// ---- STORY-04.05: the stored native id is the catalog's canonical spelling ----

test("native.itemId is stored with the catalog's canonical casing, and left alone when the catalog does not answer one", () => {
  assert.equal(validate(gear({ native: { itemId: "back_017_legendary", slot: "Back" } })).native.itemId, "Back_017_Legendary");
  assert.equal(validate(item({ kind: "mount", native: { itemId: "BROOMHOUSE" } })).native.itemId, "BroomHouse");
  assert.equal(validate(item({ kind: "tool", native: { itemId: "capturedevice" } })).native.itemId, "CaptureDevice");
  const noCanonical = { get: () => ({ kind: "gear" }), has: () => true }; // the older fakes: no itemId in the answer
  assert.equal(validate(gear({ native: { itemId: "whatever_1", slot: "Back" } }), { catalog: noCanonical }).native.itemId, "whatever_1");
  const hostile = { get: () => ({ kind: "gear", itemId: "Another_Id" }), has: () => true }; // an answer that is not the same id: ignored
  assert.equal(validate(gear({ native: { itemId: "whatever_1", slot: "Back" } }), { catalog: hostile }).native.itemId, "whatever_1");
});

test("native map: nativeId is stored with the canonical casing; a catalog with only `has` keeps the written id", () => {
  assert.equal(mapOf([{ nativeId: "moonstone", item: "potion", maxPerSession: 5 }])[0].nativeId, "Moonstone");
  const onlyHas = { has: id => String(id).toLowerCase() === "moonstone" };
  assert.equal(validateNativeMap([{ nativeId: "moonstone", item: "potion", maxPerSession: 5 }], { catalog: onlyHas, hasItem: () => true })[0].nativeId, "moonstone");
});
