"use strict";

// Item use flow of ms-inventory (STORY-04.07; plan 4.1, 4.3, 4.12 rulings 1 and 3, D12, D20, P15): the routes of `ms-inventory:use`,
// `:use:cancel` and `:action`, and the `use:ended` message. Pure and injected like inventory.js: the service, the handler registry, the veto
// hooks, the ms-core / ms-character views, the lazy Hud, the clock, the timers and the senders are parameters.
//
// One use per player, in two phases:
//   waiting  the server-timed progress (useTimeMs). Nothing is locked or consumed. It is cancelled by a move / give request on the slot (even
//            when that request is then refused), a server change of the slot, the inventory closing and death.
//   running  the progress is over. The cost (consumed units, or the wear of one use) is PAID FIRST, in the same synchronous step that locks
//            the slot, and only then is the registered handler called (SEC-01, design (a)). The handler has 10 s. A request or a close no
//            longer cancels it; an ended session, a disconnect or a reused player id only detach it from the player: the call, the paid cost
//            and the slot lock (which keeps the inventory loaded) stay until the handler answers or times out.
// The cost is given back (one step, by inventory key and load token) only on a definite "no effect" answer: anything but `true` within 10 s,
// or a late answer that is not `true`. A `true` at any time keeps it, a handler that never answers keeps it, a resource stop keeps it, and a
// refund the inventory refuses (database down, veto, no room, unloaded) keeps it: never an effect without its cost.
// Only registered handlers run: a native item is never used through the game's inventory (D12).
// Cooldowns are per character per item and live in memory only.

const rules = require("./rules");
const { toWire, isServiceCode } = require("./codes");
const { readReqId } = require("./controller");
const { SLOT_MAX, REV_MAX } = require("./payloads");
const { ITEM_NAME_PATTERN } = require("./items");

const HANDLER_TIMEOUT_MS = 10000;
const LOG_THROTTLE_MS = 60 * 1000;
const ENDED_EVENT = "ms-inventory:use:ended";
// Close reasons of the service after which nobody is left to tell: the use is dropped without a message.
const SILENT_CLOSE_REASONS = Object.freeze(["SESSION_END", "DISCONNECT", "STOPPED"]);

const isFn = value => typeof value === "function";
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const refuse = code => ({ ok: false, code });

// Exact shapes of plan 4.3: `{ reqId, slot, rev }` plus `extra` keys, nothing else.
function parseRequest(input, keys) {
  if (!isObject(input) || Object.keys(input).length !== keys.length || !keys.every(key => Object.prototype.hasOwnProperty.call(input, key))) return null;
  if (readReqId(input) === null) return null;
  if (keys.includes("slot") && !isInt(input.slot, 1, SLOT_MAX)) return null;
  if (keys.includes("rev") && !isInt(input.rev, 0, REV_MAX)) return null;
  if (keys.includes("actionId") && !(typeof input.actionId === "string" && ITEM_NAME_PATTERN.test(input.actionId))) return null;
  return input;
}

