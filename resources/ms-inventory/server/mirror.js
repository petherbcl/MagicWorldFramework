"use strict";

// Native mirror of ms-inventory (STORY-04.06; plan 3.4, 4.6, 4.7 and 4.13 rulings 2 to 5; evidence in docs/ms-inventory-runtime-findings.md (a) to
// (c)). Pure and injected like lifecycle.js: the service, the item definitions, the game adapter (`bind`, server/game.js), the session check, the
// clock and the timers are parameters, so this file never touches ArcaneMP globals and never calls `player.inventory` itself.
//
// The authority is ms-inventory's own row. The game's inventory is a mirror of it: the DESIRED native set is
//   - every worn piece (equipment slot -> one gear row, `equipped: true`, with the stats / identified / appearanceOverride of `metadata.gear`), and
//   - one row per distinct `tool` / `mount` item held in the player inventory.
// A bag gear piece has no native row. Rows the mirror manages are the ones of the game's inventory (`player.inventory.list()`, the server model)
// whose native id belongs to an item definition of the matching kind. Every other native row (the extra mount the game adds when a broom is
// given, a consumable, anything the client reports on its own) is FOREIGN: never adopted, never copied into an item and never cleaned up with a
// `replace` / `remove` (an unadopted native row vanishes by itself, finding (d)). Loot adoption is STORY-04.14 (server/loot.js), not here: the
// mirror only takes the native row of credited loot out again, when loot.js queues it with `retire` (one more remove in the next patch).
//
// Sequencing, per player, one native operation at a time (a queue made of one loop that re-plans after every step; authoritative mutations stay
// synchronous and only this native follow-up waits, plan 4.7):
//   - equip (ruling 4.13-2, finding (a)): `gear.unequip(slot)` of the piece worn in that slot FIRST, then wait until the report shows that old row
//     `equipped: false` (the spike saw 0.8 to 1.3 s; UNEQUIP_WAIT_MS), and only then `inventory.give(<gear id>, 1, { equipped: true, ... })`. Giving
//     into an occupied slot makes the game auto-unequip and the settle fails with NATIVE_APPLY_FAILED / ROW_MISMATCH. The spike did not test giving
//     without waiting, so this code never does.
//   - unequip and removal: `gear.unequip(slot)`, the row stays with `equipped: false`, and only after the report is the row removed (a patch).
//     `inventory.remove` of a worn row is never issued: it would leave the piece on the body with no row.
//   - tools, mounts and the removal of stale rows are one `patch(ops, { expectedRevision })`, retried once on REVISION_CONFLICT.
//   - NATIVE_APPLY_FAILED / ROW_MISMATCH (or a timeout) is NOT a hard failure (finding (a)): the mirror re-reads the native report and compares it
//     with the desired set; equal means accepted, otherwise one throttled error and a bounded retry. Nothing here throws and nothing kicks.
//   - hood (ruling 4.13-3, finding (b)): `give` never carries `hoodUp`. After a settled equip (and on activation) a stored `hoodUp: true` on a worn
//     `hooded` piece is asked of the client with `ms-inventory:hood { up }` (OP-11; the toggle itself is STORY-07.12).
//   - game reports (ruling 4.13-4, finding (b)): on playerInventoryUpdated AND playerInventoryChanged the native report is read and the stats,
//     `identified` and `hoodUp` of the worn rows are written back into `metadata.gear` after validation (integers inside the bounds of plan 3.4).
//     The roll is a client claim (SEC-03): it is persisted only inside the per-definition ceilings and as one monotonic upgrade step (judgeStats),
//     and every accepted change queues one `gear_stats` audit row; anything else is ignored and logged once.
//     The native row never creates, removes or moves an authoritative item; `appearanceOverride` is never written back (no code path sets it).
//
// Nothing logged carries a metadata value or a player identity; item names (definition names, pattern checked) and game codes only.

const { GEAR_SLOTS, GEAR_STAT_FIELDS, GEAR_STAT_LIMITS } = require("./items");

// How long to wait for the report that shows the old row `equipped: false` after `gear.unequip`. The spike saw 0.8 to 1.3 s (finding (a));
// 5 s keeps a margin of almost four times the slowest observation without stalling an equip for long when the report never comes.
const UNEQUIP_WAIT_MS = 5000;
const SETTLE_TIMEOUT_MS = 10000; // waitForRevision: the game applies a revision in well under a second; a lost one must not hold the queue
const CALL_TIMEOUT_MS = 10000; // one gear / inventory call whose callback never fires
const FRESH_MS = 10000; // a row this mirror just gave counts as the piece it was given for until its report arrives
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 16000;
const MAX_RETRIES = 5; // consecutive timer retries of an unsettled mirror; an authoritative change starts over
const MAX_STEPS = 24; // native steps of one pass; far above any real diff, the guard against a runaway
const LOG_THROTTLE_MS = 60 * 1000;
const STAT_MAX = 1000000; // doc: "the numbers are whole, from 0 to 1000000"
const TRAITS_MAX = 3;
const TRAIT_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const LOOK_PATTERN = /^[A-Za-z0-9_]{1,64}$/; // a bare gear look id such as "Back_001_Basic"
const VARIATION_PATTERN = /^[0-9a-fA-F]{1,64}$/;
const DECIMAL = /^[1-9][0-9]{0,18}$/;
const TRANSIENT = new Set(["DATABASE_UNAVAILABLE", "NOT_READY", "SLOT_LOCKED", "BUSY", "REVISION_CONFLICT"]); // refusals that are retried quietly

