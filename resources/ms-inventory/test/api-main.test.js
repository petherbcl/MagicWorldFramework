"use strict";

// STORY-04.03: the wiring of the export in server/main.js, run in a vm sandbox with fake ArcaneMP globals (like main.test.js). Only the parts
// 04.03 owns: the export before the start, the registrations, the cleanup on another resource's stop and the hooks reaching the service.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SERVER = path.join(__dirname, "..", "server");
const SOURCE = fs.readFileSync(path.join(SERVER, "main.js"), "utf8");
const MEMBERS = ["version", "isReady", "items", "getItem", "registerItems", "registerUse", "registerAction", "registerHook", "registerStash",
  "addItem", "removeItem", "canCarry", "count", "search", "getSlot", "setMetadata", "setDurability", "getGalleons", "openInventory", "prepare"];

// The game's InventoryCatalog for the ids of data/items.js (the start of STORY-04.05 validates the real data files), canonical casing; `extra` adds ids.
const dataCatalog = (extra = {}) => {
  const kinds = { Back_002_Rare: "gear", Back_014_Basic: "gear", Outfit_002_Basic: "gear", BroomHouse: "mount", ...extra };
  const find = id => Object.keys(kinds).find(key => key.toLowerCase() === String(id).toLowerCase());
  return { get: id => (find(id) ? { itemId: find(id), kind: kinds[find(id)] } : null), has: id => Boolean(find(id)) };
};

function harness({ catalog = dataCatalog() } = {}) {
  const handlers = {}, registered = {}, logs = [], errors = [];
  const sandbox = {
    console: { log: (...a) => logs.push(a.join(" ")), error: (...a) => errors.push(a.join(" ")), warn() {} },
    Events: { on: (name, fn) => { handlers[name] = fn; }, onClient() {}, emit() {} },
    // STORY-04.13: ms-core's Commands export is the only one present (the start registers the chat commands through it); everything else is absent.
    Exports: { get: (resource, name) => (resource === "ms-core" && name === "Commands" ? { add: () => () => {} } : null), register: (name, value) => { registered[name] = value; return true; } },
    Chat: { sendToPlayer() {} },
    PlayerManager: { getById: () => null },
    setTimeout, clearTimeout,
    require: request => {
      if (request === "./config") return { loadConfig: () => ({ limits: { burst: 3, refillMs: 100000 }, playerSlots: 50, playerWeight: 30000, starterKit: [], openKey: "i", interactDistance: 300, dropTtlMinutes: 60, dropMax: 300 }) };
      return request.startsWith(".") ? require(path.join(SERVER, request)) : require(request);
    },
  };
  if (catalog !== undefined) sandbox.InventoryCatalog = catalog;
  vm.runInNewContext(SOURCE, sandbox, { filename: "server/main.js" });
  return { sandbox, handlers, registered, logs, errors, start: () => handlers.resourceStart("ms-inventory"), stop: () => handlers.resourceStop("ms-inventory"), stopOther: name => handlers.resourceStop(name), api: () => registered.Inventory };
}

test("the export is registered at start, frozen, with exactly the members of 04.03, and a failed start keeps it present", async () => {
  const h = harness();
  assert.equal(h.api(), undefined, "nothing is registered before resourceStart");
  await h.start();
  const api = h.api();
  assert.equal(Object.isFrozen(api), true);
  assert.deepEqual(Object.keys(api).sort(), [...MEMBERS].sort());
  assert.equal(typeof api.isReady(), "boolean");
  await h.stop();
  assert.equal(api.isReady(), false);
  assert.deepEqual(await api.addItem(1, "potion", 1), { ok: false, code: "NOT_READY" });
  assert.deepEqual(await api.count("stash:vault", "potion"), { ok: false, code: "NOT_READY" });
});

test("registrations survive until their own resource stops; stopping ms-inventory or another resource leaves the rest alone", async () => {
  const h = harness();
  await h.start();
  const api = h.api();
  assert.equal(api.registerItems("shop", [{ name: "shop_scarf", label: "Lenco", weight: 50, image: "shop_scarf.svg" }]).ok, true);
  assert.equal(api.registerItems("bank", [{ name: "bank_coin", label: "Moeda", weight: 1 }]).ok, true);
  assert.equal(api.registerHook("shop", "create", () => false).ok, true);
  assert.equal(api.registerUse("shop", "shop_scarf", () => true).ok, true);
  assert.equal(api.getItem("shop_scarf").ok, true);
  h.stopOther("shop");
  assert.deepEqual(api.getItem("shop_scarf"), { ok: false, code: "UNKNOWN_ITEM" });
  assert.equal(api.getItem("bank_coin").ok, true);
  assert.equal(api.registerUse("bank", "shop_scarf", () => true).ok, true, "the use handler of shop was dropped with it");
  assert.equal(api.registerHook("shop", "create", () => false).id > 1, true, "ids never repeat");
  h.stopOther("never-registered");
  assert.deepEqual(h.errors, ["[ms-inventory] the ms-sql export is unavailable (is ms-sql started?)"], "only the start-up notice about ms-sql, nothing from the release");
});

test("items can be registered before the service exists (resources start while ms-inventory is still starting)", async () => {
  const h = harness();
  await h.start();
  await h.stop();
  assert.equal(h.api().registerItems("shop", [{ name: "shop_a", label: "A", weight: 1 }]).ok, true);
});

test("a gear item is checked against the game's InventoryCatalog global, read lazily", async () => {
  const gear = { name: "shop_hat", label: "Chapeu", weight: 5, kind: "gear", native: { itemId: "Head_1", slot: "Head" } };
  const without = harness();
  await without.start();
  delete without.sandbox.InventoryCatalog; // the global is read on every call: once it is gone a gear item cannot be checked
  assert.deepEqual(without.api().registerItems("shop", [gear]), { ok: false, code: "NOT_READY" });
  const withCatalog = harness({ catalog: dataCatalog({ Head_1: "gear" }) });
  await withCatalog.start();
  assert.deepEqual(withCatalog.api().registerItems("shop", [gear]), { ok: true });
});

test("main.js wires the hooks registry into the service and builds the catalog, handlers and export from the new modules", () => {
  for (const needle of ['require("./hooks")', 'require("./catalog")', 'require("./handlers")', 'require("./api")', "createInventoryApi", "releaseResource(name)", "hooks, clock: Date.now"]) {
    assert.ok(SOURCE.includes(needle), needle);
  }
  assert.equal(SOURCE.includes("definitions.get"), false, "the old empty definitions map is gone");
});
