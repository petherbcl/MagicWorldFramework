"use strict";

const clockLib = require("./clock");
const layoutLib = require("./layout");
const { createBucket } = require("./bucket");
const { HudError, HOUSES, check, publicId, notifyInput, moneyInput, widgetInput, ownerInput, playerIdInput, HIDEABLE_WIDGETS } = require("./validation");

const VERSION = "0.3.0";
const CLOSE_REASONS = Object.freeze(["SESSION_ENDED", "SESSION_LOST", "STOPPED", "PAGE_TIMEOUT", "CLIENT_FAILED", "INTERNAL_ERROR"]);
const FAILED_STAGES = Object.freeze(["page", "native", "client"]);
const SAVE_GAP_MS = 1000; // at most one save per second per player (plan 4.3)
const CLOCK_STEP_MS = 1000; // the world clock is read once per second (plan 4.7)
const SLOW_STEP_MS = 5000; // role poll, validity sweep and late layout retry (plan 4.6)
const REQUEST_ID_MAX = 2147483647;
const NAME_MAX = 65; // firstName + " " + lastName (plan 4.3)
const TIMED_OUT = Symbol("load timed out");

// Database outage, never a kick (plan 4.6): ms-sql kinds or the repository's SQL_UNAVAILABLE.
const isOutage = error => ["NOT_READY", "CONNECTION", "TIMEOUT"].includes(error?.kind) || error?.code === "SQL_UNAVAILABLE";
const codeOf = error => error?.code || error?.kind || error?.name || "UNKNOWN";

