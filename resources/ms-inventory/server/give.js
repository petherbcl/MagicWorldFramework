"use strict";

// Give to the nearest player (STORY-04.08; plan 4.3, 4.8, D24, D27, P13, P20): the shared nearest-player resolver (search uses it too) and the
// routes of `ms-inventory:give:peek` and `ms-inventory:give`. Pure and injected like use.js: the service, the item definitions, the veto hooks,
// the ms-core `Utils`, `Users` and ms-character views, the player whereabouts, the lazy Hud and the clock are parameters.
//
// The giver never names or learns who receives. The server resolves the nearest player at peek and again at confirm; the token only remembers
// who that was, and nothing sent to any client carries a player id, a session, a character or a name.
// A give is one synchronous service `move` (no await between the checks and the change), so it happens whole or not at all.

const crypto = require("node:crypto");
const rules = require("./rules");
const { isServiceCode } = require("./codes");
const { readReqId } = require("./controller");
const { SLOT_MAX, COUNT_MAX, REV_MAX } = require("./payloads");

const TOKEN_TTL_MS = 30000;
const TIE_CM = 50; // P20: two nearest players this close to the same distance are ambiguous
const TOKEN_PATTERN = /^[\x21-\x7e]{1,128}$/; // the shape the client script forwards

const isFn = value => typeof value === "function";
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const refuse = code => ({ ok: false, code });

