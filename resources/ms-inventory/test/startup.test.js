"use strict";

// STORY-04.05: the startup gates (server/startup.js) and the catalog payload (server/catalogPayload.js). Fakes only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAndCheck, applyStarterKit, createTableGate } = require("../server/startup");
const { buildCatalog, withHouse, MAX_ROWS } = require("../server/catalogPayload");
const { createCatalog } = require("../server/catalog");
const { validateItems } = require("../server/items");

const NATIVE = { Back_002_Rare: "gear", Back_014_Basic: "gear", Outfit_002_Basic: "gear", BroomHouse: "mount" };
const nativeCatalog = {
  get: id => { const found = Object.keys(NATIVE).find(key => key.toLowerCase() === String(id).toLowerCase()); return found ? { itemId: found, kind: NATIVE[found] } : null; },
  has: id => Object.keys(NATIVE).some(key => key.toLowerCase() === String(id).toLowerCase()),
};
const config = (extra = {}) => ({ playerSlots: 10, playerWeight: 5000, starterKit: [], openKey: "i", interactDistance: 300, ...extra });
const load = items => () => ({ items: validateItems(items, { catalog: nativeCatalog }), nativeMap: Object.freeze([]), stashes: Object.freeze([]) });
const ITEMS = [{ name: "galleon", label: "Galeao", weight: 0, kind: "currency" }, { name: "potion", label: "Pocao", weight: 300 },
  { name: "robe", label: "Robe", weight: 900, kind: "gear", native: { itemId: "back_014_basic", slot: "Back" } }];
const run = (extra, items = ITEMS) => loadAndCheck({ nativeCatalog, catalog: createCatalog(), config: config(extra), load: load(items) });
const code = fn => { try { fn(); } catch (error) { return error.code; } return null; };

// ---- gate 1 and 2: definitions and the starter kit ----

test("the real data files load against a catalog that knows their native ids, and the base layer is set", () => {
  const catalog = createCatalog();
  const result = loadAndCheck({ nativeCatalog, catalog, config: config() });
  assert.equal(catalog.get("galleon").kind, "currency");
  assert.deepEqual(result.starterKit, []);
  assert.ok(Array.isArray(result.nativeMap) && Array.isArray(result.stashes));
});

test("a missing or throwing game catalog fails the load closed with a named code", () => {
  assert.equal(code(() => loadAndCheck({ nativeCatalog: null, catalog: createCatalog(), config: config() })), "CATALOG_UNAVAILABLE");
  assert.equal(code(() => run({}, [{ name: "robe", label: "Robe", weight: 1, kind: "gear", native: { itemId: "Nope_1", slot: "Back" } }])), "ITEM_NATIVE_UNKNOWN");
});

test("starter kit naming an unknown item fails closed at startup with a named code", () => {
  assert.equal(code(() => run({ starterKit: [{ name: "ghost", count: 1 }] })), "STARTER_KIT_ITEM_UNKNOWN");
  assert.equal(code(() => run({ starterKit: [{ name: "potion", count: 0 }] })), "STARTER_KIT_INVALID");
  assert.deepEqual(run({ starterKit: [{ name: "potion", count: 2 }] }).starterKit, [{ name: "potion", count: 2 }]);
});

test("a starter kit that does not fit an empty player inventory fails closed too (every new character would be refused otherwise)", () => {
  assert.equal(code(() => run({ starterKit: [{ name: "potion", count: 100 }] })), "STARTER_KIT_DOES_NOT_FIT"); // 30 kg in a 5 kg inventory
  assert.equal(code(() => run({ starterKit: [{ name: "robe", count: 11 }], playerWeight: 100000 })), "STARTER_KIT_DOES_NOT_FIT"); // 11 gear rows in 10 slots
  assert.equal(run({ starterKit: [{ name: "robe", count: 2 }, { name: "galleon", count: 9 }] }).starterKit.length, 2);
});

