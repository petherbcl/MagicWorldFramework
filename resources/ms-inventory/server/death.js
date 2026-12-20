"use strict";

// Death modes of ms-inventory (STORY-04.10; plan 4.8, D16, P14, 4.12 ruling 10): what leaves the inventory on ms:playerDied, and which routes
// a dead player may not use (STORY-04.18). Pure and injected like drops.js. Closing the inventory, the search and the use is done by main.js
// before `died` is called.
//
// The dead player's lock (STORY-04.18, user decision of 2026-12-09): while ms-core says the sender is dead, every client route except the ones
// in DEAD_OPEN_ROUTES answers DEAD with nothing changed (guardRoutes, deny by default). It is asked on every request, so it ends as soon as the
// player is alive again. The death drop, admin commands and the export API are not client routes: untouched.
//   MS_INVENTORY_DEATH_MODE: none (nothing), galleons (the galleon stacks), all (everything except worn gear and keepOnDeath items).
// The rows go into ONE ground drop at the death position through drops.systemDrop: one atomic transaction, so either all of them leave or
// none does (a vetoing `move` hook or an unavailable database keeps everything on the player). What never leaves:
//   - worn gear (it lives in `equipment`, never in the grid);
//   - an unknown (orphan) item: it cannot be moved and may be keepOnDeath;
//   - a slot locked under a running use handler (STORY-04.07): it stays and the rest is dropped.

const DECIMAL = /^[1-9][0-9]{0,18}$/;
const DETAILS_BYTES = 1900; // below the 2048 of a log row: an oversized row would refuse the whole flush batch
// The routes that could take an item away from the death drop while its inventory is still loading.
const HELD_ROUTES = Object.freeze(["ms-inventory:move", "ms-inventory:use", "ms-inventory:action", "ms-inventory:give", "ms-inventory:drop"]);
// The client routes a dead player may still send (none of them changes an inventory). A route added later is locked until it is listed here.
const DEAD_OPEN_ROUTES = Object.freeze([
  "ms-inventory:open", "ms-inventory:close", "ms-inventory:secondary:close", "ms-inventory:use:cancel", "ms-inventory:search:answer", "ms-inventory:search:end",
]);

const isFn = value => typeof value === "function";
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (code, reason) => ({ ok: false, code, reason });
const nothing = () => ({ ok: true, dropped: false });
const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";

// { mode, items: { <name>: units } }, with `omitted` names left out when the row would not fit.
function auditDetails(mode, taken) {
  const totals = new Map();
  for (const { name, count } of taken) totals.set(name, (totals.get(name) || 0) + count);
  const details = { mode, items: {} };
  let omitted = 0;
  for (const [name, count] of totals) {
    details.items[name] = count;
    if (Buffer.byteLength(JSON.stringify(details)) > DETAILS_BYTES) { delete details.items[name]; omitted += 1; }
  }
  if (omitted > 0) details.omitted = omitted;
  return details;
}

