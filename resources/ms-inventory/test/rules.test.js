"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const rules = require("../server/rules");
const { validateItemDefinition, GEAR_SLOTS, MAX_STACK_COUNT } = require("../server/items");

const catalog = {
  get: id => ({ Neck_001: { kind: "gear" }, Head_075_Rare: { kind: "gear" } })[id] || null,
  has: () => true,
};
const def = raw => validateItemDefinition(raw, { catalog });
const potion = def({ name: "potion", label: "Poção", weight: 300 });
const letter = def({ name: "letter", label: "Carta", weight: 20, stack: false });
const scarf = def({ name: "scarf", label: "Cachecol", weight: 100, kind: "gear", native: { itemId: "Neck_001", slot: "Neck" } });
const backpack = def({ name: "backpack", label: "Mochila", weight: 1200, kind: "container", container: { slots: 20, maxWeight: 15000 } });
const bread = def({ name: "bread", label: "Pão", weight: 100, durability: { decayMinutes: 60 } });
const sword = def({ name: "sword", label: "Espada", weight: 1500, stack: false, durability: { degradePerUse: 25, removeWhenBroken: true } });

const invalid = (value, reason) => {
  const result = rules.validateMetadata(value);
  assert.equal(result.ok, false);
  assert.equal(result.code, "INVALID_INPUT");
  if (reason) assert.equal(result.reason, reason);
};
const textOfBytes = bytes => "x".repeat(bytes - '{"a":""}'.length);

test("metadata: undefined is empty, null / arrays / primitives are not metadata", () => {
  assert.deepEqual(rules.validateMetadata(undefined), { ok: true, metadata: {} });
  for (const value of [null, [], "x", 5, true, () => {}]) invalid(value, "METADATA_NOT_OBJECT");
});

test("metadata: 2048 bytes is accepted, 2049 is rejected (UTF-8 length)", () => {
  assert.equal(rules.validateMetadata({ a: textOfBytes(2048) }).ok, true);
  invalid({ a: textOfBytes(2049) }, "METADATA_TOO_LARGE");
  // "ã" is two bytes: the limit is bytes, not characters.
  assert.equal(rules.validateMetadata({ a: "ã".repeat(1020) }).ok, true);
  invalid({ a: "ã".repeat(1021) }, "METADATA_TOO_LARGE");
});

test("metadata: depth 4 is accepted, depth 5 is rejected (the object itself is level 1; arrays count)", () => {
  assert.equal(rules.validateMetadata({ a: { b: { c: { d: 1 } } } }).ok, true);
  invalid({ a: { b: { c: { d: { e: 1 } } } } }, "METADATA_TOO_DEEP");
  assert.equal(rules.validateMetadata({ a: [[[1]]] }).ok, true);
  invalid({ a: [[[[1]]]] }, "METADATA_TOO_DEEP");
  // The example of plan 3.4 (gear.stats.level) is within the bound.
  assert.equal(rules.validateMetadata({ gear: { stats: { level: 1 }, identified: true, hoodUp: false } }).ok, true);
});

test("metadata: keys are ^[A-Za-z0-9_]{1,32}$ at every level; __proto__ is never accepted", () => {
  invalid({ "bad-key": 1 }, "METADATA_KEY_INVALID");
  invalid({ a: { "bad key": 1 } }, "METADATA_KEY_INVALID");
  invalid({ "": 1 }, "METADATA_KEY_INVALID");
  invalid({ ["k".repeat(33)]: 1 }, "METADATA_KEY_INVALID");
  assert.equal(rules.validateMetadata({ ["k".repeat(32)]: 1, Aa_9: 2 }).ok, true);
  invalid(JSON.parse('{"__proto__": {"polluted": true}}'), "METADATA_KEY_INVALID");
  assert.equal({}.polluted, undefined);
});

test("metadata: values are finite JSON only", () => {
  for (const value of [NaN, Infinity, undefined, () => {}, Symbol("s"), 5n, new Date(), new Map(), new (class A {})()]) invalid({ a: value }, "METADATA_VALUE_INVALID");
  assert.equal(rules.validateMetadata({ a: 1.5, b: "s", c: true, d: null, e: [1, "x", { f: 2 }] }).ok, true);
});

