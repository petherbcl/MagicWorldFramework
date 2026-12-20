"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadConfig, validateStarterKit, InventoryConfigError, LIMITS } = require("../server/config");

const SERVER = path.join(__dirname, "..", "server");
// envFile: null = never read a real .env, so the tests do not depend on the machine.
const load = (env = {}) => loadConfig(env, { envFile: null });
const codeOf = (env) => { try { load(env); } catch (error) { return error; } return null; };
const expectCode = (env, code) => {
  const error = codeOf(env);
  assert.ok(error instanceof InventoryConfigError, `expected ${code} for ${JSON.stringify(env)}, got ${error}`);
  assert.equal(error.code, code);
  return error;
};

const DEFAULT_MESH = "/Game/Environment/Hogwarts/Meshes/Props/SM_HW_DAO_JewelryBox_A.SM_HW_DAO_JewelryBox_A";

test("defaults: an empty environment gives the documented values and a frozen result", () => {
  const config = load({});
  assert.equal(config.playerSlots, 50);
  assert.equal(config.playerWeight, 30000);
  assert.equal(config.dropTtlMinutes, 60);
  assert.equal(config.dropMax, 300);
  assert.equal(config.dropModel, DEFAULT_MESH);
  assert.equal(DEFAULT_MESH.length, 85);
  assert.equal(config.deathMode, "none");
  assert.deepEqual(config.starterKit, []);
  assert.equal(config.interactDistance, 300);
  assert.equal(config.logRetentionDays, 90);
  assert.equal(config.openKey, "i");
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.starterKit), true);
});

test("empty and blank values mean the default", () => {
  const blank = { MS_INVENTORY_PLAYER_SLOTS: "", MS_INVENTORY_DEATH_MODE: "  ", MS_INVENTORY_OPEN_KEY: " ", MS_INVENTORY_STARTER_KIT: "", MS_INVENTORY_DROP_MODEL: " " };
  const config = load(blank);
  assert.equal(config.playerSlots, 50);
  assert.equal(config.deathMode, "none");
  assert.equal(config.openKey, "i");
  assert.deepEqual(config.starterKit, []);
  assert.equal(config.dropModel, DEFAULT_MESH);
});

test("config.limits is the hardcoded per-player bucket { burst: 10, refillMs: 500 } and cannot be set from the environment (ruling 13)", () => {
  const config = load({ MS_INVENTORY_LIMITS: "1", MS_INVENTORY_BURST: "1", MS_INVENTORY_REFILL_MS: "1" });
  assert.deepEqual(config.limits, { burst: 10, refillMs: 500 });
  assert.equal(Object.isFrozen(config.limits), true);
  assert.equal(config.limits, LIMITS);
  assert.ok(Number.isInteger(config.limits.burst) && config.limits.burst >= 1);
  assert.ok(Number.isFinite(config.limits.refillMs) && config.limits.refillMs > 0);
});

test("the limits feed the controller (the real consumer) without error", () => {
  const { createController } = require("../server/controller");
  const controller = createController({ routes: {}, limits: load({}).limits, core: {}, characters: {}, isReady: () => false, send() {}, notify() {} });
  assert.equal(typeof controller.handle, "function");
});

const RANGES = [
  // variable, config key, code, min, max, default
  ["MS_INVENTORY_PLAYER_SLOTS", "playerSlots", "PLAYER_SLOTS_INVALID", 10, 100, 50],
  ["MS_INVENTORY_PLAYER_WEIGHT", "playerWeight", "PLAYER_WEIGHT_INVALID", 1, 2147483647, 30000],
  ["MS_INVENTORY_DROP_TTL_MINUTES", "dropTtlMinutes", "DROP_TTL_INVALID", 1, 10080, 60],
  ["MS_INVENTORY_DROP_MAX", "dropMax", "DROP_MAX_INVALID", 10, 2000, 300],
  ["MS_INVENTORY_DROP_PLAYER_MAX", "dropPlayerMax", "DROP_PLAYER_MAX_INVALID", 1, 100, 10],
  ["MS_INVENTORY_INTERACT_DISTANCE", "interactDistance", "INTERACT_DISTANCE_INVALID", 100, 1000, 300],
  ["MS_INVENTORY_LOG_RETENTION_DAYS", "logRetentionDays", "LOG_RETENTION_INVALID", 7, 3650, 90],
];

