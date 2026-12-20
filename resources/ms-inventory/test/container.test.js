"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createContainer, moveItem, ContainerError } = require("../server/container");
const { validateItemDefinition, GEAR_SLOTS, MAX_STACK_COUNT } = require("../server/items");

// ---- fixtures: real definitions through the real validator, a fake game catalog, an injected clock ----

const catalog = {
  get: id => ({
    Neck_001: { kind: "gear" }, Head_075_Rare: { kind: "gear" }, Back_017_Legendary: { kind: "gear" }, Outfit_001: { kind: "gear" },
    Face_001: { kind: "gear" }, Hand_001: { kind: "gear" },
  })[id] || null,
  has: () => true,
};
const gearDef = (name, slot, itemId) => ({ name, label: name, weight: 100, kind: "gear", native: { itemId, slot } });
const DEFINITIONS = new Map([
  { name: "galleon", label: "Galeão", weight: 0, kind: "currency" },
  { name: "potion", label: "Poção", weight: 300 },
  { name: "stone", label: "Pedra", weight: 5000 },
  { name: "letter", label: "Carta", weight: 20, stack: false },
  { name: "sword", label: "Espada", weight: 1500, stack: false, durability: { degradePerUse: 25, removeWhenBroken: true } },
  { name: "bread", label: "Pão", weight: 100, durability: { decayMinutes: 60 } },
  { name: "backpack", label: "Mochila", weight: 1200, kind: "container", container: { slots: 20, maxWeight: 15000 } },
  gearDef("scarf", "Neck", "Neck_001"), gearDef("scarf2", "Neck", "Neck_001"), gearDef("hat", "Head", "Head_075_Rare"),
  gearDef("cloak", "Back", "Back_017_Legendary"), gearDef("robe", "Outfit", "Outfit_001"),
  gearDef("mask", "Face", "Face_001"), gearDef("glove", "Hand", "Hand_001"),
].map(raw => { const definition = validateItemDefinition(raw, { catalog }); return [definition.name, definition]; }));

const clock = { at: 1_000_000, now() { return this.at; } };
const getDefinition = name => DEFINITIONS.get(name);

function player(options = {}) {
  return createContainer({ kind: "player", slots: 10, maxWeight: 1000, getDefinition, now: () => clock.now(), ...options });
}
function stash(options = {}) {
  return createContainer({ kind: "stash", slots: 10, maxWeight: 2500, getDefinition, now: () => clock.now(), ...options });
}
const ref = (container, slot) => ({ container, slot });
const row = (slot, name, count, metadata = {}) => ({ slot, name, count, metadata });
const unchanged = (containers, fn) => {
  const before = containers.map(container => container.snapshot());
  const result = fn();
  assert.equal(result.ok, false, "expected a refusal");
  assert.deepEqual(containers.map(container => container.snapshot()), before, "a refused operation must leave the container unchanged");
  return result;
};
const refused = (containers, code, fn) => { const result = unchanged(containers, fn); assert.equal(result.code, code, `${result.code}/${result.reason}`); return result; };

// ---- construction ----

test("createContainer copies the stored document and exposes copies only", () => {
  const stored = [row(3, "potion", 2, { a: { b: 1 } })];
  const container = player({ items: stored, equipment: { Neck: { name: "scarf", metadata: { x: 1 } } } });
  stored[0].metadata.a.b = 99; stored[0].count = 99;
  assert.equal(container.get(3).metadata.a.b, 1);
  assert.equal(container.get(3).count, 2);
  const copy = container.get(3);
  copy.count = 50; copy.metadata.a.b = 50;
  assert.equal(container.get(3).count, 2);
  assert.equal(container.get(3).metadata.a.b, 1);
  const items = container.items(); items.pop();
  assert.equal(container.usedSlots(), 1);
  const equipment = container.equipment(); equipment.Neck.metadata.x = 9; equipment.Head = { name: "hat", metadata: {} };
  assert.deepEqual(container.equipment().Neck, { name: "scarf", metadata: { x: 1 } });
  assert.equal(container.equipment().Head, null);
  assert.equal(Object.isFrozen(container), true);
});

test("createContainer snapshot is the stored document and round-trips", () => {
  const source = player({ items: [row(7, "potion", 4), row(2, "letter", 1, { text: "oi" })], equipment: { Head: { name: "hat", metadata: {} } } });
  const doc = source.snapshot();
  assert.deepEqual(doc.items.map(item => item.slot), [2, 7], "ascending by slot");
  assert.deepEqual(Object.keys(doc.equipment), [...GEAR_SLOTS], "all six keys, null when empty");
  assert.equal(doc.equipment.Neck, null);
  const again = player({ items: doc.items, equipment: doc.equipment });
  assert.deepEqual(again.snapshot(), doc);
  assert.equal(stash().snapshot().equipment, undefined, "only a player has equipment");
});

test("createContainer rejects malformed stored documents (fail closed)", () => {
  const bad = (options, reason) => {
    try { player(options); } catch (error) { assert.ok(error instanceof ContainerError); assert.equal(error.code, "CONTAINER_INVALID"); if (reason) assert.equal(error.reason, reason); return; }
    assert.fail("expected ContainerError");
  };
  bad({ items: [row(1, "potion", 1), row(1, "potion", 1)] }, "ITEM_SLOT_INVALID");
  bad({ items: [row(0, "potion", 1)] }, "ITEM_SLOT_INVALID");
  bad({ items: [row(11, "potion", 1)] }, "ITEM_SLOT_INVALID");
  bad({ items: [row(1, "potion", 0)] }, "ITEM_COUNT_INVALID");
  bad({ items: [row(1, "potion", 1000000000)] }, "ITEM_COUNT_INVALID");
  bad({ items: [row(1, "potion", 1.5)] }, "ITEM_COUNT_INVALID");
  bad({ items: [row(1, "Bad Name", 1)] }, "ITEM_NAME_INVALID");
  bad({ items: [{ slot: 1, name: "potion", count: 1, metadata: {}, extra: 1 }] }, "ITEM_INVALID");
  bad({ items: [row(1, "potion", 1, { "bad-key": 1 })] }, "METADATA_KEY_INVALID");
  bad({ items: "x" }, "ITEMS_INVALID");
  bad({ equipment: { "Extra 1": null } }, "EQUIPMENT_SLOT_UNKNOWN");
  bad({ equipment: { head: null } }, "EQUIPMENT_SLOT_UNKNOWN");
  bad({ slots: 0 }, "SLOTS_INVALID");
  bad({ slots: 1001 }, "SLOTS_INVALID");
  bad({ maxWeight: 0 }, "MAX_WEIGHT_INVALID");
  bad({ kind: "bank" }, "KIND_INVALID");
  bad({ allow: ["Bad Name"] }, "ALLOW_INVALID");
  assert.throws(() => stash({ equipment: {} }), error => error.reason === "EQUIPMENT_NOT_ALLOWED");
  assert.throws(() => createContainer({ kind: "player", slots: 5, maxWeight: 5, now: () => 1 }), TypeError);
  assert.throws(() => createContainer({ kind: "player", slots: 5, maxWeight: 5, getDefinition }), TypeError);
});