test("metadata: reserved keys have fixed shapes", () => {
  const ok = value => assert.equal(rules.validateMetadata(value).ok, true, JSON.stringify(value));
  ok({ durability: 0 }); ok({ durability: 100 }); ok({ createdAt: 1 }); ok({ gear: {} }); ok({ label: "x".repeat(120) }); ok({ description: "linha 1\nlinha 2" });
  ok({ container: "c0f8a1d2-1111-4222-8333-444455556666" });
  invalid({ durability: -1 }, "METADATA_DURABILITY_INVALID");
  invalid({ durability: 101 }, "METADATA_DURABILITY_INVALID");
  invalid({ durability: 50.5 }, "METADATA_DURABILITY_INVALID");
  invalid({ durability: "50" }, "METADATA_DURABILITY_INVALID");
  invalid({ createdAt: 0 }, "METADATA_CREATED_AT_INVALID");
  invalid({ createdAt: 1.5 }, "METADATA_CREATED_AT_INVALID");
  invalid({ container: "c0f8" }, "METADATA_CONTAINER_INVALID");
  invalid({ gear: [] }, "METADATA_GEAR_INVALID");
  invalid({ gear: "x" }, "METADATA_GEAR_INVALID");
  invalid({ label: "x".repeat(121) }, "METADATA_LABEL_INVALID");
  invalid({ label: "" }, "METADATA_LABEL_INVALID");
  invalid({ label: "a\u0000b" }, "METADATA_LABEL_INVALID");
  invalid({ description: "x".repeat(401) }, "METADATA_DESCRIPTION_INVALID");
  invalid({ description: 5 }, "METADATA_DESCRIPTION_INVALID");
});

test("metadata: the result is an independent deep copy", () => {
  const input = { gear: { stats: { level: 1 } }, list: [1, { a: 2 }] };
  const { metadata } = rules.validateMetadata(input);
  assert.deepEqual(metadata, input);
  metadata.gear.stats.level = 9; metadata.list[1].a = 9;
  assert.equal(input.gear.stats.level, 1);
  assert.equal(input.list[1].a, 2);
});

test("metadata: absurdly wide input is refused early", () => {
  const wide = {};
  for (let i = 0; i < 5000; i += 1) wide[`k${i}`] = 1;
  invalid(wide, "METADATA_TOO_LARGE");
});

