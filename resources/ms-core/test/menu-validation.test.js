"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { menuKeyLabel, menuAction, menuCloseReason, accountRole, menuName } = require("../server/validation");

test("menuKeyLabel accepts plain labels and returns them unchanged", () => {
  for (const label of ["M", "ESC", "F7", "Enter", "A".repeat(16)]) assert.equal(menuKeyLabel(label), label);
});

test("menuKeyLabel rejects everything else with null", () => {
  const rejected = [
    "", "   ", "A".repeat(17), "A\u0000B", "A\nB", "A\u007F", "A‮B", "A⁦B", "A⁩B",
    "A​B", "A‍B", "A⁠B", "A﻿B", "A\uD800B", "A\uDC00B", "--", "+", "\u{1F600}",
    undefined, null, 7, {}, ["M"],
  ];
  for (const value of rejected) assert.equal(menuKeyLabel(value), null, JSON.stringify(value));
});

test("menuKeyLabel rejects markup characters and keeps plain key names (SEC-05)", () => {
  for (const bad of ["*", "a**b", "`", "[M]", "<", ">", "a<b", "M*"]) assert.equal(menuKeyLabel(bad), null, bad);
  for (const good of ["ESC", "M", "F5", "Num 1", "Num+", "Ctrl+A"]) assert.equal(menuKeyLabel(good), good);
});

test("menuName fails closed on forbidden characters and keeps normal names (SEC-04)", () => {
  for (const bad of ["Ha\u202Erry", "Ha\u200Brry", "Ha\u0000rry", "Ha\uD800rry", "Ha\uDC00rry"]) assert.equal(menuName(bad, "Potter"), "", JSON.stringify(bad));
  assert.equal(menuName("Harry", "Po\u202Etter"), "");
  assert.equal(menuName("Zoë", "O'Brien-Müller"), "Zoë O'Brien-Müller");
});

test("menuKeyLabel counts characters, not UTF-16 units", () => {
  const letter = "\u{1D400}"; // astral letter: 2 UTF-16 units, 1 character
  assert.equal(menuKeyLabel(letter.repeat(16)), letter.repeat(16));
  assert.equal(menuKeyLabel(letter.repeat(17)), null);
  assert.equal(menuKeyLabel("\u{1F600}".repeat(2) + "A"), null, "emoji are outside the allowlist");
});

test("menuAction only accepts the exact map and settings", () => {
  assert.equal(menuAction("map"), "map");
  assert.equal(menuAction("settings"), "settings");
  for (const value of ["Map", "MAP", " map", "settings ", "", "close", null, undefined, 1, ["map"]]) assert.equal(menuAction(value), null);
});

test("menuCloseReason only accepts the client reasons", () => {
  for (const value of ["USER", "ACTION", "PAGE_FAILED", "CLIENT_ERROR", "WORLD_CHANGED"]) assert.equal(menuCloseReason(value), value);
  for (const value of ["TIMEOUT", "STOPPED", "SESSION_ENDED", "SESSION_LOST", "user", "", null, undefined, 3]) assert.equal(menuCloseReason(value), null);
});

test("accountRole picks the highest role and ignores houses", () => {
  assert.equal(accountRole(["player", "gryffindor", "admin"]), "admin");
  assert.equal(accountRole(["moderator", "slytherin"]), "moderator");
  assert.equal(accountRole(["admin", "moderator"]), "admin");
  assert.equal(accountRole(["gryffindor", "unaffiliated"]), "player");
  assert.equal(accountRole([]), "player");
  assert.equal(accountRole(undefined), "player");
  assert.equal(accountRole("admin"), "player");
});

test("menuName joins first and last name and cuts at 65 characters", () => {
  assert.equal(menuName("Harry", "Potter"), "Harry Potter");
  assert.equal(menuName("Harry", ""), "Harry");
  assert.equal(menuName(undefined, null), "");
  const long = menuName("A".repeat(40), "B".repeat(40));
  assert.equal(Array.from(long).length, 65);
  assert.equal(long, `${"A".repeat(40)} ${"B".repeat(24)}`);
  assert.equal(Array.from(menuName("\u{1F600}".repeat(70), "")).length, 65);
});