// ---- add / canCarry / remove ----

test("add: tops up an existing stack of equal metadata first, then the lowest free slot", () => {
  const c = player({ maxWeight: 100000, items: [row(2, "potion", 1), row(4, "potion", 1, { grade: 2 })] });
  const result = c.add("potion", 2);
  assert.equal(result.ok, true);
  assert.equal(c.get(2).count, 3, "same name and equal metadata ({} == {}) stacks");
  assert.equal(c.get(4).count, 1, "different metadata does not stack");
  const second = c.add("potion", 1, { grade: 2 });
  assert.equal(second.ok, true);
  assert.equal(c.get(4).count, 2);
  const third = c.add("potion", 1, { grade: 3 });
  assert.deepEqual(third.changed.map(entry => entry.slot), [1], "a new row takes the lowest free slot");
  assert.deepEqual(c.get(1), row(1, "potion", 1, { grade: 3 }));
  assert.equal(c.count("potion"), 6);
});

test("add: an item that does not stack takes one slot per unit; refused as a whole when they do not fit", () => {
  const c = player({ maxWeight: 100000, items: [row(1, "stone", 1), row(2, "stone", 1, { x: 1 })] });
  assert.equal(c.add("letter", 3).ok, true);
  assert.deepEqual(c.items().filter(item => item.name === "letter").map(item => [item.slot, item.count]), [[3, 1], [4, 1], [5, 1]]);
  refused([c], "NO_SPACE", () => c.add("letter", 6)); // only 5 free slots (6..10)
  assert.equal(c.add("letter", 5).ok, true);
  assert.equal(c.freeSlots(), 0);
  refused([c], "NO_SPACE", () => c.add("potion", 1));
});

test("add: a stack never passes 999 999 999 per slot and the rest goes to the next slot", () => {
  const c = stash({ maxWeight: 1000000000, items: [row(1, "galleon", 999999990)] });
  const result = c.add("galleon", 20);
  assert.equal(result.ok, true);
  assert.equal(c.get(1).count, MAX_STACK_COUNT);
  assert.equal(c.get(2).count, 11);
  assert.equal(c.count("galleon"), 1000000010);
  assert.equal(c.add("galleon", MAX_STACK_COUNT).ok, true);
  assert.deepEqual(c.items().map(item => item.count), [MAX_STACK_COUNT, MAX_STACK_COUNT, 11]);
});

test("add: the galleon weighs 0 g and never makes an inventory too heavy", () => {
  const c = player({ maxWeight: 1 });
  assert.equal(c.add("galleon", MAX_STACK_COUNT).ok, true);
  assert.equal(c.weight(), 0);
});

test("add: TOO_HEAVY and NO_SPACE leave the container unchanged", () => {
  const c = player({ items: [row(1, "potion", 3)] }); // 900 of 1000 g
  refused([c], "TOO_HEAVY", () => c.add("potion", 1));
  refused([c], "TOO_HEAVY", () => c.add("stone", 1));
  assert.equal(c.add("letter", 5).ok, true); // 20 g each
  assert.equal(c.weight(), 1000);
  assert.equal(c.add("galleon", 5).ok, true);
});

test("add: validation", () => {
  const c = player();
  refused([c], "UNKNOWN_ITEM", () => c.add("nope", 1));
  refused([c], "INVALID_INPUT", () => c.add("Bad Name", 1));
  for (const count of [0, -1, 1.5, 1000000000, "1", NaN, undefined]) refused([c], "INVALID_INPUT", () => c.add("potion", count));
  refused([c], "INVALID_INPUT", () => c.add("potion", 1, { "bad-key": 1 }));
  refused([c], "INVALID_INPUT", () => c.add("potion", 1, null));
  refused([c], "INVALID_INPUT", () => c.add("potion", 1, undefined, 0));
  refused([c], "INVALID_INPUT", () => c.add("potion", 1, undefined, 11));
  refused([c], "INVALID_INPUT", () => c.add("potion", 1, undefined, "Neck"));
});

test("add with a slot: the whole amount must fit that slot", () => {
  const c = player({ maxWeight: 100000, items: [row(5, "potion", 1), row(6, "letter", 1)] });
  assert.equal(c.add("potion", 2, undefined, 5).ok, true);
  assert.equal(c.get(5).count, 3);
  assert.equal(c.add("potion", 1, undefined, 8).ok, true);
  assert.equal(c.get(8).count, 1);
  refused([c], "NO_SPACE", () => c.add("potion", 1, undefined, 6));
  refused([c], "NO_SPACE", () => c.add("potion", 1, { other: 1 }, 5));
  refused([c], "NO_SPACE", () => c.add("letter", 2, undefined, 9)); // does not stack: one unit per slot
  assert.equal(c.add("letter", 1, undefined, 9).ok, true);
});

test("add: the clock stamps createdAt on a decaying item only, and the stamp keeps stacks apart", () => {
  const c = player();
  clock.at = 5_000_000;
  assert.equal(c.add("bread", 2).ok, true);
  assert.deepEqual(c.get(1).metadata, { createdAt: 5_000_000 });
  assert.equal(c.add("potion", 1).ok, true);
  assert.deepEqual(c.get(2).metadata, {});
  clock.at = 5_000_001;
  assert.equal(c.add("bread", 1).ok, true);
  assert.equal(c.get(3).count, 1, "different age = different metadata = own slot");
  assert.equal(c.add("bread", 1, { createdAt: 5_000_000 }).ok, true);
  assert.equal(c.get(1).count, 3, "same age stacks");
  clock.at = 1_000_000;
});

