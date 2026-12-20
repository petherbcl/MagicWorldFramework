"use strict";

// Persistent ground drops (STORY-04.11; plan 4.8, 4.12 rulings 9 and 10, 4.13 rulings 7 and 14). Pure and injected like give.js: the service,
// the repository, the world-object adapter of game.js, the player placement, the ms-core views, the sender, the clock and the timers are
// parameters, so only main.js and game.js touch ArcaneMP.
//
// A drop is an ordinary inventory `drop:<uuid>` of the service (persisted by the flush) plus a world object and an entry in this index.
//   - Two ways to create one. `playerDrop` is the only one a client reaches (through the service's Ground): 1 new drop per character per 3 s
//     and the global cap (SEC-05: player drops only, plus a limit of live drops per character). `systemDrop` (death, loot without space, items that do not fit) is called by server code only and is exempt from
//     both; at 3 x the cap it logs an error and still creates. Both move the items in one atomic `transaction`; nothing happens while the
//     database is unavailable.
//   - An emptied or expired drop is discarded by the service (row deleted in the next flush) and its world object destroyed. Expired drops get
//     a `drop_expired` log row in the same transaction.
//   - Stored drops are indexed at the start and their objects recreated at the stored position. The 90 cm offset applies only to a creation.
//   - `ms-inventory:points` rows (no contents) go to the active players of the same world and map. STORY-04.12: the client replaces the whole
//     list, so the stash points of stashes.js (`extraPoints`) travel in the same message, nearest first, under the same cap.
//   - STORY-04.12: `nearest` (the drop the open key picks) and the route of `ms-inventory:drop` («Largar» while a stash, a backpack or a search
//     is the secondary: the new drop is created and the open secondary stays).

const crypto = require("node:crypto");
const payloads = require("./payloads");

const PLAYER_RATE_MS = 3000;
const DEFAULT_PLAYER_DROP_MAX = 10; // SEC-05: live player drops per character when config does not say
const SPAWN_OFFSET_CM = 90; // below the player's position, or the object floats
const CEILING_FACTOR = 3;
const DROP_MAX_WEIGHT = 2147483647; // the Ground has no weight limit; this is the column's ceiling
const SLOTS_MAX = 1000;
const MAX_POINTS = 1024; // the client script refuses a longer list
const TICK_MS = 5000; // expiry purge and points refresh (a player who changes map)
const LOG_THROTTLE_MS = 60 * 1000;
const SPAWN_REPORT_RATE_MS = 5000; // one ms-inventory:drop:spawnfailed per player per window (the client sends one per run)
const LABEL = "Chão";
const POINT_LABEL = "Pertences no chão";

const isFn = value => typeof value === "function";
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const fail = (code, reason) => ({ ok: false, code, reason });
const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";
const objectKey = key => "ms-inventory:drop:" + key.slice("drop:".length);

