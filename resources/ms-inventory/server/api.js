"use strict";

// The frozen `Inventory` export (STORY-04.03; plan 4.1, P4). It wraps the primitives of the service (inventory.js) and the registries (catalog.js,
// hooks.js, handlers.js) in the members other resources call. Pure and injected like the rest: the ms-core / ms-character views, the live
// service (a getter, because main.js builds it after the export is registered), the readiness flag and the clock are parameters.
//
// Rules of every member (P4):
//   - It NEVER throws and never rejects: it returns { ok: true, ... } or { ok: false, code }. `code` is always a service code of server/codes.js
//     (an unexpected failure is INTERNAL_ERROR plus one throttled log line with the member name and an error code, never a value). The internal
//     `reason` of the service is dropped; wire codes are not part of the export.
//   - Order of checks: malformed arguments (INVALID_INPUT) -> called from inside a hook (BUSY, mutations only) -> service not ready (NOT_READY)
//     -> unknown item (UNKNOWN_ITEM) -> unknown target (UNKNOWN_INVENTORY) -> the service (refusals, VETOED, DATABASE_UNAVAILABLE, ...).
//   - Nothing returned is a live object: definitions are frozen copies, rows are copies, container handles never leave the service.
// Targets: a playerId (the character that player is playing; the inventory must be loaded, which the lifecycle of STORY-04.05 does) or the key of
// a stash, container or drop (loaded on demand when it is stored; creating one is STORY-04.12). A `char:` key is not a valid target: a player is
// always addressed through a live session.
// STORY-04.12: `registerStash` (a registry like the item catalog: it works before the service is ready and the stash goes when its resource stops)
// and `openInventory(playerId, key)` (a stash by key; the stash flow of stashes.js does the work).
// `prepare` (STORY-04.05) is reserved to ms-character: it works only for a character the Characters export confirms for that player.

const rules = require("./rules");
const { isServiceCode } = require("./codes");
const { kindOfKey } = require("./inventory");

const LOG_THROTTLE_MS = 60 * 1000;
const CHARACTER_ID = /^[1-9][0-9]{0,18}$/;
const TARGET_KINDS = Object.freeze(["stash", "container", "drop"]);

const fail = code => ({ ok: false, code });
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const publicCode = code => (isServiceCode(code) ? code : "INTERNAL_ERROR");
const refusal = result => fail(publicCode(result && result.code));
const isPlayerId = value => isInt(value, 0, Number.MAX_SAFE_INTEGER);
const isStoredKey = value => typeof value === "string" && TARGET_KINDS.includes(kindOfKey(value));
const isTarget = value => isPlayerId(value) || isStoredKey(value);
const isSlot = value => isInt(value, 1, Number.MAX_SAFE_INTEGER) || rules.isGearSlot(value);
const optionalMetadata = value => value === undefined || isPlain(value);
const orderSlots = slots => [...slots].sort((a, b) => (typeof a === "number" && typeof b === "number" ? a - b : typeof a === "number" ? -1 : typeof b === "number" ? 1 : String(a).localeCompare(String(b))));

