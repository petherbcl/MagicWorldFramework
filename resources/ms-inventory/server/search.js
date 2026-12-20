"use strict";

// Search of the nearest player (STORY-04.09; plan 4.3, 4.8, 4.12 rulings 1 and 3, 4.13 ruling 17, D19, D23, D24, D27, P20): the entry point the
// `/revistar` command of STORY-04.13 calls, the routes of `ms-inventory:search:answer` and `:search:end`, the secondary selector that shows the
// searched inventory, and the events `ms-inventory:search:prompt`, `:search:cancel`, `:search:searched` and `:search:outcome`.
// Pure and injected like give.js: the service, the nearest-player resolver, the ms-core / ms-character views, the whereabouts, the senders,
// the audit queue (the flush's `log`), the lazy Hud, the clock and the timers are parameters.
//
// Two ways in, decided on the server at every start (the permission is never cached and never read from the client):
//   consent     the target gets a 15 s prompt `{ requestId, ms }`. The request id is random, single use and bound to both sessions; only the
//               target's own session can answer it. Accepting opens the target's player inventory as the searcher's secondary.
//   permission  `inventory.search` (ms-core hasPermission): it opens at once, the target only sees the banner, and the start and the end are
//               written to ms_inventory_log through the flush transaction. Every item the searcher takes or puts through the shown
//               inventory (either mode) is a `search_take` / `search_put` row queued by the service's move (STORY-04.23).
// A search ends only by the searcher (search:end, closing the inventory) or by itself: distance > 500 cm (checked every second and on every
// move that touches the searched inventory), a death, a disconnect, a session end or leaving the game. The target cannot end it (D23).
// Nothing sent to either client carries the other player's id, session, character, key or name (D27): the page sees the searched inventory
// under the public key "search".
//
// The searched player's lock (STORY-04.16, user decision of 2026-12-09): from the moment a search is ACTIVE (registered by show(): the target
// accepted, or a permission search started) until finish() removes it, every client route of the target except the ones in UNLOCKED_ROUTES
// answers BEING_SEARCHED with nothing changed (guardRoutes, deny by default), and their own /revistar is refused. A pending consent request
// locks nothing. The lock is a lookup of the live search maps, so it cannot outlive its search and never follows a reused player id (the
// session must match). The searcher's own routes, admin commands, the export API and death handling are not routes of the target: untouched.

const crypto = require("node:crypto");

const PROMPT_MS = 15000;
const END_DISTANCE_CM = 500; // plan 4.8: the fixed auto-end distance (server only; the catalog's `distances.search` is the start range)
const WATCH_MS = 1000;
const PERMISSION = "inventory.search";
const PUBLIC_KEY = "search";
const LABEL = "Revista";
const ENDED_TEXT = "A revista terminou: o jogador afastou-se, morreu ou saiu do servidor.";
const REQUEST_ID_PATTERN = /^[\x21-\x7e]{1,64}$/;
const DECIMAL = /^[1-9][0-9]{0,18}$/;
const LOG_THROTTLE_MS = 60 * 1000;
const EVENT = Object.freeze({
  prompt: "ms-inventory:search:prompt", cancel: "ms-inventory:search:cancel", searched: "ms-inventory:search:searched", outcome: "ms-inventory:search:outcome",
});
// STORY-04.16: the client routes the searched player may still send (none of them changes an inventory). Every other route is locked, so a
// route added later is locked too until it is listed here on purpose.
const UNLOCKED_ROUTES = Object.freeze([
  "ms-inventory:open", "ms-inventory:close", "ms-inventory:secondary:close", "ms-inventory:use:cancel", "ms-inventory:search:answer", "ms-inventory:search:end",
]);
const LOCKED_CODE = "BEING_SEARCHED";
// Why a search ended -> the optional reason of the banner `{ active: false, reason }` (a code, never an identity).
const BANNER_REASONS = Object.freeze({ ENDED: "ENDED", CLOSED: "ENDED", REPLACED: "ENDED", FAILED: "ENDED", TOO_FAR: "TOO_FAR", DEAD: "DEAD", LEFT: "LEFT", STOPPED: "STOPPED" });

