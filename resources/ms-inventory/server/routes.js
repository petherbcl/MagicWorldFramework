"use strict";

// Routes of the client events that STORY-04.02 owns (plan 4.12 ruling 3): open, close, move and secondary:close. Each route is
// `async (ctx, input) => { ok, code?, data? }` for controller.js, which has already applied the rate limit, the session guard and the
// readiness check and answers the page through codes.toWire(). A route does two things only: the exact payload check of payloads.js
// (a malformed payload answers INVALID_INPUT and the service is NOT called) and the call into the service. use / give / action / search /
// stash and drop selection are registered by the stories that own them (04.07, 04.08, 04.09, 04.12); this file never names them.
//
// `open`, `close` and `secondary:close` carry no reqId, so the controller sends no result for them. A refused `open` therefore tells the
// player with the server's own pt-PT notice (messages.js through `notify`), except for a malformed payload, which is silently dropped.

const payloads = require("./payloads");

const EVENT = name => "ms-inventory:" + name;

function createRoutes({ service, notify }) {
  if (!service || typeof service.open !== "function" || typeof service.moveFromClient !== "function") throw new TypeError("service must be the inventory service");
  if (typeof notify !== "function") throw new TypeError("notify must be a function");
  const invalid = { ok: false, code: "INVALID_INPUT" };
  const tell = (ctx, result) => {
    if (!result.ok) { try { notify(ctx.playerId, ctx.sessionId, result.code); } catch { /* a notice is best effort */ } }
    return result;
  };

  return Object.freeze({
    [EVENT("open")]: async (ctx, input) => (payloads.parseOpen(input).ok ? tell(ctx, await service.open(ctx.playerId, ctx.sessionId)) : invalid),
    [EVENT("close")]: async (ctx, input) => (payloads.parseClose(input).ok ? service.close(ctx.playerId, ctx.sessionId, "CLIENT") : invalid),
    [EVENT("secondary:close")]: async (ctx, input) => (payloads.parseSecondaryClose(input).ok ? tell(ctx, await service.closeSecondary(ctx.playerId, ctx.sessionId)) : invalid),
    [EVENT("move")]: async (ctx, input) => {
      const parsed = payloads.parseMove(input);
      if (!parsed.ok) return invalid;
      const result = await service.moveFromClient(ctx.playerId, ctx.sessionId, parsed.value); // a drop to the Ground is asynchronous
      return result.ok ? { ok: true } : { ok: false, code: result.code };
    },
  });
}

module.exports = { createRoutes };