for (const [variable, key, code, min, max, fallback] of RANGES) {
  test(`${variable}: both edges of ${min}..${max} are enforced, default ${fallback}`, () => {
    assert.equal(load({})[key], fallback);
    assert.equal(load({ [variable]: String(min) })[key], min);
    assert.equal(load({ [variable]: String(max) })[key], max);
    assert.equal(load({ [variable]: ` ${fallback} ` })[key], fallback, "surrounding spaces are trimmed");
    expectCode({ [variable]: String(min - 1) }, code);
    expectCode({ [variable]: String(max + 1) }, code);
    for (const bad of ["abc", "1.5", "-1", "+5", "1e2", "0x10", "1 2", "NaN", "Infinity", "99999999999999999999"]) expectCode({ [variable]: bad }, code);
  });
}

test("the named error carries the variable name but never the value", () => {
  const error = expectCode({ MS_INVENTORY_PLAYER_SLOTS: "9" }, "PLAYER_SLOTS_INVALID");
  assert.ok(error.message.includes("MS_INVENTORY_PLAYER_SLOTS"));
  assert.ok(!error.message.includes("9") || error.message === "PLAYER_SLOTS_INVALID: MS_INVENTORY_PLAYER_SLOTS");
  const secret = expectCode({ MS_INVENTORY_DEATH_MODE: "hunter2-secret" }, "DEATH_MODE_INVALID");
  assert.ok(!secret.message.includes("hunter2"));
});

test("death mode accepts none, galleons and all, and rejects anything else", () => {
  for (const mode of ["none", "galleons", "all"]) assert.equal(load({ MS_INVENTORY_DEATH_MODE: mode }).deathMode, mode);
  assert.equal(load({ MS_INVENTORY_DEATH_MODE: " ALL " }).deathMode, "all");
  for (const bad of ["everything", "nothing", "none,all", "galleon"]) expectCode({ MS_INVENTORY_DEATH_MODE: bad }, "DEATH_MODE_INVALID");
});

test("drop model: unset or empty means the default (ruling 4.13-7), 256 characters pass, 257 and control characters fail", () => {
  assert.equal(load({}).dropModel, DEFAULT_MESH);
  assert.equal(load({ MS_INVENTORY_DROP_MODEL: "" }).dropModel, DEFAULT_MESH);
  assert.equal(load({ MS_INVENTORY_DROP_MODEL: "/Game/Props/Bag.Bag" }).dropModel, "/Game/Props/Bag.Bag");
  const edge = "/" + "a".repeat(255);
  assert.equal(edge.length, 256);
  assert.equal(load({ MS_INVENTORY_DROP_MODEL: edge }).dropModel, edge);
  expectCode({ MS_INVENTORY_DROP_MODEL: edge + "a" }, "DROP_MODEL_INVALID");
  expectCode({ MS_INVENTORY_DROP_MODEL: "/Game/a\u0000b" }, "DROP_MODEL_INVALID");
  expectCode({ MS_INVENTORY_DROP_MODEL: "/Game/a‮b" }, "DROP_MODEL_INVALID");
});

test("starter kit: valid kit, empty, and the bounds of entries and counts", () => {
  const one = JSON.stringify([{ name: "galleon", count: 100 }, { name: "potion_heal", count: 2 }]);
  assert.deepEqual(load({ MS_INVENTORY_STARTER_KIT: one }).starterKit, [{ name: "galleon", count: 100 }, { name: "potion_heal", count: 2 }]);
  assert.deepEqual(load({ MS_INVENTORY_STARTER_KIT: "[]" }).starterKit, []);
  const entries = n => Array.from({ length: n }, (_, i) => ({ name: "item_" + i, count: 1 }));
  assert.equal(load({ MS_INVENTORY_STARTER_KIT: JSON.stringify(entries(16)) }).starterKit.length, 16);
  expectCode({ MS_INVENTORY_STARTER_KIT: JSON.stringify(entries(17)) }, "STARTER_KIT_INVALID");
  assert.equal(load({ MS_INVENTORY_STARTER_KIT: JSON.stringify([{ name: "galleon", count: 1 }, { name: "galleon", count: 999999999 }]) }).starterKit[1].count, 999999999);
  for (const count of [0, 1000000000, -1, 1.5, "5", null]) expectCode({ MS_INVENTORY_STARTER_KIT: JSON.stringify([{ name: "galleon", count }]) }, "STARTER_KIT_INVALID");
  const config = load({ MS_INVENTORY_STARTER_KIT: one });
  assert.equal(Object.isFrozen(config.starterKit[0]), true);
});

