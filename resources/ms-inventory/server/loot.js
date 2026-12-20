"use strict";

// Native loot adoption (STORY-04.14; plan 4.13 rulings 5 and 6, 4.12 rulings 5 and 10; OP-12 as the user confirmed it on 2026-12-09). Pure and
// injected like drops.js: the service, the native map, the session views, the write gate, the game call (`adopt`, server/game.js), the
// placement, the system drop and the mirror's `retire` are parameters, so this file never touches ArcaneMP globals.
//
// `nativeDelta(player, delta)` is called by main.js from the playerInventoryNativeDelta handler, and the WHOLE decision runs in that one
// synchronous run, from memory only (no await, query or timer before the game call): the game drops an unadopted row in ~250 ms and a later
// call is STALE_NATIVE_DELTA. In order:
//   1. the delta is well formed, and its `itemId` is in data/native-map.js (case-insensitive). Anything else is FOREIGN (BroomDarkWizard1, the
//      rows the mirror causes...): not adopted, no item, no remove or replace; the native row vanishes by itself.
//   2. the player's inventory is active (this connection, the live ms-core session, the lifecycle's active record) and the service is not
//      degraded (the flush's write gate). Otherwise nothing is adopted and one throttled error is logged (OP-12; the player does not keep it).
//   3. there is somewhere to put it: the player inventory has room, or the player has a placement for a system drop. Otherwise not adopted.
//   4. the idempotency key playerId + sessionId + adoptionId was not seen (the adoptionId repeats across sessions); a repeat is a no-op.
//   5. `adopt(player, adoptionId, [<the mapped native id>])`: always an allowlist, built from the native map only.
// STORY-04.21 (SEC-02): `delta.change` is the client's claim, so it is bounded. A `change` above the entry's `maxPerDelta` (default 1) is refused
// before anything else (OVER_LIMIT, nothing adopted, throttled log), the loot-to-system-drop fallback is limited to one per character per drop
// window (RATE_LIMITED), and a delta that would take the player's session past the entry's mandatory `maxPerSession` is refused (OVER_QUOTA). Every
// credited adoption queues one `loot_adopt` audit row in the same synchronous step as the add (or as the system drop's commit).
// After the game answers (~3 ms): NATIVE_DELTA_NOT_FOUND (id already used) is a quiet no-op, NATIVE_DELTA_NOT_ALLOWED / STALE_NATIVE_DELTA
// (and any other code) one throttled error, nothing added. On success, after re-checking that the same inventory is still active, the mapped
// item is created (`change` x ratio units, the service's add, so the "create" veto hook runs); when it does not fit, the whole amount goes into
// a system drop at the player's feet (04.11: exempt from the 3 s rate and MS_INVENTORY_DROP_MAX, ruling 10). Then the adopted native row is
// queued for removal behind the mirror's own steps. Converted items are plain items: no stat of a native gear roll is carried over.
//
// Log lines carry the native id and the item name of the map (the operator's own ids), the game's code and nothing about the player.

const ADOPTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/; // observed "<sequence>-<n>" ("19-1"); the game validates the id itself
const NATIVE_ID_PATTERN = /^[A-Za-z0-9_]{1,128}$/;
const { PLAYER_RATE_MS } = require("./drops");

const COUNT_MAX = 999999999;
const MAX_IDS_PER_SESSION = 1024; // the oldest ids of a session are forgotten past this; the game itself answers a reused id NATIVE_DELTA_NOT_FOUND
const LOG_THROTTLE_MS = 60 * 1000;
// Refusals of the player inventory that mean "no room for it here": the converted amount goes into a system drop instead.
const ROOM_CODES = new Set(["NO_SPACE", "TOO_HEAVY", "SLOT_LOCKED"]);

const isFn = value => typeof value === "function";
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const codeText = code => (typeof code === "string" && /^[A-Za-z0-9_]{1,48}$/.test(code) ? code : "UNKNOWN");