const isFn = value => typeof value === "function";
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const refuse = code => ({ ok: false, code });
const exactKeys = (input, keys) => isPlain(input) && Object.keys(input).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(input, key));

// `{ requestId, accept }`, nothing else.
function parseAnswer(input) {
  if (!exactKeys(input, ["requestId", "accept"]) || typeof input.accept !== "boolean") return null;
  return typeof input.requestId === "string" && REQUEST_ID_PATTERN.test(input.requestId) ? { requestId: input.requestId, accept: input.accept } : null;
}

function createSearchFlow(deps = {}) {
  const { service, resolveNearest, core, characters, whereabouts, send, emit, clock, setTimer, clearTimer, logger = console } = deps;
  const maxDistance = deps.maxDistance;
  const getHud = isFn(deps.getHud) ? deps.getHud : () => null;
  const audit = isFn(deps.audit) ? deps.audit : () => false;
  const onOutcome = isFn(deps.onOutcome) ? deps.onOutcome : null;
  // STORY-04.16: called with the target party when a search becomes active (main.js cancels the target's waiting use there).
  const onLock = isFn(deps.onLock) ? deps.onLock : null;
  const defer = isFn(deps.defer) ? deps.defer : fn => queueMicrotask(fn);
  const newRequestId = isFn(deps.newRequestId) ? deps.newRequestId : () => crypto.randomBytes(16).toString("base64url");
  if (!service || !["viewOf", "open", "close", "closeSecondary", "inspect"].every(name => isFn(service[name]))) throw new TypeError("service must be the inventory service");
  if (!core?.Users || !isFn(core.Users.get) || !isFn(core.Users.isReady) || !isFn(core.Users.hasPermission)) throw new TypeError("core.Users.get, isReady and hasPermission must be functions");
  if (!characters || !isFn(characters.isPlaying) || !isFn(characters.getSelected)) throw new TypeError("characters.isPlaying and getSelected must be functions");
  for (const [name, fn] of [["resolveNearest", resolveNearest], ["whereabouts", whereabouts], ["send", send], ["emit", emit], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }
  if (!Number.isSafeInteger(maxDistance) || maxDistance < 1) throw new TypeError("maxDistance must be a positive integer (cm)");

  const pending = new Map(); // requestId -> consent request waiting for the target's answer
  const asking = new Map(); // searcher playerId -> that searcher's one pending request
  const searches = new Map(); // searcher playerId -> that searcher's one search (shown or being shown)
  const targets = new Map(); // target playerId -> the request or search that holds them ("already searched")
  const lastLog = new Map();
  let watcher = null;
  let stopped = false;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a search */ }
  }
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled(label, `[ms-inventory] ${label} failed: ${error?.code || error?.name || "UNKNOWN"}`); return undefined; }
  }

  // ---- who is who (a party is { playerId, sessionId, characterId }: player ids are reused, so every check names the session) ----

  // The live party of `playerId` in session `sessionId`, or null.
  function partyOf(playerId, sessionId) {
    try {
      const session = core.Users.get(playerId);
      if (!session || session.sessionId !== sessionId || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return null;
      const selected = characters.getSelected(playerId);
      return selected && typeof selected.characterId === "string" ? { playerId, sessionId, characterId: selected.characterId } : null;
    } catch { return null; }
  }
  const live = party => partyOf(party.playerId, party.sessionId)?.characterId === party.characterId;
  const dead = party => { try { return core.Players?.isDead?.(party.playerId) === true; } catch { return false; } };
  const same = (a, b) => a.playerId === b.playerId && a.sessionId === b.sessionId && a.characterId === b.characterId;
  function apart(a, b) {
    const here = whereabouts(a.playerId);
    const there = whereabouts(b.playerId);
    if (!here || !there || here.space !== there.space) return Infinity;
    return Math.hypot(here.position.x - there.position.x, here.position.y - there.position.y, here.position.z - there.position.z);
  }
  // Why these two cannot be in a search (any more), or null. Also the check of every move through the searched inventory.
  function breach(searcher, target) {
    if (!live(searcher) || !live(target)) return "LEFT";
    if (dead(searcher) || dead(target)) return "DEAD";
    return apart(searcher, target) > END_DISTANCE_CM ? "TOO_FAR" : null;
  }

  // ---- what the clients and the other resources hear ----

  function tell(party, event, body) { if (live(party)) safely("send " + event, () => send(party.playerId, event, body)); }
  // The searcher's outcome (one of the page's SEARCH_OUTCOMES). `onOutcome` is the seam of the searcher's HUD toasts (STORY-04.13).
  function outcome(searcher, reason) {
    tell(searcher, EVENT.outcome, { reason });
    if (onOutcome && live(searcher)) safely("onOutcome", () => onOutcome({ playerId: searcher.playerId, sessionId: searcher.sessionId, reason }));
    return reason;
  }
  function toast(party, text) {
    const hud = safely("Hud lookup", getHud);
    if (hud && isFn(hud.notify)) safely("Hud.notify", () => hud.notify(party.playerId, { type: "warning", title: LABEL, text }, { sessionId: party.sessionId }));
  }
  function announce(search, phase) {
    const payload = { searcherId: search.searcher.playerId, targetId: search.target.playerId, mode: search.mode, phase };
    safely("emit ms:inventorySearch", () => emit("ms:inventorySearch", payload));
  }
  // ms_inventory_log through the flush transaction (plan 3.1): the searched inventory, the searcher as the actor.
  function record(search, action, details) {
    const entry = { action, inventoryKey: search.key, actorUserId: search.userId, actorCharacterId: search.searcher.characterId, details: { mode: search.mode, ...details } };
    if (safely("audit", () => audit(entry)) !== true) logThrottled("audit " + action, `[ms-inventory] the ${action} audit row could not be queued`);
  }
  function userIdOf(party) {
    try { const userId = core.Users.get(party.playerId)?.userId; return typeof userId === "string" && DECIMAL.test(userId) ? userId : null; } catch { return null; }
  }

  // ---- the watcher: every second while anything is pending or shown ----

  function watch() {
    if (watcher !== null || stopped || (searches.size === 0 && pending.size === 0)) return;
    watcher = setTimer(() => safely("search watch", tick), WATCH_MS);
  }
  function unwatch() {
    if (watcher === null || searches.size > 0 || pending.size > 0) return;
    const handle = watcher;
    watcher = null;
    safely("clearTimer", () => clearTimer(handle));
  }
  function tick() {
    watcher = null;
    for (const search of [...searches.values()]) {
      const why = breach(search.searcher, search.target) ?? (service.inspect(search.key).ok ? null : "LEFT");
      if (why) finish(search, why);
    }
    for (const request of [...pending.values()]) if (breach(request.searcher, request.target)) withdraw(request, live(request.searcher) ? "NO_TARGET" : null);
    watch();
  }

  // ---- consent requests ----

  function drop(request) {
    if (pending.get(request.requestId) !== request) return false;
    pending.delete(request.requestId);
    safely("clearTimer", () => clearTimer(request.timer));
    if (asking.get(request.searcher.playerId) === request) asking.delete(request.searcher.playerId);
    if (targets.get(request.target.playerId) === request) targets.delete(request.target.playerId);
    unwatch();
    return true;
  }
  // The server withdraws a pending request: the target's card closes; the searcher hears `reason` (null: nobody to tell).
  function withdraw(request, reason) {
    if (!drop(request)) return false;
    tell(request.target, EVENT.cancel, { requestId: request.requestId });
    if (reason) outcome(request.searcher, reason);
    return true;
  }
  function prompt(searcher, target) {
    const request = { requestId: newRequestId(), searcher, target, timer: null };
    request.timer = setTimer(() => safely("search expiry", () => withdraw(request, "EXPIRED")), PROMPT_MS);
    pending.set(request.requestId, request);
    asking.set(searcher.playerId, request);
    targets.set(target.playerId, request);
    watch();
    tell(target, EVENT.prompt, { requestId: request.requestId, ms: PROMPT_MS });
    return { ok: true, reason: outcome(searcher, "SENT") };
  }

  // ---- searches ----

  // What the service's secondary selector answers for a searcher whose search is shown (the guard runs on open and on every move through it).
  function selectSecondary(ctx) {
    const search = isPlain(ctx) ? searches.get(ctx.playerId) : undefined;
    if (!search || search.searcher.sessionId !== ctx.sessionId || search.searcher.characterId !== ctx.characterId) return null;
    // STORY-04.23 (SEC-04): what the searcher takes out of / puts into the searched inventory is audited, consent searches included.
    return {
      key: search.key, kind: "search", label: LABEL, wireKey: PUBLIC_KEY, guard: () => guard(search),
      audit: { take: "search_take", put: "search_put", actorUserId: search.userId, details: { mode: search.mode } },
    };
  }
  // TOO_FAR (wire CLOSED) and the search ends right after the refused request; null lets it through.
  function guard(search) {
    if (searches.get(search.searcher.playerId) !== search) return "ACCESS_DENIED";
    const why = breach(search.searcher, search.target) ?? (service.inspect(search.key).ok ? null : "LEFT");
    if (why === null) return null;
    defer(() => safely("search end", () => finish(search, why)));
    return "TOO_FAR";
  }

  // Ends `search` (idempotent). `reason`: ENDED (the searcher's search:end), CLOSED (the searcher closed the inventory), REPLACED (a new
  // /revistar), FAILED (it could not be shown), TOO_FAR, DEAD, LEFT, STOPPED.
  function finish(search, reason) {
    if (searches.get(search.searcher.playerId) !== search) return false;
    search.ended = reason;
    searches.delete(search.searcher.playerId);
    if (targets.get(search.target.playerId) === search) targets.delete(search.target.playerId);
    unwatch();
    const { searcher, target } = search;
    if (reason === "ENDED" || reason === "REPLACED") {
      // Back to the Ground: the selector no longer answers this search, so the re-pick shows the next secondary (or none).
      if (service.viewOf(searcher.playerId, searcher.sessionId)?.open) {
        Promise.resolve(safely("closeSecondary", () => service.closeSecondary(searcher.playerId, searcher.sessionId))).catch(() => {});
      }
    } else if (reason === "TOO_FAR" || reason === "DEAD" || reason === "LEFT") {
      // Ended on its own: the searcher's inventory closes (wire reason CLOSED) and, back in the HUD, they read why.
      safely("close", () => service.close(searcher.playerId, searcher.sessionId, reason === "TOO_FAR" ? "TOO_FAR" : "ACCESS_DENIED"));
      if (search.started && live(searcher) && !dead(searcher)) toast(searcher, ENDED_TEXT);
    }
    if (search.started) {
      tell(target, EVENT.searched, { active: false, reason: BANNER_REASONS[reason] ?? "ENDED" });
      announce(search, "end");
      if (search.mode === "permission") record(search, "search_end", { reason });
    }
    return true;
  }

  // Registers the search, shows the target's inventory as the searcher's secondary and, once it is shown, tells everyone.
  async function show(searcher, target, mode, userId) {
    const previous = searches.get(searcher.playerId);
    if (previous) finish(previous, "REPLACED");
    const search = { searcher, target, key: "char:" + target.characterId, mode, userId, started: false, ended: null };
    searches.set(searcher.playerId, search);
    targets.set(target.playerId, search);
    watch();
    // STORY-04.16: active from here, before any await, so the target has no window to empty the inventory while it is being shown.
    if (onLock) safely("onLock", () => onLock({ playerId: target.playerId, sessionId: target.sessionId, characterId: target.characterId }));
    const open =service.viewOf(searcher.playerId, searcher.sessionId)?.open === true;
    let result;
    try { result = open ? await service.closeSecondary(searcher.playerId, searcher.sessionId) : await service.open(searcher.playerId, searcher.sessionId); }
    catch { result = refuse("INTERNAL_ERROR"); }
    // Staleness after the await: the search may have ended meanwhile (the searcher closed the inventory, a new /revistar replaced it, or the
    // guard of the open found the pair apart, dead or gone), or either player may be gone.
    if (searches.get(searcher.playerId) !== search) {
      const quiet = ["CLOSED", "REPLACED", "STOPPED"].includes(search.ended) || !live(searcher);
      return { ok: false, reason: quiet ? null : outcome(searcher, "NO_TARGET") };
    }
    if (!result || result.ok !== true) {
      finish(search, "FAILED");
      return { ok: false, reason: live(searcher) ? outcome(searcher, result?.code === "TOO_FAR" ? "NO_TARGET" : "OFFLINE") : null };
    }
    const why = breach(searcher, target);
    if (why) { finish(search, why); return { ok: false, reason: live(searcher) ? outcome(searcher, "NO_TARGET") : null }; }
    search.started = true;
    const reason = outcome(searcher, mode === "permission" ? "BY_PERMISSION" : "ACCEPTED");
    tell(target, EVENT.searched, { active: true });
    announce(search, "start");
    if (mode === "permission") record(search, "search_start", {});
    return { ok: true, reason };
  }

  // The holder of `target` when it still is that session's search or request; a stale holder (reused player id) is cleared.
  function holderOf(target) {
    const holder = targets.get(target.playerId);
    if (!holder) return null;
    if (same(holder.target, target)) return holder;
    if (pending.get(holder.requestId) === holder) withdraw(holder, live(holder.searcher) ? "NO_TARGET" : null);
    else finish(holder, "LEFT");
    return null;
  }

  // ---- the searched player's lock (STORY-04.16) ----

  // True while `playerId` in session `sessionId` is the target of an ACTIVE search (a pending request is not one).
  function isLocked(playerId, sessionId) {
    const holder = targets.get(playerId);
    return holder !== undefined && searches.get(holder.searcher.playerId) === holder && holder.target.sessionId === sessionId;
  }
  // The controller's route table with every route outside UNLOCKED_ROUTES refused for a locked sender, before its payload is read.
  // The table and ctx may come from another realm (main.js under a vm context), so no prototype check here.
  function guardRoutes(routes) {
    if (routes === null || typeof routes !== "object" || Array.isArray(routes)) throw new TypeError("routes must be an object");
    const guarded = {};
    for (const [name, route] of Object.entries(routes)) {
      guarded[name] = UNLOCKED_ROUTES.includes(name) || !isFn(route) ? route
        : async (ctx, input) => (ctx !== null && typeof ctx === "object" && isLocked(ctx.playerId, ctx.sessionId) ? refuse(LOCKED_CODE) : route(ctx, input));
    }
    return Object.freeze(guarded);
  }
  // The own /revistar of a searched (BEING_SEARCHED) or dead (DEAD, STORY-04.18) player. The reason reaches only the HUD seam: the client's
  // search:outcome reasons do not list it (the client script would drop the event), so nothing is sent on the wire.
  function lockedOut(searcher, code) {
    if (onOutcome) safely("onOutcome", () => onOutcome({ playerId: searcher.playerId, sessionId: searcher.sessionId, reason: code }));
    return { ok: false, reason: code };
  }

  // The `/revistar` entry point (STORY-04.13 registers the command and calls this). Resolves { ok, reason }: `reason` is the outcome sent to
  // the searcher (null when nobody could be told, e.g. a session that ended during the permission check), or BEING_SEARCHED for a searched
  // player (STORY-04.16) and DEAD for a dead one (STORY-04.18), which only go to `onOutcome`. Never rejects.
  async function start(playerId, sessionId) {
    try {
      const searcher = partyOf(playerId, sessionId);
      if (!searcher) return { ok: false, reason: null };
      if (stopped) return { ok: false, reason: outcome(searcher, "OFFLINE") };
      if (dead(searcher)) return lockedOut(searcher, "DEAD");
      if (isLocked(playerId, sessionId)) return lockedOut(searcher, LOCKED_CODE);
      let allowed = false;
      try { allowed = (await core.Users.hasPermission(playerId, PERMISSION)) === true; } catch { allowed = false; }
      // Staleness after the await: the same session, still in game, still alive, and not searched meanwhile.
      if (!live(searcher)) return { ok: false, reason: null };
      if (dead(searcher)) return lockedOut(searcher, "DEAD");
      if (stopped) return { ok: false, reason: outcome(searcher, "OFFLINE") };
      if (isLocked(playerId, sessionId)) return lockedOut(searcher, LOCKED_CODE);
      if (!service.viewOf(searcher.playerId, searcher.sessionId)) return { ok: false, reason: outcome(searcher, "OFFLINE") };

      const nearest = resolveNearest(playerId, maxDistance);
      if (!nearest.ok) return { ok: false, reason: outcome(searcher, nearest.code === "NO_TARGET" || nearest.code === "AMBIGUOUS_TARGET" ? nearest.code : "OFFLINE") };
      const target = { playerId: nearest.playerId, sessionId: nearest.sessionId, characterId: nearest.characterId };
      // A start range configured above the fixed 500 cm end distance would open a search that ends at once.
      if (dead(target) || apart(searcher, target) > END_DISTANCE_CM) return { ok: false, reason: outcome(searcher, "NO_TARGET") };
      // One request per searcher: the same target again is the same request (no second prompt); another target withdraws it.
      const asked = asking.get(playerId);
      if (asked && same(asked.searcher, searcher) && same(asked.target, target)) return { ok: true, reason: outcome(searcher, "SENT") };
      if (asked) withdraw(asked, null);
      const current = searches.get(playerId);
      if (current) finish(current, "REPLACED");
      if (holderOf(target)) return { ok: false, reason: outcome(searcher, "ALREADY_SEARCHED") };
      const seen = service.viewOf(target.playerId, target.sessionId);
      if (!seen || seen.characterId !== target.characterId) return { ok: false, reason: outcome(searcher, "OFFLINE") };
      if (allowed) return await show(searcher, target, "permission", userIdOf(searcher));
      return prompt(searcher, target);
    } catch (error) {
      logThrottled("search start", `[ms-inventory] starting a search failed: ${error?.code || error?.name || "UNKNOWN"}`);
      return { ok: false, reason: null };
    }
  }

  // ---- routes (the controller already checked the rate limit, the session and the readiness) ----

  // The target's answer. Only the target's own session can answer, once; anything else is refused and changes nothing.
  async function answer(ctx, input) {
    const parsed = parseAnswer(input);
    if (parsed === null) return refuse("INVALID_INPUT");
    if (stopped) return refuse("NOT_READY");
    const request = pending.get(parsed.requestId);
    if (!request || request.target.playerId !== ctx.playerId || request.target.sessionId !== ctx.sessionId || !live(request.target)) return refuse("ACCESS_DENIED");
    drop(request); // single use, whatever happens next
    const { searcher, target } = request;
    if (!parsed.accept) { outcome(searcher, "REFUSED"); return { ok: true }; }
    // STORY-07.09: an accept that fails withdraws the card of the target, which otherwise waits for a `searched` that never comes.
    const failed = () => { tell(target, EVENT.cancel, { requestId: request.requestId }); return { ok: true }; };
    if (breach(searcher, target)) { if (live(searcher)) outcome(searcher, "NO_TARGET"); return failed(); }
    if (!service.viewOf(searcher.playerId, searcher.sessionId) || !service.viewOf(target.playerId, target.sessionId)) { outcome(searcher, "OFFLINE"); return failed(); }
    return (await show(searcher, target, "consent", userIdOf(searcher))).ok ? { ok: true } : failed();
  }

  // The searcher's end (D23: only the searcher). A searcher with a pending request withdraws it.
  async function end(ctx, input) {
    if (!exactKeys(input, [])) return refuse("INVALID_INPUT");
    const search = searches.get(ctx.playerId);
    if (search && search.searcher.sessionId === ctx.sessionId) { finish(search, "ENDED"); return { ok: true }; }
    const request = asking.get(ctx.playerId);
    if (request && request.searcher.sessionId === ctx.sessionId) { withdraw(request, null); return { ok: true }; }
    return refuse("ACCESS_DENIED");
  }

  // ---- what happens around a search (main.js forwards these) ----

  // The service's ms:inventoryClosed: the SEARCHER closing the inventory ends the search; the target closing theirs changes nothing (D23).
  function serviceEvent(name, payload) {
    if (name !== "ms:inventoryClosed" || !isPlain(payload)) return;
    const search = searches.get(payload.playerId);
    if (!search || search.searcher.sessionId !== payload.sessionId) return;
    const reason = payload.reason === "DEAD" ? "DEAD" : payload.reason === "STOPPED" ? "STOPPED" : ["SESSION_END", "DISCONNECT"].includes(payload.reason) ? "LEFT" : "CLOSED";
    finish(search, reason);
  }
  // Ends every search and request of a player: `matches(party)` names the side(s) that went.
  function endWhere(matches, reason) {
    for (const search of [...searches.values()]) if (matches(search.searcher) || matches(search.target)) finish(search, reason);
    for (const request of [...pending.values()]) {
      if (matches(request.searcher)) withdraw(request, null);
      else if (matches(request.target)) withdraw(request, live(request.searcher) ? "NO_TARGET" : null);
    }
  }
  // ms:playerDied { playerId, sessionId }.
  function died(payload) {
    if (!isPlain(payload) || !Number.isSafeInteger(payload.playerId) || typeof payload.sessionId !== "string") return;
    endWhere(party => party.playerId === payload.playerId && party.sessionId === payload.sessionId, "DEAD");
  }
  // The lifecycle's onLeave { playerId, sessionId }: left the game, another character, a disconnect or a session end.
  function left(info) {
    if (!isPlain(info) || !Number.isSafeInteger(info.playerId) || typeof info.sessionId !== "string") return;
    endWhere(party => party.playerId === info.playerId && party.sessionId === info.sessionId, "LEFT");
  }
  function release(playerId) { endWhere(party => party.playerId === playerId, "LEFT"); }
  function sessionEnded(sessionId) { endWhere(party => party.sessionId === sessionId, "LEFT"); }
  // Resource stop: every request is withdrawn and every search ends (banner off, end event and audit row; the service closes the UIs).
  function shutdown() {
    for (const request of [...pending.values()]) withdraw(request, null);
    for (const search of [...searches.values()]) finish(search, "STOPPED");
    stopped = true;
    if (watcher !== null) { const handle = watcher; watcher = null; safely("clearTimer", () => clearTimer(handle)); }
  }

  return Object.freeze({
    start,
    routes: Object.freeze({ "ms-inventory:search:answer": answer, "ms-inventory:search:end": end }),
    selectSecondary, serviceEvent, died, left, release, sessionEnded, shutdown, isLocked, guardRoutes,
    stats: () => ({ pending: pending.size, searches: searches.size, targets: targets.size, watching: watcher !== null }),
  });
}

module.exports = { createSearchFlow, PROMPT_MS, END_DISTANCE_CM, WATCH_MS, PERMISSION, PUBLIC_KEY, UNLOCKED_ROUTES };