// The nearest player in game, in the same world and map, within `maxDistance` cm:
// resolve(playerId, maxDistance) -> { ok: true, playerId, sessionId, characterId, distance } | { ok: false, code }, `code` being NO_TARGET,
// AMBIGUOUS_TARGET or NOT_READY. Server side only: the result holds identities and never leaves the server.
// ms-core's `Utils.getNearbyPlayers` is used, not `getClosestPlayer`: on the server both include the asking player and ignore world and map,
// and the tie rule needs the second one. The query reaches TIE_CM further, so a second player just beyond the range still makes a tie.
function createNearestResolver({ utils, whereabouts, core, characters }) {
  for (const [name, fn] of [["utils", utils], ["whereabouts", whereabouts]]) if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  if (!core?.Users || !isFn(core.Users.get) || !isFn(core.Users.isReady)) throw new TypeError("core.Users.get and isReady must be functions");
  if (!characters || !isFn(characters.isPlaying) || !isFn(characters.getSelected)) throw new TypeError("characters.isPlaying and getSelected must be functions");

  function inGame(playerId) {
    try {
      const session = core.Users.get(playerId);
      if (!session || typeof session.sessionId !== "string" || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return null;
      const selected = characters.getSelected(playerId);
      return selected ? { sessionId: session.sessionId, characterId: selected.characterId } : null;
    } catch { return null; }
  }

  return function resolve(playerId, maxDistance) {
    const origin = whereabouts(playerId);
    if (!origin) return refuse("NO_TARGET");
    let rows;
    try { rows = utils()?.getNearbyPlayers(origin.position, maxDistance + TIE_CM); } catch { rows = null; }
    if (!Array.isArray(rows)) return refuse("NOT_READY");
    const found = [];
    for (const row of rows) {
      if (!row || row.id === playerId || !Number.isFinite(row.distance) || whereabouts(row.id)?.space !== origin.space) continue;
      const who = inGame(row.id);
      if (who) found.push({ playerId: row.id, ...who, distance: row.distance });
    }
    const [first, second] = found.sort((a, b) => a.distance - b.distance);
    if (!first || first.distance > maxDistance) return refuse("NO_TARGET");
    if (second && second.distance - first.distance <= TIE_CM) return refuse("AMBIGUOUS_TARGET");
    return { ok: true, ...first };
  };
}

// `{ reqId }`, plus an optional slot the token is then bound to.
function parsePeek(input) {
  if (readReqId(input) === null) return null;
  const keys = Object.keys(input);
  if (keys.length === 1) return {};
  return keys.length === 2 && isInt(input.slot, 1, SLOT_MAX) ? { slot: input.slot } : null;
}
// `{ reqId, slot, count, token, rev }`, nothing else.
function parseGive(input) {
  if (readReqId(input) === null || Object.keys(input).length !== 5) return null;
  const { slot, count, token, rev } = input;
  if (!isInt(slot, 1, SLOT_MAX) || !isInt(count, 1, COUNT_MAX) || !isInt(rev, 0, REV_MAX)) return null;
  return typeof token === "string" && TOKEN_PATTERN.test(token) ? { slot, count, token, rev } : null;
}

function createGiveFlow(deps = {}) {
  const { service, getDefinition, resolveNearest, clock, hooks = null, logger = console } = deps;
  const maxDistance = deps.maxDistance;
  const getHud = isFn(deps.getHud) ? deps.getHud : () => null;
  const writable = isFn(deps.writable) ? deps.writable : () => null;
  const send = isFn(deps.send) ? deps.send : null; // (playerId, event, body): the receiver's page, when its inventory is open
  const newToken = isFn(deps.newToken) ? deps.newToken : () => crypto.randomBytes(16).toString("base64url");
  if (!service || !isFn(service.viewOf) || !isFn(service.move)) throw new TypeError("service must be the inventory service");
  for (const [name, fn] of [["getDefinition", getDefinition], ["resolveNearest", resolveNearest], ["clock", clock]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }
  if (!isInt(maxDistance, 1, Number.MAX_SAFE_INTEGER)) throw new TypeError("maxDistance must be a positive integer (cm)");

  const tokens = new Map(); // giver playerId -> the one live token of that player
  let stopped = false;

  // A new token for this nearest player, replacing any earlier one: the `data` of the page's answer (no identity).
  function issue(ctx, characterId, slot, nearest) {
    const token = newToken();
    tokens.set(ctx.playerId, {
      token, sessionId: ctx.sessionId, characterId, slot, targetSessionId: nearest.sessionId, targetCharacterId: nearest.characterId,
      expiresAt: clock() + TOKEN_TTL_MS,
    });
    return { token, distanceM: Math.round(nearest.distance / 100) };
  }

  function writeRefusal(key) {
    const code = writable(key);
    if (!code) return null;
    return isServiceCode(code) ? code : "DATABASE_UNAVAILABLE";
  }

  // The giver's side, before anybody is looked for: the open inventory at the revision the page saw, with enough units in a free slot.
  function sourceOf(ctx, { slot, count, rev }) {
    const view = service.viewOf(ctx.playerId, ctx.sessionId);
    if (!view || !view.open) return refuse("ACCESS_DENIED");
    const state = service.inspect(view.key);
    if (!state.ok) return refuse(state.code ?? "UNKNOWN_INVENTORY");
    if (state.rev !== rev) return refuse("REVISION_CONFLICT");
    const row = state.document.items.find(item => item.slot === slot);
    if (!row || row.count < count) return refuse("INSUFFICIENT_COUNT");
    const definition = getDefinition(row.name);
    if (!definition) return refuse("UNKNOWN_ITEM");
    const blocked = writeRefusal(view.key);
    if (blocked) return refuse(blocked);
    if (service.isSlotLocked(view.key, slot)) return refuse("SLOT_LOCKED");
    return { ok: true, view, row, definition };
  }

  function vetoed(context) {
    if (!hooks) return false;
    try { return hooks.check("give", context) === false; } catch { return true; }
  }

  // Where the units may land: the stacks that can take them first, then the free slots. Never an occupied slot that would swap.
  function destinations(state, row, definition, count) {
    const { items, slots } = state.document;
    const stacks = items.filter(item => rules.canStack(definition, row, getDefinition(item.name), item) && item.count + count <= rules.MAX_COUNT).map(item => item.slot);
    const used = new Set(items.map(item => item.slot));
    const free = Array.from({ length: slots }, (_, index) => index + 1).filter(slot => !used.has(slot));
    return [...stacks, ...free];
  }

  // Moves the units to the receiver. Everything that is the receiver's fault answers TARGET_GONE, so the giver never learns which it was.
  function transfer(ctx, { slot, count, rev }, source, targetKey) {
    if (writeRefusal(targetKey)) return refuse("TARGET_GONE");
    const state = service.inspect(targetKey);
    if (!state.ok) return refuse("TARGET_GONE");
    for (const to of destinations(state, source.row, source.definition, count)) {
      const moved = service.move({ key: source.view.key, slot }, { key: targetKey, slot: to }, count, { expectedRev: rev, toRev: state.rev, playerId: ctx.playerId });
      if (moved.ok) return { ok: true };
      if (moved.code === "SLOT_LOCKED") continue; // the receiver is using that stack: try the next place
      return refuse(moved.code === "VETOED" ? "VETOED" : "TARGET_GONE");
    }
    return refuse("TARGET_GONE");
  }

  // HUD toast, best effort: ms-hud is optional and a failure never undoes a give.
  function toast(playerId, sessionId, text) {
    try {
      const hud = getHud();
      if (isFn(hud?.notify)) hud.notify(playerId, { type: "success", text }, { sessionId });
    } catch (error) {
      try { logger.error(`[ms-inventory] a give toast failed: ${error?.name || "UNKNOWN"}`); } catch { /* a broken logger */ }
    }
  }

  function peek(ctx, input) {
    const request = parsePeek(input);
    if (request === null) return refuse("INVALID_INPUT");
    if (stopped) return refuse("NOT_READY");
    tokens.delete(ctx.playerId); // one live token per player
    const view = service.viewOf(ctx.playerId, ctx.sessionId);
    if (!view || !view.open) return refuse("ACCESS_DENIED");
    const nearest = resolveNearest(ctx.playerId, maxDistance);
    if (!nearest.ok) return refuse(nearest.code);
    return { ok: true, data: issue(ctx, view.characterId, request.slot, nearest) };
  }

  function give(ctx, input) {
    const request = parseGive(input);
    if (request === null) return refuse("INVALID_INPUT");
    if (stopped) return refuse("NOT_READY");
    const issued = tokens.get(ctx.playerId);
    tokens.delete(ctx.playerId); // single use: every confirm spends it, whatever the answer
    const source = sourceOf(ctx, request);
    if (!source.ok) return source;
    const { view, row, definition } = source;
    const valid = Boolean(issued) && issued.token === request.token && issued.sessionId === ctx.sessionId && issued.characterId === view.characterId
      && (issued.slot === undefined || issued.slot === request.slot) && clock() < issued.expiresAt;

    const nearest = resolveNearest(ctx.playerId, maxDistance);
    // With a good token, "nobody in range" means the one it named has left.
    if (!nearest.ok) return refuse(valid && nearest.code === "NO_TARGET" ? "TARGET_GONE" : nearest.code);
    if (!valid || issued.targetSessionId !== nearest.sessionId || issued.targetCharacterId !== nearest.characterId) {
      return { ok: false, code: "TARGET_CHANGED", data: issue(ctx, view.characterId, request.slot, nearest) };
    }

    const target = service.viewOf(nearest.playerId, nearest.sessionId);
    if (!target || target.characterId !== nearest.characterId) return refuse("TARGET_GONE");
    const from = { key: view.key, slot: request.slot };
    if (vetoed({ playerId: ctx.playerId, targetPlayerId: nearest.playerId, name: row.name, count: request.count, ...from, from, to: { key: target.key } })) return refuse("VETOED");
    const result = transfer(ctx, request, source, target.key);
    if (!result.ok) return result;

    const what = `${request.count} x ${row.metadata.label ?? definition.label ?? row.name}`;
    toast(ctx.playerId, ctx.sessionId, `Deste ${what} ao jogador mais próximo.`);
    // With the inventory open the receiver's HUD is hidden (D22): the page gets `received` for its footer (STORY-07.09), no identity (D27).
    if (!target.open) toast(nearest.playerId, nearest.sessionId, `Recebeste ${what} de outro jogador.`);
    else received(nearest.playerId, { name: row.name, count: request.count });
    return { ok: true };
  }

  // Best effort, like the toast: the units already moved.
  function received(playerId, body) {
    try { if (send) send(playerId, "ms-inventory:received", body); } catch (error) {
      try { logger.error(`[ms-inventory] a give notice failed: ${error?.name || "UNKNOWN"}`); } catch { /* a broken logger */ }
    }
  }

  return Object.freeze({
    routes: Object.freeze({
      "ms-inventory:give:peek": async (ctx, input) => peek(ctx, input),
      "ms-inventory:give": async (ctx, input) => give(ctx, input),
    }),
    release(playerId) { tokens.delete(playerId); },
    sessionEnded(sessionId) { for (const [playerId, record] of tokens) if (record.sessionId === sessionId) tokens.delete(playerId); },
    shutdown() { stopped = true; tokens.clear(); },
  });
}

module.exports = { createGiveFlow, createNearestResolver, TOKEN_TTL_MS, TIE_CM };