test("canCarry is a dry run with the refusal add would give", () => {
  const c = player({ items: [row(1, "potion", 3)] });
  const before = c.snapshot();
  assert.deepEqual(c.canCarry("galleon", 10), { ok: true });
  assert.equal(c.canCarry("potion", 1).code, "TOO_HEAVY");
  assert.equal(c.canCarry("nope", 1).code, "UNKNOWN_ITEM");
  assert.equal(c.canCarry("potion", 0).code, "INVALID_INPUT");
  assert.deepEqual(c.snapshot(), before);
});

test("remove: ascending by slot, by metadata or slot; INSUFFICIENT_COUNT changes nothing", () => {
  const c = player({ items: [row(1, "potion", 2), row(2, "potion", 3, { g: 1 }), row(3, "potion", 4, { g: 2 }), row(4, "letter", 1)] });
  assert.equal(c.count("potion"), 9);
  assert.equal(c.count("potion", { g: 1 }), 3);
  assert.equal(c.search("potion", { g: 2 }).length, 1);
  assert.equal(c.remove("potion", 3).ok, true);
  assert.deepEqual(c.items().map(item => [item.slot, item.count]), [[2, 2], [3, 4], [4, 1]], "slot 1 emptied first, then 1 from slot 2");
  assert.equal(c.remove("potion", 4, { metadata: { g: 2 } }).ok, true);
  assert.equal(c.get(3), null);
  refused([c], "INSUFFICIENT_COUNT", () => c.remove("potion", 3));
  refused([c], "INSUFFICIENT_COUNT", () => c.remove("potion", 2, { slot: 4 }));
  refused([c], "INSUFFICIENT_COUNT", () => c.remove("nope", 1));
  refused([c], "INVALID_INPUT", () => c.remove("potion", 0));
  refused([c], "INVALID_INPUT", () => c.remove("potion", 1, { slot: 99 }));
  refused([c], "INVALID_INPUT", () => c.remove("potion", 1, { metadata: { "bad-key": 1 } }));
  assert.equal(c.remove("potion", 2, { slot: 2 }).ok, true);
  assert.equal(c.get(2), null);
});

// ---- moving: move, split, merge, swap ----

test("move: to an empty slot, whole row", () => {
  const c = player({ items: [row(1, "potion", 3, { a: 1 })] });
  const result = moveItem(ref(c, 1), ref(c, 6), 3);
  assert.deepEqual([result.ok, result.op], [true, "move"]);
  assert.equal(c.get(1), null);
  assert.deepEqual(c.get(6), row(6, "potion", 3, { a: 1 }));
  assert.deepEqual(result.changed.map(entry => entry.slot), [6, 1]);
});

test("split: part of a stack to an empty slot copies the metadata independently", () => {
  const c = player({ items: [row(1, "potion", 5, { a: { b: 1 } })] });
  const result = moveItem(ref(c, 1), ref(c, 2), 1);
  assert.deepEqual([result.ok, result.op], [true, "split"]);
  assert.equal(c.get(1).count, 4);
  assert.equal(c.get(2).count, 1);
  assert.deepEqual(c.get(2).metadata, { a: { b: 1 } });
  assert.equal(c.setMetadata(2, { a: { b: 9 } }).ok, true);
  assert.deepEqual(c.get(1).metadata, { a: { b: 1 } }, "the two rows share nothing");
});

test("merge: equal name, stack true and deep-equal metadata (key order irrelevant); partial and whole", () => {
  const c = player({ items: [row(1, "potion", 3, { a: 1, b: 2 }), row(2, "potion", 4, { b: 2, a: 1 })] });
  const partial = moveItem(ref(c, 1), ref(c, 2), 1);
  assert.deepEqual([partial.ok, partial.op], [true, "merge"]);
  assert.deepEqual([c.get(1).count, c.get(2).count], [2, 5]);
  const whole = moveItem(ref(c, 1), ref(c, 2), 2);
  assert.equal(whole.op, "merge");
  assert.equal(c.get(1), null);
  assert.equal(c.get(2).count, 7);
});

test("merge: different metadata does not stack (whole rows swap instead, a part is refused)", () => {
  const c = player({ items: [row(1, "potion", 3, { a: 1 }), row(2, "potion", 4, { a: 2 })] });
  refused([c], "NO_SPACE", () => moveItem(ref(c, 1), ref(c, 2), 1));
  const swapped = moveItem(ref(c, 1), ref(c, 2), 3);
  assert.equal(swapped.op, "swap");
  assert.deepEqual([c.get(1), c.get(2)], [row(1, "potion", 4, { a: 2 }), row(2, "potion", 3, { a: 1 })]);
});

test("merge: a stack that would pass 999 999 999 is refused", () => {
  const c = stash({ maxWeight: 2000000000, items: [row(1, "galleon", 999999990), row(2, "galleon", 11)] });
  refused([c], "NO_SPACE", () => moveItem(ref(c, 2), ref(c, 1), 11));
  assert.equal(moveItem(ref(c, 2), ref(c, 1), 9).ok, true);
  assert.equal(c.get(1).count, MAX_STACK_COUNT);
  assert.equal(c.get(2).count, 2);
});

test("stack false (one unit per slot): rows of the same name never merge, they swap", () => {
  const c = player({ items: [row(1, "letter", 1), row(2, "letter", 1)] });
  assert.equal(moveItem(ref(c, 1), ref(c, 2), 1).op, "swap");
  assert.equal(c.count("letter"), 2);
  assert.equal(c.usedSlots(), 2);
});

test("swap: two different items exchange slots; a partial count is refused", () => {
  const c = player({ items: [row(1, "potion", 3), row(2, "letter", 1)] });
  refused([c], "NO_SPACE", () => moveItem(ref(c, 1), ref(c, 2), 2));
  assert.equal(moveItem(ref(c, 1), ref(c, 2), 3).op, "swap");
  assert.deepEqual([c.get(1).name, c.get(2).name], ["letter", "potion"]);
});

test("move: argument validation", () => {
  const c = player({ items: [row(1, "potion", 3)] });
  const other = player();
  refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), ref(c, 1), 1));
  for (const slot of [0, 11, -1, 1.5, "1", "Extra1", "head", null, undefined, NaN]) {
    refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), ref(c, slot), 1));
    refused([c], "INVALID_INPUT", () => moveItem(ref(c, slot), ref(c, 2), 1));
  }
  for (const count of [0, -1, 1.5, "1", NaN, undefined, 1000000000]) refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), ref(c, 2), count));
  refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), { slot: 2 }, 1));
  refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), { container: {}, slot: 2 }, 1));
  refused([c], "INVALID_INPUT", () => moveItem(null, ref(c, 2), 1));
  refused([c], "INSUFFICIENT_COUNT", () => moveItem(ref(c, 1), ref(c, 2), 4));
  refused([c], "INSUFFICIENT_COUNT", () => moveItem(ref(c, 5), ref(c, 2), 1));
  refused([c, other], "INVALID_INPUT", () => moveItem(ref(c, 1), ref(other, 11), 1));
});

