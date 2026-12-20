"use strict";

// Player inventory lifecycle of ms-inventory (STORY-04.05; plan 4.5, 4.12 ruling 2, 4.13 rulings 2, 3 and 11). Pure and injected like
// inventory.js and flush.js: the service, the flush, the ms-core / ms-character views, the lazy Hud, the catalog and the senders are
// parameters, so only main.js touches ArcaneMP globals.
//
//   unloaded -> preparing -> staged -> active -> closing -> closed          (one record per attached player, keyed by playerId)
//
// - `prepare({ playerId, sessionId, characterId })` (ms-character, before the character enters): the ms-core session must be live and
//   `Characters.confirmApplying` (ms-character 0.10.0: that lobby is applying that session and character; `getSelected` / `isPlaying` are
//   still null / false at that point) must confirm the character, otherwise SESSION_MISMATCH and nothing is loaded. It loads or creates `char:<id>`
//   (the starter kit is added in the very step the inventory is created, so a new character receives it exactly once) and resolves
//   { ok: true, rows } where `rows` is the native mirror (an empty list until the mirror of STORY-04.06 plugs in `mirrorRows`).
// - `activate` (ms:characterReady, or the late activation of STORY-05.03): the full re-verification (live ms-core session, ready,
//   Characters.isPlaying and the selected character), then attach, send the catalog and the points, give the HUD its galleons and emit
//   ms:inventoryReady. A player that was never prepared (ms-inventory was not ready then, D18, or ms-character does not call prepare yet) is
//   staged and activated in the same call.
// - Leaving (ms:playerLeftGame, a disconnect, a session end, another character or session on the same playerId): the UI closes, the
//   `onLeave` seam runs (search, secondary and mirror cleanup of later stories), a final flush runs at once and the inventory is unloaded
//   ONLY when it is clean. A failed flush (database down) keeps it in memory and retries with backoff, because unloading dirty memory would
//   lose it; a version conflict (flush onBlocked) is never auto-reloaded: the inventory stays read-only and in memory (see `blocked`).
// - Player ids are reused: every record carries its sessionId and characterId, every await re-checks them, and a leaving record never
//   touches the registry entry a newer record of the same character has taken over (`holders`).
// Nothing logged or sent carries an item, a metadata value or a player identity; every public method returns a result and never throws.

const { buildCatalog, withHouse } = require("./catalogPayload");
const { applyStarterKit } = require("./startup");

const MAX_MONEY = 999999999; // the largest amount ms-hud's setMoney accepts (the galleon stack ceiling, P9)
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
const LOG_THROTTLE_MS = 60 * 1000;
const DECIMAL = /^[1-9][0-9]{0,18}$/;

const fail = (code, reason, extra) => (extra === undefined ? { ok: false, code, reason } : { ok: false, code, reason, ...extra });
const isInt = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isFn = value => typeof value === "function";

