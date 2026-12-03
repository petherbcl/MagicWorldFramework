"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Pure page logic (menu-ui-src/src/lib/*.mjs), loaded as ES modules from the CommonJS test runner.
const LIB = path.join(__dirname, "..", "menu-ui-src", "src", "lib");
const load = name => import(pathToFileURL(path.join(LIB, `${name}.mjs`)).href);
const NBSP = " ";

test("fmtNum groups with U+00A0, also from 4 digits", async () => {
  const { fmtNum, parseAmount } = await load("money");
  assert.equal(fmtNum(1234), `1${NBSP}234`);
  assert.equal(fmtNum(0), "0");
  assert.equal(fmtNum(999), "999");
  assert.equal(fmtNum(1250000), `1${NBSP}250${NBSP}000`);
  assert.equal(fmtNum(Number.NaN), "0");
  assert.deepEqual(parseAmount(null), { ok: true, amount: null });
  assert.deepEqual(parseAmount(-1), { ok: false });
  assert.deepEqual(parseAmount("5"), { ok: false });
});

test("durations", async () => {
  const { formatDuration, formatMinutes } = await load("duration");
  assert.equal(formatDuration(0), `menos de 1${NBSP}min`);
  assert.equal(formatDuration(59), `menos de 1${NBSP}min`);
  assert.equal(formatDuration(60), `1${NBSP}min`);
  assert.equal(formatDuration(3599), `59${NBSP}min`);
  assert.equal(formatDuration(463320), `128${NBSP}h${NBSP}42${NBSP}min`);
  assert.equal(formatMinutes(42), `42${NBSP}min`);
  assert.equal(formatMinutes(7722), `128${NBSP}h${NBSP}42${NBSP}min`);
  for (const bad of [-1, Number.NaN, Infinity, "5", null, undefined]) {
    assert.equal(formatDuration(bad), null);
    assert.equal(formatMinutes(bad), null);
  }
});

test("health state on the boundary values", async () => {
  const { healthState, describeHealth } = await load("healthState");
  assert.equal(healthState({ hp: 100, max: 100 }), "ok");
  assert.equal(healthState({ hp: 26, max: 100 }), "ok");
  assert.equal(healthState({ hp: 25, max: 100 }), "low");
  assert.equal(healthState({ hp: 11, max: 100 }), "low");
  assert.equal(healthState({ hp: 10, max: 100 }), "critical");
  assert.equal(healthState({ hp: 3, max: 30 }), "critical");
  assert.equal(healthState({ hp: 0, max: 100, downed: true }), "down");
  assert.equal(healthState({ hp: 50, max: 100, downed: true }), "down");
  assert.equal(healthState({ hp: 0, max: 100, downed: false }), "dead");
  assert.equal(healthState({ hp: 50, max: 100, dead: true }), "dead");
  assert.equal(healthState({ hp: 50, max: 0 }), "pending");
  assert.equal(healthState(null), "pending");
  assert.equal(healthState("x"), "pending");
  assert.equal(healthState({ hp: "5", max: 100 }), "pending");
  const protectedView = describeHealth({ hp: 5, max: 0 });
  assert.equal(protectedView.state, "pending");
  assert.equal(protectedView.ratio, 0);
  assert.equal(protectedView.meter, false);
  const view = describeHealth({ hp: 73, max: 100 });
  assert.equal(view.valueText, "73 de 100 pontos de vida");
  assert.equal(describeHealth({ hp: 20, max: 100 }).valueText, "20 de 100 pontos de vida, baixa");
  assert.equal(describeHealth({ hp: 80, max: 100, dead: true }).hp, 0);
  assert.equal(describeHealth({ hp: 500, max: 100 }).hp, 100);
});

test("role falls back to player", async () => {
  const { role, roleInfo } = await load("role");
  assert.equal(role("x"), "player");
  assert.equal(role("admin"), "admin");
  assert.equal(role("moderator"), "moderator");
  assert.equal(role("toString"), "player");
  assert.equal(role("__proto__"), "player");
  assert.equal(role(null), "player");
  assert.equal(role(undefined), "player");
  assert.equal(roleInfo("admin").label, "Administrador");
  assert.equal(roleInfo("zzz").label, "Jogador");
});

test("key label rule", async () => {
  const { isValidKeyLabel, formatKeyLabel } = await load("keys");
  for (const good of ["M", "ESC", "Enter", "Page Up", "1234567890123456"]) assert.equal(isValidKeyLabel(good), true, good);
  assert.equal(formatKeyLabel("  M "), "M");
  const bad = [
    "", "   ", "12345678901234567", "a\u0000b", "a\nb", "\tM", "a​b", "a‮b", "a⁦b", "﻿M",
    "---", "!!", 5, null, undefined, {}, "\ud800",
  ];
  for (const value of bad) assert.equal(isValidKeyLabel(value), false, JSON.stringify(value));
});

test("clock formats HH:MM and exports no date or season function", async () => {
  const clock = await load("clock");
  assert.equal(clock.formatClock({ h: 21, m: 45 }), "21:45");
  assert.equal(clock.formatClock({ h: 0, m: 5 }), "00:05");
  assert.equal(clock.formatClock({ h: 24, m: 0 }), null);
  assert.equal(clock.formatClock({ h: 1.5, m: 0 }), null);
  assert.equal(clock.formatClock(null), null);
  assert.equal(clock.formatClock("21:45"), null);
  for (const name of Object.keys(clock)) assert.doesNotMatch(name, /date|day|month|season|year|weather/i, name);
});