// ---- cross-container: limits, weight, conservation ----

test("move between containers: weight of the destination is enforced, nothing changes on refusal", () => {
  const a = player({ items: [row(1, "letter", 1)] }); // 20 g of 1000 g
  const b = stash({ items: [row(1, "potion", 8)] }); // 2400 of 2500
  refused([a, b], "TOO_HEAVY", () => moveItem(ref(b, 1), ref(a, 2), 4)); // 1200 g more
  assert.equal(moveItem(ref(b, 1), ref(a, 2), 3).ok, true); // 900 g: 920 of 1000
  assert.deepEqual([a.weight(), b.count("potion"), a.count("potion")], [920, 5, 3]);
  refused([a, b], "TOO_HEAVY", () => moveItem(ref(b, 1), ref(a, 3), 1)); // 1220 g
  const heavy = player({ items: [row(1, "stone", 1)] });
  const full = stash({ items: [row(1, "potion", 8)] });
  refused([heavy, full], "TOO_HEAVY", () => moveItem(ref(heavy, 1), ref(full, 2), 1)); // 5000 g into 100 g of room
});

test("move: a merge across containers checks the destination weight too", () => {
  const a = player({ items: [row(1, "potion", 3)] }); // 900 g
  const b = stash({ items: [row(1, "potion", 2)] });
  refused([a, b], "TOO_HEAVY", () => moveItem(ref(b, 1), ref(a, 1), 1));
  assert.equal(a.weight(), 900);
});

test("move: a swap across containers checks both weights", () => {
  const a = player({ items: [row(1, "potion", 3)] }); // 900 g of 1000
  const b = stash({ maxWeight: 1000, items: [row(1, "stone", 1)] }); // 5000 g in a 1000 g stash (already over)
  refused([a, b], "TOO_HEAVY", () => moveItem(ref(a, 1), ref(b, 1), 3)); // the stone would land in a: +4100 g
  const c = player({ items: [row(1, "stone", 1)] });
  assert.equal(moveItem(ref(c, 1), ref(c, 2), 1).ok, true, "rearranging an over-limit container is allowed");
});

test("a move that adds no weight (galleons) is not refused by a full container", () => {
  const a = player({ items: [row(1, "letter", 1)], maxWeight: 20 });
  const b = stash({ items: [row(1, "galleon", 50)] });
  assert.equal(moveItem(ref(b, 1), ref(a, 2), 50).ok, true);
  assert.equal(a.weight(), 20);
});

test("an occupied destination across containers: a whole row swaps, a part is refused", () => {
  const a = player({ items: [row(1, "potion", 2)] });
  const b = stash({ items: [row(1, "letter", 1)] });
  refused([a, b], "NO_SPACE", () => moveItem(ref(a, 1), ref(b, 1), 1));
  assert.equal(moveItem(ref(a, 1), ref(b, 1), 2).op, "swap");
  assert.deepEqual([a.get(1).name, b.get(1).name, b.get(1).count], ["letter", "potion", 2]);
});

// ---- limits: slots ----

test("the slot grid has exactly `slots` positions", () => {
  const c = player({ slots: 3 });
  assert.equal(c.add("letter", 3).ok, true);
  refused([c], "NO_SPACE", () => c.add("letter", 1));
  refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), ref(c, 4), 1));
  assert.equal(c.get(4), null);
});

// ---- metadata ----

test("setMetadata validates, replaces, and refuses a stack, an orphan or a bad shape", () => {
  const c = player({ items: [row(1, "letter", 1), row(2, "potion", 2), row(3, "ghost", 1)] });
  assert.equal(c.setMetadata(1, { text: "olá", signedBy: "Ana" }).ok, true);
  assert.deepEqual(c.get(1).metadata, { text: "olá", signedBy: "Ana" });
  assert.equal(c.setMetadata(1, {}).ok, true);
  assert.deepEqual(c.get(1).metadata, {});
  const text = (bytes) => "x".repeat(bytes - '{"a":""}'.length);
  refused([c], "INVALID_INPUT", () => c.setMetadata(1, { a: text(2049) }));
  refused([c], "INVALID_INPUT", () => c.setMetadata(1, { a: { b: { c: { d: { e: 1 } } } } }));
  refused([c], "INVALID_INPUT", () => c.setMetadata(1, { "bad-key": 1 }));
  refused([c], "INVALID_INPUT", () => c.setMetadata(1, undefined));
  refused([c], "INVALID_INPUT", () => c.setMetadata(1, null));
  refused([c], "INVALID_INPUT", () => c.setMetadata(2, { a: 1 })); // a stack shares its metadata
  refused([c], "UNKNOWN_ITEM", () => c.setMetadata(3, { a: 1 }));
  refused([c], "INSUFFICIENT_COUNT", () => c.setMetadata(9, { a: 1 }));
});

test("setMetadata keeps createdAt of a decaying item and the container id of a backpack", () => {
  const c = player({ items: [row(1, "bread", 1, { createdAt: 777, note: 1 }), row(2, "backpack", 1, { container: "c0f8a1d2-1111-4222-8333-444455556666" })] });
  assert.equal(c.setMetadata(1, { note: 2 }).ok, true);
  assert.deepEqual(c.get(1).metadata, { note: 2, createdAt: 777 }, "replacing metadata does not reset the age");
  assert.equal(c.setMetadata(2, { label: "Minha" }).ok, true);
  assert.equal(c.get(2).metadata.container, "c0f8a1d2-1111-4222-8333-444455556666", "the backpack keeps its contents");
});

// ---- orphans (P10) ----