function createLifecycle(deps = {}) {
  const { service, flush, core, characters, catalog, config, send, emit, clock, setTimer, clearTimer, logger = console } = deps;
  const getHud = isFn(deps.getHud) ? deps.getHud : () => null;
  const notify = isFn(deps.notify) ? deps.notify : () => {};
  const isOperational = isFn(deps.isOperational) ? deps.isOperational : () => true;
  const mirrorRows = isFn(deps.mirrorRows) ? deps.mirrorRows : () => [];
  const pointsFor = isFn(deps.points) ? deps.points : () => [];
  const onLeave = isFn(deps.onLeave) ? deps.onLeave : null;
  const listPlayers = core && core.Players && isFn(core.Players.getAll) ? () => core.Players.getAll() : () => []; // optional: without it the walk finds nobody
  const onActive = isFn(deps.onActive) ? deps.onActive : null; // the native mirror of STORY-04.06 starts here, after ms:inventoryReady
  for (const [name, part, methods] of [["service", service, ["loadInventory", "isLoaded", "inspect", "unloadInventory", "attachPlayer", "sessionEnded", "count"]],
    ["flush", flush, ["flushNow", "writable", "release"]], ["core", core && core.Users, ["get", "isReady"]], ["characters", characters, ["isPlaying", "getSelected", "confirmApplying"]],
    ["catalog", catalog, ["all"]]]) {
    if (!part || methods.some(method => !isFn(part[method]))) throw new TypeError(`${name} must provide ${methods.join(", ")}`);
  }
  if (!config || !isInt(config.playerSlots) || !isInt(config.playerWeight) || typeof config.openKey !== "string" || !isInt(config.interactDistance) || !Array.isArray(config.starterKit)) {
    throw new TypeError("config must carry playerSlots, playerWeight, openKey, interactDistance and starterKit");
  }
  for (const [name, fn] of [["send", send], ["emit", emit], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) if (!isFn(fn)) throw new TypeError(`${name} must be a function`);

  const records = new Map(); // playerId -> the current record
  const holders = new Map(); // inventory key -> the record that owns the loaded inventory
  const sleepers = new Set(); // { handle, resolve } of the retry timers
  const lastLog = new Map();
  let cache = null; // the shared catalog payload of the current catalog
  let stopped = false;
  let walking = null; // the promise of the late activation walk in flight (STORY-05.03)
  let again = false; // a ready signal arrived during that walk

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break the lifecycle */ }
  }
  const codeOf = error => {
    const candidate = error && (typeof error.code === "string" ? error.code : typeof error.name === "string" ? error.name : null);
    return candidate !== null && /^[A-Za-z0-9_]{1,48}$/.test(candidate) ? candidate : "UNKNOWN";
  };
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled("lifecycle " + label, `[ms-inventory] ${label} failed: ${codeOf(error)}`); return undefined; }
  }

  // ---- verification (every await is followed by one of these) ----

  // The ms-core session `sessionId` of `playerId` is the live one and ready (a caller must wrap it in try / catch).
  function sessionHolds(rec) {
    const session = core.Users.get(rec.playerId);
    return Boolean(session) && session.sessionId === rec.sessionId && core.Users.isReady(rec.playerId) === true;
  }
  // The session holds and ms-character confirms the selected character (it is playing, or `getSelected` would be null).
  function selectionHolds(rec) {
    try {
      if (!sessionHolds(rec)) return false;
      const selected = characters.getSelected(rec.playerId);
      return Boolean(selected) && selected.characterId === rec.characterId;
    } catch { return false; }
  }
  // The session holds and ms-character is applying exactly this character for exactly this session (`Characters.confirmApplying`, 0.10.0).
  // During the apply of a character ms-character is not "playing" yet, so this is the check `prepare` can make.
  function applyingHolds(rec) {
    try { return sessionHolds(rec) && characters.confirmApplying(rec.playerId, rec.sessionId, rec.characterId) === true; } catch { return false; }
  }
  // The full check of an entered character (the one of ms:characterReady): the above plus Characters.isPlaying.
  function playingHolds(rec) {
    try { return selectionHolds(rec) && characters.isPlaying(rec.playerId) === true; } catch { return false; }
  }
  const live = rec => !stopped && records.get(rec.playerId) === rec && (rec.status === "preparing" || rec.status === "staged" || rec.status === "active");

  function parseIdentity(input) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
    const { playerId, sessionId, characterId } = input;
    if (!isInt(playerId) || typeof sessionId !== "string" || sessionId.length < 1 || sessionId.length > 64 || typeof characterId !== "string" || !DECIMAL.test(characterId)) return null;
    return { playerId, sessionId, characterId };
  }

  // ---- records ----

  function newRecord({ playerId, sessionId, characterId }) {
    return { playerId, sessionId, characterId, key: "char:" + characterId, status: "preparing", stage: null, token: null, created: false, catalogHash: null, moneySent: null, blocked: false, leaving: null };
  }
  function drop(rec) {
    if (records.get(rec.playerId) === rec) records.delete(rec.playerId);
    if (holders.get(rec.key) === rec) holders.delete(rec.key);
    rec.status = "closed";
  }

  const seedKit = config.starterKit.length > 0 ? container => applyStarterKit(container, config.starterKit) : undefined;

  // Finds or builds the record and runs its load. Resolves { ok: true, rec } or a refusal. `verify` is the check of the caller's mode.
  function stage(identity, verify) {
    const present = records.get(identity.playerId);
    if (present && present.sessionId === identity.sessionId && present.characterId === identity.characterId && (present.status === "preparing" || present.status === "staged" || present.status === "active")) {
      return present.stage || Promise.resolve({ ok: true, rec: present });
    }
    const rec = newRecord(identity);
    if (!verify(rec)) return Promise.resolve(fail("SESSION_MISMATCH", "NOT_CONFIRMED")); // a stale request never disturbs the record that is there
    if (present) leaveRecord(present, "REPLACED"); // another character or session took this player id
    const other = holders.get(rec.key);
    if (other && other.status !== "closing" && other.status !== "closed") {
      if ((selectionHolds(other) || applyingHolds(other)) && live(other)) { logThrottled("holder " + rec.key, `[ms-inventory] ${rec.key} is already held by another live session; refused`); return Promise.resolve(fail("SESSION_MISMATCH", "HELD")); }
      leaveRecord(other, "REPLACED");
    }
    records.set(rec.playerId, rec);
    holders.set(rec.key, rec);
    rec.stage = runStage(rec, verify).catch(error => { logThrottled("stage", `[ms-inventory] loading a player inventory crashed: ${codeOf(error)}`); drop(rec); return fail("INTERNAL_ERROR", "STAGE"); });
    return rec.stage;
  }

  async function runStage(rec, verify) {
    const loaded = await service.loadInventory(rec.key, { create: true, slots: config.playerSlots, maxWeight: config.playerWeight, characterId: rec.characterId, fit: true, seed: seedKit });
    if (!loaded.ok) { drop(rec); return loaded; }
    rec.token = loaded.token;
    rec.created = loaded.created === true;
    if (rec.status === "closing") return fail("SESSION_MISMATCH", "LEFT_DURING_LOAD"); // the leave already waits for this load and cleans up
    if (!live(rec) || !verify(rec) || !service.isLoaded(rec.key, rec.token)) {
      leaveRecord(rec, "ABORTED");
      return fail("SESSION_MISMATCH", "AFTER_LOAD");
    }
    rec.status = "staged";
    return { ok: true, rec };
  }

  // ---- public: prepare and activate ----

  // Reserved to ms-character: it is the one that can name a character the Characters export confirms for that player.
  async function prepare(input) {
    try {
      const identity = parseIdentity(input);
      if (identity === null) return fail("INVALID_INPUT", "PREPARE");
      if (stopped || !isOperational()) return fail("NOT_READY", "NOT_OPERATIONAL");
      const staged = await stage(identity, applyingHolds);
      if (!staged.ok) return staged;
      return { ok: true, rows: [...mirrorRows(staged.rec.key)] };
    } catch (error) {
      logThrottled("prepare", `[ms-inventory] prepare failed: ${codeOf(error)}`);
      return fail("INTERNAL_ERROR", "PREPARE");
    }
  }

  // ms:characterReady. Idempotent for an already active player (no second catalog, no second ms:inventoryReady).
  // `quiet` (the late activation walk of STORY-05.03) keeps a failed load from telling the player again on every ready signal.
  const activate = input => activateWith(input, false);
  async function activateWith(input, quiet) {
    try {
      const identity = parseIdentity(input);
      if (identity === null) return fail("INVALID_INPUT", "ACTIVATE");
      if (stopped || !isOperational()) return fail("NOT_READY", "NOT_OPERATIONAL");
      if (!playingHolds({ ...identity })) return fail("SESSION_MISMATCH", "NOT_PLAYING");
      const staged = await stage(identity, playingHolds);
      if (!staged.ok) { if (!quiet) tellFailure(identity, staged.code); return staged; }
      const rec = staged.rec;
      if (rec.status === "active") return { ok: true, already: true };
      if (!live(rec) || rec.status !== "staged" || !playingHolds(rec) || !service.isLoaded(rec.key, rec.token)) {
        if (rec.status !== "closing" && rec.status !== "closed") leaveRecord(rec, "ABORTED");
        return fail("SESSION_MISMATCH", "AFTER_STAGE");
      }
      const attached = service.attachPlayer({ playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId, key: rec.key });
      if (!attached.ok) { leaveRecord(rec, "ATTACH_FAILED"); return attached; }
      rec.status = "active";
      // Everything below is one synchronous step after the last await: nothing can interleave.
      sendCatalog(rec);
      safely("send points", () => send(rec.playerId, "ms-inventory:points", [...pointsFor(rec.playerId)]));
      pushMoney(rec, true);
      safely("emit ms:inventoryReady", () => emit("ms:inventoryReady", { playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId }));
      if (onActive) safely("onActive", () => onActive({ playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId, key: rec.key }));
      return { ok: true };
    } catch (error) {
      logThrottled("activate", `[ms-inventory] activating a player failed: ${codeOf(error)}`);
      return fail("INTERNAL_ERROR", "ACTIVATE");
    }
  }

  // The player is told when the inventory could not load because of the database or an unexpected failure (and only while the session lives).
  function tellFailure(identity, code) {
    if (code !== "DATABASE_UNAVAILABLE" && code !== "INTERNAL_ERROR") return;
    if (!playingHolds({ ...identity })) return;
    safely("notify", () => notify(identity.playerId, identity.sessionId, code));
  }

  // ---- late activation (STORY-05.03, plan 4.5 step 5 / D18) ----

  // The identity of a player that is in game right now, read fresh at the moment the walk reaches them (never from the snapshot of the list).
  function liveIdentity(playerId) {
    try {
      if (characters.isPlaying(playerId) !== true) return null;
      const session = core.Users.get(playerId);
      const selected = characters.getSelected(playerId);
      if (!session || typeof session.sessionId !== "string" || !selected || typeof selected.characterId !== "string") return null;
      return parseIdentity({ playerId, sessionId: session.sessionId, characterId: selected.characterId });
    } catch { return null; }
  }
  async function walkOnce(summary) {
    let ids = [];
    try {
      const listed = listPlayers();
      ids = [...new Set((Array.isArray(listed) ? listed : []).map(entry => (entry !== null && typeof entry === "object" ? entry.playerId : entry)).filter(isInt))];
    } catch (error) { logThrottled("late list", `[ms-inventory] listing the players for the late activation failed: ${codeOf(error)}`); return; }
    for (const playerId of ids) {
      if (stopped || !isOperational()) return; // the resource stopped or the database went away while the walk was awaiting: the next ready signal walks again
      summary.total += 1;
      const identity = liveIdentity(playerId); // a player that left meanwhile (or whose id was reused by a lobby) is skipped, not an error
      if (identity === null) { summary.skipped += 1; continue; }
      const present = records.get(playerId);
      if (present && present.status === "active" && present.sessionId === identity.sessionId && present.characterId === identity.characterId) { summary.already += 1; continue; }
      const result = await activateWith(identity, true); // the same path as ms:characterReady: load, attach, catalog, ms:inventoryReady and the mirror patch (onActive)
      if (result.ok && result.already !== true) {
        // The activation itself is verified; this is the answer after an await, so the toast needs the record to still be this one.
        const rec = records.get(playerId);
        if (rec && rec.status === "active" && rec.sessionId === identity.sessionId && rec.characterId === identity.characterId && playingHolds(rec)) {
          summary.activated += 1;
          safely("notify available", () => notify(rec.playerId, rec.sessionId, "INVENTORY_AVAILABLE"));
        } else summary.skipped += 1;
      } else if (result.ok) summary.already += 1;
      else if (result.code === "SESSION_MISMATCH") summary.skipped += 1;
      else summary.failed += 1;
    }
  }
  // Activates every character that is playing and has no active inventory yet: players who entered while ms-inventory was not ready (a restart, a
  // database outage) and everybody after "ensure ms-inventory". Players that are active are never loaded or told again, so any number of ready
  // signals is safe. A signal that arrives during a walk makes it run once more after it ends. Resolves a summary, never rejects.
  function activateAll() {
    if (walking) { again = true; return walking; }
    const summary = { total: 0, activated: 0, already: 0, skipped: 0, failed: 0 };
    walking = (async () => {
      await Promise.resolve(); // `walking` is assigned before the body can finish
      try {
        do { again = false; await walkOnce(summary); } while (again && !stopped);
      } catch (error) { logThrottled("late walk", `[ms-inventory] the late activation failed: ${codeOf(error)}`); }
      finally { walking = null; again = false; }
      return summary;
    })();
    return walking;
  }

  // ---- catalog and galleons ----

  function currentCatalog() {
    if (cache === null) {
      const built = buildCatalog(catalog.all(), config);
      if (built.truncated) logThrottled("catalog size", "[ms-inventory] the catalog has more items than a client accepts; the rest was left out of the payload");
      cache = built.payload;
    }
    return cache;
  }
  function sendCatalog(rec) {
    const payload = safely("catalog", currentCatalog);
    if (!payload) return;
    const selected = safely("getSelected", () => characters.getSelected(rec.playerId));
    rec.catalogHash = payload.hash;
    safely("send catalog", () => send(rec.playerId, "ms-inventory:catalog", withHouse(payload, selected ? selected.house : undefined)));
  }
  // The catalog changed (a resource registered or lost items): every active player whose catalog differs gets the new one.
  function catalogChanged() {
    cache = null;
    const next = safely("catalog", currentCatalog);
    if (!next) return 0;
    let sent = 0;
    for (const rec of [...records.values()]) {
      if (rec.status === "active" && rec.catalogHash !== next.hash) { sendCatalog(rec); sent += 1; }
    }
    return sent;
  }

  function pushMoney(rec, force) {
    if (rec.status !== "active") return;
    const counted = service.count(rec.key, "galleon");
    if (!counted.ok) return;
    const amount = Math.min(MAX_MONEY, counted.count);
    if (!force && amount === rec.moneySent) return;
    const hud = safely("Hud lookup", getHud);
    if (!hud || typeof hud.setMoney !== "function") return; // ms-hud is optional
    const result = safely("Hud.setMoney", () => hud.setMoney(rec.playerId, amount, { sessionId: rec.sessionId }));
    rec.moneySent = result && result.ok === true ? amount : null; // not delivered (no HUD yet): the next change or ms:hudReady sends it
  }
  // The service reports every committed mutation: only a player inventory that is active feeds the HUD.
  function inventoryChanged(changes) {
    if (!Array.isArray(changes)) return;
    for (const change of changes) {
      if (!change || change.kind !== "player") continue;
      const rec = holders.get(change.key);
      if (rec && rec.status === "active") safely("money", () => pushMoney(rec, false));
    }
  }
  // ms:hudReady: the HUD may have missed the money sent before its session existed.
  function hudReady(input) {
    const identity = parseIdentity({ playerId: input && input.playerId, sessionId: input && input.sessionId, characterId: input && input.characterId });
    if (identity === null) return false;
    const rec = records.get(identity.playerId);
    if (!rec || rec.sessionId !== identity.sessionId || rec.status !== "active") return false;
    pushMoney(rec, true);
    return true;
  }

  // ---- leaving ----

  function sleep(ms) {
    return new Promise(resolve => {
      const entry = { handle: null, resolve };
      entry.handle = setTimer(() => { sleepers.delete(entry); resolve(); }, ms);
      sleepers.add(entry);
    });
  }
  const isBlocked = key => { const code = safely("writable", () => flush.writable([key])); return typeof code === "string" && code !== "DATABASE_UNAVAILABLE"; };

  // Final flush, then unload when clean. Retries (backoff) while the database is down or something still uses the inventory.
  async function finishLeave(rec) {
    for (let attempt = 0; ; attempt++) {
      if (stopped) { rec.status = "closed"; return; }
      await Promise.resolve(safely("flushNow", () => flush.flushNow("LEAVE"))).catch(() => {});
      if (stopped) { rec.status = "closed"; return; }
      if (holders.get(rec.key) !== rec) { rec.status = "closed"; return; } // a newer session took the inventory over: it is theirs now
      const info = service.inspect(rec.key);
      if (!info.ok || (rec.token !== null && info.token !== rec.token)) { drop(rec); return; } // already gone
      if (!info.dirty) {
        const unloaded = service.unloadInventory(rec.key);
        if (unloaded.ok) { safely("release", () => flush.release(rec.key)); drop(rec); return; }
        // BUSY: someone still views it or a slot is locked (a later story's search / use): retry
      } else if (isBlocked(rec.key)) {
        // A version conflict (or an isolated write failure): the memory holds changes the database refused, so unloading would discard them.
        rec.status = "closed";
        logThrottled("kept " + rec.key, `[ms-inventory] ${rec.key} has unsaved changes that the database refused (read-only); it stays in memory and is not reloaded`);
        return;
      }
      await sleep(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 6)));
    }
  }

  // Starts the leave of `rec` (idempotent). Resolves when the inventory is unloaded, kept or handed over. Never rejects.
  function leaveRecord(rec, reason) {
    if (rec.leaving) return rec.leaving;
    if (rec.status === "closed") return Promise.resolve();
    rec.status = "closing";
    if (records.get(rec.playerId) === rec) records.delete(rec.playerId);
    safely("close the UI", () => service.sessionEnded(rec.sessionId)); // gives the HUD back, closes the secondary, sends closed
    if (onLeave) safely("onLeave", () => onLeave({ playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId, key: rec.key, reason }));
    rec.leaving = (async () => {
      if (rec.stage) { try { await rec.stage; } catch { /* the stage logged it */ } } // a load in flight registers the entry before it can be unloaded
      await finishLeave(rec);
    })().catch(error => { logThrottled("leave", `[ms-inventory] leaving failed: ${codeOf(error)}`); });
    return rec.leaving;
  }

  // ms:playerLeftGame. A stale event (the player id now belongs to another session) is ignored.
  function left(input) {
    const rec = input && isInt(input.playerId) ? records.get(input.playerId) : null;
    if (!rec || rec.sessionId !== input.sessionId) return false;
    leaveRecord(rec, "LEFT_GAME");
    return true;
  }
  // ms:sessionEnded names the session, not the player.
  function sessionEnded(sessionId) {
    let any = false;
    for (const rec of [...records.values()]) if (rec.sessionId === sessionId) { leaveRecord(rec, "SESSION_END"); any = true; }
    return any;
  }
  function disconnected(playerId) {
    const rec = isInt(playerId) ? records.get(playerId) : null;
    if (!rec) return false;
    leaveRecord(rec, "DISCONNECT");
    return true;
  }

  // flush onBlocked: another writer changed the row. Read-only is the default and nothing is reloaded (that would discard the unsaved memory).
  function blocked(info) {
    const rec = info && typeof info.key === "string" ? holders.get(info.key) : null;
    if (!rec || rec.blocked) return;
    rec.blocked = true;
    if (rec.status === "active") safely("notify", () => notify(rec.playerId, rec.sessionId, "DATABASE_UNAVAILABLE")); // the read-only text: "o inventário está só de leitura"
  }

  // Resource stop: nothing more is accepted and the retry timers stop. The final flush belongs to flush.stop(); the registry is left as it is.
  function shutdown() {
    stopped = true;
    for (const entry of [...sleepers]) { sleepers.delete(entry); safely("clearTimer", () => clearTimer(entry.handle)); entry.resolve(); }
    for (const rec of records.values()) rec.status = "closed";
    records.clear();
    holders.clear();
  }

  return Object.freeze({
    prepare, activate, activateAll, left, sessionEnded, disconnected, hudReady, catalogChanged, inventoryChanged, blocked, shutdown,
    isActive: playerId => records.get(playerId)?.status === "active",
    stats: () => ({ records: records.size, holders: holders.size, sleepers: sleepers.size, stopped }),
  });
}

module.exports = { createLifecycle, MAX_MONEY, RETRY_BASE_MS, RETRY_MAX_MS };
