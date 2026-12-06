"use strict";
// Server side of the client's Utils.getClosestPlayer / getNearbyPlayers (ms-core 0.11.0). The client cannot list other players,
// so it asks here. Pure: players, the in-game check and the clock are injected; main.js only wires the event and emits the reply.
// Authority stays here. A client only learns about players who are in game, in its own virtual world and map, near itself:
// the coords must be within `maxOffset` of the requester and the radius is capped at `maxDistance`. Never throws on bad input.
const { createBucket } = require("./bucket");
const { within, toCoords } = require("../shared/utils");

const MAX_REQUEST_ID = 2147483647;
const KEYS = ["requestId", "mode", "coords", "maxDistance", "includePlayer"];

// Plain object: `{}` or Object.create(null), also when made in another V8 context (another resource's realm has its own
// Object.prototype, whose own prototype is null). Arrays, Map, Date and class instances are refused.
const isPlainObject = value => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || (Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(value) === "[object Object]");
};
const validRequestId = value => Number.isInteger(value) && value >= 1 && value <= MAX_REQUEST_ID;

/** The requester's coordinate space: virtual world plus map, so equal coordinates in another dungeon or instance never match. */
function space(player) {
  let area = "";
  try { area = String(player.location?.()?.areaId ?? ""); } catch { area = ""; }
  return { world: player.virtualWorld, area };
}

function createPlayerQuery({ config, listPlayers, isInGame, now }) {
  const buckets = new Map();

  function bucketFor(playerId) {
    let bucket = buckets.get(playerId);
    if (!bucket) { bucket = createBucket({ burst: config.burst, refillMs: config.refillMs, now }); buckets.set(playerId, bucket); }
    return bucket;
  }

  /** The reply to send to `player` ({ requestId, ok, players | reason }), or null when nothing should be sent. */
  function handle(player, payload) {
    if (!player || !Number.isFinite(player.id)) return null;
    const requestId = isPlainObject(payload) && validRequestId(payload.requestId) ? payload.requestId : null;
    if (requestId === null) return null; // no id to answer: nothing waits for it
    const fail = reason => ({ requestId, ok: false, reason });
    // Token bucket before any other work, so a flood of malformed payloads costs tokens too.
    if (!bucketFor(player.id).take()) return fail("RATE_LIMITED");

    const keys = Object.keys(payload);
    const center = toCoords(payload.coords);
    if (keys.length !== KEYS.length || !KEYS.every(key => keys.includes(key)) || (payload.mode !== "closest" && payload.mode !== "nearby")
      || !center || !isPlainObject(payload.coords) || typeof payload.includePlayer !== "boolean"
      || typeof payload.maxDistance !== "number" || !Number.isFinite(payload.maxDistance) || payload.maxDistance < 0) return fail("INVALID");

    if (isInGame(player.id) !== true) return fail("NOT_IN_GAME");
    let origin;
    try { origin = toCoords(player.position); } catch { origin = null; }
    if (!origin) return fail("NOT_IN_GAME");
    const dx = origin.x - center.x, dy = origin.y - center.y, dz = origin.z - center.z;
    if (dx * dx + dy * dy + dz * dz > config.maxOffset * config.maxOffset) return fail("OUT_OF_RANGE");

    const radius = Math.min(payload.maxDistance, config.maxDistance);
    const mine = space(player);
    const candidates = (listPlayers() || []).filter(other => {
      if (!other || !Number.isFinite(other.id)) return false;
      if (other.id === player.id) return payload.includePlayer;
      try {
        if (isInGame(other.id) !== true) return false;
        const theirs = space(other);
        return theirs.world === mine.world && theirs.area === mine.area;
      } catch { return false; }
    });
    const found = within(candidates, center, radius, other => other.position);
    const rows = (payload.mode === "closest" ? found.slice(0, 1) : found.slice(0, config.maxResults))
      .map(({ item, coords, distance }) => ({ id: item.id, coords, distance }));
    return { requestId, ok: true, players: rows };
  }

  return Object.freeze({ handle, forget: playerId => buckets.delete(playerId), clear: () => buckets.clear() });
}

module.exports = { createPlayerQuery };
