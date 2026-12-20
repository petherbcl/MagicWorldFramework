"use strict";

// Game adapter of ms-inventory (STORY-04.06; plan 4.4, 4.13 ruling 13): the only server file that calls `player.inventory`, `player.gear`,
// `player.emit` and `WorldObject`. Everything else works on the plain handle `bind(player)` returns, so the mirror stays pure and testable with a fake.
//
// A handle is bound to ONE Player object (the connection), never to a player id: ids are reused, and a handle of a connection that is gone
// answers `connected() === false` and failures instead of touching whoever got the id next. Nothing here throws: every call that can fail
// answers { ok: false, code } (the code of the game's error, or a local one), and the reads answer null.
//
// The callbacks of the game are promisified. `waitForRevision` is the game's own promise (it rejects with NATIVE_APPLY_FAILED,
// NATIVE_APPLY_TIMEOUT, PLAYER_DISCONNECTED, REVISION_NOT_PUBLISHED), mapped to the same { ok, code } shape. Nothing is logged here.

const CODE_PATTERN = /^[A-Za-z0-9_]{1,48}$/;
const codeOf = error => {
  const candidate = error && (typeof error.code === "string" ? error.code : typeof error.name === "string" ? error.name : null);
  return candidate !== null && CODE_PATTERN.test(candidate) ? candidate : "UNKNOWN";
};

// Server -> client is always a JSON string (CLAUDE.md network conventions).
function send(player, name, body) { player.emit(name, JSON.stringify(body)); }

// Where a player is: { position, virtualWorld, areaId }. Null while any of them is unknown (leaving, loading, changing maps).
function placement(player) {
  try {
    if (!player || player.connected === false) return null;
    const { x, y, z } = player.position;
    const world = player.virtualWorld;
    const area = player.location()?.areaId;
    if (![x, y, z, world].every(Number.isFinite) || typeof area !== "string" || area === "") return null;
    return { position: { x, y, z }, virtualWorld: world, areaId: area };
  } catch { return null; }
}
// The same for the nearest-player rule (STORY-04.08): { position, space }, `space` naming the virtual world plus the map, so equal
// coordinates in another world or dungeon never match.
function whereabouts(player) {
  const at = placement(player);
  return at === null ? null : { position: at.position, space: at.virtualWorld + "\u0000" + at.areaId };
}

// The world objects of the ground drops (STORY-04.11; ruling 4.13-7). `api` yields the game's `WorldObject` (or null). The server runs no
// physics: the nearest client simulates and reports, so a position is "settled" only once a simulator reports the body at rest.
const DROP_DRAW_DISTANCE_CM = 3000; // the culling control; `streamRange` is left at its large default, it does not limit load
const REST_SPEED_CM_S = 1;
function worldObjects(api) {
  const handles = new Map(); // key -> WorldObject handle
  return Object.freeze({
    // Creates (or replaces) the object at exactly `position`. Resolves { ok, id } (id: the network id, or null) or { ok: false, code }.
    create(key, model, { position, virtualWorld, areaId, promptText } = {}) {
      try {
        const objects = api();
        if (!objects) return { ok: false, code: "UNAVAILABLE" };
        const object = objects.create(key, model, { x: position.x, y: position.y, z: position.z, promptText, drawDistance: DROP_DRAW_DISTANCE_CM });
        if (!object) return { ok: false, code: "NOT_CREATED" };
        handles.set(key, object);
        object.physics = true;
        object.gravity = true;
        if (Number.isSafeInteger(virtualWorld)) object.setVirtualWorld(virtualWorld, areaId ?? undefined);
        return { ok: true, id: Number.isSafeInteger(object.id) && object.id >= 0 && object.id <= 2147483647 ? object.id : null };
      } catch (error) { return { ok: false, code: codeOf(error) }; }
    },
    destroy(key) {
      handles.delete(key);
      try { return api()?.destroy(key) === true; } catch { return false; }
    },
    // The resting position a simulating client reported, or null (no simulator yet, still moving, unknown).
    settledPosition(key) {
      try {
        const object = handles.get(key);
        if (!object || !object.simulatorId) return null;
        const speed = object.getLinearVelocity();
        if (!(Math.hypot(speed.x, speed.y, speed.z) <= REST_SPEED_CM_S)) return null;
        const { x, y, z } = object.position;
        return [x, y, z].every(Number.isFinite) ? { x, y, z } : null;
      } catch { return null; }
    },
  });
}