function createDrops(deps = {}) {
  const { service, repository, objects, placement, send, getDefinition, clock, setTimer, clearTimer, config, logger = console, hooks = null } = deps;
  const writable = isFn(deps.writable) ? deps.writable : () => null;
  const activePlayers = isFn(deps.activePlayers) ? deps.activePlayers : () => []; // [{ playerId, sessionId }]
  const extraPoints = isFn(deps.extraPoints) ? deps.extraPoints : () => []; // STORY-04.12: the stash rows of a player, same shape as a drop row
  const hasExtraPoints = isFn(deps.hasExtraPoints) ? deps.hasExtraPoints : () => false; // keeps the refresh tick armed while stashes exist
  const newUuid = isFn(deps.newUuid) ? deps.newUuid : () => crypto.randomUUID();
  if (!service || !["loadInventory", "transaction", "discard", "inspect", "getSlot", "viewOf", "setDropPosition", "log"].every(name => isFn(service[name]))) throw new TypeError("service must be the inventory service");
  if (!repository || !isFn(repository.loadDrops) || !isFn(repository.loadExpiredDrops)) throw new TypeError("repository.loadDrops and loadExpiredDrops must be functions");
  if (!objects || !["create", "destroy", "settledPosition"].every(name => isFn(objects[name]))) throw new TypeError("objects must be the world-object adapter");
  for (const [name, fn] of [["placement", placement], ["send", send], ["getDefinition", getDefinition], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }
  if (!config || !isInt(config.dropTtlMinutes, 1, 10080) || !isInt(config.dropMax, 1, 1000000) || !isInt(config.playerSlots, 1, SLOTS_MAX)
    || !isInt(config.interactDistance, 1, 20000) || typeof config.openKey !== "string") {
    throw new TypeError("config must carry dropTtlMinutes, dropMax, playerSlots, interactDistance and openKey");
  }
  // SEC-05: live player drops one character may own. Absent = the default; present = validated here as well (config.js bounds it 1..100).
  const dropPlayerMax = config.dropPlayerMax === undefined ? DEFAULT_PLAYER_DROP_MAX : config.dropPlayerMax;
  if (!isInt(dropPlayerMax, 1, 1000000)) throw new TypeError("config.dropPlayerMax must be a positive integer");
  const promptText = `[${config.openKey.toUpperCase()}] ${POINT_LABEL}`;

  // inventory key -> { key, position, virtualWorld, areaId, expiresAt, objectId, fresh, spawnReported, origin, owner }. `origin` is "player"
  // (made by playerDrop in this run, `owner` = its characterId), "system" (systemDrop in this run, never counted against a cap) or "stored" (loaded
  // from the database: the origin is not persisted, so it counts toward the global cap, the safe side, and belongs to no character).
  const drops = new Map();
  const lastDrop = new Map(); // characterId -> clock of that character's last player drop
  const creating = new Set(); // characterIds with a player drop waiting for its load (counts toward the rate and the cap)
  const sentPoints = new Map(); // playerId -> signature of the last list sent
  const lastSpawnReport = new Map(); // playerId -> clock of that player's last ms-inventory:drop:spawnfailed (STORY-04.19)
  const lastLog = new Map();
  let loaded = false;
  let loading = null;
  let timer = null;
  let stopped = false;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a drop */ }
  }
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled(label, `[ms-inventory] ${label} failed: ${codeOf(error)}`); return undefined; }
  }

  // ---- the index and the world objects ----

  function createObject(drop) {
    if (!config.dropModel || !drop.position) return;
    const made = objects.create(objectKey(drop.key), config.dropModel, { position: drop.position, virtualWorld: drop.virtualWorld, areaId: drop.areaId, promptText });
    if (made.ok) drop.objectId = made.id;
    else logThrottled("object", `[ms-inventory] creating the world object of ${drop.key} failed (${made.code}); the drop is kept`);
  }
  const track = (key, source, origin = "stored", owner = null) => {
    const drop = { key, position: source.position, virtualWorld: source.virtualWorld, areaId: source.areaId, expiresAt: source.expiresAt, objectId: null, fresh: false, spawnReported: false, origin, owner };
    drops.set(key, drop);
    return drop;
  };
  // SEC-05: the live drops that count toward MS_INVENTORY_DROP_MAX (everything but system drops) and those of one character.
  function playerLoad(characterId) {
    let total = 0, mine = 0;
    for (const drop of drops.values()) {
      if (drop.origin === "system") continue;
      total++;
      if (drop.origin === "player" && drop.owner === characterId) mine++;
    }
    return { total, mine };
  }
  // Object, index and stored row of a drop that is over. The service queues the DELETE; this is one synchronous step.
  function remove(drop) {
    drops.delete(drop.key);
    safely("destroy", () => objects.destroy(objectKey(drop.key)));
    const gone = service.discard(drop.key);
    if (!gone.ok) logThrottled("discard", `[ms-inventory] discarding ${drop.key} was refused: ${gone.code}`);
    refreshPoints();
  }

  // The service's onChange: a drop whose last item left it is deleted in the same flush transaction as that move.
  function inventoryChanged(changes) {
    for (const change of changes) {
      const drop = change.kind === "drop" ? drops.get(change.key) : undefined;
      if (!drop) continue;
      const state = service.inspect(drop.key);
      if (state.ok && state.document.items.length === 0) remove(drop);
    }
  }

  // ---- creation ----

  // Loads a brand-new empty `drop:<uuid>` at the placement `at`. Resolves { ok, key, drop spec } or the refusal of the load.
  async function createInventory(at, slots) {
    const key = "drop:" + newUuid();
    const spec = { create: true, slots, maxWeight: DROP_MAX_WEIGHT, areaId: at.areaId, virtualWorld: at.virtualWorld,
      position: { x: at.position.x, y: at.position.y, z: at.position.z - SPAWN_OFFSET_CM }, expiresAt: clock() + config.dropTtlMinutes * 60000 };
    const result = await service.loadInventory(key, spec);
    return result.ok ? { ok: true, key, spec } : result;
  }
  // The items are in: index the drop, show it in the world and tell the players around.
  function publishDrop(key, spec, origin, owner = null) {
    const drop = track(key, spec, origin, owner);
    drop.fresh = true;
    createObject(drop);
    arm();
    refreshPoints();
  }

  // The player path (reached through the service's Ground only). request: { playerId, sessionId, characterId, from: { key, slot }, toSlot,
  // count, expectedRev }. Resolves { ok: true, key, secondary } or a refusal; the items stay where they were on any refusal.
  async function playerDrop(request) {
    const { playerId, sessionId, characterId, from, toSlot, count, expectedRev } = request;
    // Same session, same character, and the inventory still open (a death or a close during the load refuses the drop).
    const here = () => {
      const view = service.viewOf(playerId, sessionId);
      return view && view.open && view.characterId === characterId ? placement(playerId) : null;
    };
    if (!loaded) await load(); // without the index the cap cannot be checked
    if (stopped || !loaded) return fail("NOT_READY", "DROPS_NOT_LOADED");
    const at = here();
    if (!at) return fail("NOT_READY", "NO_PLACEMENT");
    const now = clock();
    for (const [who, when] of lastDrop) if (now - when >= PLAYER_RATE_MS) lastDrop.delete(who);
    if (creating.has(characterId) || lastDrop.has(characterId)) return fail("RATE_LIMITED", "DROP_RATE");
    // SEC-05: the character's own live drops first (one character cannot fill the shared cap), then the global cap of player drops only.
    const live = playerLoad(characterId);
    if (live.mine >= dropPlayerMax) return fail("NO_SPACE", "PLAYER_DROP_MAX");
    if (live.total + creating.size >= config.dropMax) return fail("NO_SPACE", "DROP_MAX");
    const refused = writable(from.key);
    if (refused) return fail(refused, "WRITE_GATE");
    creating.add(characterId);
    try {
      const made = await createInventory(at, config.playerSlots);
      if (!made.ok) return made;
      const now2 = here(); // after the await: still allowed, and on the same map
      if (stopped || !now2 || now2.areaId !== at.areaId || now2.virtualWorld !== at.virtualWorld) { service.discard(made.key); return fail("SESSION_MISMATCH", "AFTER_LOAD"); }
      const to = { key: made.key, slot: toSlot };
      const item = service.getSlot(from.key, from.slot).item;
      if (item && hooks && hooks.check("drop", { playerId, name: item.name, count, from, to }) === false) { service.discard(made.key); return fail("VETOED", "HOOK"); }
      const moved = service.transaction([{ op: "move", from, to, count, expectedRev, playerId }]);
      if (!moved.ok) { service.discard(made.key); return moved; }
      lastDrop.set(characterId, clock());
      publishDrop(made.key, made.spec, "player", characterId);
      return { ok: true, key: made.key, secondary: descriptor(made.key) };
    } finally { creating.delete(characterId); }
  }

  // The system path: server code only (death, loot without space, items that do not fit); no client event reaches it. request:
  // { position, virtualWorld, areaId, moves?: [{ from: { key, slot }, count }], items?: [{ name, count, metadata? }] }, `position` being the
  // player's (the offset is applied here). No rate and no cap. Resolves { ok: true, key } or a refusal that left every item where it was.
  // Optional (STORY-04.10): `playerId` is the hook context of the move steps; `slots` a minimum size for the drop; `replan()` answers the
  // moves again right before the transaction, because the source may have changed during the load (nothing left: no drop, reason
  // NOTHING_TO_DROP); `committed(key)` runs in the same synchronous step as the move, so an audit row shares its flush transaction.
  async function systemDrop({ position, virtualWorld, areaId, moves = [], items = [], playerId, slots = 0, replan, committed } = {}) {
    if (!position || ![position.x, position.y, position.z].every(Number.isFinite) || !Array.isArray(moves) || !Array.isArray(items) || moves.length + items.length === 0) return fail("INVALID_INPUT", "SYSTEM_DROP");
    if (stopped) return fail("NOT_READY", "STOPPED");
    const refused = writable(moves.length > 0 ? moves[0].from.key : "drop:new");
    if (refused) return fail(refused, "WRITE_GATE");
    if (drops.size >= CEILING_FACTOR * config.dropMax) logThrottled("ceiling", `[ms-inventory] ${drops.size} ground drops are live, at or above ${CEILING_FACTOR} times MS_INVENTORY_DROP_MAX; a system drop is still created`);
    // One slot per move, then one per unit of an item that does not stack.
    const needed = moves.length + items.reduce((sum, item) => sum + (getDefinition(item.name)?.stack === false && isInt(item.count, 1, SLOTS_MAX) ? item.count : 1), 0);
    const size = Math.min(SLOTS_MAX, Math.max(config.playerSlots, needed, isInt(slots, 1, SLOTS_MAX) ? slots : 0));
    const made = await createInventory({ position, virtualWorld: virtualWorld ?? null, areaId: areaId ?? null }, size);
    if (!made.ok) return made;
    if (stopped) { service.discard(made.key); return fail("NOT_READY", "STOPPED"); }
    const wanted = isFn(replan) ? safely("replan", replan) : moves;
    if (!Array.isArray(wanted)) { service.discard(made.key); return fail("INTERNAL_ERROR", "REPLAN"); }
    const steps = [
      ...wanted.map(({ from, count }, index) => ({ op: "move", from, to: { key: made.key, slot: index + 1 }, count })),
      ...items.map(({ name, count, metadata }) => ({ op: "add", key: made.key, name, count, metadata })),
    ];
    if (steps.length === 0) { service.discard(made.key); return fail("INSUFFICIENT_COUNT", "NOTHING_TO_DROP"); }
    const done = service.transaction(steps, { playerId });
    if (!done.ok) { service.discard(made.key); return done; }
    if (isFn(committed)) safely("committed", () => committed(made.key));
    publishDrop(made.key, made.spec, "system");
    return { ok: true, key: made.key };
  }

  // ---- what the secondary selector shows (the Ground after a drop; STORY-04.12 picks the nearest one with it) ----

  function guard(key, playerId) {
    const drop = drops.get(key);
    if (!drop || drop.expiresAt <= clock()) return "ACCESS_DENIED";
    const at = placement(playerId);
    if (!at || !drop.position || at.areaId !== drop.areaId || at.virtualWorld !== drop.virtualWorld) return "TOO_FAR";
    const distance = Math.hypot(at.position.x - drop.position.x, at.position.y - drop.position.y, at.position.z - drop.position.z);
    return distance > config.interactDistance ? "TOO_FAR" : null;
  }
  function descriptor(key) {
    return drops.has(key) ? { key, kind: "ground", label: LABEL, unlimitedWeight: true, guard: ctx => guard(key, ctx.playerId) } : null;
  }

  // ---- points ----

  // The rows of ms-inventory:points for one player: the drops of their world and map plus the stash rows of stashes.js (STORY-04.12), nearest
  // first under one cap, never their contents.
  function points(playerId) {
    const at = placement(playerId);
    if (!at) return [];
    const near = [];
    for (const drop of drops.values()) {
      if (!drop.position || drop.areaId !== at.areaId || drop.virtualWorld !== at.virtualWorld) continue;
      near.push({ drop, distance: Math.hypot(at.position.x - drop.position.x, at.position.y - drop.position.y) });
    }
    const stashRows = safely("stash points", () => extraPoints(playerId)) || [];
    for (const row of stashRows) near.push({ row, distance: Math.hypot(at.position.x - row.x, at.position.y - row.y) });
    return near.sort((a, b) => a.distance - b.distance).slice(0, MAX_POINTS).map(({ drop, row }) => {
      if (row) return row;
      const out = { key: drop.key, kind: "drop", label: POINT_LABEL, x: drop.position.x, y: drop.position.y, z: drop.position.z, radius: config.interactDistance };
      if (drop.objectId !== null) out.objectId = drop.objectId;
      return out;
    });
  }
  // The live drop nearest to the player within the interaction distance (the one the open key picks), { key, distance } or null (STORY-04.12).
  function nearest(playerId) {
    const at = placement(playerId);
    if (!at) return null;
    let best = null;
    for (const drop of drops.values()) {
      if (!drop.position || drop.expiresAt <= clock() || drop.areaId !== at.areaId || drop.virtualWorld !== at.virtualWorld) continue;
      const distance = Math.hypot(at.position.x - drop.position.x, at.position.y - drop.position.y, at.position.z - drop.position.z);
      if (distance <= config.interactDistance && (best === null || distance < best.distance)) best = { key: drop.key, distance };
    }
    return best;
  }
  // Sends each active player their list when it differs from the last one sent.
  function refreshPoints() {
    if (stopped) return;
    safely("points", () => {
      for (const { playerId, sessionId } of activePlayers()) {
        if (!service.viewOf(playerId, sessionId)) continue;
        const rows = points(playerId);
        const signature = sessionId + "|" + rows.map(row => `${row.key},${row.x},${row.y},${row.z}`).sort().join(";");
        if (sentPoints.get(playerId) === signature) continue;
        sentPoints.set(playerId, signature);
        send(playerId, "ms-inventory:points", rows);
      }
    });
  }

  // ---- start, expiry, ticks ----

  // Indexes the stored drops and recreates their objects, then purges the expired ones. Concurrent callers share one run; a failure is retried
  // by the next call (ms-sql:ready, or the next player drop).
  function load() {
    if (loaded || stopped) return Promise.resolve({ ok: loaded });
    if (loading) return loading;
    loading = (async () => {
      let live, expired;
      try { live = await repository.loadDrops(); expired = await repository.loadExpiredDrops(); }
      catch (error) { logThrottled("load", `[ms-inventory] loading the ground drops failed (${codeOf(error)}); it is retried`); return { ok: false }; }
      if (stopped) return { ok: false };
      for (const row of live) {
        if (drops.has(row.key)) continue;
        createObject(track(row.key, row));
      }
      for (const row of expired) if (!drops.has(row.key)) track(row.key, row);
      loaded = true;
      arm();
      await purge();
      refreshPoints();
      return { ok: true };
    })().finally(() => { loading = null; });
    return loading;
  }

  // Deletes and logs the drops whose lifetime ended. A drop that cannot be read or written now stays for the next run.
  async function purge() {
    for (const drop of [...drops.values()]) {
      if (stopped) return;
      if (drop.expiresAt > clock() || drops.get(drop.key) !== drop || writable(drop.key)) continue;
      const read = await service.loadInventory(drop.key);
      if (stopped) return;
      if (drops.get(drop.key) !== drop) continue;
      if (!read.ok) {
        if (read.code === "UNKNOWN_INVENTORY") { drops.delete(drop.key); safely("destroy", () => objects.destroy(objectKey(drop.key))); } // the row is gone
        continue;
      }
      if (writable(drop.key)) continue;
      service.log({ action: "drop_expired", inventoryKey: drop.key });
      remove(drop);
    }
  }

  // The settled positions of the drops of this run that are not written yet (the flush calls it before each snapshot).
  function refreshPositions() {
    for (const drop of drops.values()) {
      if (!drop.fresh) continue;
      const position = objects.settledPosition(objectKey(drop.key));
      if (!position) continue;
      if (service.setDropPosition(drop.key, position)) drop.position = position;
      else drop.fresh = false; // already written: the stored position stays
    }
  }

  // One timer, only while there are drops.
  function arm() {
    if (stopped || timer !== null || (drops.size === 0 && !hasExtraPoints())) return;
    timer = setTimer(() => {
      timer = null;
      refreshPoints();
      purge().catch(error => logThrottled("purge", `[ms-inventory] purging the drops failed: ${codeOf(error)}`)).finally(arm);
    }, TICK_MS);
  }

  // A client could not spawn the object of a drop (OP-13): one error per drop. The drop stays and can be picked up.
  function reportSpawnFailure(key) {
    const drop = drops.get(key);
    if (!drop) return fail("UNKNOWN_INVENTORY", "NOT_A_DROP");
    if (!drop.spawnReported) {
      drop.spawnReported = true;
      safely("spawn report", () => logger.error(`[ms-inventory] a client could not spawn the world object of ${key}; the drop is kept`));
    }
    return { ok: true };
  }

  // `ms-inventory:drop` { reqId, slot, count, rev } (STORY-04.12): the controller already checked the rate limit, the session and the readiness, and
  // the dead / searched locks run before this. The items come from the player's OWN grid only (the key is the session's, never the client's) and
  // go into a new drop; whatever the player has open on the right stays open. Everything playerDrop checks applies: rate, cap, write gate, hook.
  async function dropRoute(ctx, input) {
    const parsed = payloads.parseDrop(input);
    if (!parsed.ok) return { ok: false, code: "INVALID_INPUT" };
    const view = service.viewOf(ctx.playerId, ctx.sessionId);
    if (!view || !view.open) return { ok: false, code: "ACCESS_DENIED" };
    const { slot, count, rev } = parsed.value;
    const result = await playerDrop({ playerId: ctx.playerId, sessionId: ctx.sessionId, characterId: view.characterId, from: { key: view.key, slot }, toSlot: 1, count, expectedRev: rev });
    return result.ok ? { ok: true } : { ok: false, code: result.code };
  }

  // `ms-inventory:drop:spawnfailed` { key } (STORY-04.19): fire and forget, so nothing is ever answered. It is accepted only from the session
  // of a player with an active inventory, for a drop that is live and within the interaction distance of that player right now (the same
  // `guard` as picking it up), at most once per SPAWN_REPORT_RATE_MS per player. Everything else is dropped without a log or a reply (a forged
  // or stale key costs nothing). The dead and the searched never get here (death.js / search.js guard the route table). All it can cause is
  // what reportSpawnFailure does: set the drop's in-memory flag and log one error line, once per drop.
  function spawnFailedRoute(ctx, input) {
    const ignored = { ok: false, code: "ACCESS_DENIED" };
    const parsed = payloads.parseSpawnFailed(input);
    if (!parsed.ok || stopped) return ignored;
    if (!service.viewOf(ctx.playerId, ctx.sessionId)) return ignored;
    const now = clock();
    const last = lastSpawnReport.get(ctx.playerId);
    if (last !== undefined && now - last < SPAWN_REPORT_RATE_MS) return ignored;
    lastSpawnReport.set(ctx.playerId, now);
    if (guard(parsed.value.key, ctx.playerId) !== null) return ignored;
    return reportSpawnFailure(parsed.value.key).ok ? { ok: true } : ignored;
  }
  const routes = Object.freeze({ "ms-inventory:drop": dropRoute, "ms-inventory:drop:spawnfailed": spawnFailedRoute });

  // The stash registry changed or a stash appeared: send the points again and make sure the refresh tick runs (it also follows map changes).
  function wake() {
    if (stopped) return;
    arm();
    refreshPoints();
  }

  function release(playerId) { sentPoints.delete(playerId); lastSpawnReport.delete(playerId); }

  // Resource stop: no more ticks, the objects go (the stored drops come back at the next start).
  function stop() {
    stopped = true;
    if (timer !== null) { const handle = timer; timer = null; safely("clear timer", () => clearTimer(handle)); }
    for (const key of drops.keys()) safely("destroy", () => objects.destroy(objectKey(key)));
    drops.clear();
    sentPoints.clear();
    lastSpawnReport.clear();
  }

  return Object.freeze({
    load, playerDrop, systemDrop, descriptor, nearest, points, refreshPoints, wake, refreshPositions, inventoryChanged, purge, reportSpawnFailure, release, stop,
    routes, size: () => drops.size,
  });
}

module.exports = { createDrops, PLAYER_RATE_MS, SPAWN_OFFSET_CM, CEILING_FACTOR, TICK_MS, SPAWN_REPORT_RATE_MS };