test("starter kit: invalid JSON, wrong shapes, unknown keys and bad names fail closed", () => {
  const bad = [
    "not json", "{", "{}", "null", "5", '"x"', "[null]", "[5]", "[[]]", '[{"name":"galleon"}]', '[{"count":1}]',
    '[{"name":"galleon","count":1,"extra":true}]', '[{"name":"Galleon","count":1}]', '[{"name":"1abc","count":1}]', '[{"name":"","count":1}]',
    '[{"name":"galleon","count":"1"}]', JSON.stringify([{ name: "a" + "b".repeat(48), count: 1 }]), JSON.stringify([{ name: 5, count: 1 }]),
    '[{"__proto__":{"x":1},"name":"galleon","count":1}]', "[" + '{"name":"galleon","count":1},'.repeat(200) + '{"name":"galleon","count":1}]',
  ];
  for (const raw of bad) expectCode({ MS_INVENTORY_STARTER_KIT: raw }, "STARTER_KIT_INVALID");
  assert.equal(load({ MS_INVENTORY_STARTER_KIT: JSON.stringify([{ name: "a" + "b".repeat(47), count: 1 }]) }).starterKit.length, 1);
});

test("validateStarterKit: a predicate that knows only galleon passes galleon and rejects ghost with a named code", () => {
  const has = name => name === "galleon";
  const good = [{ name: "galleon", count: 5 }];
  assert.deepEqual(validateStarterKit(good, has), good);
  assert.deepEqual(validateStarterKit([], has), []);
  assert.throws(() => validateStarterKit([{ name: "galleon", count: 5 }, { name: "ghost", count: 1 }], has), error => error instanceof InventoryConfigError && error.code === "STARTER_KIT_ITEM_UNKNOWN");
  assert.throws(() => validateStarterKit([{ name: "ghost", count: 1 }], has), { code: "STARTER_KIT_ITEM_UNKNOWN" });
  // the shape is checked too, so a kit that did not come through loadConfig cannot slip through
  assert.throws(() => validateStarterKit([{ name: "galleon", count: 0 }], has), { code: "STARTER_KIT_INVALID" });
  assert.throws(() => validateStarterKit("galleon", has), { code: "STARTER_KIT_INVALID" });
  assert.throws(() => validateStarterKit(good, null), TypeError);
  // a truthy but non-true answer does not count as "exists"
  assert.throws(() => validateStarterKit(good, () => "yes"), { code: "STARTER_KIT_ITEM_UNKNOWN" });
});

test("open key: reserved, invalid, and accepted keys", () => {
  for (const key of ["f2", "f10", "3", "1", "4", "f1", "f4", "f9", "f11", "f12", "F10", "m", "p", "M"]) expectCode({ MS_INVENTORY_OPEN_KEY: key }, "KEY_RESERVED");
  for (const key of ["escape", "enter", "space", "tab", "ii", "5", "0", "f13", "f0", "-", "numpad", "ctrl+i", "a", "d", "e", "l", "q", "r", "s", "w"]) expectCode({ MS_INVENTORY_OPEN_KEY: key }, "KEY_INVALID");
  for (const key of ["f6", "f5", "f7", "f8", "i", "b", "z", "o", "numpad1", "num0"]) assert.equal(load({ MS_INVENTORY_OPEN_KEY: key }).openKey, key);
  assert.equal(load({ MS_INVENTORY_OPEN_KEY: " I " }).openKey, "i", "case and spaces are normalized");
  assert.equal(load({ MS_INVENTORY_OPEN_KEY: "F6" }).openKey, "f6");
});