test("lastSession formats ISO or returns null", async () => {
  const { formatLastSession, parseLastSession } = await load("lastSession");
  const text = formatLastSession("2026-11-16T21:03:00.000Z", { timeZone: "UTC" });
  assert.equal(typeof text, "string");
  assert.match(text, /2026/);
  assert.match(text, /21:03/);
  assert.equal(text.includes(" "), false, "hard spaces only");
  assert.equal(parseLastSession("2026-11-16T21:03:00.000Z"), "2026-11-16T21:03:00.000Z");
  for (const bad of [null, undefined, "", "yesterday", "2026-13-40T99:00:00Z", "2026-11-16", 5, {}, "2026-02-30T10:00:00Z"]) {
    assert.equal(formatLastSession(bad), null, String(bad));
  }
});

test("normalizeState keeps valid data and empties the rest", async () => {
  const { normalizeState } = await load("normalizeState");
  const state = normalizeState({
    load: "ready",
    character: { name: "Harry Potter", house: "gryffindor" },
    account: { id: "1042", role: "hacker" },
    vitals: { health: { hp: 82, max: 100 }, money: 1250, clock: { h: 21, m: 45 } },
    playtime: { totalMinutes: 7722, sessionMinutes: 42 },
    stats: [{ id: "lastSession", value: "2026-11-28T21:03:11.000Z" }, { id: "unknown", value: "x" }, null, 5],
    actions: { map: { enabled: true, keyLabel: "M" }, settings: { enabled: false, reason: "LOCKED", keyLabel: "​" } },
    pauseKeyLabel: "ESC",
  });
  assert.equal(state.load, "ready");
  assert.deepEqual(state.character, { name: "Harry Potter", house: "gryffindor", year: null });
  assert.deepEqual(state.account, { id: "1042", role: "player" });
  assert.deepEqual(state.vitals, { health: { hp: 82, max: 100, downed: false, dead: false }, money: 1250, clock: "21:45" });
  assert.deepEqual(state.playtime, { totalMinutes: 7722, sessionMinutes: 42 });
  assert.equal(state.lastSession, "2026-11-28T21:03:11.000Z");
  assert.deepEqual(state.actions.map, { enabled: true, reason: null, keyLabel: "M" });
  assert.deepEqual(state.actions.settings, { enabled: false, reason: "BUSY", keyLabel: null });
  assert.equal(state.pauseKeyLabel, "ESC");
  assert.equal(Object.keys(state).includes("stats"), false, "unknown stat ids are never passed on");
});

test("normalizeState treats absent or null fields as explicit empties", async () => {
  const { normalizeState } = await load("normalizeState");
  const empty = normalizeState({ load: "error", character: null, account: null, vitals: { health: null, money: null, clock: null }, playtime: null });
  assert.equal(empty.load, "error");
  assert.equal(empty.character, null);
  assert.equal(empty.account, null);
  assert.deepEqual(empty.vitals, { health: null, money: null, clock: null });
  assert.equal(empty.playtime, null);
  assert.equal(empty.lastSession, null);
  assert.equal(empty.pauseKeyLabel, null);
  assert.equal(normalizeState({}).load, "loading");
  assert.equal(normalizeState({ load: "bogus" }).load, "loading");
  assert.deepEqual(normalizeState({ load: "ready", stats: [{ id: "lastSession", value: null }] }).lastSession, null);
  assert.equal(normalizeState({ load: "ready", character: { name: "x".repeat(66) } }).character.name, null);
  assert.equal(normalizeState({ load: "ready", account: { id: 1042 } }).account.id, "1042");
  assert.equal(normalizeState({ load: "ready", account: { id: "12a" } }).account.id, null);
});

test("normalizeState never throws, whatever the input", async () => {
  const { normalizeState } = await load("normalizeState");
  const hostile = {
    get load() { throw new Error("getter"); },
  };
  const proxy = new Proxy({}, { get() { throw new Error("proxy"); }, has() { throw new Error("proxy"); } });
  const circular = {}; circular.self = circular; circular.vitals = circular; circular.stats = [circular];
  const inputs = [
    undefined, null, 0, 1, -1, Number.NaN, "", "x", true, false, [], [1, 2], () => 1, Symbol("s"), 10n, hostile, proxy, circular,
    { vitals: 5 }, { vitals: { health: "x", money: "x", clock: "x" } }, { actions: 5 }, { actions: { map: null, settings: 3 } },
    { stats: "x" }, { stats: [{ id: "lastSession", value: 5 }] }, { character: [], account: [] }, { playtime: { totalMinutes: -5, sessionMinutes: Infinity } },
    Object.create(null), JSON.parse('{"__proto__":{"load":"ready"}}'),
  ];
  for (const input of inputs) {
    assert.doesNotThrow(() => normalizeState(input));
    const state = normalizeState(input);
    assert.ok(["ready", "loading", "error"].includes(state.load));
    assert.equal(typeof state.actions.map.enabled, "boolean");
  }
});