test("orphan rows are kept: they cannot be moved, split, stacked, swapped or changed, and nothing else disturbs them", () => {
  const c = player({ items: [row(1, "ghost", 4, { a: 1 }), row(2, "ghost", 2, { a: 1 }), row(3, "potion", 1)], equipment: { Neck: { name: "ghost_scarf", metadata: {} } } });
  const other = stash({ items: [row(1, "ghost", 1)] });
  refused([c], "UNKNOWN_ITEM", () => moveItem(ref(c, 1), ref(c, 5), 4)); // not even within its own container
  refused([c], "UNKNOWN_ITEM", () => moveItem(ref(c, 1), ref(c, 5), 1)); // split
  refused([c], "UNKNOWN_ITEM", () => moveItem(ref(c, 1), ref(c, 2), 4)); // would stack
  refused([c], "UNKNOWN_ITEM", () => moveItem(ref(c, 3), ref(c, 1), 1)); // a known item onto an orphan: would swap it out
  refused([c, other], "UNKNOWN_ITEM", () => moveItem(ref(c, 1), ref(other, 5), 4)); // out of the container
  refused([c, other], "UNKNOWN_ITEM", () => moveItem(ref(other, 1), ref(c, 5), 1));
  refused([c], "UNKNOWN_ITEM", () => moveItem(ref(c, "Neck"), ref(c, 6), 1)); // a worn orphan stays worn
  refused([c], "UNKNOWN_ITEM", () => c.setMetadata(1, {}));
  refused([c], "UNKNOWN_ITEM", () => c.wear(1));
  refused([c], "UNKNOWN_ITEM", () => c.add("ghost", 1));
  assert.equal(c.get(1).count, 4);
  assert.equal(c.weight(), 300, "an orphan weighs 0 g");
});

test("orphan rows can still be counted, found and removed (the admin path), and do not block other moves", () => {
  const c = player({ items: [row(1, "ghost", 4), row(3, "potion", 1)] });
  assert.equal(c.count("ghost"), 4);
  assert.equal(moveItem(ref(c, 3), ref(c, 4), 1).ok, true);
  assert.equal(c.remove("ghost", 3).ok, true);
  assert.equal(c.get(1).count, 1);
  assert.equal(c.remove("ghost", 1, { slot: 1 }).ok, true);
  assert.equal(c.get(1), null);
});

test("a definition that disappears after loading turns its rows into orphans without touching them", () => {
  const live = new Map(DEFINITIONS);
  const c = createContainer({ kind: "player", slots: 10, maxWeight: 1000, items: [row(1, "potion", 2), row(2, "letter", 1)], getDefinition: name => live.get(name), now: () => 1 });
  assert.equal(moveItem(ref(c, 1), ref(c, 3), 2).ok, true);
  live.delete("potion");
  const before = c.snapshot();
  refused([c], "UNKNOWN_ITEM", () => moveItem(ref(c, 3), ref(c, 4), 2));
  assert.deepEqual(c.snapshot(), before);
  live.set("potion", DEFINITIONS.get("potion"));
  assert.equal(moveItem(ref(c, 3), ref(c, 4), 2).ok, true, "the resource is back: the item is usable again");
});

// ---- equipment (plan 4.13 rulings 1 and 2) ----

test("equipment: an item goes only into its own slot; wrong slot and non-gear are WRONG_SLOT", () => {
  const c = player({ items: [row(1, "scarf", 1), row(2, "potion", 1), row(3, "backpack", 1)] });
  refused([c], "WRONG_SLOT", () => moveItem(ref(c, 1), ref(c, "Head"), 1));
  assert.equal(c.equipment().Head, null);
  const result = moveItem(ref(c, 1), ref(c, "Neck"), 1);
  assert.deepEqual([result.ok, result.op], [true, "equip"]);
  assert.equal(c.get(1), null);
  assert.deepEqual(c.equipment().Neck, { name: "scarf", metadata: {} });
  for (const slot of GEAR_SLOTS) {
    refused([c], "WRONG_SLOT", () => moveItem(ref(c, 2), ref(c, slot), 1));
    refused([c], "WRONG_SLOT", () => moveItem(ref(c, 3), ref(c, slot), 1));
  }
});

test("equipment: Extra1 and 'head' are INVALID_INPUT and the map is unchanged; Outfit and Head may be empty", () => {
  const c = player({ items: [row(1, "hat", 1), row(2, "scarf", 1)], equipment: { Back: { name: "cloak", metadata: {} } } });
  for (const key of ["Extra1", "Extra 1", "Extra2", "head", "neck", "HEAD"]) {
    refused([c], "INVALID_INPUT", () => moveItem(ref(c, 1), ref(c, key), 1));
    refused([c], "INVALID_INPUT", () => moveItem(ref(c, key), ref(c, 3), 1));
  }
  assert.equal(c.equipment().Outfit, null);
  assert.equal(c.equipment().Head, null);
  assert.deepEqual(c.equipment().Back, { name: "cloak", metadata: {} });
  assert.deepEqual(Object.keys(c.equipment()), [...GEAR_SLOTS]);
  assert.equal(c.hasEquipment, true);
  // A container that is not a player has no equipment slots at all.
  const s = stash({ items: [row(1, "scarf", 1)] });
  refused([s], "INVALID_INPUT", () => moveItem(ref(s, 1), ref(s, "Neck"), 1));
  assert.equal(s.hasEquipment, false);
  assert.equal(s.equipment(), null);
});

test("equipment: equipping swaps the worn piece into the freed slot; unequip puts it into an empty slot", () => {
  const c = player({ items: [row(1, "scarf", 1, { gear: { hoodUp: false } }), row(2, "scarf2", 1)], equipment: { Neck: { name: "scarf2", metadata: { identified: true } } } });
  const swap = moveItem(ref(c, 1), ref(c, "Neck"), 1);
  assert.deepEqual([swap.ok, swap.op], [true, "equip"]);
  assert.deepEqual(c.equipment().Neck, { name: "scarf", metadata: { gear: { hoodUp: false } } });
  assert.deepEqual(c.get(1), row(1, "scarf2", 1, { identified: true }), "the old piece lands where the new one came from, metadata intact");
  const off = moveItem(ref(c, "Neck"), ref(c, 5), 1);
  assert.deepEqual([off.ok, off.op], [true, "unequip"]);
  assert.equal(c.equipment().Neck, null);
  assert.deepEqual(c.get(5), row(5, "scarf", 1, { gear: { hoodUp: false } }));
  // Dragging a worn piece onto a grid item that cannot be worn there is refused: it would have to be swapped.
  const d = player({ items: [row(1, "potion", 1)], equipment: { Neck: { name: "scarf", metadata: {} } } });
  refused([d], "WRONG_SLOT", () => moveItem(ref(d, "Neck"), ref(d, 1), 1));
  // A worn piece cannot move into another equipment slot.
  const e = player({ equipment: { Neck: { name: "scarf", metadata: {} } } });
  refused([e], "WRONG_SLOT", () => moveItem(ref(e, "Neck"), ref(e, "Head"), 1));
  refused([e], "INVALID_INPUT", () => moveItem(ref(e, "Neck"), ref(e, "Neck"), 1));
});