function createDeath(deps = {}) {
  const { service, drops, getDefinition, placement, isDead, mode = "none", logger = console } = deps; // an unset mode is the config default
  if (!["none", "galleons", "all"].includes(mode)) throw new TypeError("mode must be none, galleons or all");
  if (!isFn(isDead)) throw new TypeError("isDead must be a function"); // the lock holds in every mode
  if (mode !== "none") {
    if (!service || !["viewOf", "inspect", "isSlotLocked", "log"].every(name => isFn(service[name]))) throw new TypeError("service must be the inventory service");
    if (!drops || !isFn(drops.systemDrop)) throw new TypeError("drops.systemDrop must be a function");
    for (const [name, fn] of [["getDefinition", getDefinition], ["placement", placement]]) if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }

  const pending = new Map(); // characterId -> { playerId, sessionId } of a death drop in progress

  const warn = line => { try { logger.warn(line); } catch { /* a broken logger must not break a death */ } };

  function leaves(name) {
    const definition = getDefinition(name);
    if (!definition) return false;
    return mode === "galleons" ? name === "galleon" : definition.keepOnDeath !== true;
  }

  // The grid rows of `key` that leave now: { slots (grid size), moves, taken: [{ name, count }], locked }.
  function plan(key) {
    const result = { slots: 0, moves: [], taken: [], locked: 0 };
    const state = service.inspect(key);
    if (!state.ok) return result;
    result.slots = state.document.slots;
    for (const row of state.document.items) {
      if (!leaves(row.name)) continue;
      if (service.isSlotLocked(key, row.slot)) { result.locked += 1; continue; }
      result.moves.push({ from: { key, slot: row.slot }, count: row.count });
      result.taken.push({ name: row.name, count: row.count });
    }
    return result;
  }

  async function dropFor(payload, view) {
    const { playerId, sessionId, userId } = payload;
    let current = plan(view.key);
    const keptLocked = () => { if (current.locked > 0) warn(`[ms-inventory] ${current.locked} slot(s) of ${view.key} were in use at death and stayed with the player`); };
    if (current.moves.length === 0) { keptLocked(); return nothing(); }
    const at = placement(playerId); // read now: the player may be elsewhere once the drop inventory is loaded
    if (!at) { warn(`[ms-inventory] the death position of ${view.key} is unknown; the player keeps every item`); return fail("NOT_READY", "NO_PLACEMENT"); }

    const result = await drops.systemDrop({
      position: at.position, virtualWorld: at.virtualWorld, areaId: at.areaId, playerId, slots: current.slots, moves: current.moves,
      // After the load: the same session and character, or nothing leaves (player ids are reused).
      replan: () => {
        const now = service.viewOf(playerId, sessionId);
        current = now && now.characterId === view.characterId ? plan(view.key) : { slots: 0, moves: [], taken: [], locked: 0 };
        return current.moves;
      },
      committed: dropKey => service.log({
        action: "death_drop", inventoryKey: view.key, targetKey: dropKey, actorCharacterId: view.characterId,
        actorUserId: typeof userId === "string" && DECIMAL.test(userId) ? userId : null, details: auditDetails(mode, current.taken),
      }),
    });
    if (result.ok) { keptLocked(); return result; }
    if (result.reason === "NOTHING_TO_DROP") { keptLocked(); return nothing(); }
    warn(result.code === "VETOED"
      ? `[ms-inventory] a move hook vetoed the death drop of ${view.key}; nothing was dropped and the player keeps every item`
      : `[ms-inventory] the death drop of ${view.key} was refused (${result.code}); the player keeps every item`);
    return result;
  }

  // ms:playerDied { playerId, sessionId, userId?, characterId? }. Never rejects. One drop per death: a repeated event while it is in progress
  // is ignored, and a later one finds nothing left to move.
  async function died(payload) {
    if (!isObject(payload) || !Number.isSafeInteger(payload.playerId) || typeof payload.sessionId !== "string") return fail("INVALID_INPUT", "DEATH");
    if (mode === "none") return nothing();
    let characterId = null;
    try {
      const view = service.viewOf(payload.playerId, payload.sessionId);
      if (!view || (payload.characterId !== undefined && payload.characterId !== view.characterId)) return fail("SESSION_MISMATCH", "NO_RECORD");
      if (pending.has(view.characterId)) return fail("BUSY", "PENDING");
      characterId = view.characterId;
      pending.set(characterId, { playerId: payload.playerId, sessionId: payload.sessionId });
      return await dropFor(payload, view);
    } catch (error) {
      warn(`[ms-inventory] the death drop failed: ${codeOf(error)}`);
      return fail("INTERNAL_ERROR", "DEATH");
    } finally { if (characterId !== null) pending.delete(characterId); }
  }

  const isPending = (playerId, sessionId) => [...pending.values()].some(entry => entry.playerId === playerId && entry.sessionId === sessionId);

  // The controller's route table with, before the payload is read: every route outside DEAD_OPEN_ROUTES answering DEAD while the sender is
  // dead, and HELD_ROUTES answering BUSY while their death drop is still in progress (they may have respawned meanwhile).
  // The table and ctx may come from another realm (main.js under a vm context), so no prototype check here.
  function guardRoutes(routes) {
    if (!isObject(routes)) throw new TypeError("routes must be an object");
    const guarded = {};
    for (const [name, route] of Object.entries(routes)) {
      const locked = !DEAD_OPEN_ROUTES.includes(name);
      const held = HELD_ROUTES.includes(name);
      guarded[name] = (!locked && !held) || !isFn(route) ? route : async (ctx, input) => {
        if (isObject(ctx) && locked && isDead(ctx.playerId)) return { ok: false, code: "DEAD" };
        if (isObject(ctx) && held && isPending(ctx.playerId, ctx.sessionId)) return { ok: false, code: "BUSY" };
        return route(ctx, input);
      };
    }
    return Object.freeze(guarded);
  }

  return Object.freeze({ died, guardRoutes });
}

module.exports = { createDeath, auditDetails, HELD_ROUTES, DEAD_OPEN_ROUTES };
