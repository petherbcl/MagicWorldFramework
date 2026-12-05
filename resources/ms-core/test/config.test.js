"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadConfig } = require("../server/config");

function envFile(t, content) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ms-core-env-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("ms-core-env-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, ".env"); fs.writeFileSync(file, content); return file;
}

test("resource env files support BOM, quoted values and comments", t => {
  const file = envFile(t, '\uFEFF# fixture\nMS_ALLOWLIST_FORM_URL="https://forms.example/a%23b"\nMS_ACCESS_POLL_SECONDS=7 # comment\n');
  const config = loadConfig({}, { envFile: file });
  assert.equal(config.formUrl, "https://forms.example/a%23b");
  assert.equal(config.accessPollMs, 7000);
});
test("host environment overrides the file without mutating the host object", t => {
  const file = envFile(t, "MS_SERVER_KEY=FromFile\nMS_ACCESS_POLL_SECONDS=7\n");
  const env = { MS_SERVER_KEY: "FromHost", MS_ACCESS_POLL_SECONDS: "2" };
  const config = loadConfig(env, { envFile: file });
  assert.equal(config.serverKey, "FromHost");
  assert.equal(config.accessPollMs, 2000);
  assert.deepEqual(Object.keys(env).sort(), ["MS_ACCESS_POLL_SECONDS", "MS_SERVER_KEY"]);
});
test("an explicit empty host variable is not silently replaced", t => {
  const file = envFile(t, "MS_SERVER_KEY=FromFile\n");
  assert.equal(loadConfig({ MS_SERVER_KEY: "" }, { envFile: file }).serverKey, "MagicSchoolRP");
});
test("a missing env file falls back to the supplied environment", t => {
  const file = envFile(t, ""); fs.unlinkSync(file);
  assert.equal(loadConfig({ MS_SERVER_KEY: "FromHost" }, { envFile: file }).serverKey, "FromHost");
  assert.equal(loadConfig({}, { envFile: file }).serverKey, "MagicSchoolRP");
});
test("explicit test environments do not import the operator's real env file", () => {
  assert.equal(loadConfig({}).serverKey, "MagicSchoolRP");
});
test("MS_CUSTOM_MENU defaults to true and accepts only exact true/false", () => {
  assert.equal(loadConfig({}).customMenu, true);
  assert.equal(loadConfig({ MS_CUSTOM_MENU: "true" }).customMenu, true);
  assert.equal(loadConfig({ MS_CUSTOM_MENU: "false" }).customMenu, false);
  for (const bad of ["1", "yes", "True", " true"]) assert.throws(() => loadConfig({ MS_CUSTOM_MENU: bad }), /Invalid MS_CUSTOM_MENU/);
});
test("MS_HIDE_NATIVE_MAP_ICONS defaults to false and accepts only exact true/false", () => {
  assert.equal(loadConfig({}).hideNativeMapIcons, false);
  assert.equal(loadConfig({ MS_HIDE_NATIVE_MAP_ICONS: "" }).hideNativeMapIcons, false);
  assert.equal(loadConfig({ MS_HIDE_NATIVE_MAP_ICONS: "true" }).hideNativeMapIcons, true);
  assert.equal(loadConfig({ MS_HIDE_NATIVE_MAP_ICONS: "false" }).hideNativeMapIcons, false);
  for (const bad of ["1", "yes", "True", " true"]) assert.throws(() => loadConfig({ MS_HIDE_NATIVE_MAP_ICONS: bad }), /Invalid MS_HIDE_NATIVE_MAP_ICONS/);
});
test("menu constants and the config are frozen", () => {
  const config = loadConfig({});
  assert.deepEqual(config.menu, { openMinIntervalMs: 300, ingressBurst: 6, ingressRefillMs: 500, closedBurst: 4, closedRefillMs: 500, refreshMs: 1000, maxOpenMs: 600000, hintDelayMs: 700, hintDurationMs: 6000 });
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.menu));
});
test("customMenu with pauseMenu disabled warns by code and does not block startup", () => {
  const warnings = [];
  const logger = { warn: message => warnings.push(message) };
  const config = loadConfig({ MS_DISABLED_GAME_MENUS: "pauseMenu" }, { logger });
  assert.equal(config.customMenu, true);
  assert.deepEqual(config.disabledGameMenus, ["pauseMenu"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /MENU_PAUSE_MENU_CONFLICT/);
  loadConfig({ MS_DISABLED_GAME_MENUS: "pauseMenu", MS_CUSTOM_MENU: "false" }, { logger });
  loadConfig({ MS_DISABLED_GAME_MENUS: "toolWheel" }, { logger });
  assert.equal(warnings.length, 1);
});
test("no MS_SQL_* or MS_DATABASE_* variable is read", () => {
  const source = fs.readFileSync(path.join(__dirname, "../server/config.js"), "utf8");
  assert.doesNotMatch(source, /MS_(SQL|DATABASE)_/);
  const config = loadConfig({ MS_SQL_URL: "postgres://x", MS_DATABASE_URL: "postgres://y" });
  assert.equal(JSON.stringify(config).includes("postgres://"), false);
});
test("required identifiers are parsed, deduplicated and validated", () => {
  assert.deepEqual(loadConfig({}).requiredIdentifiers, []);
  assert.deepEqual(loadConfig({ MS_REQUIRED_IDENTIFIERS: " discordId, steamId,discordId " }).requiredIdentifiers, [["discordId"], ["steamId"]]);
  assert.deepEqual(loadConfig({ MS_REQUIRED_IDENTIFIERS: "discordId,steamId | epicId,epicId|steamId" }).requiredIdentifiers, [["discordId"], ["steamId", "epicId"]]);
  assert.deepEqual(loadConfig({}).lockedMenuPages, []);
  assert.deepEqual(loadConfig({ MS_LOCKED_MENU_PAGES: " map, mail,map " }).lockedMenuPages, ["map", "mail"]);
  assert.deepEqual(loadConfig({ MS_LOCKED_MENU_PAGES: "" }).lockedMenuPages, []);
  assert.throws(() => loadConfig({ MS_LOCKED_MENU_PAGES: "map,nope" }), /MS_LOCKED_MENU_PAGES/);
  assert.deepEqual(loadConfig({}).population, { ambient: true, density: 1 });
  assert.deepEqual(loadConfig({ MS_AMBIENT_POPULATION: "false", MS_POPULATION_DENSITY: "0.5" }).population, { ambient: false, density: 0.5 });
  assert.throws(() => loadConfig({ MS_POPULATION_DENSITY: "2" }), /MS_POPULATION_DENSITY/);
  assert.throws(() => loadConfig({ MS_AMBIENT_POPULATION: "yes" }), /MS_AMBIENT_POPULATION/);
  assert.deepEqual(loadConfig({}).disabledGameMenus, []);
  assert.deepEqual(loadConfig({ MS_DISABLED_GAME_MENUS: " toolWheel,toolWheel" }).disabledGameMenus, ["toolWheel"]);
  assert.deepEqual(loadConfig({ MS_DISABLED_GAME_MENUS: "" }).disabledGameMenus, []);
  assert.throws(() => loadConfig({ MS_DISABLED_GAME_MENUS: "map" }), /MS_DISABLED_GAME_MENUS/);
  assert.throws(() => loadConfig({ MS_REQUIRED_IDENTIFIERS: "steamId||epicId" }), /MS_REQUIRED_IDENTIFIERS/);
  assert.throws(() => loadConfig({ MS_REQUIRED_IDENTIFIERS: "discordName" }), /MS_REQUIRED_IDENTIFIERS/);
  assert.throws(() => loadConfig({ MS_REQUIRED_IDENTIFIERS: "ip" }), /MS_REQUIRED_IDENTIFIERS/);
});