// HUD state machine (plan 4.6). Everything with side effects is injected so tests replace it:
//   config      loadConfig() result (keys, nativeHide, nativeKeep, roleLabels, limits)
//   repository  { load(userId) -> layout | null, save(userId, layout) -> stored layout }
//   core        ms-core's Core (only Users.get/isReady and Players.get are read)
//   characters  ms-character's Characters (only isPlaying/getSelected are read)
//   world       { read() } -> { hour, minute, second, timeScale }
//   game        { send(playerId, name, object), sendJson(playerId, name, json) } both return false when the player is gone
//   emit        server events (ms:hudReady)
//   clock       () => milliseconds;  timers { setTimeout, clearTimeout } (layout load timeout only)
//   databaseReady  () => boolean (Sql.isReady()); notices of an unavailable database are never kicks
// Lifecycle per player: opening -> active -> closed. ms-hud never calls a mutating API of ms-core or ms-character.
function createHud({ config, repository, core, characters, world, game, emit = () => {}, logger = console, clock = Date.now,
  timers = { setTimeout, clearTimeout }, databaseReady = () => true }) {
  const limits = config.limits;
  const sessions = new Map(); // playerId -> session
  const saveChains = new Map(); // userId -> tail of the serialised saves of that account
  let running = true;
  let lastClockAt = -Infinity, lastSlowAt = clock(), lastBroadcast = null;

  const event = (name, value) => {
    try { Promise.resolve(emit(name, { ...value })).catch(() => logger.error("[ms-hud] event handler failed: " + name)); }
    catch { logger.error("[ms-hud] event handler failed: " + name); }
  };

  // The session is still the live, ready one of that player, with that character in play. Never throws.
  const valid = s => {
    try {
      return running && s.status !== "closed" && sessions.get(s.playerId) === s &&
        core.Users.get(s.playerId)?.sessionId === s.sessionId && core.Users.isReady(s.playerId) === true &&
        core.Players.get(s.playerId)?.characterId === s.characterId && characters.isPlaying(s.playerId) === true;
    } catch { return false; }
  };
  // The native player of that id still belongs to this session (guards reused playerIds on every outbound message).
  const attached = s => { try { return core.Users.get(s.playerId)?.sessionId === s.sessionId; } catch { return false; } };

  function deliver(s, name, object) {
    if (!attached(s)) return false;
    try { return game.send(s.playerId, name, object) !== false; } catch { logger.error("[ms-hud] sending failed: " + name); return false; }
  }
  function deliverJson(s, name, json) {
    if (!attached(s)) return false;
    try { return game.sendJson(s.playerId, name, json) !== false; } catch { logger.error("[ms-hud] sending failed: " + name); return false; }
  }

  // `tell`: send ms-hud:close (only when a client may still exist: "yes" always, "attached" only when the native player still
  // carries this session, "no" never). The close is idempotent: a closed session is never closed twice.
  function close(s, reason, tell = "attached") {
    if (s.status === "closed") return;
    if (!CLOSE_REASONS.includes(reason)) reason = "INTERNAL_ERROR";
    s.status = "closed";
    if (sessions.get(s.playerId) === s) sessions.delete(s.playerId);
    s.queue.length = 0; s.hiddenBy.clear();
    if (tell === "yes" || (tell === "attached" && attached(s))) {
      try { game.send(s.playerId, "ms-hud:close", { reason }); } catch { logger.error("[ms-hud] sending the close failed"); }
    }
  }
  const lose = s => { if (s.status !== "closed") close(s, "SESSION_LOST"); };

  // --- identity (whitelisted fields only; never the whole character) ---
  function roleLabel(playerId) {
    const roles = core.Players.get(playerId)?.roles;
    if (!Array.isArray(roles)) return null;
    for (const entry of config.roleLabels) if (roles.includes(entry.role)) return entry.label;
    return null;
  }
  function identityOf(s) {
    const selected = characters.getSelected(s.playerId);
    check(selected !== null && typeof selected === "object" && selected.characterId === s.characterId, "INTERNAL_ERROR");
    const { firstName, lastName, house } = selected;
    check(typeof firstName === "string" && typeof lastName === "string", "INTERNAL_ERROR");
    const name = `${firstName} ${lastName}`.trim();
    check(name.length >= 1 && name.length <= NAME_MAX, "INTERNAL_ERROR");
    return { name, house: HOUSES.includes(house) ? house : "Unaffiliated", role: roleLabel(s.playerId) };
  }

  // --- layout loading ---
  // The pending load of a session: always settles to { layout } or { error }, never rejects.
  function startLoad(s) {
    s.loadPending = true;
    return (async () => {
      try { return { layout: await repository.load(s.userId) }; } catch (error) { return { error }; }
    })().then(result => { s.loadPending = false; return result; });
  }
  function withTimeout(promise, ms) {
    let handle;
    const timeout = new Promise(resolve => { handle = timers.setTimeout(() => resolve(TIMED_OUT), ms); handle?.unref?.(); });
    return Promise.race([promise, timeout]).finally(() => timers.clearTimeout(handle));
  }
  // A load that finished after open() was sent (slow database, or the retry of an outage): staleness guards first.
  function settleLate(s, result) {
    if (s.status === "closed") return;
    if (!valid(s)) { lose(s); return; }
    if (s.layoutLoaded) return; // a successful save already holds the truth
    if (result.error) {
      if (isOutage(result.error)) return; // retried by the slow step
      logger.error("[ms-hud] loading the layout failed: " + codeOf(result.error)); close(s, "INTERNAL_ERROR"); return;
    }
    s.layoutLoaded = true;
    if (result.layout) { s.layout = result.layout; s.layoutSource = "saved"; deliver(s, "ms-hud:layout", { layout: s.layout, source: s.layoutSource }); }
  }

  // --- hidden widgets (TASK-08, U30) ---
  // `s.hiddenBy` is widget -> Set(owner). A widget is hidden while any owner holds it. The list is always in the canonical
  // HIDEABLE_WIDGETS order so that comparing two lists is comparing two strings.
  const hiddenWidgets = s => HIDEABLE_WIDGETS.filter(widget => (s.hiddenBy.get(widget)?.size ?? 0) > 0);
  const widgetsKey = list => list.join(",");

  // Sends ms-hud:widgets only when the hidden set differs from the last one the page was given (active sessions only).
  function flushWidgets(s) {
    if (s.status !== "active") return;
    const hidden = hiddenWidgets(s);
    if (widgetsKey(hidden) === s.widgetsSent) return;
    s.widgetsSent = widgetsKey(hidden);
    deliver(s, "ms-hud:widgets", { hidden });
  }

  // --- whole-HUD suppression (menus and scenes): hidden while any owner holds it, separate from the player's own /hud toggle ---
  function flushSuppress(s) {
    if (s.status !== "active") return;
    const hidden = s.suppressBy.size > 0;
    if (hidden === s.suppressSent) return;
    s.suppressSent = hidden;
    deliver(s, "ms-hud:suppress", { hidden });
  }

  // ms:characterReady. Never throws; resolves true only when ms-hud:open was sent.
  async function open(payload) {
    let s = null;
    try {
      if (!running || payload === null || typeof payload !== "object") return false;
      const playerId = playerIdInput(payload.playerId);
      const sessionId = publicId(payload.sessionId), userId = publicId(payload.userId), characterId = publicId(payload.characterId);
      // The account id comes from the server session only; the event must agree with it.
      const session = core.Users.get(playerId);
      if (!session || session.sessionId !== sessionId || session.userId !== userId || core.Users.isReady(playerId) !== true ||
        core.Players.get(playerId)?.characterId !== characterId || characters.isPlaying(playerId) !== true) return false;
      const previous = sessions.get(playerId);
      if (previous) close(previous, "SESSION_LOST"); // a session already open for the player is closed first
      s = { playerId, sessionId, userId, characterId, status: "opening", identity: null, layout: layoutLib.defaults(), layoutSource: "default",
        layoutLoaded: false, loadPending: false, money: null, moneySent: null, moneyPending: false, moneyAt: -Infinity,
        queue: [], nextToastId: 1, notifyBucket: createBucket({ ...limits.NOTIFY_BUCKET, now: clock }),
        errorBucket: createBucket({ ...limits.ERROR_BUCKET, now: clock }), lastSaveAt: -Infinity, openSentAt: null,
        clockDirty: false, hiddenBy: new Map(), widgetsSent: "", suppressBy: new Set(), suppressSent: false };
      sessions.set(playerId, s);
      s.identity = identityOf(s);

      let late = null;
      if (databaseReady()) {
        const attempt = startLoad(s);
        const result = await withTimeout(attempt, limits.LOAD_TIMEOUT_MS);
        if (!valid(s)) { lose(s); return false; }
        if (result === TIMED_OUT) late = attempt;
        else if (result.error) {
          if (!isOutage(result.error)) { logger.error("[ms-hud] loading the layout failed: " + codeOf(result.error)); close(s, "INTERNAL_ERROR"); return false; }
        } else {
          s.layoutLoaded = true;
          if (result.layout) { s.layout = result.layout; s.layoutSource = "saved"; }
        }
      } else if (!valid(s)) { lose(s); return false; }

      const reading = readClock();
      s.clockDirty = reading === null;
      s.moneySent = s.money;
      s.widgetsSent = widgetsKey(hiddenWidgets(s));
      if (!deliver(s, "ms-hud:open", { v: 1, identity: { name: s.identity.name, house: s.identity.house, role: s.identity.role }, clock: reading,
        money: s.money, hiddenWidgets: hiddenWidgets(s), layout: s.layout, layoutSource: s.layoutSource,
        keys: { edit: config.keys.edit }, native: { hide: [...config.nativeHide], keep: [...config.nativeKeep] } })) {
        close(s, "SESSION_LOST", "no"); return false;
      }
      s.openSentAt = clock();
      if (late) late.then(result => settleLate(s, result));
      return true;
    } catch (error) {
      logger.error("[ms-hud] opening the HUD failed: " + codeOf(error));
      if (s) close(s, "INTERNAL_ERROR"); // never a kick: the client gives the native HUD back
      return false;
    }
  }

  function readClock() {
    try { return clockLib.snapshot(world.read()); } catch { return null; }
  }

  // ms-hud:opened (the page is painted and the native groups are hidden). Ignored unless the session is opening.
  function opened(playerId) {
    const s = sessions.get(playerId);
    if (!s || s.status !== "opening" || s.openSentAt === null) return false;
    if (!valid(s)) { lose(s); return false; }
    s.status = "active";
    s.clockDirty = true; // the snapshot inside open may be up to the ack time old
    event("ms:hudReady", { playerId, sessionId: s.sessionId, userId: s.userId, characterId: s.characterId });
    const now = clock();
    const queued = s.queue.splice(0);
    for (const item of queued) if (now - item.at < limits.OPENING_QUEUE_TTL_MS) deliver(s, "ms-hud:toast", toastPayload(s, item.toast));
    s.moneyAt = -Infinity; flushMoney(s, now);
    flushWidgets(s); // owners that changed between ms-hud:open and the ack
    flushSuppress(s);
    return true;
  }

  // ms-hud:failed { stage }: the client already tore down. One log line, no message back, no kick.
  function failed(playerId, payload) {
    const stage = payload !== null && typeof payload === "object" ? payload.stage : undefined;
    if (!FAILED_STAGES.includes(stage)) return false;
    const s = sessions.get(playerId);
    if (!s || s.status === "closed") return false;
    logger.warn(`[ms-hud] client failed player=${playerId} stage=${stage}`);
    close(s, "CLIENT_FAILED", "no");
    return true;
  }

  // ms:sessionEnded { sessionId }
  function sessionEnded(payload) {
    const sessionId = payload !== null && typeof payload === "object" ? payload.sessionId : undefined;
    if (typeof sessionId !== "string") return 0;
    let count = 0;
    for (const s of [...sessions.values()]) if (s.sessionId === sessionId) { close(s, "SESSION_ENDED", "yes"); count++; }
    return count;
  }

  // /hud chat command (0.3.0): asks the client to flip the player's own hidden state. The client owns that state (it is not
  // persisted and is independent of setHidden); the server only checks that there is a live, active HUD to send it to.
  function toggle(playerId) {
    const s = sessions.get(playerId);
    if (!s || s.status !== "active") return false;
    if (!valid(s)) { lose(s); return false; }
    return deliver(s, "ms-hud:toggle", {});
  }

  // playerDisconnect: the client is gone, nothing is sent.
  function disconnect(playerId) {
    const s = sessions.get(playerId);
    if (s) close(s, "SESSION_LOST", "no");
    return Boolean(s);
  }

  function stop() {
    if (!running) return;
    for (const s of [...sessions.values()]) close(s, "STOPPED");
    running = false;
    saveChains.clear();
  }

  // ms-hud:save { requestId, layout }. Resolves true when a reply was sent. Never throws, never kicks.
  async function save(playerId, payload) {
    const s = sessions.get(playerId);
    if (!s || !valid(s)) { if (s) lose(s); return false; }
    const requestId = payload !== null && typeof payload === "object" ? payload.requestId : undefined;
    if (!Number.isInteger(requestId) || requestId < 1 || requestId > REQUEST_ID_MAX) return false;
    const reply = body => deliver(s, "ms-hud:saved", { requestId, ...body });
    try {
      const now = clock();
      if (now - s.lastSaveAt < SAVE_GAP_MS) return reply({ ok: false, code: "RATE_LIMITED" });
      s.lastSaveAt = now;
      const checked = layoutLib.validate(payload.layout);
      if (!checked.ok) return reply({ ok: false, code: "INVALID_LAYOUT" });
      if (!databaseReady()) return reply({ ok: false, code: "UNAVAILABLE" });
      const { userId } = s; // from the session, never from the client
      const previous = saveChains.get(userId) ?? Promise.resolve();
      const run = previous.then(() => repository.save(userId, checked.layout));
      const tail = run.then(() => {}, () => {});
      saveChains.set(userId, tail);
      tail.then(() => { if (saveChains.get(userId) === tail) saveChains.delete(userId); });
      let stored;
      try { stored = await run; }
      catch (error) {
        if (!valid(s)) { lose(s); return false; }
        if (isOutage(error)) return reply({ ok: false, code: "UNAVAILABLE" });
        logger.error("[ms-hud] saving the layout failed: " + codeOf(error));
        return reply({ ok: false, code: "INTERNAL" });
      }
      if (!valid(s)) { lose(s); return false; } // the reply of a stale session is dropped
      s.layout = stored; s.layoutSource = "saved"; s.layoutLoaded = true;
      return reply({ ok: true, layout: stored });
    } catch (error) {
      logger.error("[ms-hud] handling a save failed: " + codeOf(error));
      return reply({ ok: false, code: "INTERNAL" });
    }
  }

  // --- notifications and money ---
  const toastPayload = (s, toast) => ({ id: s.nextToastId++, type: toast.type, title: toast.title, text: toast.text, ms: toast.ms });
  const pruneQueue = (s, now) => { if (s.queue.length) s.queue = s.queue.filter(item => now - item.at < limits.OPENING_QUEUE_TTL_MS); };

  function flushMoney(s, now) {
    if (!s.moneyPending || s.status !== "active") return;
    if (s.money === s.moneySent) { s.moneyPending = false; return; }
    if (now - s.moneyAt < limits.MONEY_MIN_GAP_MS) return; // the trailing send happens on a later tick
    s.moneyAt = now; s.moneyPending = false; s.moneySent = s.money;
    deliver(s, "ms-hud:money", { amount: s.money });
  }

  // Resolves the target session for an api call, or the code why not.
  function target(playerId, options) {
    const s = sessions.get(playerId);
    if (!s || s.status === "closed") return { code: "NO_HUD" };
    if (!valid(s)) { lose(s); return { code: "NO_HUD" }; }
    const wanted = options !== null && typeof options === "object" && Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
    if (wanted !== undefined && wanted !== s.sessionId) return { code: "SESSION_MISMATCH" };
    return { s };
  }
  // The api never throws (P2): every call returns { ok: true } or { ok: false, code }.
  const safeApi = fn => (...args) => {
    try { return fn(...args); }
    catch (error) {
      if (error instanceof HudError) return { ok: false, code: error.code };
      logger.error("[ms-hud] api call failed: " + codeOf(error));
      return { ok: false, code: "INTERNAL_ERROR" };
    }
  };

  const notify = safeApi((playerId, input, options) => {
    playerIdInput(playerId);
    if (!running) return { ok: false, code: "NOT_READY" };
    const toast = notifyInput(input);
    const found = target(playerId, options);
    if (!found.s) return { ok: false, code: found.code };
    const s = found.s, now = clock();
    pruneQueue(s, now);
    if (s.status === "opening" && s.queue.length >= limits.OPENING_QUEUE_MAX) return { ok: false, code: "QUEUE_FULL" };
    if (!(toast.type === "error" ? s.errorBucket : s.notifyBucket).take()) return { ok: false, code: "RATE_LIMITED" };
    if (s.status === "opening") s.queue.push({ toast, at: now });
    else deliver(s, "ms-hud:toast", toastPayload(s, toast));
    return { ok: true };
  });

  const setMoney = safeApi((playerId, amount, options) => {
    playerIdInput(playerId);
    if (!running) return { ok: false, code: "NOT_READY" };
    const value = moneyInput(amount);
    const found = target(playerId, options);
    if (!found.s) return { ok: false, code: found.code };
    const s = found.s;
    s.money = value; s.moneyPending = value !== s.moneySent;
    flushMoney(s, clock());
    return { ok: true };
  });

  // Last amount given to setMoney for the live session (null when none or hidden). Read-only: no economy table behind it.
  const getMoney = safeApi((playerId, options) => {
    playerIdInput(playerId);
    if (!running) return { ok: false, code: "NOT_READY" };
    const found = target(playerId, options);
    if (!found.s) return { ok: false, code: found.code };
    return { ok: true, amount: found.s.money };
  });

  const setWidgetHidden = safeApi((playerId, widget, owner, hidden, options) => {
    playerIdInput(playerId);
    if (!running) return { ok: false, code: "NOT_READY" };
    const widgetId = widgetInput(widget), ownerId = ownerInput(owner);
    check(typeof hidden === "boolean", "INVALID_INPUT");
    const found = target(playerId, options);
    if (!found.s) return { ok: false, code: found.code };
    const s = found.s;
    let owners = s.hiddenBy.get(widgetId);
    if (hidden) {
      if (!owners?.has(ownerId)) {
        if ((owners?.size ?? 0) >= limits.MAX_WIDGET_OWNERS) return { ok: false, code: "INVALID_OWNER" };
        if (!owners) { owners = new Set(); s.hiddenBy.set(widgetId, owners); }
        owners.add(ownerId);
      }
    } else if (owners) {
      owners.delete(ownerId);
      if (owners.size === 0) s.hiddenBy.delete(widgetId);
    }
    flushWidgets(s);
    return { ok: true };
  });

  // Hides or shows the WHOLE HUD for a player on behalf of `owner` (a resource name). Several owners can hold it; the HUD
  // is back when the last one lets go. The player's own /hud hide is independent. Not persisted, gone with the session.
  const setHidden = safeApi((playerId, owner, hidden, options) => {
    playerIdInput(playerId);
    if (!running) return { ok: false, code: "NOT_READY" };
    const ownerId = ownerInput(owner);
    check(typeof hidden === "boolean", "INVALID_INPUT");
    const found = target(playerId, options);
    if (!found.s) return { ok: false, code: found.code };
    const s = found.s;
    if (hidden) {
      if (!s.suppressBy.has(ownerId)) {
        if (s.suppressBy.size >= limits.MAX_WIDGET_OWNERS) return { ok: false, code: "INVALID_OWNER" };
        s.suppressBy.add(ownerId);
      }
    } else s.suppressBy.delete(ownerId);
    flushSuppress(s);
    return { ok: true };
  });

  const isReady = () => { try { return running && databaseReady() === true; } catch { return false; } };

  // --- tick (250 ms, from main.js) ---
  function clockStep(now) {
    const targets = [...sessions.values()].filter(s => s.status === "active");
    if (targets.length === 0) return;
    const reading = readClock();
    if (reading === null) return; // an invalid reading skips the tick
    if (clockLib.needsBroadcast(lastBroadcast?.snapshot ?? null, lastBroadcast?.at, reading, now, limits.CLOCK_RESYNC_MS)) {
      const json = JSON.stringify(reading); // one serialisation for every session
      for (const s of targets) { deliverJson(s, "ms-hud:clock", json); s.clockDirty = false; }
      lastBroadcast = { snapshot: reading, at: now };
      return;
    }
    const dirty = targets.filter(s => s.clockDirty);
    if (dirty.length === 0) return;
    const json = JSON.stringify(reading);
    for (const s of dirty) { deliverJson(s, "ms-hud:clock", json); s.clockDirty = false; }
  }

  function slowStep() {
    for (const s of [...sessions.values()]) {
      if (s.status === "closed") continue;
      if (!valid(s)) { lose(s); continue; } // covers ms-character reloads without events
      if (s.openSentAt === null) continue; // still loading inside open()
      const label = roleLabel(s.playerId);
      if (label !== s.identity.role) {
        s.identity = { ...s.identity, role: label };
        deliver(s, "ms-hud:identity", { name: s.identity.name, house: s.identity.house, role: s.identity.role });
      }
      if (!s.layoutLoaded && !s.loadPending && databaseReady()) startLoad(s).then(result => settleLate(s, result));
    }
  }

  function tick() {
    if (!running) return;
    const now = clock();
    for (const s of [...sessions.values()]) {
      if (s.status === "opening" && s.openSentAt !== null && now - s.openSentAt >= limits.OPEN_ACK_TIMEOUT_MS) { close(s, "PAGE_TIMEOUT"); continue; }
      pruneQueue(s, now);
      flushMoney(s, now);
    }
    if (now - lastClockAt >= CLOCK_STEP_MS) { lastClockAt = now; clockStep(now); }
    if (now - lastSlowAt >= SLOW_STEP_MS) { lastSlowAt = now; slowStep(); }
  }

  const api = Object.freeze({ version: VERSION, isReady, notify, setMoney, getMoney, setWidgetHidden, setHidden });
  return { api, open, opened, save, failed, sessionEnded, disconnect, toggle, stop, tick, has: playerId => sessions.has(playerId) };
}

module.exports = { createHud, VERSION };
