"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const codes = require("../server/codes");
const { messages } = require("../server/messages");

// Plan 4.1 error codes and the new service codes of ruling 1 (plan 4.12), written out here on purpose: the test must not derive them from codes.js.
const PLAN_4_1 = ["NOT_READY", "INVALID_INPUT", "UNKNOWN_ITEM", "UNKNOWN_INVENTORY", "NO_SPACE", "TOO_HEAVY", "INSUFFICIENT_COUNT", "SLOT_LOCKED",
  "REVISION_CONFLICT", "VETOED", "ACCESS_DENIED", "TOO_FAR", "ITEM_NOT_USABLE", "ITEM_BROKEN", "COOLDOWN", "CONTAINER_NESTING",
  "DATABASE_UNAVAILABLE", "RATE_LIMITED", "SESSION_MISMATCH", "INTERNAL_ERROR"];
const RULING_1_NEW = ["WRONG_SLOT", "BUSY", "TARGET_GONE", "NO_TARGET", "AMBIGUOUS_TARGET", "TARGET_CHANGED", "ALREADY_SEARCHED"];
// User decisions of 2026-12-09 (STORY-04.16, STORY-04.18).
const DECIDED_LATER = ["BEING_SEARCHED", "DEAD"];

const MAPPED = [
  ["TOO_HEAVY", "WEIGHT"], ["NO_SPACE", "NO_SPACE"], ["REVISION_CONFLICT", "STALE"], ["SLOT_LOCKED", "STALE"], ["ACCESS_DENIED", "CLOSED"],
  ["TOO_FAR", "CLOSED"], ["ITEM_BROKEN", "BROKEN"], ["DATABASE_UNAVAILABLE", "OFFLINE"], ["NOT_READY", "OFFLINE"], ["BUSY", "BUSY"],
  ["WRONG_SLOT", "WRONG_SLOT"], ["TARGET_GONE", "TARGET_GONE"],
];
for (const [service, wire] of MAPPED) {
  test(`service code ${service} maps to wire code ${wire}`, () => assert.equal(codes.toWire(service), wire));
}
for (const service of ["NO_TARGET", "AMBIGUOUS_TARGET", "TARGET_CHANGED", "ALREADY_SEARCHED", "BEING_SEARCHED", "DEAD"]) {
  test(`new service code ${service} travels as itself`, () => assert.equal(codes.toWire(service), service));
}

test("the table is complete: every code of plan 4.1 and ruling 1 has an entry, and nothing else does", () => {
  const expected = [...PLAN_4_1, ...RULING_1_NEW, ...DECIDED_LATER];
  assert.equal(new Set(expected).size, expected.length);
  for (const code of expected) {
    assert.equal(codes.isServiceCode(code), true, `${code} is missing from codes.js`);
    assert.equal(typeof codes.toWire(code), "string");
  }
  assert.deepEqual([...codes.SERVICE_CODES].sort(), [...expected].sort());
});

test("service codes the ruling does not list travel unchanged (OP-4)", () => {
  for (const code of ["INVALID_INPUT", "INSUFFICIENT_COUNT", "UNKNOWN_ITEM", "UNKNOWN_INVENTORY", "VETOED", "COOLDOWN", "RATE_LIMITED",
    "ITEM_NOT_USABLE", "CONTAINER_NESTING", "SESSION_MISMATCH", "INTERNAL_ERROR"]) {
    assert.equal(codes.toWire(code), code);
  }
});

test("ACCESS_DENIED and DATABASE_UNAVAILABLE never reach the wire (OP-4)", () => {
  assert.equal(codes.WIRE_CODES.includes("ACCESS_DENIED"), false);
  assert.equal(codes.WIRE_CODES.includes("DATABASE_UNAVAILABLE"), false);
  assert.equal(codes.WIRE_CODES.includes("TOO_HEAVY"), false);
});

test("an unknown code never reaches a client as free text: it becomes INTERNAL_ERROR", () => {
  for (const value of ["NOPE", "", "too_heavy", "<script>", "WEIGHT", "__proto__", "constructor", "toString", "hasOwnProperty", undefined, null, 42, {}, [], ["TOO_HEAVY"]]) {
    assert.equal(codes.toWire(value), "INTERNAL_ERROR", String(value));
    assert.equal(codes.isServiceCode(value), false, String(value));
  }
});

test("every wire code produced is a member of WIRE_CODES, and WIRE_CODES has no duplicates", () => {
  for (const code of codes.SERVICE_CODES) assert.ok(codes.WIRE_CODES.includes(codes.toWire(code)));
  assert.equal(new Set(codes.WIRE_CODES).size, codes.WIRE_CODES.length);
});

test("use-end reasons are DEAD, MOVED, CHANGED, CLOSED, OK and user", () => {
  assert.deepEqual([...codes.USE_END_REASONS], ["DEAD", "MOVED", "CHANGED", "CLOSED", "OK", "user"]);
  for (const reason of codes.USE_END_REASONS) assert.equal(codes.isUseEndReason(reason), true);
  for (const reason of ["OTHER", "dead", "", null, undefined, 1, "TOO_HEAVY"]) assert.equal(codes.isUseEndReason(reason), false);
});

test("the exported tables are frozen", () => {
  assert.equal(Object.isFrozen(codes), true);
  assert.equal(Object.isFrozen(codes.SERVICE_CODES), true);
  assert.equal(Object.isFrozen(codes.WIRE_CODES), true);
  assert.equal(Object.isFrozen(codes.USE_END_REASONS), true);
  assert.throws(() => { codes.SERVICE_CODES.push("X"); }, TypeError);
});

test("messages has a non-empty pt-PT notice for every service code and no extra key", () => {
  assert.equal(Object.isFrozen(messages), true);
  for (const code of codes.SERVICE_CODES) {
    assert.equal(typeof messages[code], "string", `${code} has no notice`);
    assert.ok(messages[code].trim().length > 0, `${code} notice is empty`);
    assert.ok(messages[code].length <= 240, `${code} notice is longer than a HUD toast text`);
  }
  assert.deepEqual(Object.keys(messages).sort(), [...codes.SERVICE_CODES].sort());
});

test("BEING_SEARCHED has the pt-PT notice of the user decision (STORY-04.16)", () => {
  assert.equal(messages.BEING_SEARCHED, "Não podes mexer no inventário durante uma revista.");
});