function createUseFlow(deps = {}) {
  const { service, handlers, getDefinition, core, characters, send, emit, clock, setTimer, clearTimer, hooks = null, logger = console } = deps;
  const getHud = isFn(deps.getHud) ? deps.getHud : () => null;
  const writable = isFn(deps.writable) ? deps.writable : () => null;
  if (!service || !isFn(service.inspect)) throw new TypeError("service must be the inventory service");
  if (!handlers || !isFn(handlers.getUse) || !isFn(handlers.getAction)) throw new TypeError("handlers must provide getUse and getAction");
  if (!core || !core.Users || !isFn(core.Users.get) || !isFn(core.Users.isReady)) throw new TypeError("core.Users.get and isReady must be functions");
  if (!characters || !isFn(characters.isPlaying)) throw new TypeError("characters.isPlaying must be a function");
  for (const [name, fn] of [["getDefinition", getDefinition], ["send", send], ["emit", emit], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }

  const views = new Map(); // playerId -> { sessionId, characterId } while that player's inventory is open
  const records = new Map(); // playerId -> the use in progress
  const cooldowns = new Map(); // "<characterId>\u0000<item>" -> clock value at which it ends
  const calls = new Set(); // handler calls that have not settled
  const active = new Set(); // running uses whose cost is paid and whose handler has not answered in time (attached or detached from a player)
  const lastLog = new Map();
  let stopped = false;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a use */ }
  }
  const codeOf = error => {
    const candidate = error && (typeof error.code === "string" ? error.code : typeof error.name === "string" ? error.name : null);
    return candidate !== null && /^[A-Za-z0-9_]{1,48}$/.test(candidate) ? candidate : "UNKNOWN";
  };
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled(label, `[ms-inventory] ${label} failed: ${codeOf(error)}`); return undefined; }
  }

  // The session `sessionId` of `playerId` is live and ready and the player is in game with `characterId` (player ids are reused).
  function alive({ playerId, sessionId, characterId }) {
    try {
      const session = core.Users.get(playerId);
      if (!session || session.sessionId !== sessionId || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return false;
      const selected = characters.getSelected(playerId);
      return Boolean(selected) && selected.characterId === characterId;
    } catch { return false; }
  }

  // ---- shared by use and action ----

  // The row a request points at, in the open inventory of that session, at the revision the page saw.
  function locate({ playerId, sessionId }, slot, rev) {
    const view = views.get(playerId);
    if (!view || view.sessionId !== sessionId || !alive({ playerId, sessionId, characterId: view.characterId })) return refuse("ACCESS_DENIED");
    const key = "char:" + view.characterId;
    const state = service.inspect(key);
    if (!state.ok) return refuse(state.code ?? "UNKNOWN_INVENTORY");
    if (state.rev !== rev) return refuse("REVISION_CONFLICT");
    const found = service.getSlot(key, slot);
    if (!found.ok || !found.item) return refuse("INSUFFICIENT_COUNT");
    const definition = getDefinition(found.item.name);
    if (!definition) return refuse("UNKNOWN_ITEM");
    return { ok: true, key, characterId: view.characterId, row: found.item, definition };
  }

  // Calls a registered handler and resolves { failed, value, timedOut? }: a throw, a rejection and 10 s without an answer are failures
  // (timedOut: true for the last). Never rejects. `onLate(outcome)`, when given, receives the handler's own answer if it comes after the call
  // was already settled by the timeout or a shutdown.
  function callHandler(label, handler, playerId, context, onLate = null) {
    return new Promise(resolve => {
      const call = { timer: null, settle: null };
      call.settle = outcome => {
        if (!calls.delete(call)) return false;
        clearTimer(call.timer);
        resolve(outcome);
        return true;
      };
      calls.add(call);
      call.timer = setTimer(() => {
        logThrottled(label + " timeout", `[ms-inventory] the ${label} handler did not answer in time`);
        call.settle({ failed: true, timedOut: true });
      }, HANDLER_TIMEOUT_MS);
      const answered = outcome => { if (!call.settle(outcome) && onLate) safely(label + " late answer", () => onLate(outcome)); };
      new Promise(answer => answer(handler(playerId, context))).then(
        value => answered({ failed: false, value }),
        error => { logThrottled(label + " threw", `[ms-inventory] the ${label} handler failed: ${codeOf(error)}`); answered({ failed: true }); },
      );
    });
  }

  // ---- the use record ----

  // Detaches the record from its player without a message. False when it is not the current one any more. It never releases the slot lock
  // of a running use: that lock belongs to the handler call (complete / shutdown release it), so the inventory stays loaded for the refund.
  function take(record) {
    if (records.get(record.playerId) !== record) return false;
    records.delete(record.playerId);
    if (record.timer !== null) { clearTimer(record.timer); record.timer = null; }
    return true;
  }
  function unlock(record) {
    const release = record.release;
    record.release = null;
    if (release) safely("use unlock", release);
  }
  function report(record, state, code) {
    if (alive(record)) safely("send use:ended", () => send(record.playerId, ENDED_EVENT, { reqId: record.reqId, state, code }));
  }
  function finish(record, state, code) {
    if (!take(record)) return false;
    report(record, state, code);
    return true;
  }

  function unchanged(record) {
    const found = service.getSlot(record.key, record.slot);
    const row = found.ok ? found.item : null;
    return Boolean(row) && row.name === record.name && row.count === record.count && rules.metadataEqual(row.metadata, record.metadata);
  }

  // Why the progress cannot end in a handler call, as a service code, or null.
  function refusalAtEnd(record) {
    const blocked = writable(record.key);
    if (blocked) return isServiceCode(blocked) ? blocked : "DATABASE_UNAVAILABLE";
    if (rules.durabilityState(record.definition, record.metadata, clock()).broken) return "ITEM_BROKEN";
    return handlers.getUse(record.name) ? null : "ITEM_NOT_USABLE";
  }

  // SEC-01: what a use costs, paid BEFORE the handler call: the consumed units, or else the wear of one use. Synchronous, one service
  // mutation at most, through the service's write gate, slot locks and veto hooks (a refusal there means the handler is never called).
  // Resolves { ok: true, cost } where cost says how to give it back: none | units (count) | wear | unit (the wear removed the item).
  function payCost(record) {
    const { key, slot, name, metadata, definition } = record;
    if (definition.consume > 0) {
      const removed = service.remove(key, name, definition.consume, { slot });
      return removed.ok ? { ok: true, cost: { kind: "units", count: definition.consume } } : removed;
    }
    if (definition.durability?.degradePerUse === undefined) return { ok: true, cost: { kind: "none" } };
    const worn = rules.wearMetadata(definition, metadata, clock());
    if (worn.durability.remove) {
      const removed = service.remove(key, name, 1, { slot });
      return removed.ok ? { ok: true, cost: { kind: "unit" } } : removed;
    }
    const set = service.setDurability(key, slot, worn.metadata.durability);
    return set.ok ? { ok: true, cost: { kind: "wear" } } : set;
  }

  // Gives the paid cost back in one synchronous step, by inventory key and load token (never by session): the units go back to their slot,
  // or anywhere they fit when the slot holds something else; the wear is undone only while the row is still exactly the worn one. Must be
  // called with the slot unlocked. A refusal is returned, never thrown: the cost then stays paid (the safe side).
  function refund(record) {
    const { key, slot, name, metadata, cost, token } = record;
    if (!cost || cost.kind === "none") return { ok: true };
    if (!service.isLoaded(key, token)) return refuse("UNKNOWN_INVENTORY");
    if (cost.kind === "wear") {
      const found = service.getSlot(key, slot);
      const row = found.ok ? found.item : null;
      const after = record.after;
      if (!row || !after || row.name !== after.name || row.count !== after.count || !rules.metadataEqual(row.metadata, after.metadata)) return refuse("CHANGED");
      return service.setMetadata(key, slot, structuredClone(metadata));
    }
    const count = cost.kind === "units" ? cost.count : 1;
    const back = service.add(key, name, count, structuredClone(metadata), slot);
    return back.ok ? back : service.add(key, name, count, structuredClone(metadata));
  }
  function giveBack(record) {
    const back = safely("use refund", () => refund(record)) ?? refuse("INTERNAL_ERROR");
    record.cost = null; // at most one refund
    if (!back.ok) logThrottled("use refund", `[ms-inventory] the cost of a failed use of ${record.name} could not be given back (${back.code ?? "UNKNOWN"}); it stays paid`);
  }
  function startCooldown(record) {
    if (record.definition.cooldownMs > 0) cooldowns.set(record.characterId + "\u0000" + record.name, clock() + record.definition.cooldownMs);
  }

  // The handler answered in time (or timed out). The cost is already paid; the slot is unlocked first, so a refund is not refused by our own
  // lock, and nothing awaits from here on, so nothing interleaves between the unlock and the refund.
  function complete(record, outcome) {
    if (!active.delete(record)) return;
    // False once the session ended, the player left or the id was reused: the use is then settled by key, without a message or event.
    const attached = take(record);
    unlock(record);
    if (!outcome.failed && outcome.value === true) {
      startCooldown(record);
      if (!attached || !alive(record)) return;
      report(record, "done", "OK");
      const { playerId, sessionId, characterId, name, slot, metadata } = record;
      safely("emit ms:itemUsed", () => emit("ms:itemUsed", { playerId, sessionId, characterId, name, slot, metadata }));
      return;
    }
    // A timeout is not an answer: the handler may still apply its effect, so the cost stays paid until it says otherwise (lateAnswer).
    if (outcome.timedOut === true) record.late = true;
    else giveBack(record);
    if (attached) report(record, "failed", null);
  }

  // The handler answered after its 10 s (the player was already told the use failed). `true` keeps the paid cost (the effect happened);
  // anything else gives it back if the inventory is still the one that paid. Ignored after a resource stop.
  function lateAnswer(record, outcome) {
    if (stopped || record.late !== true) return;
    record.late = false;
    if (!outcome.failed && outcome.value === true) {
      startCooldown(record);
      logThrottled("use late", `[ms-inventory] a use handler of ${record.name} answered true after the timeout; the cost paid before the call stays paid`);
      return;
    }
    giveBack(record);
  }

  // The progress timer ended: re-validate everything, pay the cost, lock the slot and call the handler (pay + lock in one synchronous step).
  function progressEnded(record) {
    if (records.get(record.playerId) !== record) return;
    record.timer = null;
    if (!alive(record)) { take(record); return; }
    if (!unchanged(record)) { finish(record, "cancelled", "CHANGED"); return; }
    const refusal = refusalAtEnd(record);
    if (refusal) { finish(record, "failed", toWire(refusal)); return; }
    const loaded = service.inspect(record.key);
    if (!loaded.ok) { finish(record, "failed", toWire(loaded.code ?? "UNKNOWN_INVENTORY")); return; }
    record.token = loaded.token;
    const registered = handlers.getUse(record.name); // looked up before the payment: nothing may throw between paying and calling
    if (!registered || !isFn(registered.handler)) { finish(record, "failed", toWire("ITEM_NOT_USABLE")); return; }
    // Running BEFORE the cost is paid: the commit re-enters inventoryChanged, which must not cancel this use as "changed".
    record.running = true;
    const paid = payCost(record);
    if (!paid.ok) { finish(record, "failed", toWire(paid.code)); return; }
    record.cost = paid.cost;
    const found = service.getSlot(record.key, record.slot);
    record.after = found.ok && found.item ? { name: found.item.name, count: found.item.count, metadata: structuredClone(found.item.metadata) } : null;
    const lock = service.lockSlot(record.key, record.slot);
    if (!lock.ok) { giveBack(record); finish(record, "failed", toWire(lock.code)); return; }
    record.release = lock.release;
    active.add(record);
    const { playerId, sessionId, characterId, name, slot, metadata } = record;
    callHandler("use", registered.handler, playerId, { name, slot, metadata: structuredClone(metadata), sessionId, characterId }, outcome => lateAnswer(record, outcome))
      .then(outcome => complete(record, outcome))
      .catch(error => {
        // The cost stays paid: whether the handler applied its effect is unknown here.
        logThrottled("use end", `[ms-inventory] ending a use failed: ${codeOf(error)}`);
        active.delete(record);
        take(record);
        unlock(record);
      });
  }

  // ---- routes ----

  function startUse(ctx, input) {
    const request = parseRequest(input, ["reqId", "slot", "rev"]);
    if (request === null) return refuse("INVALID_INPUT");
    if (stopped) return refuse("NOT_READY");
    const current = records.get(ctx.playerId);
    if (current) {
      if (current.sessionId === ctx.sessionId) return refuse("BUSY");
      take(current); // left over from another session of a reused player id
    }
    const target = locate(ctx, request.slot, request.rev);
    if (!target.ok) return target;
    const { key, characterId, row, definition } = target;
    const blocked = writable(key);
    if (blocked) return refuse(isServiceCode(blocked) ? blocked : "DATABASE_UNAVAILABLE");
    if (definition.usable !== true || !handlers.getUse(row.name)) return refuse("ITEM_NOT_USABLE");
    if (rules.durabilityState(definition, row.metadata, clock()).broken) return refuse("ITEM_BROKEN");
    if (definition.consume > row.count) return refuse("INSUFFICIENT_COUNT");
    // Wear belongs to one unit and a stack shares its metadata (handoff open question 5: refused today).
    if (!definition.consume && definition.durability?.degradePerUse !== undefined && row.count > 1) return refuse("ITEM_NOT_USABLE");
    const cooldownKey = characterId + "\u0000" + row.name;
    if (cooldowns.has(cooldownKey)) {
      if (clock() < cooldowns.get(cooldownKey)) return refuse("COOLDOWN");
      cooldowns.delete(cooldownKey);
    }
    if (hooks && hooks.check("use", { playerId: ctx.playerId, name: row.name, count: definition.consume, key, slot: request.slot }) === false) return refuse("VETOED");

    const record = {
      playerId: ctx.playerId, sessionId: ctx.sessionId, characterId, reqId: ctx.reqId, key, slot: request.slot,
      name: row.name, count: row.count, metadata: row.metadata, definition, timer: null, release: null, running: false,
      token: null, cost: null, after: null, late: false,
    };
    records.set(record.playerId, record);
    const ms = definition.useTimeMs ?? 0;
    // Always a timer, also for 0 ms: the `result` of this request is sent before the handler can end the use.
    record.timer = setTimer(() => safely("use progress", () => progressEnded(record)), ms);
    return { ok: true, data: { ms } };
  }

  // The player's own cancel. No `result`: the request id is the one of the use, already answered, and `use:ended` is the answer.
  function cancelUse(ctx, input) {
    if (parseRequest(input, ["reqId"]) === null) return refuse("INVALID_INPUT");
    const record = records.get(ctx.playerId);
    if (record && !record.running && record.sessionId === ctx.sessionId && record.reqId === input.reqId) finish(record, "cancelled", "user");
    return undefined;
  }

  // An extra context-menu action. Nothing is consumed and the slot is not locked: the handler may change the item itself.
  // Only an explicit `false` refuses (an action handler may return nothing).
  async function runAction(ctx, input) {
    const request = parseRequest(input, ["reqId", "slot", "actionId", "rev"]);
    if (request === null) return refuse("INVALID_INPUT");
    if (stopped) return refuse("NOT_READY");
    const target = locate(ctx, request.slot, request.rev);
    if (!target.ok) return target;
    const { characterId, row, definition } = target;
    if (!definition.actions?.some(action => action.id === request.actionId)) return refuse("INVALID_INPUT");
    const registered = handlers.getAction(row.name, request.actionId);
    if (!registered) return refuse("ITEM_NOT_USABLE");
    const context = { name: row.name, slot: request.slot, metadata: row.metadata, sessionId: ctx.sessionId, characterId };
    const outcome = await callHandler("action", registered.handler, ctx.playerId, context);
    if (stopped) return refuse("NOT_READY");
    if (!alive({ playerId: ctx.playerId, sessionId: ctx.sessionId, characterId })) return refuse("SESSION_MISMATCH");
    if (outcome.failed) return refuse("INTERNAL_ERROR");
    return outcome.value === false ? refuse("VETOED") : { ok: true };
  }

  const routes = Object.freeze({
    "ms-inventory:use": async (ctx, input) => startUse(ctx, input),
    "ms-inventory:use:cancel": async (ctx, input) => cancelUse(ctx, input),
    "ms-inventory:action": runAction,
  });

  // ---- what happens around a use (main.js forwards these) ----

  // P15: called with every client event BEFORE the controller, so a move (move, split, drop) or give request on the slot cancels the use even
  // when the request is then refused. It only ever cancels the sender's own use.
  function requested(name, playerId, input) {
    const record = records.get(playerId);
    if (!record || record.running || !isObject(input)) return;
    const isSlot = ref => isObject(ref) && ref.inv === "player" && ref.slot === record.slot;
    const touches = name === "ms-inventory:move" ? isSlot(input.from) || isSlot(input.to) : (name === "ms-inventory:give" || name === "ms-inventory:drop") && input.slot === record.slot;
    if (!touches) return;
    if (!alive(record)) { take(record); return; }
    finish(record, "cancelled", "MOVED");
  }

  // The service committed a mutation: a waiting use whose row is not the same any more is cancelled.
  function inventoryChanged(changes) {
    if (!Array.isArray(changes)) return;
    for (const record of [...records.values()]) {
      if (!record.running && changes.some(change => change && change.key === record.key) && !unchanged(record)) finish(record, "cancelled", "CHANGED");
    }
  }

  // The toast of a close the player asked for. The service gives the HUD back before it announces the close, so the toast is visible.
  function warnClosed(record) {
    const hud = safely("Hud lookup", getHud);
    if (!hud || !isFn(hud.notify)) return;
    const label = record.metadata.label ?? record.definition.label ?? record.name;
    const toast = { type: "warning", title: "Uso cancelado", text: `Fechaste o inventário antes de acabar: a ${label} não foi gasta.` };
    safely("Hud.notify", () => hud.notify(record.playerId, toast, { sessionId: record.sessionId }));
  }

  // The events the service emits (ms:inventoryOpened / ms:inventoryClosed) tell which inventories are open and why one closed.
  function serviceEvent(name, payload) {
    if (!payload) return;
    if (name === "ms:inventoryOpened") { views.set(payload.playerId, { sessionId: payload.sessionId, characterId: payload.characterId }); return; }
    if (name !== "ms:inventoryClosed") return;
    if (views.get(payload.playerId)?.sessionId === payload.sessionId) views.delete(payload.playerId);
    const record = records.get(payload.playerId);
    if (!record || record.sessionId !== payload.sessionId) return;
    // A running use is only detached: its paid cost, slot lock and handler call stay until the handler answers (SEC-01).
    if (SILENT_CLOSE_REASONS.includes(payload.reason)) { take(record); return; }
    if (record.running) return;
    if (finish(record, "cancelled", payload.reason === "DEAD" ? "DEAD" : "CLOSED") && payload.reason === "CLIENT" && alive(record)) warnClosed(record);
  }

  // STORY-04.16: a search of this player became active. Their use still waiting on its timer ends with CHANGED and nothing is consumed; a
  // running use finishes (its slot is already locked). Only that session's use. False when there was none to cancel.
  function cancelWaiting(playerId, sessionId) {
    const record = records.get(playerId);
    if (!record || record.running || record.sessionId !== sessionId) return false;
    return finish(record, "cancelled", "CHANGED");
  }

  // A disconnect or an ended session drops a waiting use (nothing was paid) and detaches a running one: its handler call, paid cost and slot
  // lock stay, so the answer is settled by inventory key while the lock keeps the inventory loaded (SEC-01).
  function release(playerId) {
    const record = records.get(playerId);
    if (record) take(record);
    views.delete(playerId);
  }
  function sessionEnded(sessionId) {
    for (const [playerId, view] of [...views]) if (view.sessionId === sessionId) views.delete(playerId);
    for (const record of [...records.values()]) if (record.sessionId === sessionId) take(record);
  }
  // Resource stop: waiting uses are dropped (nothing was paid). A running use keeps the cost it paid before the call and is never refunded
  // (the handler may still apply its effect after the stop, and the service is stopping); its slot is unlocked and a later answer is ignored.
  function shutdown() {
    stopped = true;
    for (const record of [...records.values()]) take(record);
    for (const record of [...active]) unlock(record);
    active.clear();
    for (const call of [...calls]) call.settle({ failed: true });
    views.clear();
    cooldowns.clear();
  }

  return Object.freeze({ routes, requested, inventoryChanged, serviceEvent, cancelWaiting, release, sessionEnded, shutdown });
}

module.exports = { createUseFlow, HANDLER_TIMEOUT_MS };