const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isFn = value => typeof value === "function";
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const lower = value => (typeof value === "string" ? value.toLowerCase() : "");
// Variations (and native ids) compare case-insensitively: the game's are uppercase hex, the ones `give` creates are lowercase (ruling 4.13-5).
const sameText = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const codeOf = error => {
  const candidate = error && (typeof error.code === "string" ? error.code : typeof error.name === "string" ? error.name : null);
  return candidate !== null && /^[A-Za-z0-9_]{1,48}$/.test(candidate) ? candidate : "UNKNOWN";
};

// ---- stats (validated before they are given or written back) ----

// A roll as { level, offense, defense, cooldown, upgrades, traits } with the game's defaults for what is missing (0 and none), or null when
// anything is not a whole number inside 0..1000000 or the traits are not at most three plain ids. null/undefined input is null too.
function normalizeStats(stats) {
  if (!isPlain(stats)) return null;
  const out = {};
  for (const field of ["level", "offense", "defense", "cooldown", "upgrades"]) {
    const value = stats[field] === undefined ? 0 : stats[field];
    if (!isInt(value, 0, STAT_MAX)) return null;
    out[field] = value;
  }
  const traits = stats.traits === undefined ? [] : stats.traits;
  if (!Array.isArray(traits) || traits.length > TRAITS_MAX || !traits.every(trait => typeof trait === "string" && TRAIT_PATTERN.test(trait))) return null;
  out.traits = [...traits];
  return out;
}
// STORY-04.22 (SEC-03): the bounds of the roll a definition accepts from the game's report: its own `native.maxStats` / `native.maxStatStep` over
// the conservative defaults of items.js.
function statLimits(definition) {
  const native = definition && isPlain(definition.native) ? definition.native : {};
  const ceilings = { ...GEAR_STAT_LIMITS.ceilings, ...(isPlain(native.maxStats) ? native.maxStats : {}) };
  return { ceilings, step: isInt(native.maxStatStep, 1, STAT_MAX) ? native.maxStatStep : GEAR_STAT_LIMITS.step };
}
// Whether the client's reported roll may replace the stored one: null when accepted, else a stable refusal code.
//   - every stat is at most the ceiling of its definition (CEILING);
//   - no stored roll (the piece was given without one and the game rolled it): the ceilings are the only bound;
//   - with a stored roll the change must be ONE Loom step: `upgrades` rises by exactly one (STEP), no stat falls (DECREASE) and none rises by more
//     than `limits.step` (JUMP). Without an upgrade the roll must not change at all (NO_UPGRADE).
function judgeStats(stored, reported, limits) {
  for (const field of GEAR_STAT_FIELDS) if (reported[field] > limits.ceilings[field]) return "CEILING";
  if (stored === null) return null;
  const upgraded = reported.upgrades - stored.upgrades;
  if (upgraded === 0) return statsEqual(stored, reported) ? null : "NO_UPGRADE";
  if (upgraded !== 1) return "STEP";
  for (const field of GEAR_STAT_FIELDS) {
    if (field === "upgrades") continue;
    const delta = reported[field] - stored[field];
    if (delta < 0) return "DECREASE";
    if (delta > limits.step) return "JUMP";
  }
  return null;
}
const statsEqual = (a, b) => ["level", "offense", "defense", "cooldown", "upgrades"].every(field => a[field] === b[field]) && a.traits.length === b.traits.length && a.traits.every((trait, index) => trait === b.traits[index]);
const storedVariation = gear => (typeof gear.variation === "string" && VARIATION_PATTERN.test(gear.variation) ? gear.variation : null);
const storedOverride = gear => (typeof gear.appearanceOverride === "string" && LOOK_PATTERN.test(gear.appearanceOverride) ? gear.appearanceOverride : null);
// What identifies "this piece" for the mirror: the native id, the stored roll and the look override. Hood and identified are the game's to change.
const pieceSignature = piece => JSON.stringify([lower(piece.itemId), normalizeStats(piece.gear.stats), storedOverride(piece.gear)]);

// ---- the desired set (pure) ----

