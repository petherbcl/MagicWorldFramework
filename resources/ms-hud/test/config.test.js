"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadConfig, LIMITS } = require("../server/config");

const load = (env = {}) => loadConfig(env, { envFile: null });
const code = expected => ({ name: "HudConfigError", code: expected });
const SERVER_DIR = path.join(__dirname, "..", "server");

test("defaults: keys f6/f7, nothing hidden, no role labels, frozen in depth", () => {
  const config = load();
  assert.deepEqual({ ...config.keys }, { edit: "f6", toggle: "f7" });
  assert.deepEqual([...config.nativeHide], []);
  assert.deepEqual([...config.nativeKeep], []);
  assert.deepEqual([...config.roleLabels], []);
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.keys) && Object.isFrozen(config.nativeHide) && Object.isFrozen(config.nativeKeep) && Object.isFrozen(config.roleLabels) && Object.isFrozen(config.limits));
  assert.ok(Object.isFrozen(config.limits.TOAST_DEFAULT_MS) && Object.isFrozen(config.limits.NOTIFY_BUCKET) && Object.isFrozen(config.limits.ERROR_BUCKET));
});
test("hardcoded constants match the plan", () => {
  assert.equal(LIMITS.MAX_MONEY, 999999999);
  assert.deepEqual({ ...LIMITS.TOAST_DEFAULT_MS }, { info: 5000, success: 4000, warning: 7000, error: 10000 });
  assert.equal(LIMITS.LOAD_TIMEOUT_MS, 2000);
  assert.equal(LIMITS.CLOCK_RESYNC_MS, 30000);
  assert.equal(LIMITS.OPEN_ACK_TIMEOUT_MS, 30000);
  assert.equal(LIMITS.ROLE_POLL_MS, 5000);
  assert.equal(load().limits, LIMITS);
});
test("empty values fall back to the default keys", () => {
  for (const env of [{ MS_HUD_EDIT_KEY: "", MS_HUD_TOGGLE_KEY: "" }, { MS_HUD_EDIT_KEY: "   ", MS_HUD_TOGGLE_KEY: "\t" }]) {
    assert.deepEqual({ ...load(env).keys }, { edit: "f6", toggle: "f7" });
  }
});
test("every allow-listed key is accepted, lower-cased and trimmed", () => {
  const keys = ["f5", "f6", "f7", "f8", "insert", "delete", "home", "end", "pageup", "pagedown"];
  for (let i = 0; i <= 9; i++) keys.push(`numpad${i}`, `num${i}`);
  for (const key of keys) assert.equal(load({ MS_HUD_EDIT_KEY: ` ${key.toUpperCase()} `, MS_HUD_TOGGLE_KEY: key === "f8" ? "f5" : "f8" }).keys.edit, key);
});
test("keys outside the allow-list throw KEY_INVALID", () => {
  for (const key of ["a", "1", "space", "enter", "tab", "up", "escape", "f0", "f13", "f05", "f 6", "numpad10", "num", "ctrl+f6", "f6,f7", "esc"]) {
    assert.throws(() => load({ MS_HUD_EDIT_KEY: key }), code("KEY_INVALID"), key);
    assert.throws(() => load({ MS_HUD_TOGGLE_KEY: key }), code("KEY_INVALID"), key);
  }
});
test("f1..f4 and f9..f12 throw KEY_RESERVED", () => {
  for (const key of ["f1", "f2", "f3", "f4", " F2 ", "f9", "f10", "f11", "f12", " F11 "]) {
    assert.throws(() => load({ MS_HUD_EDIT_KEY: key }), code("KEY_RESERVED"), key);
    assert.throws(() => load({ MS_HUD_TOGGLE_KEY: key }), code("KEY_RESERVED"), key);
  }
});
test("equal keys after lower-casing and trimming throw KEY_CONFLICT", () => {
  assert.throws(() => load({ MS_HUD_EDIT_KEY: "F6", MS_HUD_TOGGLE_KEY: " f6 " }), code("KEY_CONFLICT"));
  assert.throws(() => load({ MS_HUD_EDIT_KEY: "f7" }), code("KEY_CONFLICT")); // toggle defaults to f7
  assert.throws(() => load({ MS_HUD_TOGGLE_KEY: "f6" }), code("KEY_CONFLICT")); // edit defaults to f6
  assert.deepEqual({ ...load({ MS_HUD_EDIT_KEY: "f8", MS_HUD_TOGGLE_KEY: "num8" }).keys }, { edit: "f8", toggle: "num8" });
});
test("errors never carry configuration values", () => {
  assert.throws(() => load({ MS_HUD_EDIT_KEY: "secret-value" }), error => error.code === "KEY_INVALID" && !error.message.includes("secret-value"));
  assert.throws(() => load({ MS_HUD_NATIVE_HIDE: "a,\u0007b" }), error => !error.message.includes("a,"));
});