function createInventoryApi(deps = {}) {
  const { version, isReady, getService, core, characters, catalog, hooks, handlers, clock, logger = console } = deps;
  const getLifecycle = typeof deps.getLifecycle === "function" ? deps.getLifecycle : () => null; // the lifecycle is built by main.js after the export exists
  const getStashes = typeof deps.getStashes === "function" ? deps.getStashes : () => null; // the stash flow (STORY-04.12), built after the service
  const stashRegistry = deps.stashRegistry ?? null; // the definitions of the stashes (STORY-04.12); lives as long as the script
  // The member `isReady()` also asks whether the database is up right now (plan 4.1: ready = config valid, tables created, Sql.isReady()), so
  // ms-character takes its "present but not ready" path (D18) during an outage; the members below only need the service itself, because reads
  // and the open UI keep working while the database is down (degraded mode refuses the mutations by itself).
  const isAvailable = typeof deps.isAvailable === "function" ? deps.isAvailable : () => true;
  if (typeof version !== "string") throw new TypeError("version must be a string");
  for (const [name, fn] of [["isReady", isReady], ["getService", getService], ["clock", clock]]) if (typeof fn !== "function") throw new TypeError(`${name} must be a function`);
  if (!core || !core.Users || typeof core.Users.get !== "function" || typeof core.Users.isReady !== "function") throw new TypeError("core.Users.get and isReady must be functions");
  if (!characters || typeof characters.isPlaying !== "function" || typeof characters.getSelected !== "function") throw new TypeError("characters.isPlaying and getSelected must be functions");
  for (const [name, part, methods] of [["catalog", catalog, ["get", "all", "register", "removeResource"]], ["hooks", hooks, ["register", "removeResource", "running"]],
    ["handlers", handlers, ["registerUse", "registerAction", "removeResource"]]]) {
    if (!part || methods.some(method => typeof part[method] !== "function")) throw new TypeError(`${name} must provide ${methods.join(", ")}`);
  }

  const lastLog = new Map();
  function logThrottled(label, line) {
    let at;
    try { at = clock(); } catch { at = Date.now(); }
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a call */ }
  }
  const codeOf = error => {
    const candidate = error && (typeof error.code === "string" ? error.code : typeof error.name === "string" ? error.name : null);
    return candidate !== null && /^[A-Za-z0-9_]{1,48}$/.test(candidate) ? candidate : "UNKNOWN";
  };
  const unexpected = (member, error) => { logThrottled("api " + member, `[ms-inventory] Inventory.${member} failed unexpectedly: ${codeOf(error)}`); return fail("INTERNAL_ERROR"); };
  // The two wrappers that make "never throws" structural: nothing a member does can leave it as an exception or a rejection.
  const sync = (member, fn) => (...args) => { try { return fn(...args); } catch (error) { return unexpected(member, error); } };
  const asynchronous = (member, fn) => async (...args) => { try { return await fn(...args); } catch (error) { return unexpected(member, error); } };

  function liveService() {
    let ready = false;
    try { ready = isReady() === true; } catch { ready = false; }
    if (!ready) return null;
    const service = getService();
    return service || null;
  }

  // The inventory key of the character `playerId` is playing, or null (not in game, not ready, no selected character).
  function playerKey(playerId) {
    const session = core.Users.get(playerId);
    if (!session || typeof session.sessionId !== "string" || core.Users.isReady(playerId) !== true || characters.isPlaying(playerId) !== true) return null;
    const selected = characters.getSelected(playerId);
    const id = selected && selected.characterId;
    return typeof id === "string" && CHARACTER_ID.test(id) ? `char:${id}` : null;
  }

  // Runs `fn(service, key)` on the target. A player's inventory must already be in memory (the service answers UNKNOWN_INVENTORY otherwise); a
  // stored key is loaded first, and `withLoaded` re-validates after the await and runs `fn` synchronously, so nothing interleaves.
  async function onTarget(service, target, fn) {
    if (isPlayerId(target)) {
      const key = playerKey(target);
      return key === null ? fail("UNKNOWN_INVENTORY") : fn(service, key);
    }
    return service.withLoaded([{ key: target }], null, () => fn(service, target));
  }

  // The shared body of the target members: ready -> target -> service. `fn` returns the service result, `shape` maps an ok result to the public one.
  async function run(target, fn, shape) {
    const service = liveService();
    if (service === null) return fail("NOT_READY");
    const result = await onTarget(service, target, fn);
    return result && result.ok === true ? shape(result) : refusal(result);
  }
  const busy = () => hooks.running();

  // ---- catalog and registrations (work whether or not the inventory is ready: resources register while the server starts) ----

  const items = sync("items", () => ({ ok: true, items: catalog.all() }));
  const getItem = sync("getItem", name => {
    if (typeof name !== "string" || !rules.isValidItemName(name)) return fail("INVALID_INPUT");
    const definition = catalog.get(name);
    return definition ? { ok: true, item: definition } : fail("UNKNOWN_ITEM");
  });
  const registerItems = sync("registerItems", (resource, definitions) => { const result = catalog.register(resource, definitions); return result.ok ? { ok: true } : fail(publicCode(result.code)); });
  const registerUse = sync("registerUse", (resource, name, handler) => { const result = handlers.registerUse(resource, name, handler); return result.ok ? { ok: true } : fail(publicCode(result.code)); });
  const registerAction = sync("registerAction", (resource, name, actionId, handler) => {
    const result = handlers.registerAction(resource, name, actionId, handler);
    return result.ok ? { ok: true } : fail(publicCode(result.code));
  });
  const registerHook = sync("registerHook", (resource, event, handler, filter) => {
    const result = hooks.register(resource, event, handler, filter);
    return result.ok ? { ok: true, id: result.id } : fail(publicCode(result.code));
  });

  // Registers a stash for `resource` (a resource name; the id must start with its slug and an underscore, like an item name). The stash goes when
  // `resource` stops; the stored inventory stays in the database. `INVALID_INPUT` for any invalid or duplicate definition.
  const registerStash = sync("registerStash", (resource, definition) => {
    if (stashRegistry === null) return fail("NOT_READY");
    const result = stashRegistry.register(resource, definition);
    return result.ok ? { ok: true } : fail(publicCode(result.code));
  });

  // ---- mutations ----

  // Shows the stash `key` (`stash:<id>`) as the secondary of the player's inventory, opening it when closed. No distance check (a script calls
  // it); the roles, houses and `inventory.admin` rules apply, and so does the `open` hook. A personal stash opens the player's own.
  const openInventory = asynchronous("openInventory", async (playerId, key) => {
    if (!isPlayerId(playerId) || typeof key !== "string" || key.length > 96) return fail("INVALID_INPUT");
    if (liveService() === null) return fail("NOT_READY");
    const stashes = getStashes();
    if (!stashes) return fail("NOT_READY");
    const result = await stashes.openFor(playerId, key);
    return result && result.ok === true ? { ok: true } : refusal(result);
  });

  const addItem = asynchronous("addItem", (target, name, count, metadata, slot) => {
    if (!isTarget(target) || !rules.isValidItemName(name) || !rules.isValidCount(count) || !optionalMetadata(metadata) || (slot !== undefined && !isInt(slot, 1, Number.MAX_SAFE_INTEGER))) return fail("INVALID_INPUT");
    if (busy()) return fail("BUSY");
    return run(target, (service, key) => service.add(key, name, count, metadata, slot), result => ({ ok: true, slots: orderSlots(result.changed.map(change => change.slot)) }));
  });
  const removeItem = asynchronous("removeItem", (target, name, count, metadata, slot) => {
    if (!isTarget(target) || !rules.isValidItemName(name) || !rules.isValidCount(count) || !optionalMetadata(metadata) || (slot !== undefined && !isInt(slot, 1, Number.MAX_SAFE_INTEGER))) return fail("INVALID_INPUT");
    if (busy()) return fail("BUSY");
    return run(target, (service, key) => service.remove(key, name, count, { slot, metadata }), () => ({ ok: true }));
  });
  const setMetadata = asynchronous("setMetadata", (target, slot, metadata) => {
    if (!isTarget(target) || !isSlot(slot) || !isPlain(metadata)) return fail("INVALID_INPUT");
    if (busy()) return fail("BUSY");
    return run(target, (service, key) => service.setMetadata(key, slot, metadata), () => ({ ok: true }));
  });
  const setDurability = asynchronous("setDurability", (target, slot, value) => {
    if (!isTarget(target) || !isSlot(slot) || !rules.isDurabilityValue(value)) return fail("INVALID_INPUT");
    if (busy()) return fail("BUSY");
    return run(target, (service, key) => service.setDurability(key, slot, value), () => ({ ok: true }));
  });

  // ---- reads ----

  // { ok: true, canCarry: true } when the amount fits; otherwise the refusal ({ ok: false, code: NO_SPACE | TOO_HEAVY | ... }), the same as the service.
  const canCarry = asynchronous("canCarry", (target, name, count, metadata) => {
    if (!isTarget(target) || !rules.isValidItemName(name) || !rules.isValidCount(count) || !optionalMetadata(metadata)) return fail("INVALID_INPUT");
    return run(target, (service, key) => service.canCarry(key, name, count, metadata), () => ({ ok: true, canCarry: true }));
  });
  const count = asynchronous("count", (target, name, metadata) => {
    if (!isTarget(target) || !rules.isValidItemName(name) || !optionalMetadata(metadata)) return fail("INVALID_INPUT");
    return run(target, (service, key) => service.count(key, name, metadata), result => ({ ok: true, count: result.count }));
  });
  // `slots`: copies of the matching rows { slot, name, count, metadata }, ascending by slot.
  const search = asynchronous("search", (target, name, metadata) => {
    if (!isTarget(target) || !rules.isValidItemName(name) || !optionalMetadata(metadata)) return fail("INVALID_INPUT");
    return run(target, (service, key) => service.search(key, name, metadata), result => ({ ok: true, slots: result.slots }));
  });
  // `item`: a copy { slot, name, count, metadata } or null when the slot is empty.
  const getSlot = asynchronous("getSlot", (target, slot) => {
    if (!isTarget(target) || !isSlot(slot)) return fail("INVALID_INPUT");
    return run(target, (service, key) => service.getSlot(key, slot), result => ({ ok: true, item: result.item }));
  });
  // Synchronous: units of "galleon" in the player's inventory (the player must be in game with the inventory loaded).
  const getGalleons = sync("getGalleons", playerId => {
    if (!isPlayerId(playerId)) return fail("INVALID_INPUT");
    const service = liveService();
    if (service === null) return fail("NOT_READY");
    const key = playerKey(playerId);
    if (key === null) return fail("UNKNOWN_INVENTORY");
    const result = service.count(key, "galleon");
    return result.ok ? { ok: true, amount: result.count } : refusal(result);
  });

  // ms-character 0.10.0: { playerId, sessionId, characterId } -> { ok: true, rows } (the native mirror rows) or { ok: false, code }. NOT_READY
  // while the service is not ready; SESSION_MISMATCH when ms-core / Characters do not confirm that player, session and character.
  const prepare = asynchronous("prepare", async input => {
    if (!isPlain(input) || Object.keys(input).length !== 3 || !isPlayerId(input.playerId) || typeof input.sessionId !== "string" || typeof input.characterId !== "string" || !CHARACTER_ID.test(input.characterId)) return fail("INVALID_INPUT");
    if (liveService() === null) return fail("NOT_READY");
    const lifecycle = getLifecycle();
    if (!lifecycle) return fail("NOT_READY");
    const result = await lifecycle.prepare({ playerId: input.playerId, sessionId: input.sessionId, characterId: input.characterId });
    return result && result.ok === true ? { ok: true, rows: result.rows } : refusal(result);
  });

  const api = Object.freeze({
    version,
    isReady: () => { try { return isReady() === true && isAvailable() === true; } catch { return false; } },
    items, getItem, registerItems, registerUse, registerAction, registerHook, registerStash,
    addItem, removeItem, canCarry, count, search, getSlot, setMetadata, setDurability, getGalleons, openInventory, prepare,
  });

  // The resourceStop of `resource`: everything it registered goes (items, hooks, use handlers, actions). Never throws; main.js calls it.
  function releaseResource(resource) {
    let removed = 0;
    for (const [label, part] of [["catalog", catalog], ["hooks", hooks], ["handlers", handlers], ["stashes", stashRegistry]]) {
      if (part === null) continue;
      try { removed += part.removeResource(resource) || 0; } catch (error) { unexpected("release " + label, error); }
    }
    return removed;
  }

  return Object.freeze({ api, releaseResource });
}

module.exports = { createInventoryApi, TARGET_KINDS };