test("metadataEqual: key order does not matter, array order and types do", () => {
  assert.equal(rules.metadataEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true);
  assert.equal(rules.metadataEqual({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(rules.metadataEqual({ a: [1, 2] }, { a: [2, 1] }), false);
  assert.equal(rules.metadataEqual({ a: 1 }, { a: "1" }), false);
  assert.equal(rules.metadataEqual({ a: null }, { a: {} }), false);
  assert.equal(rules.metadataEqual({}, {}), true);
});

test("metadataMatches: a filter is a subset, objects recursively", () => {
  const metadata = { a: 1, b: { c: 2, d: 3 }, list: [1, 2] };
  assert.equal(rules.metadataMatches(metadata, undefined), true);
  assert.equal(rules.metadataMatches(metadata, {}), true);
  assert.equal(rules.metadataMatches(metadata, { a: 1 }), true);
  assert.equal(rules.metadataMatches(metadata, { b: { c: 2 } }), true);
  assert.equal(rules.metadataMatches(metadata, { b: { c: 9 } }), false);
  assert.equal(rules.metadataMatches(metadata, { list: [1, 2] }), true);
  assert.equal(rules.metadataMatches(metadata, { list: [1] }), false);
  assert.equal(rules.metadataMatches(metadata, { missing: 1 }), false);
});

test("equipment: exactly the six keys of GEAR_SLOTS; any may be empty", () => {
  assert.deepEqual([...GEAR_SLOTS], ["Back", "Face", "Hand", "Head", "Neck", "Outfit"]);
  const empty = rules.validateEquipment({});
  assert.equal(empty.ok, true);
  assert.deepEqual(Object.keys(empty.equipment), [...GEAR_SLOTS]);
  assert.ok(Object.values(empty.equipment).every(slot => slot === null));
  assert.equal(rules.validateEquipment(undefined).ok, true);
  assert.equal(rules.validateEquipment(null).ok, true);
  const worn = rules.validateEquipment({ Neck: { name: "scarf", metadata: { identified: true } }, Outfit: null, Head: null });
  assert.equal(worn.ok, true);
  assert.deepEqual(worn.equipment.Neck, { name: "scarf", metadata: { identified: true } });
  assert.equal(worn.equipment.Outfit, null);
  assert.equal(worn.equipment.Head, null);
});

test("equipment: Extra1, 'Extra 1', 'head' and other keys are INVALID_INPUT", () => {
  for (const key of ["Extra1", "Extra 1", "Extra2", "head", "HEAD", "neck", "", "__proto__", "Legs"]) {
    const result = rules.validateEquipment(JSON.parse(`{${JSON.stringify(key)}: null}`));
    assert.equal(result.ok, false, key);
    assert.equal(result.code, "INVALID_INPUT");
    assert.equal(result.reason, "EQUIPMENT_SLOT_UNKNOWN");
  }
  for (const bad of [[], "x", 5]) assert.equal(rules.validateEquipment(bad).code, "INVALID_INPUT");
  assert.equal(rules.validateEquipment({ Neck: { name: "Bad Name", metadata: {} } }).code, "INVALID_INPUT");
  assert.equal(rules.validateEquipment({ Neck: { name: "scarf", count: 2 } }).code, "INVALID_INPUT");
  assert.equal(rules.validateEquipment({ Neck: { name: "scarf", metadata: { "bad-key": 1 } } }).code, "INVALID_INPUT");
  assert.equal(rules.isGearSlot("Neck"), true);
  assert.equal(rules.isGearSlot("neck"), false);
});

test("canEquip: only kind gear whose native.slot equals the slot", () => {
  assert.equal(rules.canEquip(scarf, "Neck"), true);
  assert.equal(rules.canEquip(scarf, "Head"), false);
  assert.equal(rules.canEquip(potion, "Neck"), false);
  assert.equal(rules.canEquip(backpack, "Back"), false);
  assert.equal(rules.canEquip(undefined, "Neck"), false);
  assert.equal(rules.canEquip(scarf, "Extra1"), false);
});

test("stacking: same name, stack true and deep-equal metadata only; gear, containers and orphans never", () => {
  const row = (name, metadata = {}) => ({ name, count: 1, metadata });
  assert.equal(rules.canStack(potion, row("potion", { a: 1, b: 2 }), potion, row("potion", { b: 2, a: 1 })), true);
  assert.equal(rules.canStack(potion, row("potion", { a: 1 }), potion, row("potion", { a: 2 })), false);
  assert.equal(rules.canStack(potion, row("potion"), potion, row("potion", { a: 1 })), false);
  assert.equal(rules.canStack(letter, row("letter"), letter, row("letter")), false, "stack false = one unit per slot");
  assert.equal(rules.canStack(scarf, row("scarf"), scarf, row("scarf")), false, "gear never stacks");
  assert.equal(rules.canStack(backpack, row("backpack"), backpack, row("backpack")), false, "containers never stack");
  assert.equal(rules.canStack(potion, row("potion"), undefined, row("potion")), false, "orphan");
  assert.equal(rules.canStack(potion, row("potion"), bread, row("bread")), false, "different names");
  assert.equal(rules.stackLimit(potion), MAX_STACK_COUNT);
  assert.equal(rules.stackLimit(letter), 1);
  assert.equal(rules.stackLimit(scarf), 1);
  assert.equal(rules.stackLimit(undefined), 1);
});

test("weight: grams times count; an orphan weighs 0", () => {
  assert.equal(rules.rowWeight(potion, 3), 900);
  assert.equal(rules.rowWeight(def({ name: "galleon", label: "Galeão", weight: 0, kind: "currency" }), MAX_STACK_COUNT), 0);
  assert.equal(rules.rowWeight(def({ name: "heavy", label: "Pesado", weight: 1000000 }), MAX_STACK_COUNT), 1000000 * MAX_STACK_COUNT);
  assert.ok(Number.isSafeInteger(1000000 * MAX_STACK_COUNT));
  assert.equal(rules.rowWeight(undefined, 50), 0);
});

test("placement: containers never go into containers; allow / deny lists veto", () => {
  assert.equal(rules.placementCode(backpack, { kind: "container" }), "CONTAINER_NESTING");
  assert.equal(rules.placementCode(backpack, { kind: "stash" }), null);
  assert.equal(rules.placementCode(backpack, { kind: "player" }), null);
  assert.equal(rules.placementCode(potion, { kind: "container", allow: ["bread"] }), "VETOED");
  assert.equal(rules.placementCode(potion, { kind: "container", allow: ["potion"] }), null);
  assert.equal(rules.placementCode(potion, { kind: "container", deny: ["potion"] }), "VETOED");
  assert.equal(rules.placementCode(potion, { kind: "container", deny: ["bread"] }), null);
});

test("count helpers", () => {
  for (const value of [1, 999999999]) assert.equal(rules.isValidCount(value), true);
  for (const value of [0, -1, 1.5, 1000000000, "1", NaN, null]) assert.equal(rules.isValidCount(value), false);
  assert.equal(rules.isValidItemName("potion"), true);
  assert.equal(rules.isValidItemName("Potion"), false);
});

test("durability: decay is computed lazily from createdAt and the injected clock, nothing is written", () => {
  const createdAt = 1_000_000;
  const metadata = { createdAt };
  const minute = 60000;
  assert.deepEqual(rules.durabilityState(bread, metadata, createdAt), { tracked: true, value: 100, broken: false, remove: false });
  assert.equal(rules.durabilityState(bread, metadata, createdAt + 30 * minute).value, 50);
  assert.equal(rules.durabilityState(bread, metadata, createdAt + 60 * minute - 1).value, 1, "0 only once the whole decay time has elapsed");
  const old = rules.durabilityState(bread, metadata, createdAt + 61 * minute);
  assert.deepEqual(old, { tracked: true, value: 0, broken: true, remove: false });
  assert.equal(rules.durabilityState(bread, metadata, createdAt + 10_000 * minute).value, 0);
  assert.deepEqual(metadata, { createdAt }, "reading did not write");
  assert.equal(rules.durabilityState(bread, metadata, createdAt - 5 * minute).value, 100, "a clock before createdAt does not heal or hurt");
});

test("durability: no createdAt means no decay; no durability config means not tracked", () => {
  assert.equal(rules.durabilityState(bread, {}, 9e15).value, 100);
  assert.deepEqual(rules.durabilityState(potion, {}, 1), { tracked: false, value: null, broken: false, remove: false });
  assert.equal(rules.durabilityState(undefined, { durability: 40 }, 1).value, 40, "a row that stores a durability is tracked even as an orphan");
  assert.throws(() => rules.durabilityState(bread, {}, NaN), TypeError);
  assert.throws(() => rules.durabilityState(bread, {}, "1"), TypeError);
});

test("durability: use wear lowers the stored value, decay is added on read without double counting", () => {
  let metadata = {};
  let state;
  for (const expected of [75, 50, 25, 0]) {
    ({ metadata, durability: state } = rules.wearMetadata(sword, metadata, 1));
    assert.equal(metadata.durability, expected);
    assert.equal(state.value, expected);
  }
  assert.deepEqual(state, { tracked: true, value: 0, broken: true, remove: true });
  assert.equal(rules.wearMetadata(sword, metadata, 1).metadata.durability, 0, "floor at 0");
  const decaying = def({ name: "milk", label: "Leite", weight: 10, stack: false, durability: { degradePerUse: 10, decayMinutes: 100 } });
  const worn = rules.wearMetadata(decaying, { createdAt: 1 }, 1 + 50 * 60000);
  assert.equal(worn.metadata.durability, 90);
  assert.equal(worn.durability.value, 40, "90 stored minus 50 decayed");
  const input = { durability: 60, other: { a: 1 } };
  const result = rules.wearMetadata(sword, input, 1);
  assert.deepEqual(input, { durability: 60, other: { a: 1 } }, "input untouched");
  assert.equal(result.metadata.durability, 35);
  assert.deepEqual(rules.wearMetadata(potion, { x: 1 }, 1).metadata, { x: 1 }, "no degradePerUse: unchanged");
});

test("newItemMetadata: validates and stamps createdAt for a decaying item only", () => {
  assert.deepEqual(rules.newItemMetadata(bread, undefined, 5000), { ok: true, metadata: { createdAt: 5000 } });
  assert.deepEqual(rules.newItemMetadata(bread, { createdAt: 42 }, 5000).metadata, { createdAt: 42 });
  assert.deepEqual(rules.newItemMetadata(potion, { a: 1 }, 5000).metadata, { a: 1 });
  assert.equal(rules.newItemMetadata(bread, { "bad-key": 1 }, 5000).code, "INVALID_INPUT");
  // The stamp counts toward the size bound.
  // `,"createdAt":5000` is 17 bytes: 2031 + 17 = 2048 fits, 2032 + 17 does not.
  assert.equal(rules.newItemMetadata(bread, { a: textOfBytes(2031) }, 5000).ok, true);
  assert.equal(rules.newItemMetadata(bread, { a: textOfBytes(2032) }, 5000).code, "INVALID_INPUT");
  assert.equal(rules.isDurabilityValue(0), true);
  assert.equal(rules.isDurabilityValue(101), false);
});
