"use strict";

// STORY-04.02: the messages the real service produces are accepted by the real client script's parsers (client/main.js, STORY-06.01), so the
// two sides agree on opened, update, result and closed. Fakes only; nothing here proves in-game behaviour.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createInventoryService } = require("../server/inventory");
const { createController } = require("../server/controller");
const { createRoutes } = require("../server/routes");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "client", "main.js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const DEFS = {
  potion: { name: "potion", kind: "item", stack: true, weight: 300 },
  scarf: { name: "scarf", kind: "gear", stack: false, weight: 150, native: { itemId: "Neck_1", slot: "Neck" } },
};
const row = (key, kind, slots, maxWeight, items, extra = {}) => ({ id: "5", key, kind, characterId: null, slots, maxWeight, items, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1, ...extra });

function clientHarness() {
  const handlers = {}, viewHandlers = {}, emitted = [], logs = [];
  const sandbox = {
    console: { log: line => logs.push(String(line)) }, setTimeout: () => 1, clearTimeout() {},
    Events: { on: (name, fn) => { handlers[name] = fn; }, emitServer() {} },
    Web: { createView: () => 1, destroyView: () => true, focusView: () => true, on: (id, name, fn) => { viewHandlers[name] = fn; }, emit: (id, name, payload) => { emitted.push([name, plain(payload)]); return true; } },
    Hud: { showPrompt() {}, hidePrompt() {} }, Key: { bind: () => true, unbind: () => true, getLabel: key => key.toUpperCase() }, Game: { areControlsLocked: () => false },
    World: {}, Exports: { get: () => undefined }, Date,
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: "client/main.js" });
  return { handlers, viewHandlers, emitted, logs };
}

test("opened, update, result and closed of the real service pass the real client parsers and reach the page unchanged", async () => {
  const client = clientHarness();
  const toClient = (name, body) => client.handlers[name](JSON.stringify(body)); // server -> client is a JSON string
  const players = new Map([[1, { sessionId: "701", characterId: "11" }]]);
  const rows = new Map([
    ["char:11", row("char:11", "player", 10, 5000, [{ slot: 1, name: "potion", count: 3, metadata: { label: "Poção forte" } }, { slot: 2, name: "scarf", count: 1, metadata: { durability: 90 } }], { characterId: "11", equipment: null })],
    ["stash:vault", row("stash:vault", "stash", 5, 5000, [{ slot: 1, name: "potion", count: 1, metadata: {} }])],
  ]);
  const sent = [];
  const service = createInventoryService({
    repository: { loadByKey: async key => (rows.has(key) ? structuredClone(rows.get(key)) : null) },
    core: { Users: { get: id => (players.has(id) ? { sessionId: players.get(id).sessionId } : null), isReady: id => players.has(id) } },
    characters: { isPlaying: id => players.has(id), getSelected: id => ({ characterId: players.get(id).characterId, firstName: "Aurelia", lastName: "Thornwood" }) },
    getDefinition: name => DEFS[name], clock: () => 1, emit() {}, persistence: { markDirty() {} }, logger: console,
    send: (playerId, name, body) => { const text = JSON.stringify(body); sent.push([name, text]); toClient(name, JSON.parse(text)); },
    selectSecondary: () => ({ key: "stash:vault", kind: "stash", label: "Cofre", spec: { create: true, slots: 5, maxWeight: 5000 } }),
  });
  await service.loadInventory("char:11");
  service.attachPlayer({ playerId: 1, sessionId: "701", characterId: "11", key: "char:11" });
  const controller = createController({
    routes: createRoutes({ service, notify() {} }), limits: { burst: 50, refillMs: 1000 }, core: { Users: { get: id => ({ sessionId: players.get(id).sessionId }), isReady: () => true } },
    characters: { isPlaying: () => true }, isReady: () => true, send: (player, name, body) => { sent.push([name, JSON.stringify(body)]); toClient(name, body); }, notify() {},
  });
  const player = { id: 1, connected: true };

  await controller.handle("ms-inventory:open", player, {});
  client.viewHandlers.ready(undefined); // the page mounted: the queue is flushed to it
  const opened = client.emitted.find(([name]) => name === "opened")[1];
  assert.equal(opened.player.label, "Aurelia Thornwood");
  assert.equal(opened.secondary.key, "stash:vault");
  assert.equal(opened.secondary.maxWeight, 5000);
  assert.deepEqual(opened.player.equipment, {});
  assert.ok(!client.logs.some(line => line.includes("malformed")), client.logs.join("\n"));

  const rev = opened.player.rev;
  await controller.handle("ms-inventory:move", player, { reqId: "a", from: { inv: "player", slot: 2 }, to: { inv: "equipment", slot: "Neck" }, count: 1, rev });
  await controller.handle("ms-inventory:move", player, { reqId: "b", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 1 }, count: 3, rev: rev + 1 });
  await controller.handle("ms-inventory:move", player, { reqId: "c", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 }, count: 1, rev: 1 }); // stale
  await controller.handle("ms-inventory:close", player, {});
  const names = client.emitted.map(([name]) => name);
  assert.deepEqual(names.filter(name => name !== "catalog"), ["opened", "update", "update", "result", "update", "update", "result", "result", "closed"]);
  const results = client.emitted.filter(([name]) => name === "result").map(([, body]) => body);
  assert.deepEqual(results, [{ reqId: "a", ok: true }, { reqId: "b", ok: true }, { reqId: "c", ok: false, code: "STALE" }]);
  const updates = client.emitted.filter(([name]) => name === "update").map(([, body]) => body);
  assert.deepEqual(updates.map(body => body.inv), ["player", "equipment", "secondary", "player"]);
  assert.deepEqual(updates[1].slots, [{ slot: "Neck", item: { name: "scarf", count: 1, metadata: { durability: 90 } } }]);
  assert.deepEqual(client.emitted.find(([name]) => name === "closed")[1], { reason: "CLOSED" });
  assert.ok(!client.logs.some(line => line.includes("malformed")), client.logs.join("\n"));
  assert.equal(sent.length, 9);
});