test("applyStarterKit uses the container rules: gear never stacks, a stackable item stacks", () => {
  const { createContainer } = require("../server/container");
  const catalog = createCatalog();
  loadAndCheck({ nativeCatalog, catalog, config: config(), load: load(ITEMS) });
  const container = createContainer({ kind: "player", slots: 10, maxWeight: 5000, getDefinition: name => catalog.get(name), now: () => 1 });
  assert.deepEqual(applyStarterKit(container, [{ name: "robe", count: 2 }, { name: "potion", count: 3 }]), { ok: true });
  assert.deepEqual(container.items().map(row => [row.slot, row.name, row.count]), [[1, "robe", 1], [2, "robe", 1], [3, "potion", 3]]);
  assert.equal(applyStarterKit(container, [{ name: "ghost", count: 1 }]).ok, false);
});

// ---- gate 3: the tables ----

test("the table gate creates the tables once the database is ready, stays open, and runs onReady once", async () => {
  let ready = false, calls = 0, opened = 0;
  const gate = createTableGate({ repository: { createTables: async () => { calls += 1; } }, sqlReady: () => ready, onReady: () => { opened += 1; } });
  assert.equal(await gate.ensure(), false);
  assert.equal(calls, 0, "no attempt while ms-sql is not ready");
  assert.equal(gate.isOpen(), false);
  ready = true;
  const [a, b] = await Promise.all([gate.ensure(), gate.ensure()]);
  assert.deepEqual([a, b], [true, true]);
  assert.equal(calls, 1, "one createTables at a time");
  assert.equal(await gate.ensure(), true);
  assert.equal(calls, 1);
  assert.equal(opened, 1);
  assert.equal(gate.isOpen(), true);
});

test("a failing createTables is logged by its code only and retried on the next ensure", async () => {
  const logs = [];
  let attempts = 0;
  const gate = createTableGate({
    repository: { createTables: async () => { attempts += 1; if (attempts === 1) throw Object.assign(new Error("secret table detail"), { code: "MS_CHARACTER_SCHEMA_MISSING" }); } },
    sqlReady: () => true, logger: { error: line => logs.push(line) },
  });
  assert.equal(await gate.ensure(), false);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes("MS_CHARACTER_SCHEMA_MISSING"));
  assert.ok(!logs[0].includes("secret"));
  assert.equal(await gate.ensure(), true);
});

test("a cancelled gate never opens, even when createTables was already running", async () => {
  let release;
  const gate = createTableGate({ repository: { createTables: () => new Promise(resolve => { release = resolve; }) }, sqlReady: () => true });
  const pending = gate.ensure();
  gate.cancel();
  release();
  assert.equal(await pending, false);
  assert.equal(gate.isOpen(), false);
  assert.equal(await gate.ensure(), false);
  assert.throws(() => createTableGate({ repository: {}, sqlReady: () => true }), TypeError);
});

// ---- the catalog payload ----

const DEFINITIONS = validateItems([
  { name: "galleon", label: "Galeao", weight: 0, kind: "currency" },
  { name: "potion", label: "Pocao", description: "Cura.", weight: 300, rarity: "common", usable: true, actions: [{ id: "drink", label: "Beber" }] },
  { name: "hood", label: "Capuz", weight: 100, kind: "gear", hooded: true, native: { itemId: "Back_002_Rare", slot: "Back" } },
  { name: "cape", label: "Capa", weight: 100, kind: "gear", native: { itemId: "Back_014_Basic", slot: "Back" } },
  { name: "broom", label: "Vassoura", weight: 2500, kind: "mount", native: { itemId: "BroomHouse" } },
], { catalog: nativeCatalog });
const CONFIG = { openKey: "f6", interactDistance: 400 };

