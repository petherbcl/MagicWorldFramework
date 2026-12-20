"use strict";

// Startup gates of ms-inventory (STORY-04.05; plan 4.5, 4.12 ruling 9). Pure and injected: the game catalog, the item catalog, the repository and
// the readiness probe are parameters, so only main.js touches ArcaneMP globals. Three gates must pass before the resource is "ready":
//   1. the definitions are loaded and valid (data/items.js, data/native-map.js, data/stashes.js against the game's InventoryCatalog),
//   2. the starter kit names existing items and fits an empty player inventory (fail closed, named code),
//   3. the tables exist (createTables under the ms-sql lock; only possible while ms-sql is ready, retried on ms-sql:ready).
// Gates 1 and 2 are deterministic, so a failure throws and the resource does not start (like an invalid config). Gate 3 depends on the database,
// which may simply not be up yet: it never throws, it reports and is retried (a database outage is not a reason to stop the resource).

const { loadDefinitions, ItemDefinitionError } = require("./items");
const { validateStarterKit, InventoryConfigError } = require("./config");
const { createContainer } = require("./container");

// Applies a starter kit to a container with the real container rules (stacking, one row per gear unit, slots, weight). Returns { ok } or the
// refusal of the container. It is the SAME function the lifecycle seeds a new character with and the startup dry run uses, so what the check
// accepts is exactly what a new character receives.
function applyStarterKit(container, kit) {
  for (const entry of kit) {
    const result = container.add(entry.name, entry.count);
    if (!result.ok) return result;
  }
  return { ok: true };
}

// Loads the data files into the item catalog and checks the starter kit. Throws an ItemDefinitionError / InventoryConfigError with a stable
// code. Returns { nativeMap, stashes, starterKit } (the native map and the stashes are kept for the stories that use them: 04.12, 04.14).
function loadAndCheck({ nativeCatalog, catalog, config, load = loadDefinitions, now = Date.now }) {
  const definitions = load({ catalog: nativeCatalog });
  catalog.setBase(definitions.items);
  const starterKit = validateStarterKit(config.starterKit, name => catalog.has(name));
  let fits = { ok: true };
  try {
    const dry = createContainer({ kind: "player", slots: config.playerSlots, maxWeight: config.playerWeight, getDefinition: name => catalog.get(name), now });
    fits = applyStarterKit(dry, starterKit);
  } catch { fits = { ok: false }; }
  if (!fits.ok) throw new InventoryConfigError("STARTER_KIT_DOES_NOT_FIT", "MS_INVENTORY_STARTER_KIT");
  return { nativeMap: definitions.nativeMap, stashes: definitions.stashes, starterKit };
}

// The table gate. `ensure()` resolves true once the tables exist (and stays true), false while ms-sql is not ready or createTables failed. At
// most one createTables runs at a time. `onReady` runs once, when the gate first opens. It never rejects.
function createTableGate({ repository, sqlReady, onReady = null, logger = console }) {
  if (!repository || typeof repository.createTables !== "function") throw new TypeError("repository.createTables must be a function");
  if (typeof sqlReady !== "function") throw new TypeError("sqlReady must be a function");
  let open = false;
  let running = null;
  let cancelled = false;
  async function attempt() {
    try { if (!sqlReady()) return false; } catch { return false; }
    try { await repository.createTables(); }
    catch (error) {
      const code = error && (error.code || error.kind || error.name);
      try { logger.error(`[ms-inventory] creating the tables failed (${typeof code === "string" && /^[A-Za-z0-9_]{1,48}$/.test(code) ? code : "UNKNOWN"}); the inventory stays not ready and retries when ms-sql is ready`); } catch { /* ignore */ }
      return false;
    }
    if (cancelled) return false;
    open = true;
    if (onReady) { try { onReady(); } catch { /* a listener must not break the gate */ } }
    return true;
  }
  return Object.freeze({
    ensure() {
      if (open) return Promise.resolve(true);
      if (cancelled) return Promise.resolve(false);
      if (running === null) running = attempt().finally(() => { running = null; });
      return running;
    },
    isOpen: () => open && !cancelled,
    cancel() { cancelled = true; },
  });
}

module.exports = { loadAndCheck, applyStarterKit, createTableGate, ItemDefinitionError };