test("equipment: all six slots can be worn at once and any can be empty again", () => {
  const items = ["cloak", "mask", "glove", "hat", "scarf", "robe"].map((name, index) => row(index + 1, name, 1));
  const c = player({ items });
  for (const [index, slot] of ["Back", "Face", "Hand", "Head", "Neck", "Outfit"].entries()) assert.equal(moveItem(ref(c, index + 1), ref(c, slot), 1).op, "equip");
  assert.equal(c.usedSlots(), 0);
  assert.ok(Object.values(c.equipment()).every(worn => worn !== null));
  for (const [index, slot] of ["Outfit", "Head"].entries()) assert.equal(moveItem(ref(c, slot), ref(c, index + 1), 1).op, "unequip");
  assert.equal(c.equipment().Outfit, null);
  assert.equal(c.equipment().Head, null);
  assert.equal(c.equipment().Neck.name, "scarf");
});

test("equipment: worn gear never counts toward weight or slots", () => {
  const c = player({ maxWeight: 100, items: [row(1, "scarf", 1), row(2, "hat", 1)] });
  assert.equal(c.weight(), 200, "carried gear weighs (a loaded inventory may be over: a definition changed)");
  assert.equal(moveItem(ref(c, 1), ref(c, "Neck"), 1).ok, true);
  assert.equal(moveItem(ref(c, 2), ref(c, "Head"), 1).ok, true);
  assert.equal(c.weight(), 0);
  assert.equal(c.usedSlots(), 0);
  const full = player({ slots: 3, maxWeight: 150, items: [row(1, "letter", 1), row(2, "potion", 1)], equipment: { Neck: { name: "scarf", metadata: {} }, Head: { name: "hat", metadata: {} } } });
  assert.equal(full.weight(), 320);
  refused([full], "TOO_HEAVY", () => moveItem(ref(full, "Neck"), ref(full, 3), 1));
});

test("equipment: unequipping onto an occupied slot that cannot be worn is refused and the piece stays worn", () => {
  const c = player({ items: [row(1, "stone", 1)], equipment: { Neck: { name: "scarf", metadata: {} } } });
  const s = stash({ items: [row(1, "letter", 1)] });
  refused([c, s], "WRONG_SLOT", () => moveItem(ref(c, "Neck"), ref(s, 1), 1));
  refused([c, s], "WRONG_SLOT", () => moveItem(ref(c, "Neck"), ref(c, 1), 1));
  assert.equal(c.equipment().Neck.name, "scarf");
});

test("gear never stacks or merges whatever its metadata: every unit is its own row", () => {
  const c = player({ items: [row(1, "scarf", 1, { a: 1 }), row(2, "scarf", 1, { a: 1 })] });
  const added = c.add("scarf", 1, { a: 1 });
  assert.deepEqual(added.changed.map(entry => entry.slot), [3]);
  assert.equal(c.usedSlots(), 3);
  const swapped = moveItem(ref(c, 1), ref(c, 2), 1);
  assert.equal(swapped.op, "swap", "never a merge");
  assert.equal(c.usedSlots(), 3);
  assert.deepEqual(c.items().map(item => item.count), [1, 1, 1]);
  assert.equal(c.add("scarf", 3).ok, true);
  assert.equal(c.usedSlots(), 6);
});

test("equipment: a worn piece moves to another container only as a whole and through the normal checks", () => {
  const c = player({ equipment: { Neck: { name: "scarf", metadata: { s: 1 } } } });
  const s = stash();
  assert.equal(moveItem(ref(c, "Neck"), ref(s, 4), 1).op, "unequip");
  assert.deepEqual(s.get(4), row(4, "scarf", 1, { s: 1 }));
  refused([c, s], "INSUFFICIENT_COUNT", () => moveItem(ref(c, "Neck"), ref(s, 5), 1));
  const corrupt = stash({ items: [row(4, "scarf", 2)] }); // a stored gear row with count 2 (never created by this module)
  refused([corrupt, c], "INVALID_INPUT", () => moveItem(ref(corrupt, 4), ref(c, "Neck"), 2));
  assert.equal(moveItem(ref(corrupt, 4), ref(c, "Neck"), 1).op, "equip", "one unit may be worn, the rest stays");
  assert.equal(corrupt.get(4).count, 1);
});

// ---- nesting and allow / deny ----

test("containers never go into containers: CONTAINER_NESTING; stashes, players and drops accept them", () => {
  const p = player({ items: [row(1, "backpack", 1)] });
  const bag = createContainer({ kind: "container", slots: 20, maxWeight: 15000, getDefinition, now: () => 1 });
  const s = stash();
  refused([p, bag], "CONTAINER_NESTING", () => moveItem(ref(p, 1), ref(bag, 1), 1));
  refused([bag], "CONTAINER_NESTING", () => bag.add("backpack", 1));
  assert.equal(bag.canCarry("backpack", 1).code, "CONTAINER_NESTING");
  assert.equal(moveItem(ref(p, 1), ref(s, 1), 1).ok, true);
  assert.equal(createContainer({ kind: "drop", slots: 5, maxWeight: 9999, getDefinition, now: () => 1 }).add("backpack", 1).ok, true);
  // A swap would also push a container into a container.
  const q = player({ items: [row(1, "backpack", 1)] });
  const bag2 = createContainer({ kind: "container", slots: 20, maxWeight: 15000, getDefinition, now: () => 1, items: [row(1, "potion", 1)] });
  refused([q, bag2], "CONTAINER_NESTING", () => moveItem(ref(q, 1), ref(bag2, 1), 1));
  const r = player({ items: [row(1, "potion", 1)] });
  const bag3 = createContainer({ kind: "container", slots: 20, maxWeight: 15000, getDefinition, now: () => 1 });
  assert.equal(moveItem(ref(r, 1), ref(bag3, 1), 1).ok, true);
});