function withEnvFile(content, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-inventory-config-"));
  const file = path.join(dir, ".env");
  try { if (content !== null) fs.writeFileSync(file, content); return run(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test(".env file is read, process env wins, and a missing file is fine", () => {
  withEnvFile("MS_INVENTORY_PLAYER_SLOTS=20\nMS_INVENTORY_DROP_MAX=40\n# comment\nMS_INVENTORY_OPEN_KEY=f6\n", file => {
    const fromFile = loadConfig({}, { envFile: file });
    assert.equal(fromFile.playerSlots, 20);
    assert.equal(fromFile.dropMax, 40);
    assert.equal(fromFile.openKey, "f6");
    const merged = loadConfig({ MS_INVENTORY_PLAYER_SLOTS: "70" }, { envFile: file });
    assert.equal(merged.playerSlots, 70, "process env prevails");
    assert.equal(merged.dropMax, 40, "the rest still comes from the file");
  });
  withEnvFile(null, file => assert.equal(loadConfig({}, { envFile: file }).playerSlots, 50));
});

test("an invalid value inside the .env file fails closed too, and a BOM and quotes are handled", () => {
  withEnvFile("MS_INVENTORY_PLAYER_SLOTS=9\n", file => assert.throws(() => loadConfig({}, { envFile: file }), { code: "PLAYER_SLOTS_INVALID" }));
  withEnvFile("﻿MS_INVENTORY_DROP_MODEL=\"/Game/x.x\"\nMS_INVENTORY_STARTER_KIT='[{\"name\":\"galleon\",\"count\":3}]'\n", file => {
    const config = loadConfig({}, { envFile: file });
    assert.equal(config.dropModel, "/Game/x.x");
    assert.deepEqual(config.starterKit, [{ name: "galleon", count: 3 }]);
  });
});

test("an unreadable env file (a directory) fails closed with ENV_FILE_UNREADABLE", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-inventory-config-"));
  try { assert.throws(() => loadConfig({}, { envFile: dir }), { code: "ENV_FILE_UNREADABLE" }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("loadConfig() with no arguments reads process.env and the resource's own .env (the real startup path)", () => {
  const touched = Object.keys(process.env).filter(name => name.startsWith("MS_INVENTORY_"));
  const saved = Object.fromEntries(touched.map(name => [name, process.env[name]]));
  for (const name of touched) delete process.env[name];
  try {
    process.env.MS_INVENTORY_DROP_MAX = "123";
    assert.equal(loadConfig().dropMax, 123);
  } finally {
    delete process.env.MS_INVENTORY_DROP_MAX;
    Object.assign(process.env, saved);
  }
});

test("the shipped .env.example documents every variable, with defaults that load cleanly", () => {
  const example = fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8");
  for (const name of ["PLAYER_SLOTS", "PLAYER_WEIGHT", "DROP_TTL_MINUTES", "DROP_MAX", "DROP_PLAYER_MAX", "DROP_MODEL", "DEATH_MODE", "STARTER_KIT", "INTERACT_DISTANCE", "LOG_RETENTION_DAYS", "OPEN_KEY"]) {
    assert.ok(new RegExp("^#? ?MS_INVENTORY_" + name + "=", "m").test(example), name + " must be in .env.example");
  }
  withEnvFile(example, file => assert.equal(loadConfig({}, { envFile: file }).playerSlots, 50)); // the file as shipped loads
  withEnvFile(example.replace(/^# ?(MS_INVENTORY_)/gm, "$1"), file => { // every variable uncommented with its example value also loads
    const config = loadConfig({}, { envFile: file });
    assert.equal(config.openKey, "i");
    assert.equal(config.deathMode, "none");
  });
});

test("no database configuration is read under server/ (PR-8)", () => {
  const banned = [["MS_SQL", "_"].join(""), ["MS_DATABASE", "_"].join(""), "DATABASE_URL", "postgres://", "postgresql://", "mysql://", "mariadb://"];
  for (const file of fs.readdirSync(SERVER).filter(name => name.endsWith(".js"))) {
    const text = fs.readFileSync(path.join(SERVER, file), "utf8");
    for (const word of banned) assert.ok(!text.includes(word), `${file} mentions ${word}`);
  }
});