test("MS_HUD_NATIVE_HIDE: list, trim, dedupe, and * alone", () => {
  assert.deepEqual([...load({ MS_HUD_NATIVE_HIDE: " Health , Stamina,Health " }).nativeHide], ["Health", "Stamina"]);
  assert.deepEqual([...load({ MS_HUD_NATIVE_HIDE: "*" }).nativeHide], ["*"]);
  assert.deepEqual([...load({ MS_HUD_NATIVE_HIDE: " * " }).nativeHide], ["*"]);
  assert.deepEqual([...load({ MS_HUD_NATIVE_HIDE: "" }).nativeHide], []);
  assert.deepEqual([...load({ MS_HUD_NATIVE_HIDE: "x".repeat(64) }).nativeHide], ["x".repeat(64)]);
  const sixtyFour = Array.from({ length: 64 }, (_, i) => `g${i}`);
  assert.equal(load({ MS_HUD_NATIVE_HIDE: sixtyFour.join(",") }).nativeHide.length, 64);
});
test("MS_HUD_NATIVE_KEEP: exceptions to *, trim, dedupe", () => {
  const keep = value => [...load({ MS_HUD_NATIVE_HIDE: "*", MS_HUD_NATIVE_KEEP: value }).nativeKeep];
  assert.deepEqual(keep("Minimap"), ["Minimap"]);
  assert.deepEqual(keep(" Minimap , Reticles,Minimap "), ["Minimap", "Reticles"]);
  assert.deepEqual(keep(""), []);
  assert.deepEqual([...load({ MS_HUD_NATIVE_HIDE: "*" }).nativeKeep], []);
  assert.deepEqual([...load({ MS_HUD_NATIVE_KEEP: "" }).nativeKeep], []);
});

test("MS_HUD_NATIVE_KEEP fails closed with NATIVE_KEEP_INVALID", () => {
  const bad = (hide, keep) => assert.throws(() => load({ MS_HUD_NATIVE_HIDE: hide, MS_HUD_NATIVE_KEEP: keep }), code("NATIVE_KEEP_INVALID"), `${hide} / ${keep}`);
  bad(undefined, "Minimap");          // nothing hidden: an exception has no meaning
  bad("Health", "Minimap");           // a list of names to hide already says which ones
  bad("*", "Minimap,");               // stray comma
  bad("*", ",Minimap");
  bad("*", "*");                      // * is not a name
  bad("*", "Minimap");          // control character
  bad("*", "x".repeat(65));
  bad("*", Array.from({ length: 65 }, (_, i) => `G${i}`).join(","));
});

test("MS_HUD_NATIVE_HIDE invalid values throw NATIVE_HIDE_INVALID", () => {
  const cases = {
    "name over 64 chars": "x".repeat(65),
    "control character": "Health,Sta\u0007mina",
    "newline": "a\nb",
    "bidi override": "a‮b",
    "zero width": "a​b",
    "65 entries": Array.from({ length: 65 }, (_, i) => `g${i}`).join(","),
    "* mixed": "*,Health",
    "* mixed after": "Health,*",
    "empty entry": "Health,,Stamina",
    "trailing comma": "Health,",
  };
  for (const [label, value] of Object.entries(cases)) assert.throws(() => load({ MS_HUD_NATIVE_HIDE: value }), code("NATIVE_HIDE_INVALID"), label);
});

const role = (name, label) => ({ role: name, label });
test("MS_HUD_ROLE_LABELS: valid list keeps its order, frozen entries, NFC labels", () => {
  const config = load({ MS_HUD_ROLE_LABELS: JSON.stringify([role("admin", "Administrador"), role("moderator", " Moderador "), role("a-b_9", "é")]) });
  assert.deepEqual(config.roleLabels.map(item => ({ ...item })), [role("admin", "Administrador"), role("moderator", "Moderador"), role("a-b_9", "é")]);
  assert.ok(config.roleLabels.every(item => Object.isFrozen(item)));
  assert.deepEqual([...load({ MS_HUD_ROLE_LABELS: "[]" }).roleLabels], []);
  assert.deepEqual([...load({ MS_HUD_ROLE_LABELS: "" }).roleLabels], []);
  assert.equal(load({ MS_HUD_ROLE_LABELS: JSON.stringify([role("r".repeat(32), "L".repeat(16))]) }).roleLabels.length, 1);
  assert.equal(load({ MS_HUD_ROLE_LABELS: JSON.stringify(Array.from({ length: 16 }, (_, i) => role(`r${i}`, "x"))) }).roleLabels.length, 16);
});
test("MS_HUD_ROLE_LABELS invalid values throw ROLE_LABELS_INVALID", () => {
  const list = items => JSON.stringify(items);
  const cases = {
    "invalid JSON": "[{",
    "not an array": list({ role: "a", label: "b" }),
    "null": "null",
    "duplicate role": list([role("admin", "A"), role("admin", "B")]),
    "uppercase role": list([role("Admin", "A")]),
    "empty role": list([role("", "A")]),
    "role with space": list([role("a b", "A")]),
    "role over 32 chars": list([role("r".repeat(33), "A")]),
    "label over 16 chars": list([role("a", "L".repeat(17))]),
    "empty label": list([role("a", "")]),
    "blank label": list([role("a", "   ")]),
    "label with control character": list([role("a", "A\u0007B")]),
    "label with newline": list([role("a", "A\nB")]),
    "label with bidi override": list([role("a", "A‮B")]),
    "label not a string": list([{ role: "a", label: 5 }]),
    "role not a string": list([{ role: 5, label: "A" }]),
    "17 entries": list(Array.from({ length: 17 }, (_, i) => role(`r${i}`, "x"))),
    "entry not an object": list(["admin"]),
    "entry is an array": list([["a", "b"]]),
    "entry null": list([null]),
    "missing label": list([{ role: "a" }]),
    "extra key": list([{ role: "a", label: "b", color: "red" }]),
    "too large": list([role("a", "x")]) + " ".repeat(5000),
  };
  for (const [label, value] of Object.entries(cases)) assert.throws(() => load({ MS_HUD_ROLE_LABELS: value }), code("ROLE_LABELS_INVALID"), label);
});