test("allow / deny lists of a container item veto other items (VETOED)", () => {
  const only = createContainer({ kind: "container", slots: 5, maxWeight: 9999, allow: ["potion"], getDefinition, now: () => 1 });
  const noLetters = createContainer({ kind: "container", slots: 5, maxWeight: 9999, deny: ["letter"], getDefinition, now: () => 1 });
  const p = player({ items: [row(1, "letter", 1), row(2, "potion", 1)] });
  refused([p, only], "VETOED", () => moveItem(ref(p, 1), ref(only, 1), 1));
  refused([only], "VETOED", () => only.add("stone", 1));
  assert.equal(moveItem(ref(p, 2), ref(only, 1), 1).ok, true);
  refused([p, noLetters], "VETOED", () => moveItem(ref(p, 1), ref(noLetters, 1), 1));
  assert.equal(noLetters.add("potion", 1).ok, true);
  // A swap whose returning piece is vetoed by the source container is refused as a whole.
  const guarded = createContainer({ kind: "container", slots: 5, maxWeight: 9999, deny: ["potion"], getDefinition, items: [row(1, "letter", 1)], now: () => 1 });
  const shelf = stash({ items: [row(1, "potion", 1)] });
  const swapBack = refused([guarded, shelf], "VETOED", () => moveItem(ref(guarded, 1), ref(shelf, 1), 1));
  assert.equal(swapBack.reason, "SWAP_BACK");
});

// ---- durability (lazy, injected clock) ----

test("durability is computed lazily with the injected clock and nothing is written", () => {
  clock.at = 10_000_000;
  const c = player();
  assert.equal(c.add("bread", 1).ok, true);
  const stored = c.snapshot();
  assert.deepEqual(c.durability(1), { ok: true, tracked: true, value: 100, broken: false, remove: false });
  clock.at += 30 * 60000;
  assert.equal(c.durability(1).value, 50);
  clock.at += 31 * 60000;
  assert.deepEqual(c.durability(1), { ok: true, tracked: true, value: 0, broken: true, remove: false });
  assert.deepEqual(c.snapshot(), stored, "reads never write");
  assert.equal(c.get(1).count, 1, "a broken item is flagged, never deleted");
  assert.equal(c.durability(9).code, "INSUFFICIENT_COUNT");
  clock.at = 1_000_000;
});

test("wear lowers the stored durability per use; a broken item stays in its slot flagged for removal", () => {
  const c = player({ maxWeight: 100000 });
  c.add("sword", 1);
  for (const expected of [75, 50, 25]) {
    const result = c.wear(1);
    assert.equal(result.ok, true);
    assert.equal(result.durability.value, expected);
    assert.equal(c.get(1).metadata.durability, expected);
  }
  const last = c.wear(1);
  assert.deepEqual(last.durability, { tracked: true, value: 0, broken: true, remove: true });
  assert.equal(c.get(1).name, "sword", "flagged, not deleted");
  assert.equal(c.durability(1).broken, true);
  assert.equal(c.wear(1).ok, true, "floor at 0");
  assert.equal(c.get(1).metadata.durability, 0);
  const potions = player({ items: [row(1, "potion", 2)] });
  refused([potions], "INVALID_INPUT", () => potions.wear(1));
  refused([potions], "INSUFFICIENT_COUNT", () => potions.wear(4));
});

test("setDurability: integer 0..100 on a single item", () => {
  const c = player({ items: [row(1, "sword", 1), row(2, "potion", 2)] });
  assert.equal(c.setDurability(1, 40).ok, true);
  assert.equal(c.get(1).metadata.durability, 40);
  for (const value of [-1, 101, 50.5, "50", NaN, undefined]) refused([c], "INVALID_INPUT", () => c.setDurability(1, value));
  refused([c], "INVALID_INPUT", () => c.setDurability(2, 50));
  refused([c], "INSUFFICIENT_COUNT", () => c.setDurability(7, 50));
  const worn = player({ equipment: { Neck: { name: "scarf", metadata: {} } } });
  assert.equal(worn.setDurability("Neck", 10).ok, true);
  assert.equal(worn.equipment().Neck.metadata.durability, 10);
});

test("a worn piece keeps its metadata through equip and unequip (hood and stats reconcile via setMetadata)", () => {
  const c = player({ equipment: { Head: { name: "hat", metadata: { gear: { hoodUp: false } } } } });
  assert.equal(c.setMetadata("Head", { gear: { hoodUp: true } }).ok, true);
  assert.deepEqual(c.equipment().Head.metadata, { gear: { hoodUp: true } });
  assert.equal(c.get("Head").count, 1);
  assert.equal(c.get("Extra1"), null);
});

// ---- property-style tests: conservation, limits and invariants over random operation sequences ----

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function totals(containers) {
  const out = {};
  for (const container of containers) {
    for (const item of container.items()) out[item.name] = (out[item.name] || 0) + item.count;
    const equipment = container.equipment();
    if (equipment) for (const worn of Object.values(equipment)) if (worn) out[worn.name] = (out[worn.name] || 0) + 1;
  }
  return out;
}

const nonZero = map => Object.fromEntries(Object.entries(map).filter(([, amount]) => amount !== 0));

function checkInvariants(container) {
  const doc = container.snapshot();
  const seen = new Set();
  for (const item of doc.items) {
    assert.ok(Number.isInteger(item.slot) && item.slot >= 1 && item.slot <= doc.slots, "slot in range");
    assert.ok(!seen.has(item.slot), "slots unique");
    seen.add(item.slot);
    assert.ok(Number.isInteger(item.count) && item.count >= 1 && item.count <= MAX_STACK_COUNT, "count in 1..999999999");
    const definition = getDefinition(item.name);
    if (definition && definition.stack === false) assert.equal(item.count, 1, `${item.name} is one unit per slot`);
    if (definition && definition.kind === "gear") assert.equal(item.count, 1);
    if (definition && definition.kind === "container" && doc.kind === "container") assert.fail("container nested in a container");
  }
  assert.ok(container.weight() <= doc.maxWeight, `weight ${container.weight()} over ${doc.maxWeight}`);
  assert.ok(container.usedSlots() <= doc.slots);
  if (doc.equipment) {
    assert.deepEqual(Object.keys(doc.equipment), [...GEAR_SLOTS]);
    for (const [slot, worn] of Object.entries(doc.equipment)) {
      if (worn) { const definition = getDefinition(worn.name); if (definition) assert.equal(definition.native.slot, slot, "worn in its own slot"); }
    }
  }
  // Two stackable rows with deep-equal metadata may exist (merging is explicit), but never above the limit; checked per row above.
}

