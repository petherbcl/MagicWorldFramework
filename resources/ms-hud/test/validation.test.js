"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const v = require("../server/validation");
const characterValidation = require("../../ms-character/server/validation");
const { LIMITS } = require("../server/config");

const code = expected => ({ name: "HudError", code: expected });
const cp = n => String.fromCodePoint(n);
const lone = String.fromCharCode(0xD800);
class Fake { constructor() { this.type = "info"; this.text = "x"; } }
const withChar = n => ({ type: "info", text: "a" + cp(n) + "b" });

test("HOUSES equals ms-character's HOUSES", () => {
  assert.deepEqual([...v.HOUSES], [...characterValidation.HOUSES]);
});

test("limits are the ones of config.js", () => {
  assert.equal(v.MAX_MONEY, LIMITS.MAX_MONEY);
  assert.equal(v.MAX_MONEY, 999999999);
  assert.equal(v.TITLE_MAX, 48);
  assert.equal(v.TEXT_MAX, 240);
  assert.equal(v.TOAST_MIN_MS, 1000);
  assert.equal(v.TOAST_MAX_MS, 30000);
  assert.equal(v.TOAST_DEFAULT_MS, LIMITS.TOAST_DEFAULT_MS);
});

test("check throws HudError with the code and never echoes values", () => {
  assert.doesNotThrow(() => v.check(true, "X"));
  assert.throws(() => v.check(false, "SOME_CODE"), code("SOME_CODE"));
  assert.throws(() => v.notifyInput({ type: "info", text: "secret-value\n" }), error => error.code === "INVALID_TEXT" && !error.message.includes("secret"));
});

test("publicId accepts decimal strings and safe integers only", () => {
  assert.equal(v.publicId(5), "5");
  assert.equal(v.publicId("9223372036854775807"), "9223372036854775807");
  for (const bad of [0, -1, 1.5, "0", "01", "", "abc", "9223372036854775808", "1".repeat(20), null, undefined, {}, 10n, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => v.publicId(bad), code("INVALID_ID"), String(bad));
  }
});