test("catalog payload: exactly hash, items, openKey and distances (no openKeyLabel), every value from the config", () => {
  const { payload, truncated } = buildCatalog(DEFINITIONS, CONFIG);
  assert.equal(truncated, false);
  assert.deepEqual(Object.keys(payload), ["hash", "items", "openKey", "distances"]);
  assert.equal(payload.openKey, "f6");
  assert.deepEqual(payload.distances, { interact: 400, give: 400, search: 400 });
  assert.ok(/^[0-9a-f]{64}$/.test(payload.hash));
  assert.equal(JSON.stringify(payload).includes("openKeyLabel"), false);
});

test("catalog rows: the plan 4.3 fields, gearSlot and hooded on gear only, rarity and description only when defined", () => {
  const { payload } = buildCatalog(DEFINITIONS, CONFIG);
  const by = name => payload.items.find(row => row.name === name);
  assert.deepEqual(by("potion"), { name: "potion", label: "Pocao", description: "Cura.", weight: 300, stack: true, kind: "item", image: "potion.webp", usable: true, actions: [{ id: "drink", label: "Beber" }], rarity: "common" });
  assert.deepEqual(by("galleon"), { name: "galleon", label: "Galeao", weight: 0, stack: true, kind: "currency", image: "galleon.webp", usable: false, actions: [] });
  assert.equal(by("hood").gearSlot, "Back");
  assert.equal(by("hood").hooded, true);
  assert.equal(by("cape").hooded, false);
  assert.equal(by("hood").stack, false);
  assert.equal("gearSlot" in by("broom") || "hooded" in by("broom"), false);
  assert.equal(Object.keys(by("hood")).includes("native"), false, "the native id is the server's business");
});

test("the catalog marks hooded gear and the flag is covered by the hash", () => {
  const flipped = validateItems([{ name: "hood", label: "Capuz", weight: 100, kind: "gear", hooded: false, native: { itemId: "Back_002_Rare", slot: "Back" } }], { catalog: nativeCatalog });
  const original = validateItems([{ name: "hood", label: "Capuz", weight: 100, kind: "gear", hooded: true, native: { itemId: "Back_002_Rare", slot: "Back" } }], { catalog: nativeCatalog });
  assert.notEqual(buildCatalog(flipped, CONFIG).payload.hash, buildCatalog(original, CONFIG).payload.hash);
});

test("the hash is stable for the same input and changes with the open key, a distance or an item", () => {
  const base = buildCatalog(DEFINITIONS, CONFIG).payload.hash;
  assert.equal(buildCatalog(DEFINITIONS, { ...CONFIG }).payload.hash, base);
  assert.notEqual(buildCatalog(DEFINITIONS, { ...CONFIG, openKey: "f7" }).payload.hash, base);
  assert.notEqual(buildCatalog(DEFINITIONS, { ...CONFIG, interactDistance: 401 }).payload.hash, base);
  assert.notEqual(buildCatalog(DEFINITIONS.slice(1), CONFIG).payload.hash, base);
});

test("house is per character: added for a known House only, and not part of the hash", () => {
  const { payload } = buildCatalog(DEFINITIONS, CONFIG);
  assert.equal(withHouse(payload, "Ravenclaw").house, "Ravenclaw");
  assert.equal(withHouse(payload, "Unaffiliated").house, "Unaffiliated");
  assert.equal(withHouse(payload, "Ravenclaw").hash, payload.hash);
  for (const house of [undefined, null, "", "gryffindor", "Gryffindor ", 5, {}]) assert.equal("house" in withHouse(payload, house), false);
  assert.equal("house" in payload, false, "the shared payload is never mutated");
});

test("a catalog larger than what the client accepts is cut and reported, and bad arguments throw", () => {
  const many = Array.from({ length: MAX_ROWS + 3 }, (_, i) => ({ ...DEFINITIONS[1], name: "item_" + i }));
  const { payload, truncated } = buildCatalog(many, CONFIG);
  assert.equal(truncated, true);
  assert.equal(payload.items.length, MAX_ROWS);
  assert.throws(() => buildCatalog(5, CONFIG), TypeError);
  assert.throws(() => buildCatalog([], { openKey: "i" }), TypeError);
});