const NAMES = ["galleon", "potion", "stone", "letter", "sword", "bread", "backpack", "scarf", "scarf2", "hat", "cloak", "robe", "mask", "glove", "ghost"];
const REFUSALS = new Set(["INVALID_INPUT", "INSUFFICIENT_COUNT", "UNKNOWN_ITEM", "WRONG_SLOT", "CONTAINER_NESTING", "VETOED", "NO_SPACE", "TOO_HEAVY"]);

function randomSession(seed, steps, seen) {
  const random = mulberry32(seed);
  const pick = list => list[Math.floor(random() * list.length)];
  const int = (min, max) => min + Math.floor(random() * (max - min + 1));
  const a = player({ slots: 10, maxWeight: 1000, items: [row(1, "ghost", 3), row(2, "potion", 2)] });
  const b = createContainer({ kind: random() < 0.5 ? "stash" : "container", slots: 10, maxWeight: 2500, getDefinition, now: () => clock.now(), items: [row(1, "galleon", 40, {})] });
  const containers = [a, b];
  const expected = totals(containers);
  let accepted = 0; let refusedCount = 0;
  const gearNames = ["scarf", "scarf2", "hat", "cloak", "robe", "mask", "glove"];
  for (let step = 0; step < steps; step += 1) {
    const before = containers.map(container => container.snapshot());
    const kind = random();
    let result;
    let delta = null;
    if (kind < 0.12) {
      // Targeted equipment traffic: wear a carried piece in its own slot, or take a worn piece off into a random grid slot.
      const worn = Object.entries(a.equipment()).filter(([, piece]) => piece !== null);
      const carried = a.items().filter(item => getDefinition(item.name) && getDefinition(item.name).kind === "gear");
      if (worn.length > 0 && (carried.length === 0 || random() < 0.5)) result = moveItem(ref(a, pick(worn)[0]), ref(pick(containers), int(1, 10)), 1);
      else if (carried.length > 0) { const item = pick(carried); result = moveItem(ref(a, item.slot), ref(a, getDefinition(item.name).native.slot), 1); }
      else result = moveItem(ref(a, 1), ref(a, 2), 1);
    } else if (kind < 0.62) {
      const from = pick(containers); const to = pick(containers);
      const slotOf = (container, gearChance) => (container.hasEquipment && random() < gearChance ? pick([...GEAR_SLOTS, "Extra1"]) : int(0, 11));
      // Worn pieces are the source half of the time they are drawn, so unequip (and the swap through equipment) is exercised as much as equip.
      const sourceIsWorn = random() < 0.25;
      result = moveItem(ref(from, slotOf(from, sourceIsWorn ? 1 : 0.1)), ref(to, slotOf(to, sourceIsWorn ? 0 : 0.3)), int(0, 6));
    } else if (kind < 0.82) {
      const target = pick(containers);
      const name = random() < 0.4 ? pick(gearNames) : pick(NAMES);
      const count = int(0, 7);
      const metadata = random() < 0.3 ? { g: int(1, 2) } : undefined;
      result = target.add(name, count, metadata, random() < 0.2 ? int(1, 10) : undefined);
      if (result.ok) delta = { name, amount: count };
    } else if (kind < 0.94) {
      const target = pick(containers);
      const name = pick(NAMES);
      const count = int(0, 6);
      result = target.remove(name, count, random() < 0.3 ? { metadata: { g: int(1, 2) } } : {});
      if (result.ok) delta = { name, amount: -count };
    } else if (kind < 0.97) {
      result = pick(containers).setMetadata(int(1, 10), { g: int(1, 2) });
    } else {
      result = pick(containers).wear(int(1, 10));
    }
    if (result.ok) {
      accepted += 1;
      seen[result.op || "other"] = (seen[result.op || "other"] || 0) + 1;
      if (delta) expected[delta.name] = (expected[delta.name] || 0) + delta.amount;
      if (delta === null && "op" in result) assert.deepEqual(nonZero(totals(containers)), nonZero(expected), `${result.op} must conserve every item`);
    } else {
      refusedCount += 1;
      assert.ok(REFUSALS.has(result.code), `unexpected code ${result.code}`);
      assert.deepEqual(containers.map(container => container.snapshot()), before, `refused (${result.code}/${result.reason}) must not change anything`);
    }
    for (const container of containers) checkInvariants(container);
    assert.deepEqual(nonZero(totals(containers)), nonZero(expected), `totals after step ${step} (seed ${seed})`);
    // Orphans are never disturbed except by remove: the unknown rows keep their count unless a remove succeeded on them.
  }
  return { accepted, refusedCount };
}

test("property: random move/merge/swap/split/equip/add/remove sequences conserve every item, respect every limit, and refused operations change nothing", () => {
  let accepted = 0; let refusedCount = 0;
  const seen = {};
  for (let seed = 1; seed <= 150; seed += 1) {
    const stats = randomSession(seed, 250, seen);
    accepted += stats.accepted; refusedCount += stats.refusedCount;
  }
  assert.ok(accepted > 2000, `the run must exercise accepted operations (${accepted})`);
  assert.ok(refusedCount > 2000, `and refusals (${refusedCount})`);
  for (const op of ["move", "split", "merge", "swap", "equip", "unequip"]) assert.ok(seen[op] > 20, `every operation kind is exercised: ${op} ${JSON.stringify(seen)}`);
});

test("property: orphan rows are never moved, stacked or changed by any random sequence of non-remove operations", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const random = mulberry32(seed * 7919);
    const int = (min, max) => min + Math.floor(random() * (max - min + 1));
    const a = player({ items: [row(3, "ghost", 5, { k: 1 }), row(6, "potion", 4), row(8, "letter", 1)] });
    const b = stash({ items: [row(2, "ghost", 2), row(5, "stone", 1)] });
    const containers = [a, b];
    for (let step = 0; step < 200; step += 1) {
      const from = containers[int(0, 1)]; const to = containers[int(0, 1)];
      const result = random() < 0.8 ? moveItem(ref(from, int(1, 10)), ref(to, int(1, 10)), int(1, 5)) : (random() < 0.5 ? from.add("potion", int(1, 3)) : from.remove("potion", int(1, 2)));
      void result;
      assert.deepEqual(a.get(3), row(3, "ghost", 5, { k: 1 }));
      assert.deepEqual(b.get(2), row(2, "ghost", 2));
    }
  }
});