// Calls `start(callback)` and resolves with the callback's outcome; a synchronous throw is an outcome too.
function callback(start) {
  return new Promise(resolve => {
    try {
      start((error, result) => resolve(error ? { ok: false, code: codeOf(error) } : { ok: true, result: result || null }));
    } catch (error) { resolve({ ok: false, code: codeOf(error) }); }
  });
}

// The ONE call site of `inventory.adoptNative` (STORY-04.14; plan 4.13 ruling 6, finding (d)). The game call is made synchronously, in the
// caller's run of the playerInventoryNativeDelta handler (a later call is STALE_NATIVE_DELTA: the report drops unadopted rows in ~250 ms), and
// ALWAYS with an allowlist: without `itemIds` the game adopts anything, so a missing, empty or malformed list answers NO_ALLOWLIST here and the
// game is never called. Resolves { ok: true, item } (item = the normalized resulting row) or { ok: false, code } with the game's code.
const ADOPT_ID_PATTERN = /^[A-Za-z0-9_]{1,128}$/;
function adopt(player, adoptionId, itemIds) {
  const allow = Array.isArray(itemIds) ? itemIds.filter(id => typeof id === "string" && ADOPT_ID_PATTERN.test(id)) : [];
  if (allow.length === 0 || allow.length !== itemIds.length || typeof adoptionId !== "string" || adoptionId === "") return Promise.resolve({ ok: false, code: "NO_ALLOWLIST" });
  let inventory;
  try { inventory = player.inventory; } catch { inventory = null; }
  if (!inventory || typeof inventory.adoptNative !== "function") return Promise.resolve({ ok: false, code: "UNAVAILABLE" });
  return callback(done => inventory.adoptNative(adoptionId, { itemIds: allow }, done))
    .then(outcome => (outcome.ok ? { ok: true, item: outcome.result ? outcome.result.item : undefined } : outcome));
}

function bind(player) {
  if (player === null || typeof player !== "object" || !Number.isSafeInteger(player.id)) return null;
  let inventory, gear;
  try { inventory = player.inventory; gear = player.gear; } catch { return null; }
  if (!inventory || !gear) return null;

  return Object.freeze({
    playerId: player.id,
    isPlayer: other => other === player,
    connected: () => { try { return player.connected !== false; } catch { return false; } },
    // The server-authoritative rows (immediate after a change) and the client's last full report (null before its first report).
    rows() {
      try {
        const server = inventory.list();
        const state = inventory.native();
        return { server: Array.isArray(server) ? server : [], native: state && Array.isArray(state.items) ? state.items : null };
      } catch { return null; }
    },
    revision() { try { const value = inventory.revision; return Number.isSafeInteger(value) ? value : null; } catch { return null; } },
    // inventory.give; resolves { ok, revision, item } (item = the normalized resulting row, with the variation the game generated).
    async give(itemId, count, options) {
      const outcome = await callback(done => inventory.give(itemId, count, options, done));
      return outcome.ok ? { ok: true, revision: outcome.result ? outcome.result.revision : undefined, item: outcome.result ? outcome.result.item : undefined } : outcome;
    },
    // inventory.patch with the optimistic revision (omitted when unknown).
    async patch(operations, expectedRevision) {
      const options = Number.isSafeInteger(expectedRevision) ? { expectedRevision } : {};
      const outcome = await callback(done => inventory.patch(operations, options, done));
      return outcome.ok ? { ok: true, revision: outcome.result ? outcome.result.revision : undefined } : outcome;
    },
    // player.gear.unequip(slot): the callback fires once the worn set agrees (the body changes in about 20 ms; the row report comes ~1 s later).
    async unequip(slot) {
      const outcome = await callback(done => gear.unequip(slot, done));
      return outcome.ok ? { ok: true } : outcome;
    },
    // inventory.waitForRevision: settles when the player's game applied that revision (or a newer snapshot).
    async waitForRevision(revision) {
      try { await inventory.waitForRevision(revision); return { ok: true }; } catch (error) { return { ok: false, code: codeOf(error) }; }
    },
    // The hood is a client-side toggle (plan 4.13 ruling 12): the server only asks. Default transport, JSON string.
    hood(up) { try { send(player, "ms-inventory:hood", { up: up === true }); return true; } catch { return false; } },
  });
}

module.exports = { bind, send, codeOf, whereabouts, placement, worldObjects, adopt };