// { worn: [{ slot, name, itemId, hooded, metadata, gear }], held: [{ kind, name, itemId }] } from a container document ({ items, equipment }).
// A worn orphan, a piece in a slot its definition does not name and a held item that is not a tool or mount are not part of it.
function desiredSet(document, getDefinition) {
  const worn = [];
  const equipment = document && isPlain(document.equipment) ? document.equipment : {};
  for (const slot of GEAR_SLOTS) {
    const piece = equipment[slot];
    if (!piece) continue;
    const definition = getDefinition(piece.name);
    if (!definition || definition.kind !== "gear" || !definition.native || definition.native.slot !== slot) continue;
    const metadata = isPlain(piece.metadata) ? piece.metadata : {};
    worn.push({ slot, name: piece.name, itemId: definition.native.itemId, hooded: definition.hooded === true, metadata, gear: isPlain(metadata.gear) ? metadata.gear : {} });
  }
  const held = new Map();
  for (const row of document && Array.isArray(document.items) ? document.items : []) {
    const definition = getDefinition(row.name);
    if (!definition || (definition.kind !== "tool" && definition.kind !== "mount") || !definition.native) continue;
    const id = lower(definition.native.itemId);
    if (!held.has(id)) held.set(id, { kind: definition.kind, name: definition.name, itemId: definition.native.itemId });
  }
  return { worn, held: [...held.values()] };
}

// The options of `give` for a worn piece: equipped, plus identified, the stored roll and the look override. Never `hoodUp` (finding (b)).
function giveOptions(piece) {
  const options = { equipped: true };
  if (piece.gear.identified === true) options.identified = true;
  const stats = normalizeStats(piece.gear.stats);
  if (stats !== null) options.stats = stats;
  const override = storedOverride(piece.gear);
  if (override !== null) options.appearanceOverride = override;
  return options;
}

// ---- rows ----

// The rows the mirror reasons about: the server model (immediate after a change, and the only list of rows that are ours) with the client's
// report laid over each one it matches (native id, variation and kind, case-insensitive): the report knows `equipped`, `hoodUp`, `stats`...
function mergeRows(server, native) {
  const pool = Array.isArray(native) ? native.map(row => ({ row, used: false })) : [];
  return server.map(row => {
    const match = pool.find(entry => !entry.used && entry.row.kind === row.kind && sameText(entry.row.itemId, row.itemId) && sameText(entry.row.variation || "", row.variation || ""));
    if (match) { match.used = true; return { ...match.row, reported: true }; }
    return { ...row, reported: false };
  });
}