test("playerIdInput: positive safe integer (INVALID_PLAYER)", () => {
  assert.equal(v.playerIdInput(1), 1);
  assert.equal(v.playerIdInput(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  for (const bad of [0, -1, 1.5, NaN, Infinity, "5", 5n, null, undefined, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => v.playerIdInput(bad), code("INVALID_PLAYER"), String(bad));
  }
});

test("typeInput: exact enum (INVALID_TYPE)", () => {
  for (const ok of ["info", "success", "warning", "error"]) assert.equal(v.typeInput(ok), ok);
  for (const bad of ["Info", "ERROR", "info ", "", "debug", null, undefined, 1, {}, ["info"]]) {
    assert.throws(() => v.typeInput(bad), code("INVALID_TYPE"), String(bad));
  }
});

test("notifyInput: valid inputs and boundaries", () => {
  assert.deepEqual(v.notifyInput({ type: "info", text: "Ola" }), { type: "info", title: null, text: "Ola", ms: 5000 });
  assert.deepEqual(v.notifyInput({ type: "success", text: "a" }), { type: "success", title: null, text: "a", ms: 4000 });
  assert.deepEqual(v.notifyInput({ type: "warning", text: "a" }), { type: "warning", title: null, text: "a", ms: 7000 });
  assert.deepEqual(v.notifyInput({ type: "error", text: "a" }), { type: "error", title: null, text: "a", ms: 10000 });
  assert.equal(v.notifyInput({ type: "info", title: "t".repeat(48), text: "x" }).title.length, 48);
  assert.equal(v.notifyInput({ type: "info", text: "x".repeat(240) }).text.length, 240);
  assert.equal(v.notifyInput({ type: "info", text: "x", durationMs: 1000 }).ms, 1000);
  assert.equal(v.notifyInput({ type: "info", text: "x", durationMs: 30000 }).ms, 30000);
  assert.equal(v.notifyInput({ type: "info", text: "x", durationMs: undefined }).ms, 5000);
  assert.equal(v.notifyInput({ type: "info", title: undefined, text: "x" }).title, null);
  assert.equal(v.notifyInput(Object.assign(Object.create(null), { type: "info", text: "x" })).text, "x");
});

test("notifyInput: lengths count code points (an emoji is one character)", () => {
  assert.equal(v.notifyInput({ type: "info", text: cp(0x1F600).repeat(240) }).text.length, 480);
  assert.throws(() => v.notifyInput({ type: "info", text: cp(0x1F600).repeat(241) }), code("INVALID_TEXT"));
});

const invalidCases = [
  ["INVALID_INPUT", "null", null],
  ["INVALID_INPUT", "undefined", undefined],
  ["INVALID_INPUT", "string", "info"],
  ["INVALID_INPUT", "number", 5],
  ["INVALID_INPUT", "array", ["info", "x"]],
  ["INVALID_INPUT", "Date", new Date()],
  ["INVALID_INPUT", "Map", new Map()],
  ["INVALID_INPUT", "class instance", new Fake()],
  ["INVALID_INPUT", "unknown key", { type: "info", text: "x", extra: 1 }],
  ["INVALID_INPUT", "__proto__ own key", JSON.parse('{"type":"info","text":"x","__proto__":{}}')],
  ["INVALID_INPUT", "throwing getter", Object.defineProperty({ type: "info" }, "text", { enumerable: true, get() { throw new Error("boom"); } })],
  ["INVALID_INPUT", "proxy that throws", new Proxy({}, { ownKeys() { throw new Error("boom"); } })],
  ["INVALID_TYPE", "missing type", { text: "x" }],
  ["INVALID_TYPE", "unknown type", { type: "debug", text: "x" }],
  ["INVALID_TITLE", "title 49 chars", { type: "info", title: "t".repeat(49), text: "x" }],
  ["INVALID_TITLE", "empty title", { type: "info", title: "", text: "x" }],
  ["INVALID_TITLE", "blank title", { type: "info", title: "   ", text: "x" }],
  ["INVALID_TITLE", "null title", { type: "info", title: null, text: "x" }],
  ["INVALID_TITLE", "number title", { type: "info", title: 5, text: "x" }],
  ["INVALID_TITLE", "newline in title", { type: "info", title: "a\nb", text: "x" }],
  ["INVALID_TITLE", "bidi override in title", { type: "info", title: "a" + cp(0x202E), text: "x" }],
  ["INVALID_TITLE", "zero-width in title", { type: "info", title: "a" + cp(0x200B), text: "x" }],
  ["INVALID_TITLE", "lone surrogate in title", { type: "info", title: lone, text: "x" }],
  ["INVALID_TEXT", "missing text", { type: "info" }],
  ["INVALID_TEXT", "text 241 chars", { type: "info", text: "x".repeat(241) }],
  ["INVALID_TEXT", "text over the raw bound", { type: "info", text: "x".repeat(5000) }],
  ["INVALID_TEXT", "empty text", { type: "info", text: "" }],
  ["INVALID_TEXT", "blank text", { type: "info", text: " \t " }],
  ["INVALID_TEXT", "null text", { type: "info", text: null }],
  ["INVALID_TEXT", "number text", { type: "info", text: 5 }],
  ["INVALID_TEXT", "object text", { type: "info", text: {} }],
  ["INVALID_TEXT", "newline", { type: "info", text: "a\nb" }],
  ["INVALID_TEXT", "carriage return", { type: "info", text: "a\rb" }],
  ["INVALID_TEXT", "tab", { type: "info", text: "a\tb" }],
  ["INVALID_TEXT", "NUL", withChar(0)],
  ["INVALID_TEXT", "C0 control", withChar(0x1B)],
  ["INVALID_TEXT", "DEL", withChar(0x7F)],
  ["INVALID_TEXT", "C1 control", withChar(0x85)],
  ["INVALID_TEXT", "line separator U+2028", withChar(0x2028)],
  ["INVALID_TEXT", "paragraph separator U+2029", withChar(0x2029)],
  ["INVALID_TEXT", "bidi override U+202E", withChar(0x202E)],
  ["INVALID_TEXT", "bidi embedding U+202A", withChar(0x202A)],
  ["INVALID_TEXT", "bidi isolate U+2066", withChar(0x2066)],
  ["INVALID_TEXT", "bidi isolate end U+2069", withChar(0x2069)],
  ["INVALID_TEXT", "bidi mark U+200F", withChar(0x200F)],
  ["INVALID_TEXT", "zero-width space U+200B", withChar(0x200B)],
  ["INVALID_TEXT", "zero-width joiner U+200D", withChar(0x200D)],
  ["INVALID_TEXT", "word joiner U+2060", withChar(0x2060)],
  ["INVALID_TEXT", "BOM U+FEFF", withChar(0xFEFF)],
  ["INVALID_TEXT", "lone high surrogate", { type: "info", text: "a" + lone + "b" }],
  ["INVALID_TEXT", "lone low surrogate", { type: "info", text: "a" + String.fromCharCode(0xDC00) }],
  ["INVALID_DURATION", "999", { type: "info", text: "x", durationMs: 999 }],
  ["INVALID_DURATION", "30001", { type: "info", text: "x", durationMs: 30001 }],
  ["INVALID_DURATION", "-1", { type: "info", text: "x", durationMs: -1 }],
  ["INVALID_DURATION", "0", { type: "info", text: "x", durationMs: 0 }],
  ["INVALID_DURATION", "1.5", { type: "info", text: "x", durationMs: 1500.5 }],
  ["INVALID_DURATION", "NaN", { type: "info", text: "x", durationMs: NaN }],
  ["INVALID_DURATION", "Infinity", { type: "info", text: "x", durationMs: Infinity }],
  ["INVALID_DURATION", "string", { type: "info", text: "x", durationMs: "5000" }],
  ["INVALID_DURATION", "bigint", { type: "info", text: "x", durationMs: 5000n }],
  ["INVALID_DURATION", "null", { type: "info", text: "x", durationMs: null }],
];
for (const [expected, name, input] of invalidCases) {
  test(`notifyInput rejects ${name} with ${expected}`, () => {
    assert.throws(() => v.notifyInput(input), code(expected));
  });
}

test("notifyInput: an inherited type is not read", () => {
  const input = Object.create({ type: "info" }, { text: { value: "x", enumerable: true } });
  assert.throws(() => v.notifyInput(input), code("INVALID_INPUT")); // prototype is not Object.prototype
});

test("notifyInput: text and title are NFC-normalised and trimmed", () => {
  const decomposed = "Cafe" + cp(0x301); // e + combining acute
  const out = v.notifyInput({ type: "info", title: "  " + decomposed + "  ", text: cp(0xA0) + " " + decomposed + " " + cp(0x2003) });
  assert.equal(out.title, "Caf" + cp(0xE9));
  assert.equal(out.text, "Caf" + cp(0xE9));
  assert.equal(out.title.normalize("NFC"), out.title);
});

test("notifyInput: markup is kept literally (rendering as text is the page's job)", () => {
  assert.equal(v.notifyInput({ type: "info", text: "<img src=x onerror=alert(1)>" }).text, "<img src=x onerror=alert(1)>");
});

test("notifyInput does not mutate its input", () => {
  const input = Object.freeze({ type: "info", text: "  hi  " });
  assert.equal(v.notifyInput(input).text, "hi");
  assert.equal(input.text, "  hi  ");
});

test("sanitizeText is the shared sanitiser", () => {
  assert.equal(v.sanitizeText(" ab ", 2, "E"), "ab");
  assert.throws(() => v.sanitizeText("abc", 2, "E"), code("E"));
  assert.throws(() => v.sanitizeText(7, 2, "E"), code("E"));
});

test("moneyInput: integer 0..999 999 999 or null", () => {
  assert.equal(v.moneyInput(0), 0);
  assert.equal(v.moneyInput(1), 1);
  assert.equal(v.moneyInput(999999999), 999999999);
  assert.equal(v.moneyInput(null), null);
  assert.ok(Object.is(v.moneyInput(-0), 0));
  for (const bad of [-1, 1000000000, 1.5, NaN, Infinity, -Infinity, "5", "", 10n, undefined, {}, [], true, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => v.moneyInput(bad), code("INVALID_AMOUNT"), String(bad));
  }
});

test("widgetInput: identity, clock, money; health and toasts are locked", () => {
  for (const ok of ["identity", "clock", "money"]) assert.equal(v.widgetInput(ok), ok);
  for (const locked of ["health", "toasts"]) assert.throws(() => v.widgetInput(locked), code("WIDGET_LOCKED"), locked);
  for (const bad of ["Identity", "", "other", "__proto__", null, undefined, 1, {}, ["clock"]]) {
    assert.throws(() => v.widgetInput(bad), code("INVALID_WIDGET"), String(bad));
  }
});

test("ownerInput: 1-64 chars of A-Za-z0-9:_.-", () => {
  for (const ok of ["a", "ms-economy", "My.Res:owner_1", "A".repeat(64)]) assert.equal(v.ownerInput(ok), ok);
  for (const bad of ["", "A".repeat(65), "a b", "a/b", "a\n", "caf" + cp(0xE9), "a" + cp(0x200B), null, undefined, 5, {}, ["a"]]) {
    assert.throws(() => v.ownerInput(bad), code("INVALID_OWNER"), JSON.stringify(bad));
  }
});

test("constant lists are frozen and the widget lists are disjoint", () => {
  assert.ok(Object.isFrozen(v.HIDEABLE_WIDGETS) && Object.isFrozen(v.LOCKED_WIDGETS) && Object.isFrozen(v.NOTIFY_TYPES) && Object.isFrozen(v.HOUSES));
  assert.deepEqual(v.HIDEABLE_WIDGETS.filter(w => v.LOCKED_WIDGETS.includes(w)), []);
});
