"use strict";

// STORY-04.02: exact shapes of the client events open, close, move and secondary:close (plan 4.3, section 8).
const test = require("node:test");
const assert = require("node:assert/strict");
const payloads = require("../server/payloads");
const { GEAR_SLOTS } = require("../server/items");

const MOVE = { reqId: "r1", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 2 }, count: 3, rev: 4 };

test("STORY-04.12: container:open and drop take exactly their fields", () => {
  assert.deepEqual(payloads.parseContainerOpen({ reqId: "c", slot: 3, rev: 0 }), { ok: true, value: { reqId: "c", slot: 3, rev: 0 } });
  assert.deepEqual(payloads.parseDrop({ reqId: "d", slot: 3, count: 2, rev: 7 }), { ok: true, value: { reqId: "d", slot: 3, count: 2, rev: 7 } });
  const containerBad = [null, [], {}, { reqId: "c", slot: 3 }, { reqId: "", slot: 3, rev: 1 }, { reqId: "x".repeat(25), slot: 3, rev: 1 }, { reqId: "c", slot: 0, rev: 1 }, { reqId: "c", slot: 1001, rev: 1 },
    { reqId: "c", slot: 1.5, rev: 1 }, { reqId: "c", slot: "3", rev: 1 }, { reqId: "c", slot: 3, rev: -1 }, { reqId: "c", slot: 3, rev: 1, extra: 1 }];
  for (const value of containerBad) assert.equal(payloads.parseContainerOpen(value).ok, false, JSON.stringify(value));
  const dropBad = [null, {}, { reqId: "d", slot: 3, rev: 1 }, { reqId: "d", slot: 3, count: 0, rev: 1 }, { reqId: "d", slot: 3, count: 1000000000, rev: 1 }, { reqId: "d", slot: 3, count: 1.5, rev: 1 },
    { reqId: "d", slot: 3, count: 1, rev: 1, to: 1 }, { reqId: "d", slot: "3", count: 1, rev: 1 }];
  for (const value of dropBad) assert.equal(payloads.parseDrop(value).ok, false, JSON.stringify(value));
});

test("open, close and secondary:close accept exactly an empty object", () => {
  for (const parse of [payloads.parseOpen, payloads.parseClose, payloads.parseSecondaryClose]) {
    assert.deepEqual(parse({}), { ok: true, value: {} });
    assert.deepEqual(parse(Object.create(null)), { ok: true, value: {} });
    for (const bad of [{ a: 1 }, { __proto__: null, a: 1 }, null, undefined, [], "{}", 0, true, new Map(), new (class X {})()]) assert.equal(parse(bad).ok, false);
  }
});

test("move accepts the exact shape and returns a fresh object built from the checked fields only", () => {
  const parsed = payloads.parseMove(MOVE);
  assert.deepEqual(parsed, { ok: true, value: MOVE });
  assert.notEqual(parsed.value, MOVE);
  assert.notEqual(parsed.value.from, MOVE.from);
  assert.equal(payloads.parseMove({ ...MOVE, reqId: "x".repeat(24) }).ok, true);
});

test("move rejects unknown keys, missing keys, wrong types and out-of-range numbers", () => {
  const without = key => { const copy = { ...MOVE }; delete copy[key]; return copy; };
  const bad = [
    { ...MOVE, extra: 1 }, { ...MOVE, item: "potion" }, { ...MOVE, metadata: {} }, { ...MOVE, from: { ...MOVE.from, extra: 1 } }, { ...MOVE, to: { inv: "player" } },
    without("reqId"), without("from"), without("to"), without("count"), without("rev"),
    { ...MOVE, reqId: "" }, { ...MOVE, reqId: "x".repeat(25) }, { ...MOVE, reqId: 5 }, { ...MOVE, reqId: null },
    { ...MOVE, count: 0 }, { ...MOVE, count: -1 }, { ...MOVE, count: 1.5 }, { ...MOVE, count: "3" }, { ...MOVE, count: 1000000000 }, { ...MOVE, count: NaN }, { ...MOVE, count: Infinity },
    { ...MOVE, rev: -1 }, { ...MOVE, rev: 1.5 }, { ...MOVE, rev: "4" }, { ...MOVE, rev: Number.MAX_SAFE_INTEGER + 1 }, { ...MOVE, rev: null },
    { ...MOVE, from: { inv: "player", slot: 0 } }, { ...MOVE, from: { inv: "player", slot: 1001 } }, { ...MOVE, from: { inv: "player", slot: "1" } }, { ...MOVE, from: { inv: "player", slot: 1.5 } },
    { ...MOVE, from: { inv: "stash", slot: 1 } }, { ...MOVE, from: { inv: "Player", slot: 1 } }, { ...MOVE, from: null }, { ...MOVE, from: [] }, { ...MOVE, to: "player" },
    null, undefined, [], "move", 5, JSON.parse('{"__proto__": {"x": 1}, "reqId": "a", "from": 1, "to": 1, "count": 1, "rev": 1}'),
  ];
  for (const value of bad) assert.equal(payloads.parseMove(value).ok, false, JSON.stringify(value));
});

test("only the six gear slot names of the 02.03 constant are accepted on the wire, case-exact, and only for inv equipment (ruling 4.13-1)", () => {
  assert.deepEqual([...GEAR_SLOTS], ["Back", "Face", "Hand", "Head", "Neck", "Outfit"]);
  for (const slot of GEAR_SLOTS) assert.equal(payloads.parseEndpoint({ inv: "equipment", slot }).ok, true, slot);
  for (const slot of ["Extra1", "Extra 1", "head", "HEAD", "Head ", "", "Torso", 1, 0, null, undefined, "__proto__", "constructor", "toString"]) {
    assert.equal(payloads.parseEndpoint({ inv: "equipment", slot }).ok, false, String(slot));
    assert.equal(payloads.parseMove({ ...MOVE, to: { inv: "equipment", slot } }).ok, false, String(slot));
  }
  for (const slot of GEAR_SLOTS) assert.equal(payloads.parseEndpoint({ inv: "player", slot }).ok, false, "a gear name is not a grid slot: " + slot);
});

test("04.15 move accepts an optional integer toRev and keeps it; a malformed toRev refuses the whole message", () => {
  assert.deepEqual(payloads.parseMove({ ...MOVE, toRev: 7 }), { ok: true, value: { ...MOVE, toRev: 7 } });
  assert.deepEqual(payloads.parseMove({ ...MOVE, toRev: 0 }), { ok: true, value: { ...MOVE, toRev: 0 } });
  assert.equal(Object.prototype.hasOwnProperty.call(payloads.parseMove(MOVE).value, "toRev"), false, "absent stays absent");
  for (const toRev of [-1, 1.5, "7", null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, {}, []]) {
    assert.equal(payloads.parseMove({ ...MOVE, toRev }).ok, false, String(toRev));
  }
  assert.equal(payloads.parseMove({ ...MOVE, toRev: 7, extra: 1 }).ok, false);
});

test("the payloads never carry an item name, metadata, coordinates or identity: no such key is accepted anywhere", () => {
  for (const key of ["name", "item", "metadata", "x", "y", "z", "playerId", "userId", "characterId", "token"]) {
    assert.equal(payloads.parseMove({ ...MOVE, [key]: 1 }).ok, false, key);
    assert.equal(payloads.parseOpen({ [key]: 1 }).ok, false, key);
  }
});
