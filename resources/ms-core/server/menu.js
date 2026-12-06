"use strict";
const { menuAction, menuCloseReason, menuKeyLabel, menuName, accountRole } = require("./validation");

const HOUSES = Object.freeze(["Unaffiliated", "Gryffindor", "Hufflepuff", "Ravenclaw", "Slytherin"]);
const MAX_MONEY = 999999999;
const HINT_TITLE = "Menu fechado";
const HINT_TEXT = Object.freeze({
  map: key => `Prime **${key}** para abrir o mapa do jogo.`,
  settings: key => `Prime **${key}** para abrir o menu do jogo e escolhe Settings.`,
});

const nonNegativeInt = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isoOrNull = value => {
  if (typeof value !== "string" || value === "") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};

// Pure custom-menu state machine (plan 4.8). It never touches the database or native globals: sessions are read through
// `sessions` (the core's map), delivery goes through the injected `send`/`emit`, and the data of other resources comes
// from synchronous `providers` ({ character, money, clock, notify }), each isolated with try/catch.
//   `current(s)` is the core's own "session still attached and core not stopping" check.
function createMenu({ enabled = false, settings, disabledGameMenus = [], lockedMenuPages = [], sessions, current, send, emit, providers = {}, logger = console, clock = Date.now }) {
  const on = enabled === true;
  const open = new Map();         // playerId -> m
  const lastRequest = new Map();  // playerId -> { s, at }
  const hints = new Map();        // playerId -> { s, sessionId, due, input }
  const actionsEnabled = !disabledGameMenus.includes("pauseMenu");
  // The Map button exists only while MS_LOCKED_MENU_PAGES keeps "map": otherwise M is the game's own map key (ESC mode, 0.11.0).
  const mapEnabled = actionsEnabled && lockedMenuPages.includes("map");

  const fail = code => { try { logger.error("[ms-core] menu: " + code); } catch { /* logger must never break the menu */ } };
  // Session eligible to have the menu: attached, ready, with a character in game.
  const eligible = s => Boolean(s) && current(s) && s.status === "ready" && Boolean(s.game);
  const valid = m => sessions.get(m.playerId) === m.s && m.s.sessionId === m.sessionId && eligible(m.s) && m.s.game.characterId === m.characterId;
  // Delivery to the client; only ever to the very session that owns the record (never to a reused playerId).
  const deliver = (s, name, payload) => { if (sessions.get(s.playerId) !== s) return false; send(s, name, payload); return true; };
  const safeDeliver = (s, name, payload) => { try { return deliver(s, name, payload); } catch { fail("MENU_SEND_FAILED"); return false; } };
  const provider = (m, name, ...args) => {
    const fn = providers[name]; if (typeof fn !== "function") return undefined;
    try { return fn(...args); }
    catch {
      if (m && !m.failed.has(name)) { m.failed.add(name); fail("MENU_PROVIDER_FAILED:" + name); }
      return undefined;
    }
  };

  function characterField(m) {
    const info = provider(m, "character", m.playerId);
    if (!info || typeof info !== "object") return { character: null, playtime: null, lastSession: null, known: false };
    if (info.characterId !== m.characterId) return { character: null, playtime: null, lastSession: null, known: false };
    const name = menuName(info.firstName, info.lastName);
    if (!name) return { character: null, playtime: null, lastSession: null, known: false };
    const house = HOUSES.includes(info.house) ? info.house : "Unaffiliated";
    const year = nonNegativeInt(info.year) ? info.year : null;
    const time = info.playtime;
    const playtime = time && nonNegativeInt(time.totalSeconds) && nonNegativeInt(time.sessionSeconds)
      ? { totalMinutes: Math.floor(time.totalSeconds / 60), sessionMinutes: Math.floor(time.sessionSeconds / 60) } : null;
    return { character: { name, house, year }, playtime, lastSession: isoOrNull(info.lastSessionAt), known: true };
  }
  function moneyField(m) {
    const result = provider(m, "money", m.playerId, { sessionId: m.sessionId });
    const amount = result && result.ok === true ? result.amount : null;
    return typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0 && amount <= MAX_MONEY ? amount : null;
  }
  function clockField(m) {
    const time = provider(m, "clock");
    return time && Number.isInteger(time.h) && time.h >= 0 && time.h <= 23 && Number.isInteger(time.m) && time.m >= 0 && time.m <= 59
      ? { h: time.h, m: time.m } : null;
  }
  // Exactly the keys of contract 4.4; never sessionId, characterId, platform identifiers, raw roles or the character object.
  function buildState(m) {
    const info = characterField(m);
    return {
      v: 1,
      character: info.character,
      account: { id: m.userId, role: accountRole(m.s.game.roles) },
      money: moneyField(m),
      clock: clockField(m),
      playtime: info.playtime,
      stats: info.known ? [{ id: "lastSession", value: info.lastSession }] : [],
    };
  }
  function pushState(m, onlyIfChanged) {
    const state = buildState(m), serialized = JSON.stringify(state);
    if (onlyIfChanged && serialized === m.lastSerialized) return;
    m.lastSerialized = serialized;
    deliver(m.s, "ms-core:menu:state", state);
  }

  // Emits ms:menuClosed exactly once per ms:menuOpened (the record is removed first).
  function closeMenu(m, reason, notifyClient = false) {
    if (open.get(m.playerId) !== m) return false;
    open.delete(m.playerId);
    const action = reason === "ACTION" && m.pendingAction ? m.pendingAction.id : null;
    if (notifyClient) safeDeliver(m.s, "ms-core:menu:close", { reason });
    emit("ms:menuClosed", { playerId: m.playerId, sessionId: m.sessionId, userId: m.userId, characterId: m.characterId, reason, action });
    if (reason === "ACTION" && m.pendingAction) {
      const label = m.pendingAction.keyLabel;
      const input = label ? { type: "info", title: HINT_TITLE, text: HINT_TEXT[m.pendingAction.id](label), durationMs: settings.hintDurationMs }
        : { type: "info", text: HINT_TITLE + "." };
      hints.set(m.playerId, { s: m.s, sessionId: m.sessionId, due: clock() + settings.hintDelayMs, input });
    }
    return true;
  }
  const abort = m => { try { closeMenu(m, "SESSION_LOST", true); } catch { fail("MENU_CLOSE_FAILED"); } };

  const refuse = (s, reason) => {
    if (s) safeDeliver(s, "ms-core:menu:denied", { reason });
    return { ok: false, reason };
  };

  // Request to open (ESC). Returns { ok, reason? }; denials are also sent to the client when its session is known.
  function request(playerId, sessionId) {
    if (!on) return { ok: false, reason: "NOT_AVAILABLE" };
    const s = sessions.get(playerId);
    let m = null;
    try {
      if (!eligible(s) || (sessionId !== undefined && sessionId !== s.sessionId)) return refuse(s, "NOT_AVAILABLE");
      const at = clock(), last = lastRequest.get(playerId);
      if (last && last.s === s && at - last.at < settings.openMinIntervalMs) return refuse(s, "RATE_LIMITED");
      lastRequest.set(playerId, { s, at });
      m = open.get(playerId);
      if (m && !valid(m)) { abort(m); m = null; }
      if (m) { pushState(m, false); return { ok: true }; }
      m = { playerId, s, sessionId: s.sessionId, userId: s.userId, characterId: s.game.characterId, openedAt: at,
        pendingAction: null, lastSerialized: null, failed: new Set() };
      open.set(playerId, m);
      pushState(m, false);
      emit("ms:menuOpened", { playerId, sessionId: m.sessionId, userId: m.userId, characterId: m.characterId });
      return { ok: true };
    } catch {
      fail("MENU_REQUEST_FAILED");
      if (m) abort(m);
      return { ok: false, reason: "NOT_AVAILABLE" };
    }
  }
  // Informational (plan P6): remembers a validated action so a later ACTION close counts as one.
  function action(playerId, input) {
    const m = open.get(playerId);
    if (!on || !m || !valid(m) || !input || typeof input !== "object") return;
    const id = menuAction(input.id);
    if (!id || !actionsEnabled || (id === "map" && !mapEnabled)) return;
    m.pendingAction = { id, keyLabel: menuKeyLabel(input.keyLabel) };
  }
  // The client already destroyed its view. Only client reasons are accepted; ACTION needs a pending validated action.
  function closed(playerId, input) {
    const m = open.get(playerId);
    if (!on || !m || !input || typeof input !== "object") return;
    const reason = menuCloseReason(input.reason);
    if (!reason) return;
    try {
      if (!valid(m)) { closeMenu(m, "SESSION_LOST", false); return; }
      closeMenu(m, reason === "ACTION" && !m.pendingAction ? "USER" : reason, false);
    } catch { fail("MENU_CLOSE_FAILED"); }
  }
  // Player gone or session ended: no message to the client.
  function end(s, reason) {
    lastRequest.delete(s.playerId); hints.delete(s.playerId);
    const m = open.get(s.playerId);
    if (m && m.s === s) closeMenu(m, reason, false);
  }
  function stop() {
    for (const m of [...open.values()]) { try { closeMenu(m, "STOPPED", true); } catch { fail("MENU_CLOSE_FAILED"); } }
    open.clear(); lastRequest.clear(); hints.clear();
  }
  // Tells the client the menu may be used (character in game); always enabled: true, never sent with the flag off.
  function availability(s) {
    if (!on || !eligible(s)) return;
    try {
      deliver(s, "ms-core:menu:availability", { sessionId: s.sessionId, enabled: true, actions: { map: mapEnabled, settings: actionsEnabled } });
    } catch { fail("MENU_SEND_FAILED"); }
  }
  function tick() {
    if (!on) return;
    const at = clock();
    for (const m of [...open.values()]) {
      try {
        if (!valid(m)) { closeMenu(m, "SESSION_LOST", true); continue; }
        if (at - m.openedAt >= settings.maxOpenMs) { closeMenu(m, "TIMEOUT", true); continue; }
        pushState(m, true);
      } catch { fail("MENU_TICK_FAILED"); abort(m); }
    }
    for (const [playerId, hint] of [...hints]) {
      if (at < hint.due) continue;
      hints.delete(playerId);
      const s = hint.s;
      if (sessions.get(playerId) !== s || s.sessionId !== hint.sessionId || !eligible(s)) continue;
      const notify = providers.notify; if (typeof notify !== "function") continue;
      try { Promise.resolve(notify(playerId, hint.input, { sessionId: hint.sessionId })).catch(() => fail("MENU_HINT_FAILED")); }
      catch { fail("MENU_HINT_FAILED"); }
    }
  }
  const api = Object.freeze({ enabled: on, isOpen: playerId => on && open.has(playerId) });
  return { api, request, action, closed, end, stop, availability, tick };
}

module.exports = { createMenu, HOUSES };
