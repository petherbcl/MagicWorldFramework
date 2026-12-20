"use strict";

// Controller layer of ms-inventory (plan 4.4): the guard every client event passes through before any service code runs.
// Pure: sessions, the clock, sending and notices are injected, so the tests replace them and main.js only forwards globals.
//   1. per-player token bucket (config.limits), checked first so a flood costs one comparison (UNLIMITED_EVENTS skip it);
//   2. session guard: the player must have a ready ms-core session and a character in game;
//   3. readiness of the resource (config valid, database ready);
//   4. the route registered for the event (the owning story fills the table, plan 4.12 ruling 3), run inside safe().
// Failures answer through codes.toWire() only. An unexpected error never kicks (PR-7): it is logged by code, the player gets a pt-PT
// notice and, when the page sent a reqId, an INTERNAL_ERROR result so its pending state ends.
const { createBucket } = require("./bucket");
const { isServiceCode, toWire } = require("./codes");

const RESULT_EVENT = "ms-inventory:result";
// Client -> server events of plan 4.3 (exact names). Each one goes through the guard even before its route exists.
const CLIENT_EVENTS = Object.freeze([
  "ms-inventory:open",
  "ms-inventory:close",
  "ms-inventory:move",
  "ms-inventory:use",
  "ms-inventory:use:cancel",
  "ms-inventory:give:peek",
  "ms-inventory:give",
  "ms-inventory:action",
  "ms-inventory:secondary:close",
  "ms-inventory:search:answer",
  "ms-inventory:search:end",
  "ms-inventory:container:open", // STORY-04.12: «Abrir» on a backpack
  "ms-inventory:drop", // STORY-04.12: «Largar» while a stash, a backpack or a search is the secondary
  "ms-inventory:drop:spawnfailed", // STORY-04.19: the client could not create the world object of a drop (fire and forget, no reqId)
]);
// STORY-04.18: never counted against and never refused by the rate limit, so a closed page always gets the HUD back. They stay cheap under a
// flood: the service does nothing for an inventory already closed, and no result is ever sent for them (the page sends no reqId).
const UNLIMITED_EVENTS = Object.freeze(["ms-inventory:close"]);
const REQ_ID_MAX_LENGTH = 24;

const isPlain = value => value !== null && typeof value === "object" && Object.prototype.toString.call(value) === "[object Object]";
// The page generates reqId (string, at most 24 chars) and the server only echoes it back to the same player. Anything else is not echoed.
function readReqId(input) {
  if (!isPlain(input) || typeof input.reqId !== "string") return null;
  return input.reqId.length >= 1 && input.reqId.length <= REQ_ID_MAX_LENGTH ? input.reqId : null;
}

function createController({ routes = {}, limits, core, characters, isReady, send, notify, logger = console, clock = Date.now }) {
  if (!isPlain(limits)) throw new TypeError("limits must be an object { burst, refillMs }");
  if (typeof isReady !== "function" || typeof send !== "function" || typeof notify !== "function") throw new TypeError("isReady, send and notify must be functions");
  createBucket({ burst: limits.burst, refillMs: limits.refillMs, now: clock }); // validates the limits at construction, fail closed
  const buckets = new Map(); // playerId -> bucket

  function admitted(playerId) {
    let bucket = buckets.get(playerId);
    if (!bucket) { bucket = createBucket({ burst: limits.burst, refillMs: limits.refillMs, now: clock }); buckets.set(playerId, bucket); }
    return bucket.take();
  }
  // Ready ms-core session AND a character in game. Everything is resolved on every call (the injected core / characters are lazy views).
  function sessionOf(playerId) {
    try {
      const session = core.Users.get(playerId);
      if (!session || typeof session.sessionId !== "string" || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return null;
      return session.sessionId;
    } catch { return null; }
  }
  const stale = (playerId, sessionId) => sessionOf(playerId) !== sessionId;

  function reply(player, body) {
    try { send(player, RESULT_EVENT, body); } catch { /* player left */ }
  }
  const fail = (player, reqId, code, data) => {
    if (reqId === null) return;
    reply(player, data === undefined ? { reqId, ok: false, code: toWire(code) } : { reqId, ok: false, code: toWire(code), data });
  };

  async function run(name, player, input, ctx) {
    try {
      const result = await routes[name](ctx, input);
      if (ctx.reqId === null || !isPlain(result) || stale(ctx.playerId, ctx.sessionId) || player.connected === false) return;
      if (result.ok === true) reply(player, result.data === undefined ? { reqId: ctx.reqId, ok: true } : { reqId: ctx.reqId, ok: true, data: result.data });
      else fail(player, ctx.reqId, result.code, result.data);
    } catch (error) {
      if (isServiceCode(error?.code)) { fail(player, ctx.reqId, error.code); return; }
      // Unexpected: log by code only (never a payload), tell the player, never kick.
      logger.error(`[ms-inventory] INTERNAL_ERROR in ${name}: ${error?.code || error?.kind || error?.name || "UNKNOWN"}`);
      try { notify(ctx.playerId, ctx.sessionId, "INTERNAL_ERROR"); } catch { /* notice is best effort */ }
      fail(player, ctx.reqId, "INTERNAL_ERROR");
    }
  }

  // Entry point for one client event. Resolves once the route settled (tests await it); it never rejects.
  async function handle(name, player, input) {
    if (!player || !Number.isSafeInteger(player.id)) return;
    const unlimited = UNLIMITED_EVENTS.includes(name);
    const reqId = unlimited ? null : readReqId(input);
    if (!unlimited && !admitted(player.id)) { fail(player, reqId, "RATE_LIMITED"); return; }
    const sessionId = sessionOf(player.id);
    if (sessionId === null) { fail(player, reqId, "SESSION_MISMATCH"); return; }
    if (!isReady() || !Object.prototype.hasOwnProperty.call(routes, name) || typeof routes[name] !== "function") { fail(player, reqId, "NOT_READY"); return; }
    await run(name, player, input, { player, playerId: player.id, sessionId, reqId });
  }

  return Object.freeze({
    handle,
    // Drops the player's bucket (disconnect).
    release(playerId) { buckets.delete(playerId); },
    clear() { buckets.clear(); },
  });
}

module.exports = { createController, CLIENT_EVENTS, UNLIMITED_EVENTS, readReqId };