function createLoot(deps = {}) {
  const { nativeMap, service, isActive, sessionOf, isConnected, writable, getDefinition, adopt, placement, systemDrop, retire, clock, logger = console } = deps;
  const isReady = isFn(deps.isReady) ? deps.isReady : () => true;
  if (!Array.isArray(nativeMap)) throw new TypeError("nativeMap must be the validated array of data/native-map.js");
  if (!service || !["viewOf", "canCarry", "add"].every(name => isFn(service[name]))) throw new TypeError("service must be the inventory service");
  for (const [name, fn] of [["isActive", isActive], ["sessionOf", sessionOf], ["isConnected", isConnected], ["writable", writable], ["getDefinition", getDefinition],
    ["adopt", adopt], ["placement", placement], ["systemDrop", systemDrop], ["retire", retire], ["clock", clock]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }

  // lower-case native id -> { nativeId (canonical casing), item, ratio }. Built once: the map is validated at the start (server/items.js).
  const index = new Map();
  for (const entry of nativeMap) {
    if (!isPlain(entry) || typeof entry.nativeId !== "string" || !NATIVE_ID_PATTERN.test(entry.nativeId) || typeof entry.item !== "string") continue;
    const ratio = entry.ratio === undefined ? 1 : entry.ratio;
    if (!isInt(ratio, 1, COUNT_MAX)) continue;
    // SEC-02: the ceiling per delta defaults to 1 and the session quota is optional. An entry with an invalid bound is never adopted (fail closed).
    const maxPerDelta = entry.maxPerDelta === undefined ? 1 : entry.maxPerDelta;
    if (!isInt(maxPerDelta, 1, COUNT_MAX)) continue;
    // SEC-16: the session quota is mandatory; an entry without a valid one is never adopted (fail closed).
    const maxPerSession = entry.maxPerSession;
    if (!isInt(maxPerSession, maxPerDelta, COUNT_MAX)) continue;
    index.set(entry.nativeId.toLowerCase(), Object.freeze({ nativeId: entry.nativeId, item: entry.item, ratio, maxPerDelta, maxPerSession }));
  }

  const seen = new Map(); // playerId -> { sessionId, ids: Set<adoptionId>, used: Map<lower-case native id, units> } of that player's current session only
  const lastFallback = new Map(); // characterId -> clock() of the last loot-to-system-drop fallback (SEC-02)
  const lastLog = new Map();
  let stopped = false;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break the handler */ }
  }

  // The active inventory of this very connection: { playerId, sessionId, characterId, key }, or null. Synchronous, memory only.
  function activeOf(player) {
    try {
      if (stopped || isReady() !== true || isConnected(player) !== true || isActive(player.id) !== true) return null;
      const sessionId = sessionOf(player.id);
      if (typeof sessionId !== "string") return null;
      const view = service.viewOf(player.id, sessionId);
      if (!view || typeof view.key !== "string" || typeof view.characterId !== "string") return null;
      return { playerId: player.id, sessionId, characterId: view.characterId, key: view.key };
    } catch { return null; }
  }
  const sameInventory = (a, b) => a !== null && b !== null && a.playerId === b.playerId && a.sessionId === b.sessionId && a.characterId === b.characterId && a.key === b.key;

  // The record of the player's current session (a new session starts a new one).
  function recordOf(ctx) {
    let record = seen.get(ctx.playerId);
    if (!record || record.sessionId !== ctx.sessionId) { record = { sessionId: ctx.sessionId, ids: new Set(), used: new Map() }; seen.set(ctx.playerId, record); }
    return record;
  }

  // Records the key; false when it was already seen in this session.
  function firstTime(ctx, adoptionId) {
    const record = recordOf(ctx);
    if (record.ids.has(adoptionId)) return false;
    record.ids.add(adoptionId);
    if (record.ids.size > MAX_IDS_PER_SESSION) record.ids.delete(record.ids.values().next().value);
    return true;
  }

  // Native units of one mapped id adopted (or being adopted) in this session, and the quota test / reservation / release (SEC-02).
  const usedOf = (ctx, mapping) => recordOf(ctx).used.get(mapping.nativeId.toLowerCase()) || 0;
  function overQuota(ctx, mapping, change) { return usedOf(ctx, mapping) + change > mapping.maxPerSession; }
  function reserveQuota(ctx, mapping, change) { recordOf(ctx).used.set(mapping.nativeId.toLowerCase(), usedOf(ctx, mapping) + change); }
  function releaseQuota(ctx, mapping, change) {
    const record = seen.get(ctx.playerId);
    if (!record || record.sessionId !== ctx.sessionId) return; // another session started: its own quota is untouched
    record.used.set(mapping.nativeId.toLowerCase(), Math.max(0, (record.used.get(mapping.nativeId.toLowerCase()) || 0) - change));
  }

  // The fallback to a cap-exempt system drop is limited to one per character per window (the player-drop rate of drops.js). `windowOpen` only
  // looks; `takeWindow` claims it. Both run synchronously, so a burst of deltas in one tick claims it once.
  function windowOpen(characterId) {
    const last = lastFallback.get(characterId);
    return last === undefined || clock() - last >= PLAYER_RATE_MS;
  }
  function takeWindow(characterId) {
    if (!windowOpen(characterId)) return false;
    const now = clock();
    for (const [who, when] of lastFallback) if (now - when >= PLAYER_RATE_MS) lastFallback.delete(who);
    lastFallback.set(characterId, now);
    return true;
  }

  // The audit row of one credited adoption (SEC-02), queued in the same synchronous step as the add or the drop commit, so it rides the same flush transaction.
  function audit(ctx, mapping, amount, delta, via, targetKey = null) {
    let queued = false;
    try {
      queued = isFn(service.log) && service.log({
        action: "loot_adopt", inventoryKey: ctx.key, targetKey, actorCharacterId: ctx.characterId, itemName: mapping.item, itemCount: amount,
        details: { nativeId: mapping.nativeId, change: delta.change, adoptionId: delta.adoptionId, via },
      }) === true;
    } catch { queued = false; }
    if (!queued) logThrottled("audit", `[ms-inventory] loot: the loot_adopt audit row of ${mapping.item} from ${mapping.nativeId} could not be queued`);
  }

  // The synchronous decision. Returns what happened (for the tests and nothing else): FOREIGN, INVALID, INACTIVE, DEGRADED, NO_ROOM,
  // REFUSED, REPEATED or ADOPTING. Never throws, never awaits.
  function nativeDelta(player, delta) {
    try { return decide(player, delta); } catch (error) {
      logThrottled("crash", `[ms-inventory] loot: handling a native acquisition crashed (${codeText(error && (error.code || error.name))}); nothing was adopted`);
      return "INVALID";
    }
  }

  function decide(player, delta) {
    if (stopped || player === null || typeof player !== "object" || !isInt(player.id, 0, Number.MAX_SAFE_INTEGER) || !isPlain(delta) || !isPlain(delta.item)) return "INVALID";
    const nativeId = delta.item.itemId;
    const mapping = typeof nativeId === "string" && NATIVE_ID_PATTERN.test(nativeId) ? index.get(nativeId.toLowerCase()) : undefined;
    if (!mapping) return "FOREIGN"; // not in the allowlist: never adopted, it vanishes natively
    const amount = isInt(delta.change, 1, COUNT_MAX) ? delta.change * mapping.ratio : 0;
    if (typeof delta.adoptionId !== "string" || !ADOPTION_ID_PATTERN.test(delta.adoptionId) || !isInt(amount, 1, COUNT_MAX)) {
      logThrottled("invalid", `[ms-inventory] loot: a native acquisition of ${mapping.nativeId} was malformed; it was not adopted`);
      return "INVALID";
    }
    // SEC-02: `change` is the client's claim. Above the entry's ceiling nothing is adopted (the native row vanishes by itself), whatever the amount.
    if (delta.change > mapping.maxPerDelta) {
      logThrottled("over " + mapping.nativeId, `[ms-inventory] loot: a native acquisition of ${mapping.nativeId} exceeded its limit per delta (${mapping.maxPerDelta}); it was not adopted`);
      return "OVER_LIMIT";
    }
    const ctx = activeOf(player);
    if (ctx === null) {
      logThrottled("inactive", `[ms-inventory] loot: ${mapping.nativeId} was picked up while the player's inventory is not active; it was not adopted`);
      return "INACTIVE";
    }
    let gate;
    try { gate = writable(ctx.key); } catch { gate = "DATABASE_UNAVAILABLE"; }
    if (gate) {
      logThrottled("degraded", `[ms-inventory] loot: ${mapping.nativeId} was picked up while the inventory is read-only (${codeText(gate)}); it was not adopted`);
      return "DEGRADED";
    }
    if (!getDefinition(mapping.item)) {
      logThrottled("unknown " + mapping.item, `[ms-inventory] loot: the item ${mapping.item} that ${mapping.nativeId} maps to is not defined; it was not adopted`);
      return "REFUSED";
    }
    // Somewhere to put it, decided now: the player inventory, or a system drop at the player's feet.
    const fits = service.canCarry(ctx.key, mapping.item, amount);
    let fallback = false; // true when the amount will go to the ground, which claims the character's drop window below
    if (!fits || fits.ok !== true) {
      if (!fits || !ROOM_CODES.has(fits.code)) {
        logThrottled("refused " + mapping.item, `[ms-inventory] loot: ${mapping.item} cannot be created (${codeText(fits && fits.code)}); ${mapping.nativeId} was not adopted`);
        return "REFUSED";
      }
      if (!placement(player)) {
        logThrottled("no room", `[ms-inventory] loot: ${mapping.nativeId} does not fit and the player's position is unknown; it was not adopted`);
        return "NO_ROOM";
      }
      // SEC-02: a full inventory turns every delta into a cap-exempt system drop, so it is limited to one per character per window.
      if (!windowOpen(ctx.characterId)) {
        logThrottled("rate " + mapping.nativeId, `[ms-inventory] loot: ${mapping.nativeId} does not fit and a ground drop was already made for this character a moment ago; it was not adopted`);
        return "RATE_LIMITED";
      }
      fallback = true;
    }
    if (!firstTime(ctx, delta.adoptionId)) return "REPEATED";
    if (overQuota(ctx, mapping, delta.change)) {
      logThrottled("quota " + mapping.nativeId, `[ms-inventory] loot: ${mapping.nativeId} reached its limit per session (${mapping.maxPerSession}); it was not adopted`);
      return "OVER_QUOTA";
    }
    const at = placement(player);
    // Claimed in this same run, before the game answers: a burst of deltas in one tick cannot pass the same check twice.
    reserveQuota(ctx, mapping, delta.change);
    const reserved = fallback && takeWindow(ctx.characterId);
    // The game call, in this same synchronous run. The allowlist is the mapped id of this delta, from the native map only.
    let pending;
    try { pending = adopt(player, delta.adoptionId, [mapping.nativeId]); } catch (error) { releaseQuota(ctx, mapping, delta.change); throw error; }
    Promise.resolve(pending)
      .then(outcome => finish(player, ctx, mapping, amount, delta, outcome, at, reserved))
      .catch(error => logThrottled("finish", `[ms-inventory] loot: crediting ${mapping.nativeId} crashed (${codeText(error && (error.code || error.name))})`));
    return "ADOPTING";
  }

  // The game answered. Runs after the handler returned: every read of the session is repeated here.
  function finish(player, ctx, mapping, amount, delta, outcome, before, reserved) {
    if (!outcome || outcome.ok !== true) {
      releaseQuota(ctx, mapping, delta.change); // the game adopted nothing: the units are free again
      const code = codeText(outcome && outcome.code);
      if (code === "NATIVE_DELTA_NOT_FOUND") return; // the id was already used: nothing to add, not an error
      logThrottled("adopt " + code, `[ms-inventory] loot: adopting ${mapping.nativeId} failed (${code}); nothing was added`);
      return;
    }
    if (stopped || !sameInventory(activeOf(player), ctx)) {
      logThrottled("gone", `[ms-inventory] loot: ${mapping.nativeId} was adopted but the player's inventory is no longer active; ${mapping.item} was not added`);
      return;
    }
    const added = service.add(ctx.key, mapping.item, amount);
    if (added && added.ok === true) audit(ctx, mapping, amount, delta, "inventory"); // same synchronous step as the add
    else {
      const code = codeText(added && added.code);
      if (ROOM_CODES.has(code)) dropAtFeet(player, ctx, mapping, amount, delta, before, reserved);
      else logThrottled("add " + code, `[ms-inventory] loot: ${mapping.item} from ${mapping.nativeId} was not added (${code})`);
    }
    // The adopted native row leaves again, queued behind the mirror's own native steps.
    const row = outcome.item;
    const itemId = isPlain(row) && typeof row.itemId === "string" && NATIVE_ID_PATTERN.test(row.itemId) ? row.itemId : mapping.nativeId;
    const variation = isPlain(row) && typeof row.variation === "string" ? row.variation : typeof delta.item.variation === "string" ? delta.item.variation : "";
    let queued = false;
    try { queued = retire({ playerId: ctx.playerId, sessionId: ctx.sessionId }, { itemId, variation, count: delta.change }) === true; } catch { queued = false; }
    if (!queued) logThrottled("retire", `[ms-inventory] loot: the native row of ${mapping.nativeId} could not be queued for removal`);
  }

  // The whole converted amount goes to the ground through the system-drop path (no player rate, no global cap), at most one per character per
  // window (SEC-02): the decision claimed the window already (`reserved`); a drop the decision did not foresee claims it here or is not made.
  function dropAtFeet(player, ctx, mapping, amount, delta, before, reserved) {
    const at = placement(player) || before;
    if (!at) {
      logThrottled("lost", `[ms-inventory] loot: ${mapping.item} from ${mapping.nativeId} did not fit and the player's position is unknown; it was not kept`);
      return;
    }
    if (reserved !== true && !takeWindow(ctx.characterId)) {
      logThrottled("rate " + mapping.nativeId, `[ms-inventory] loot: ${mapping.item} from ${mapping.nativeId} did not fit and a ground drop was already made for this character a moment ago; it was not kept`);
      return;
    }
    Promise.resolve(systemDrop({
      position: at.position, virtualWorld: at.virtualWorld, areaId: at.areaId, items: [{ name: mapping.item, count: amount }], playerId: ctx.playerId,
      committed: dropKey => audit(ctx, mapping, amount, delta, "drop", typeof dropKey === "string" ? dropKey : null), // the same synchronous step as the drop's commit
    }))
      .then(result => {
        if (!result || result.ok !== true) logThrottled("drop", `[ms-inventory] loot: ${mapping.item} from ${mapping.nativeId} did not fit and its ground drop was refused (${codeText(result && result.code)})`);
      })
      .catch(error => logThrottled("drop", `[ms-inventory] loot: the ground drop of ${mapping.item} crashed (${codeText(error && (error.code || error.name))})`));
  }

  function shutdown() { stopped = true; seen.clear(); lastFallback.clear(); }

  return Object.freeze({ nativeDelta, shutdown, stats: () => ({ mapped: index.size, players: seen.size, stopped }) });
}

module.exports = { createLoot, MAX_IDS_PER_SESSION, ROOM_CODES };
