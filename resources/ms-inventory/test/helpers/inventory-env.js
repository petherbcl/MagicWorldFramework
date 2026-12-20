"use strict";

// Shared fixture of the STORY-04.03 tests: the real service, hooks, catalog, handlers and export over a fake repository, fake ms-core /
// ms-character views and a fake clock. No database, no real timers.
const { createInventoryService } = require("../../server/inventory");
const { createHooks } = require("../../server/hooks");
const { createCatalog } = require("../../server/catalog");
const { createHandlers } = require("../../server/handlers");
const { createInventoryApi } = require("../../server/api");
const { validateItems } = require("../../server/items");

const BASE = validateItems([
  { name: "galleon", label: "Galeao", weight: 0, kind: "currency" },
  { name: "potion", label: "Pocao", weight: 300 },
  { name: "letter", label: "Carta", weight: 20, stack: false },
  { name: "scroll", label: "Pergaminho", weight: 10 },
  { name: "scarf", label: "Cachecol", weight: 150, kind: "gear", native: { itemId: "Neck_1", slot: "Neck" } },
], { catalog: { get: () => ({ kind: "gear" }), has: () => true } });

const row = (key, kind, slots, maxWeight, items = [], extra = {}) => ({
  id: "50", key, kind, characterId: null, slots, maxWeight, items, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 3, ...extra,
});

function makeEnv({ ready = true, persistence = true, nativeCatalog = () => null, send = () => {} } = {}) {
  const state = { now: 1000000, players: new Map(), rows: new Map(), logs: [], ready, nudges: [], writable: null, changes: 0 };
  const logger = { error: line => state.logs.push(line) };
  const clock = () => state.now;
  const hooks = createHooks({ clock, logger });
  const catalog = createCatalog({ nativeCatalog, onChange: () => { state.changes += 1; } });
  catalog.setBase(BASE);
  state.changes = 0;
  const handlers = createHandlers();
  const repository = { async loadByKey(key) { const found = state.rows.get(key); return found ? structuredClone(found) : null; } };
  const core = { Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id) } };
  const characters = {
    isPlaying: id => state.players.has(id),
    getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId, firstName: "Aurelia", lastName: "Thornwood", house: "Slytherin" } : null),
  };
  const service = createInventoryService({
    repository, core, characters, clock, send, emit: () => {}, getDefinition: name => catalog.get(name), logger, hooks,
    persistence: persistence ? { markDirty: key => state.nudges.push(key), writable: () => state.writable } : null,
  });
  let current = service;
  const { api, releaseResource } = createInventoryApi({
    version: "0.1.0", isReady: () => state.ready, getService: () => current, core, characters, catalog, hooks, handlers, clock, logger,
  });
  async function join(playerId, characterId, { items = [], slots = 10, maxWeight = 5000 } = {}) {
    const sessionId = "70" + playerId;
    state.players.set(playerId, { sessionId, characterId });
    const key = "char:" + characterId;
    state.rows.set(key, row(key, "player", slots, maxWeight, items, { characterId }));
    const loaded = await service.loadInventory(key);
    if (!loaded.ok) throw new Error("load failed " + loaded.code);
    service.attachPlayer({ playerId, sessionId, characterId, key });
    return { playerId, sessionId, characterId, key };
  }
  const stash = (key = "stash:vault", items = [], maxWeight = 1000, slots = 5) => { state.rows.set(key, row(key, "stash", slots, maxWeight, items)); return key; };
  return { state, hooks, catalog, handlers, service, api, releaseResource, join, stash, setService: value => { current = value; } };
}
const item = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });

module.exports = { makeEnv, item, BASE, row };