function createMirror(deps = {}) {
  const { service, getDefinition, listDefinitions, bind, isCurrent, clock, setTimer, clearTimer, logger = console } = deps;
  if (service === null || typeof service !== "object") throw new TypeError("service must be an object providing inspect and setMetadata");
  for (const [name, fn] of [["getDefinition", getDefinition], ["listDefinitions", listDefinitions], ["bind", bind], ["isCurrent", isCurrent], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }

  const players = new Map(); // playerId -> the record of the attached player
  const lastLog = new Map();
  let stopped = false;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break the mirror */ }
  }

  // ---- records ----

  // The attached player is still the one this record was made for: the ms-core session, the character and the connection (the game handle).
  function alive(ps) {
    if (stopped || ps.dead || players.get(ps.playerId) !== ps) return false;
    try { return ps.handle.connected() === true && isCurrent({ playerId: ps.playerId, sessionId: ps.sessionId, characterId: ps.characterId }) === true; } catch { return false; }
  }

  function dispose(ps) {
    if (ps.dead) return;
    ps.dead = true;
    if (players.get(ps.playerId) === ps) players.delete(ps.playerId);
    if (ps.retryHandle !== null) { try { clearTimer(ps.retryHandle); } catch { /* ignore */ } ps.retryHandle = null; }
    for (const waiter of [...ps.waiters]) waiter.finish(false);
  }

  // Reserved to the lifecycle (its `onActive` seam, after ms:inventoryReady): starts mirroring a player whose inventory is active.
  function attach(info) {
    if (stopped || !isPlain(info) || !isInt(info.playerId, 0, Number.MAX_SAFE_INTEGER) || typeof info.sessionId !== "string" || typeof info.characterId !== "string" || !DECIMAL.test(info.characterId) || typeof info.key !== "string") return false;
    const previous = players.get(info.playerId);
    if (previous) dispose(previous);
    let handle = null;
    try { handle = bind(info.playerId); } catch { handle = null; }
    if (!handle) { logThrottled("bind", "[ms-inventory] mirror: the game handle of a player is unavailable; the native inventory is not mirrored"); return false; }
    const ps = {
      playerId: info.playerId, sessionId: info.sessionId, characterId: info.characterId, key: info.key, handle,
      dead: false, running: false, again: false, retries: 0, retryHandle: null, waiters: new Set(),
      fresh: new Map(), // gear slot -> { itemId, variation|null, at } of the row just given
      synced: new Map(), // gear slot -> pieceSignature of the piece the native row stands for
      hoodSeen: new Map(), // lower-case variation -> the hood state last observed on that row
      hoodCheck: true,
      refused: new Map(), // gear slot -> the reported roll (JSON) already logged as refused, so a repeated report logs once (SEC-03)
      retired: new Map(), // lower-case "itemId\0variation" -> { itemId, variation, count }: foreign rows to take out (see retire)
    };
    players.set(ps.playerId, ps);
    kick(ps);
    return true;
  }
  // The player left (onLeave of the lifecycle). The native inventory belongs to the connection and is dropped with it; nothing is cleaned up here.
  function detach(info) {
    const ps = info && isInt(info.playerId, 0, Number.MAX_SAFE_INTEGER) ? players.get(info.playerId) : null;
    if (!ps || (typeof info.sessionId === "string" && ps.sessionId !== info.sessionId)) return false;
    dispose(ps);
    return true;
  }

  // ---- triggers ----

  // The service's onChange: an authoritative mutation of a player inventory (a move, an add, a removal, a metadata write).
  function inventoryChanged(changes) {
    if (!Array.isArray(changes)) return;
    for (const change of changes) {
      if (!change || change.kind !== "player") continue;
      for (const ps of [...players.values()]) if (ps.key === change.key) { ps.retries = 0; kick(ps); }
    }
  }
  // playerInventoryUpdated and playerInventoryChanged (main.js forwards both): the report arrived. It may complete a wait and may carry stat
  // writes that only produce playerInventoryChanged (finding (b)), so both events reconcile.
  function nativeReported(player) {
    for (const ps of [...players.values()]) {
      if (typeof ps.handle.isPlayer === "function" && ps.handle.isPlayer(player)) {
        for (const waiter of [...ps.waiters]) waiter.check();
        kick(ps);
      }
    }
  }
  // The item catalog changed (a resource registered or lost items): what is worn or held may now map differently.
  function catalogChanged() { for (const ps of [...players.values()]) kick(ps); }

  // STORY-04.14: a FOREIGN row that the server model took on purpose (native loot whose ms-inventory item was already credited) must leave
  // again. `row` is { itemId, variation?, count }. The removal joins the next patch of this player's queue, behind the native steps already
  // planned, and never removes more than the server model holds of that row; a row that is gone by then is forgotten. Managed rows are the
  // plan's business already (an unworn managed gear row is removed by it) and are not touched through here. Returns whether it was queued.
  function retire(info, row) {
    const ps = isPlain(info) && isInt(info.playerId, 0, Number.MAX_SAFE_INTEGER) ? players.get(info.playerId) : null;
    if (!ps || ps.sessionId !== info.sessionId || !alive(ps) || !isPlain(row)) return false;
    const variation = row.variation === undefined || row.variation === null ? "" : row.variation;
    if (typeof row.itemId !== "string" || !/^[A-Za-z0-9_]{1,128}$/.test(row.itemId) || !isInt(row.count, 1, 999999999)
      || typeof variation !== "string" || (variation !== "" && !VARIATION_PATTERN.test(variation))) return false;
    const id = lower(row.itemId) + "\u0000" + lower(variation);
    const queued = ps.retired.get(id);
    ps.retired.set(id, { itemId: row.itemId, variation, count: Math.min(999999999, (queued ? queued.count : 0) + row.count) });
    kick(ps);
    return true;
  }

  function kick(ps) {
    if (stopped || ps.dead) return;
    ps.again = true;
    if (ps.running) return;
    ps.running = true;
    // Always asynchronous: a kick comes from inside a service commit or an event handler and must never run native calls re-entrantly.
    Promise.resolve().then(() => loop(ps)).catch(error => { logThrottled("loop", `[ms-inventory] mirror: a pass crashed: ${codeOf(error)}`); }).finally(() => {
      ps.running = false;
      if (ps.again && alive(ps)) kick(ps); // a change that arrived while the loop was finishing
      else ps.again = false; // a player that is gone is not retried in a loop; the lifecycle detaches it
    });
  }

  function scheduleRetry(ps) {
    if (ps.dead || stopped || ps.retryHandle !== null) return;
    if (ps.retries >= MAX_RETRIES) { logThrottled("gave up", "[ms-inventory] mirror: the native inventory did not settle; retrying again at the next change"); return; }
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** ps.retries);
    ps.retries += 1;
    try { ps.retryHandle = setTimer(() => { ps.retryHandle = null; kick(ps); }, delay); } catch { ps.retryHandle = null; }
  }

  // ---- snapshot, plan ----

  function nativeIndex() {
    const index = new Map();
    for (const definition of listDefinitions()) {
      if (definition && definition.native && typeof definition.native.itemId === "string" && (definition.kind === "gear" || definition.kind === "tool" || definition.kind === "mount")) index.set(lower(definition.native.itemId), definition);
    }
    return index;
  }
  function annotate(row, index) {
    const definition = index.get(lower(row.itemId));
    const managed = Boolean(definition) && definition.kind === row.kind;
    return { ...row, managed, name: managed ? definition.name : null, slot: managed && row.kind === "gear" ? definition.native.slot : null };
  }

  // { desired, rows } or null when the inventory or the game is not readable. `nativeOnly` reads the client's report alone (the settle check).
  function snapshot(ps, nativeOnly = false) {
    if (!isFn(service.inspect)) return null; // a service without the read side mirrors nothing
    const info = service.inspect(ps.key);
    if (!info || info.ok !== true || info.characterId !== ps.characterId) return null;
    const view = ps.handle.rows();
    if (!view) return null;
    const index = nativeIndex();
    const raw = nativeOnly && view.native ? view.native.map(row => ({ ...row, reported: true })) : mergeRows(view.server, view.native);
    return { desired: desiredSet(info.document, getDefinition), rows: raw.map(row => annotate(row, index)) };
  }

  // The row just given for `slot` counts as the piece until the report arrives (its flags may still read "not worn").
  function freshRow(ps, slot, piece, inSlot, now) {
    const fresh = ps.fresh.get(slot);
    if (!fresh || now - fresh.at >= FRESH_MS || !sameText(fresh.itemId, piece.itemId)) return null;
    return inSlot.find(row => sameText(row.itemId, fresh.itemId) && (fresh.variation === null || sameText(row.variation, fresh.variation))) || null;
  }
  function rowSatisfies(row, piece, syncedSignature) {
    if (!sameText(row.itemId, piece.itemId) || row.equipped !== true) return false;
    const variation = storedVariation(piece.gear);
    if (variation !== null && !sameText(variation, row.variation)) return false;
    return syncedSignature === undefined || syncedSignature === pieceSignature(piece);
  }
  const removeOp = row => {
    const op = { op: "remove", itemId: row.itemId, count: isInt(row.count, 1, 999999999) ? row.count : 1 };
    if (typeof row.variation === "string" && row.variation !== "") op.variation = row.variation;
    return op;
  };

  // The next native step toward the desired set, or null when the managed rows already equal it. Pure over the snapshot.
  //   unequip: slots whose worn managed row is not the desired piece (the old piece of an equip, or a piece that left the body)
  //   give:    one gear piece into a slot that is free of managed worn rows
  //   patch:   tool / mount gives and the removal of managed rows that are neither desired nor worn
  // mode "settle" is the check after a failed settle: only whether the worn and held sets agree, so rows still waiting to be removed do not count.
  function planNext(ctx, ps, now, mode = "normal") {
    const useFresh = mode === "normal";
    const gearRows = ctx.rows.filter(row => row.managed && row.kind === "gear");
    const kept = new Set();
    const unequips = [];
    const gives = [];
    for (const slot of GEAR_SLOTS) {
      const piece = ctx.desired.worn.find(entry => entry.slot === slot) || null;
      const inSlot = gearRows.filter(row => row.slot === slot);
      const worn = inSlot.filter(row => row.equipped === true);
      if (piece) {
        const good = worn.find(row => rowSatisfies(row, piece, ps.synced.get(slot)));
        if (good) { kept.add(good); continue; }
        const recent = useFresh ? freshRow(ps, slot, piece, inSlot, now) : null;
        if (recent) { kept.add(recent); continue; }
      }
      if (worn.length > 0) unequips.push({ slot, rows: worn });
      else if (piece) gives.push({ slot, piece });
    }
    if (unequips.length > 0) return { type: "unequip", slots: unequips, sig: "unequip:" + unequips.map(entry => entry.slot + "=" + entry.rows.map(row => lower(row.variation)).join(",")).join(";") };
    if (gives.length > 0) return { type: "give", slot: gives[0].slot, piece: gives[0].piece, sig: "give:" + gives[0].slot + ":" + lower(gives[0].piece.itemId) };

    const ops = [];
    if (mode === "normal") for (const row of gearRows) if (!kept.has(row)) ops.push(removeOp(row)); // only unworn rows are left here: the unequip step came first
    const heldIds = new Set(ctx.desired.held.map(entry => lower(entry.itemId)));
    for (const entry of ctx.desired.held) {
      if (!ctx.rows.some(row => row.managed && row.kind === entry.kind && sameText(row.itemId, entry.itemId))) ops.push({ op: "give", itemId: entry.itemId, count: 1 });
    }
    if (mode === "normal") for (const row of ctx.rows) if (row.managed && (row.kind === "tool" || row.kind === "mount") && !heldIds.has(lower(row.itemId))) ops.push(removeOp(row));
    const retired = [];
    if (mode === "normal") { // foreign rows queued by retire(), already trimmed to what the server model holds (trimRetired)
      for (const [id, entry] of ps.retired) {
        const op = { op: "remove", itemId: entry.itemId, count: entry.count };
        if (entry.variation !== "") op.variation = entry.variation;
        ops.push(op);
        retired.push({ id, count: entry.count });
      }
    }
    if (ops.length > 0) return { type: "patch", ops, retired, sig: "patch:" + ops.map(op => op.op + ":" + lower(op.itemId) + ":" + lower(op.variation || "")).join(";") };
    return null;
  }

  // Keeps each queued foreign removal within what the server model still holds of that row (unmanaged rows of that native id and variation);
  // an entry whose row is gone (it vanished, or another removal took it) is forgotten.
  function trimRetired(ps, ctx) {
    for (const [id, entry] of [...ps.retired]) {
      const held = ctx.rows
        .filter(row => !row.managed && sameText(row.itemId, entry.itemId) && sameText(row.variation || "", entry.variation))
        .reduce((sum, row) => sum + (isInt(row.count, 1, 999999999) ? row.count : 0), 0);
      if (held <= 0) ps.retired.delete(id);
      else entry.count = Math.min(entry.count, held);
    }
  }

  // ---- waiting ----

  // Resolves true as soon as `predicate()` holds (checked now and on every native report) and false after `ms` (or when the player goes).
  function waitFor(ps, predicate, ms) {
    return new Promise(resolve => {
      let done = false;
      const waiter = { handle: null, check: null, finish: null };
      const test = () => { try { return predicate() === true; } catch { return false; } };
      waiter.finish = value => {
        if (done) return;
        done = true;
        ps.waiters.delete(waiter);
        if (waiter.handle !== null) { try { clearTimer(waiter.handle); } catch { /* ignore */ } }
        resolve(value);
      };
      waiter.check = () => { if (!done && test()) waiter.finish(true); };
      ps.waiters.add(waiter);
      waiter.check();
      if (!done) waiter.handle = setTimer(() => waiter.finish(test()), ms);
    });
  }
  // `promise` or { ok: false, code: "TIMEOUT" } after `ms`: a callback that never fires must not hold the queue forever.
  function timed(promise, ms) {
    return new Promise(resolve => {
      let done = false;
      let handle = null;
      const finish = value => { if (done) return; done = true; if (handle !== null) { try { clearTimer(handle); } catch { /* ignore */ } } resolve(value); };
      handle = setTimer(() => finish({ ok: false, code: "TIMEOUT" }), ms);
      Promise.resolve(promise).then(finish, error => finish({ ok: false, code: codeOf(error) }));
    });
  }

  // ---- steps ----

  // After a give or a patch: the game's report settled, or it failed (NATIVE_APPLY_FAILED / ROW_MISMATCH / timeout). A failure is accepted when
  // the client's report equals the desired set (finding (a)); otherwise one throttled error and the caller schedules a retry. Never throws.
  async function settle(ps, revision, label) {
    const waited = isInt(revision, 0, Number.MAX_SAFE_INTEGER) ? await timed(ps.handle.waitForRevision(revision), SETTLE_TIMEOUT_MS) : { ok: false, code: "NO_REVISION" };
    if (!alive(ps)) return false;
    if (waited.ok === true) return true;
    const ctx = snapshot(ps, true);
    if (ctx && planNext(ctx, ps, clock(), "settle") === null) return true;
    logThrottled("settle " + label, `[ms-inventory] mirror: the game did not settle ${label} (${waited.code || "UNKNOWN"}) and its report differs from the inventory; retrying`);
    return false;
  }

  async function executeUnequip(ps, step) {
    for (const { slot, rows } of step.slots) {
      const outcome = await timed(ps.handle.unequip(slot), CALL_TIMEOUT_MS);
      if (!alive(ps)) return false;
      // GEAR_SLOT_EMPTY: the body is already bare (a stale row); the report still has to say so, so go on to wait for it.
      if (outcome.ok !== true && outcome.code !== "GEAR_SLOT_EMPTY") {
        logThrottled("unequip " + slot, `[ms-inventory] mirror: gear.unequip of ${rows[0].name} failed (${outcome.code || "UNKNOWN"})`);
        return false;
      }
    }
    const slots = step.slots.map(entry => entry.slot);
    const free = () => {
      const ctx = snapshot(ps);
      return ctx !== null && !ctx.rows.some(row => row.managed && row.kind === "gear" && row.equipped === true && slots.includes(row.slot));
    };
    const reported = await waitFor(ps, free, UNEQUIP_WAIT_MS);
    if (!alive(ps)) return false;
    if (!reported) {
      logThrottled("unequip wait", "[ms-inventory] mirror: the report of an unequipped piece did not arrive in time; equipping waits for the next attempt");
      return false;
    }
    return true;
  }

  async function executeGive(ps, step) {
    const { slot, piece } = step;
    const outcome = await timed(ps.handle.give(piece.itemId, 1, giveOptions(piece)), CALL_TIMEOUT_MS);
    if (!alive(ps)) return false;
    if (outcome.ok !== true) {
      logThrottled("give " + slot, `[ms-inventory] mirror: inventory.give of ${piece.name} failed (${outcome.code || "UNKNOWN"})`);
      return false;
    }
    const variation = outcome.item && typeof outcome.item.variation === "string" && outcome.item.variation !== "" ? outcome.item.variation : null;
    ps.fresh.set(slot, { itemId: piece.itemId, variation, at: clock() });
    ps.synced.set(slot, pieceSignature(piece));
    if (variation !== null) ps.hoodSeen.set(lower(variation), false); // given without hoodUp: that is the baseline the game's report is compared with
    ps.hoodCheck = true;
    const settled = await settle(ps, outcome.revision, "equipping " + piece.name);
    if (!settled) ps.fresh.delete(slot); // the retry must judge the row by what the game reports, not by "just given"
    return settled;
  }

  async function executePatch(ps, step) {
    let outcome = await timed(ps.handle.patch(step.ops, ps.handle.revision()), CALL_TIMEOUT_MS);
    if (!alive(ps)) return false;
    if (outcome.ok !== true && outcome.code === "REVISION_CONFLICT") { // the inventory moved on: one retry with the new revision
      outcome = await timed(ps.handle.patch(step.ops, ps.handle.revision()), CALL_TIMEOUT_MS);
      if (!alive(ps)) return false;
    }
    if (outcome.ok !== true) {
      logThrottled("patch", `[ms-inventory] mirror: inventory.patch failed (${outcome.code || "UNKNOWN"})`);
      return false;
    }
    // The server model applied the patch: the queued foreign removals it carried are done (a retire() that arrived meanwhile keeps the rest).
    for (const { id, count } of step.retired || []) {
      const entry = ps.retired.get(id);
      if (!entry) continue;
      if (entry.count <= count) ps.retired.delete(id);
      else entry.count -= count;
    }
    return settle(ps, outcome.revision, "the tools, mounts and removed rows");
  }

  // ---- reports ----

  // Records the signature of the piece a native row stands for when the mirror met it without giving it (a restored row, a resource restart).
  function adoptSignatures(ps, ctx) {
    for (const slot of GEAR_SLOTS) {
      const piece = ctx.desired.worn.find(entry => entry.slot === slot);
      if (!piece) { ps.synced.delete(slot); ps.fresh.delete(slot); ps.refused.delete(slot); continue; }
      if (!ps.synced.has(slot) && ctx.rows.some(row => row.managed && row.kind === "gear" && row.slot === slot && row.equipped === true && sameText(row.itemId, piece.itemId))) ps.synced.set(slot, pieceSignature(piece));
    }
  }

  // The write-back of ruling 4.13-4: what the game reports for a worn row (stats, identified, hoodUp) into `metadata.gear` of the worn item.
  // Validated first; a row with out-of-range values changes nothing. Returns whether anything was written.
  function writeBack(ps, ctx) {
    let wrote = false;
    for (const piece of ctx.desired.worn) {
      const row = ctx.rows.find(entry => entry.managed && entry.kind === "gear" && entry.slot === piece.slot && entry.equipped === true && entry.reported === true && sameText(entry.itemId, piece.itemId));
      // Only the row that stands for this very piece: a pending swap is re-equipped (authority wins), never copied into the new item.
      if (!row || ps.synced.get(piece.slot) !== pieceSignature(piece)) continue;
      const gear = piece.gear;
      let nativeStats = null;
      if (row.stats !== null && row.stats !== undefined) {
        nativeStats = normalizeStats(row.stats);
        if (nativeStats === null) { logThrottled("native stats", `[ms-inventory] mirror: the game reported out-of-range stats for ${piece.name}; ignored`); continue; }
      }
      const next = { ...gear };
      let changed = false;
      let statsChange = null; // { from, to } of an accepted roll change: one `gear_stats` audit row
      if (nativeStats !== null) {
        const stored = normalizeStats(gear.stats);
        if (stored === null || !statsEqual(stored, nativeStats)) {
          // SEC-03: the roll is a client claim. Only a bounded, monotonic Loom step is persisted; anything else is ignored (the stored roll stays
          // the authority and is given again on the next equip) and logged once per distinct report. The identified and hood state go on below.
          const refusal = judgeStats(stored, nativeStats, statLimits(getDefinition(piece.name)));
          if (refusal === null) { next.stats = nativeStats; changed = true; statsChange = { from: stored, to: nativeStats }; ps.refused.delete(piece.slot); }
          else {
            const reported = JSON.stringify(nativeStats);
            if (ps.refused.get(piece.slot) !== reported) {
              ps.refused.set(piece.slot, reported);
              logThrottled("stats refused " + piece.slot, `[ms-inventory] mirror: the game reported a roll for ${piece.name} that is not one bounded upgrade step (${refusal}); ignored`);
            }
          }
        } else ps.refused.delete(piece.slot);
      }
      if (typeof row.identified === "boolean" && row.identified !== (gear.identified !== false)) { next.identified = row.identified; changed = true; }
      // The hood is one character-level state the client toggles (finding (b)). Only a CHANGE the game reported is written; the difference
      // between the stored value and a row the mirror gave without hoodUp is the mirror's own doing and is asked of the client instead.
      const key = lower(row.variation);
      const reportedHood = row.hoodUp === true;
      const storedHood = gear.hoodUp === true;
      const fresh = ps.fresh.get(piece.slot);
      const baseline = ps.hoodSeen.has(key) ? ps.hoodSeen.get(key) : (fresh && clock() - fresh.at < FRESH_MS ? false : storedHood);
      if (reportedHood !== baseline && reportedHood !== storedHood) { next.hoodUp = reportedHood; changed = true; }
      if (!changed) { ps.hoodSeen.set(key, reportedHood); continue; }
      const result = isFn(service.setMetadata) ? service.setMetadata(ps.key, piece.slot, { ...piece.metadata, gear: next }) : null;
      if (result && result.ok === true) {
        wrote = true;
        // The audit row rides the same synchronous step (and so the same flush transaction) as the write it describes.
        if (statsChange !== null) {
          const queued = isFn(service.log) && service.log({
            action: "gear_stats", inventoryKey: ps.key, actorCharacterId: ps.characterId, itemName: piece.name, itemCount: 1,
            details: { slot: piece.slot, from: statsChange.from, to: statsChange.to },
          }) === true;
          if (!queued) logThrottled("audit gear_stats", "[ms-inventory] mirror: the gear_stats audit row could not be queued");
        }
        ps.hoodSeen.set(key, reportedHood);
        ps.synced.set(piece.slot, pieceSignature({ ...piece, gear: next }));
      } else if (!result || !TRANSIENT.has(result.code)) {
        logThrottled("write back", `[ms-inventory] mirror: the report of ${piece.name} could not be written back (${(result && result.code) || "UNKNOWN"})`);
      }
    }
    return wrote;
  }

  // At a fixed point after an equip (and on activation): a stored hood-up on a worn hooded piece is asked of the client (OP-11).
  function askHood(ps, ctx) {
    if (!ps.hoodCheck) return;
    ps.hoodCheck = false;
    const needs = ctx.desired.worn.some(piece => {
      if (!piece.hooded || piece.gear.hoodUp !== true) return false;
      const row = ctx.rows.find(entry => entry.managed && entry.kind === "gear" && entry.slot === piece.slot && entry.equipped === true);
      return !row || row.hoodUp !== true;
    });
    if (needs) { try { ps.handle.hood(true); } catch { /* the game adapter never throws; a fake might */ } }
  }

  // ---- the loop ----

  async function execute(ps, step) {
    if (step.type === "unequip") return executeUnequip(ps, step);
    if (step.type === "give") return executeGive(ps, step);
    return executePatch(ps, step);
  }

  // One loop per player: it re-plans after every native step, so a second change that arrives meanwhile is simply the next plan and the native
  // operations of one player never interleave (the second equip into a slot starts only after the first finished).
  async function loop(ps) {
    let steps = 0;
    let lastSig = null;
    while (ps.again && alive(ps)) {
      ps.again = false;
      for (;;) {
        if (!alive(ps)) return;
        let ctx = snapshot(ps);
        if (!ctx) return;
        adoptSignatures(ps, ctx);
        if (writeBack(ps, ctx)) { ctx = snapshot(ps); if (!ctx) return; adoptSignatures(ps, ctx); }
        trimRetired(ps, ctx);
        const step = planNext(ctx, ps, clock());
        if (step === null) {
          askHood(ps, ctx);
          ps.retries = 0; // settled: the retry budget starts over
          steps = 0;
          lastSig = null;
          break;
        }
        if (++steps > MAX_STEPS || step.sig === lastSig) { // the same step twice in a row did not take effect
          logThrottled("stuck", "[ms-inventory] mirror: a native step did not take effect; retrying later");
          ps.again = false; // the retry timer, not a hot loop, tries again
          scheduleRetry(ps);
          return;
        }
        lastSig = step.sig;
        const done = await execute(ps, step);
        if (!alive(ps)) return;
        if (!done) { ps.again = false; scheduleRetry(ps); return; }
      }
    }
  }

  function shutdown() {
    stopped = true;
    for (const ps of [...players.values()]) dispose(ps);
    players.clear();
  }

  return Object.freeze({
    attach, detach, inventoryChanged, nativeReported, catalogChanged, retire, shutdown,
    stats: () => ({ players: players.size, stopped }),
  });
}

module.exports = {
  createMirror, desiredSet, normalizeStats, mergeRows, giveOptions, judgeStats, statLimits,
  UNEQUIP_WAIT_MS, SETTLE_TIMEOUT_MS, CALL_TIMEOUT_MS, FRESH_MS, RETRY_BASE_MS, RETRY_MAX_MS, MAX_RETRIES,
};