test("STORY-04.05: the catalog and the points of the real lifecycle pass the real client parsers; the client adds openKeyLabel itself (OP-2)", () => {
  const { loadAndCheck } = require("../server/startup");
  const { createCatalog } = require("../server/catalog");
  const { buildCatalog, withHouse } = require("../server/catalogPayload");
  const native = { get: id => ({ itemId: id, kind: /^(Back|Outfit)_/.test(id) ? "gear" : "mount" }), has: () => true };
  const catalog = createCatalog();
  loadAndCheck({ nativeCatalog: native, catalog, config: { playerSlots: 10, playerWeight: 5000, starterKit: [] } }); // the real data/items.js
  const client = clientHarness();
  const { payload } = buildCatalog(catalog.all(), { openKey: "f6", interactDistance: 450 });
  client.handlers["ms-inventory:catalog"](JSON.stringify(withHouse(payload, "Hufflepuff")));
  client.viewHandlers.ready(undefined);
  assert.ok(!client.logs.some(line => line.includes("malformed")), client.logs.join(" | "));
  const forwarded = client.emitted.find(([name]) => name === "catalog");
  assert.ok(forwarded, "the page received the catalog");
  assert.equal(forwarded[1].hash, payload.hash);
  assert.equal(forwarded[1].openKey, "f6");
  assert.equal(forwarded[1].openKeyLabel, "F6", "the label is derived on the client");
  assert.equal(forwarded[1].house, "Hufflepuff");
  assert.deepEqual(forwarded[1].distances, { interact: 450, give: 450, search: 450 });
  assert.equal(forwarded[1].items.length, catalog.all().length);
  // The rule that motivates the test: a server that sent openKeyLabel would be ignored whole by the client.
  const other = clientHarness();
  other.handlers["ms-inventory:catalog"](JSON.stringify({ ...payload, openKeyLabel: "F6" }));
  assert.ok(other.logs.some(line => line.includes("malformed ms-inventory:catalog")));
  client.handlers["ms-inventory:points"](JSON.stringify([]));
  assert.ok(!client.logs.some(line => line.includes("malformed")), "an empty points list is valid");
});
