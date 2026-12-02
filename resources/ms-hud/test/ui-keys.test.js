"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "keys.mjs")).href);

test("accepts the labels the game returns (story 06.02)", async () => {
  const { formatKeyLabel, isValidKeyLabel } = await load();
  for (const label of ["F7", "INSERT", "Enter", "F6", "PAGEUP", "Page Up", "NUMPAD0", "Numpad 0", "Mouse 1", "H", "7", "Ç", "ABCDEFGHIJKLMNOP"]) {
    assert.equal(formatKeyLabel(label), label, label);
    assert.equal(isValidKeyLabel(label), true);
  }
});

test("the length limit is 16 characters after trimming", async () => {
  const { formatKeyLabel } = await load();
  assert.equal(formatKeyLabel("A".repeat(16)), "A".repeat(16));
  assert.equal(formatKeyLabel("A".repeat(17)), null);
  assert.equal(formatKeyLabel("  F7  "), "F7", "surrounding spaces are trimmed");
  assert.equal(formatKeyLabel(` ${"A".repeat(16)} `), "A".repeat(16));
  assert.equal(formatKeyLabel(`${"A".repeat(15)}\u{1F600}`), `${"A".repeat(15)}\u{1F600}`, "counted in characters, not UTF-16 units");
  assert.equal(formatKeyLabel(`${"A".repeat(16)}\u{1F600}`), null);
});

test("rejects empty, blank, non-strings", async () => {
  const { formatKeyLabel } = await load();
  for (const value of ["", " ", "   ", "\u00A0", null, undefined, 7, {}, [], ["F7"], true]) assert.equal(formatKeyLabel(value), null, JSON.stringify(value));
});

test("rejects control, bidi and zero-width characters anywhere", async () => {
  const { formatKeyLabel } = await load();
  const bad = [
    "F\u00007", "F7\n", "\tF7", "F\r7", "F\u007F7", "F\u00857", // C0, C1, DEL
    "\u202EF7", "F7\u202C", "\u2066F7\u2069", "F\u200E7", "F\u200F7", "؜F7", // bidi
    "F\u200B7", "F\u200C7", "F\u200D7", "\u2060F7", "\uFEFFF7", "F­7", // zero width, joiners, BOM, soft hyphen
    "F\u20287", "F\u20297",
    "F\uD8007", "\uDC00F7", // lone surrogates
  ];
  for (const value of bad) assert.equal(formatKeyLabel(value), null, JSON.stringify(value));
});

test("needs at least one letter or digit", async () => {
  const { formatKeyLabel } = await load();
  for (const value of ["-", "+", "...", "!!", "___", "<>", "→", "\u{1F600}"]) assert.equal(formatKeyLabel(value), null, value);
  assert.equal(formatKeyLabel("-F"), "-F");
  assert.equal(formatKeyLabel("+1"), "+1");
  assert.equal(formatKeyLabel("À"), "À");
  assert.equal(formatKeyLabel("١"), "١", "any Unicode digit counts");
});

test("the label is NFC normalised", async () => {
  const { formatKeyLabel } = await load();
  assert.equal(formatKeyLabel("É"), "É");
});

test("hiddenHint builds the pt-PT sentence or nothing", async () => {
  const { hiddenHint } = await load();
  assert.equal(hiddenHint("F7"), "HUD oculto. Prime F7 para o mostrar.");
  assert.equal(hiddenHint(" INSERT "), "HUD oculto. Prime INSERT para o mostrar.");
  assert.equal(hiddenHint("A".repeat(16)), `HUD oculto. Prime ${"A".repeat(16)} para o mostrar.`);
  for (const value of ["", "  ", "A".repeat(17), "\u202EF7", "---", null, undefined, 5]) assert.equal(hiddenHint(value), null, String(value));
});

test("the module has no list of key names (no own table, U24)", async () => {
  const module = await load();
  assert.deepEqual(Object.keys(module).sort(), ["MAX_LABEL_LENGTH", "MIN_LABEL_LENGTH", "formatKeyLabel", "hiddenHint", "isValidKeyLabel"]);
});