test("the .env.example defaults are valid and match the documented defaults", () => {
  const config = loadConfig({}, { envFile: path.join(__dirname, "..", ".env.example") });
  assert.deepEqual({ ...config.keys }, { edit: "f6", toggle: "f7" });
  assert.deepEqual([...config.nativeHide], []);
  assert.deepEqual([...config.roleLabels], []);
});
test("the .env.example commented role example is valid when uncommented", () => {
  const line = fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8").split(/\r?\n/).find(item => item.startsWith("# MS_HUD_ROLE_LABELS="));
  assert.ok(line);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ms-hud-env-")), ".env");
  try {
    fs.writeFileSync(file, line.slice(2) + "\n");
    assert.deepEqual(loadConfig({}, { envFile: file }).roleLabels.map(item => item.role), ["admin", "moderator"]);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});
test("process env overrides the .env file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-hud-env-"));
  const file = path.join(dir, ".env");
  try {
    fs.writeFileSync(file, "MS_HUD_EDIT_KEY=f5\nMS_HUD_TOGGLE_KEY=f8\nMS_HUD_NATIVE_HIDE=Health\n");
    assert.deepEqual({ ...loadConfig({}, { envFile: file }).keys }, { edit: "f5", toggle: "f8" });
    const merged = loadConfig({ MS_HUD_EDIT_KEY: "f6", MS_HUD_NATIVE_HIDE: "*" }, { envFile: file });
    assert.deepEqual({ ...merged.keys }, { edit: "f6", toggle: "f8" });
    assert.deepEqual([...merged.nativeHide], ["*"]);
    fs.writeFileSync(file, "﻿MS_HUD_EDIT_KEY=f8\n");
    assert.equal(loadConfig({}, { envFile: file }).keys.edit, "f8");
    fs.writeFileSync(file, "MS_HUD_EDIT_KEY=f1\n");
    assert.throws(() => loadConfig({}, { envFile: file }), code("KEY_RESERVED"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test("a missing .env file is fine and an unreadable one fails closed", () => {
  assert.deepEqual({ ...loadConfig({}, { envFile: path.join(os.tmpdir(), "does-not-exist-ms-hud.env") }).keys }, { edit: "f6", toggle: "f7" });
  assert.throws(() => loadConfig({}, { envFile: os.tmpdir() }), code("ENV_FILE_UNREADABLE"));
});
test("no database variable is read: server/ never touches process.env, MS_SQL or MS_DATABASE", () => {
  const files = fs.readdirSync(SERVER_DIR, { recursive: true }).filter(name => name.endsWith(".js"));
  assert.ok(files.includes("config.js"));
  for (const name of files) {
    const source = fs.readFileSync(path.join(SERVER_DIR, name), "utf8");
    assert.equal(/MS_SQL|MS_DATABASE/.test(source), false, `${name} mentions a database variable`);
    // process.env may appear only as the default argument of loadConfig in config.js.
    const uses = source.match(/process\.env/g) || [];
    assert.equal(uses.length, name === "config.js" ? 2 : 0, `${name} process.env uses`);
  }
  const example = fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8");
  assert.equal(/^\s*MS_(SQL|DATABASE)_/m.test(example), false);
});
test("package.json matches the manifest of the plan", () => {
  const pkg = require("../package.json");
  assert.equal(pkg.version, "0.2.0");
  assert.equal(pkg.engines.node, ">=22.13.0");
  assert.deepEqual(pkg.mafiahub.resourceDependencies, ["ms-sql", "ms-core", "ms-character"]);
  assert.deepEqual(pkg.mafiahub.exports, ["Hud"]);
  assert.equal(pkg.mafiahub.errorBehavior, "stop");
  assert.deepEqual(pkg.devDependencies, { "@electric-sql/pglite": "0.5.16", "@electric-sql/pglite-socket": "0.2.19" });
});
