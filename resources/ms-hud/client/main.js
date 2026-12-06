"use strict";

// Client script for ms-hud (TASK-10). Plan docs/architecture-plan-ms-hud.md sections 4.3, 4.4, 4.8, 4.9 and the findings of
// docs/ms-hud-runtime-findings.md. Presentation glue only: the server decides what the HUD shows, the page draws it.
// This script
//  - creates ONE unfocused full-screen view and runs the handshake  page "ready" -> "open" data -> page "shown" -> hide the
//    native HUD groups -> ms-hud:opened,
//  - samples the local health (4 Hz, only changes reach the page), owns the hidden state (the /hud chat command, relayed by the
//    server as ms-hud:toggle) and the editor focus (F6),
//  - forwards the layout save (only { requestId, layout }) with a 12 s timeout,
//  - FAILS OPEN everywhere: the native groups this script hid are given back (Hud.showGroup, exactly those) and the view
//    is never left focused, on every exit, through ONE idempotent teardown().
// Never shadow the global `Hud` (the game's native HUD API). Contracts: ui-src/src/bridge.js (page) and plan 4.3 (server).

const VIEW_URL = "fw://resources/ms-hud/client/ui/index.html";
const VIEW_Z_INDEX = 10;                 // used by the in-game spike (full-screen unfocused view); the order against other views was not recorded
const PAGE_WATCHDOG_MS = 10000;          // from view creation to the page's "shown"
const EDITOR_WATCHDOG_MS = 10 * 60 * 1000;
const SAVE_TIMEOUT_MS = 12000;
const HEALTH_SAMPLE_MS = 250;
const CLOSE_FADE_MS = 150;               // the page's exit fade; groups and view go after it on normal closes
const EDITOR_RELEASE_TRIES = 3;          // focusView(view, false) attempts before the destroyView fallback (U36)
const EDITOR_RELEASE_RETRY_MS = 100;
const MAX_PENDING_SAVES = 16;
const MAX_PENDING_TOASTS = 8;
const MAX_REQUEST_ID = 2147483647;
const ALLOWED_KEYS = new Set(["f5", "f6", "f7", "f8", "numpad0", "numpad1", "numpad2", "numpad3", "numpad4", "numpad5", "numpad6", "numpad7", "numpad8", "numpad9",
  "num0", "num1", "num2", "num3", "num4", "num5", "num6", "num7", "num8", "num9", "insert", "delete", "home", "end", "pageup", "pagedown"]);
const TOAST_TYPES = new Set(["info", "success", "warning", "error"]);
const WIDGET_IDS = new Set(["identity", "clock", "money"]);
const GRACEFUL_CLOSE = new Set(["SESSION_ENDED", "SESSION_LOST", "STOPPED"]);   // normal closes: fade first, native groups after it
const CLOSE_REASONS = new Set(["SESSION_ENDED", "SESSION_LOST", "STOPPED", "PAGE_TIMEOUT", "CLIENT_FAILED", "INTERNAL_ERROR"]);

let s = null;            // the live session (one at most); every async callback re-checks `s === cur`
let finishing = null;    // { cur, timer }: the deferred tail of a graceful teardown (groups back, view destroyed)

// ---- Helpers -----------------------------------------------------------------------------------------------------------

const loggedLabels = new Set();
function log(line) { if (typeof console !== "undefined" && console.log) console.log("[ms-hud] " + line); }
// A native call never throws out of this script. A failure is logged once per label (the sampler would otherwise flood the log).
function attempt(label, fn) {
  try { return fn(); } catch (error) {
    if (!loggedLabels.has(label) && loggedLabels.size < 200) { loggedLabels.add(label); log(label + " failed: " + (error && error.message ? error.message : error)); }
    return undefined;
  }
}
function cancelTimer(timer) { if (timer !== null && timer !== undefined) clearTimeout(timer); return null; }
function parse(value) {
  if (typeof value === "string") { try { return JSON.parse(value); } catch { return null; } }
  return value !== null && typeof value === "object" ? value : null;
}
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isInt = (value, min, max) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const stringList = (value, maxItems) => Array.isArray(value) && value.length <= maxItems && value.every(item => isText(item, 64));
const live = cur => cur !== null && s === cur;

// An unexpected error in any handler gives everything back (emergency teardown, native HUD first) and tells the server.
const guarded = (label, fn) => (...args) => {
  try { return fn(...args); } catch (error) {
    log(label + " crashed: " + (error && error.message ? error.message : error));
    const had = attempt("emergency teardown", () => teardown("CLIENT_ERROR", false));
    if (had === true) attempt("ms-hud:failed", () => Events.emitServer("ms-hud:failed", { stage: "client" }));
    return undefined;
  }
};

function sendToPage(cur, name, payload) {
  if (!live(cur) || !cur.pageReady || cur.view === null) return false;
  return attempt("emit " + name, () => Web.emit(cur.view, name, payload)) === true;
}

// ---- Key and label validation (plan 4.9, U35) ------------------------------------------------------------------------------

function normalizeKey(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  return ALLOWED_KEYS.has(key) ? key : null;
}
// 1-16 characters, no control, bidi or zero-width characters, at least one letter or digit; otherwise there is no label.
const BAD_LABEL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
function validLabel(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const length = Array.from(text).length;
  if (length < 1 || length > 16 || BAD_LABEL_CHARS.test(text) || !/[\p{L}\p{N}]/u.test(text)) return null;
  return text;
}
function labelOf(key) {
  if (key === null) return null;
  return validLabel(attempt("Key.getLabel", () => Key.getLabel(key)));
}

// ---- Server payload validation -------------------------------------------------------------------------------------------

function validClock(value) {
  return isObject(value) && isInt(value.h, 0, 23) && isInt(value.m, 0, 59) && isInt(value.s, 0, 59) && typeof value.scale === "number" && Number.isFinite(value.scale) && value.scale >= 0 && value.scale <= 600
    ? { h: value.h, m: value.m, s: value.s, scale: value.scale } : null;
}
function validIdentity(value) {
  if (!isObject(value) || !isText(value.name, 128) || !isText(value.house, 32)) return null;
  if (value.role !== null && value.role !== undefined && !isText(value.role, 32)) return null;
  return { name: value.name, house: value.house, role: value.role === undefined ? null : value.role };
}
const validMoney = value => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
function validWidgets(value) {
  if (!Array.isArray(value) || value.length > 16) return null;
  const out = [];
  for (const item of value) { if (typeof item !== "string" || !WIDGET_IDS.has(item)) return null; if (!out.includes(item)) out.push(item); }
  return out;
}
function validToast(value) {
  if (!isObject(value) || !isInt(value.id, 0, Number.MAX_SAFE_INTEGER) || !TOAST_TYPES.has(value.type) || !isText(value.text, 240)) return null;
  if (value.title !== null && !isText(value.title, 48)) return null;
  if (typeof value.ms !== "number" || !Number.isFinite(value.ms) || value.ms < 1000 || value.ms > 30000) return null;
  return { id: value.id, type: value.type, title: value.title, text: value.text, ms: value.ms };
}
function parseOpen(payload) {
  if (!isObject(payload) || payload.v !== 1) return null;
  const identity = validIdentity(payload.identity);
  const clock = payload.clock === null ? null : validClock(payload.clock);
  const hiddenWidgets = validWidgets(payload.hiddenWidgets);
  const native = payload.native;
  if (!identity || (payload.clock !== null && !clock) || !validMoney(payload.money) || !hiddenWidgets || !isObject(payload.layout)) return null;
  if (payload.layoutSource !== "saved" && payload.layoutSource !== "default") return null;
  if (!isObject(native) || !stringList(native.hide, 64) || !stringList(native.keep, 64)) return null;
  const keys = isObject(payload.keys) ? payload.keys : {};
  return { identity, clock, money: payload.money, hiddenWidgets, layout: payload.layout, layoutSource: payload.layoutSource,
    keys: { edit: keys.edit }, native: { hide: native.hide.slice(), keep: native.keep.slice() } };
}

// ---- Clock snapshot ----------------------------------------------------------------------------------------------------------

// A recreated page needs the clock "as of now": the snapshot's seconds advance by elapsed real seconds * scale * 60 (plan 4.7).
function currentClock(cur) {
  const c = cur.snapshot.clock;
  if (!c) return null;
  const elapsed = Math.max(0, Math.floor(((Date.now() - cur.snapshot.clockAt) / 1000) * c.scale * 60));
  const total = (c.h * 3600 + c.m * 60 + c.s + elapsed) % 86400;
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60, scale: c.scale };
}

// ---- Health (client only, plan 4.8) ----------------------------------------------------------------------------------------

const isDeadState = h => h.dead === true || (h.hp !== null && h.hp <= 0 && h.downed !== true);
// Reads the four getters (each may be null: null keeps the last known value), rounds, and sends to the page only on change.
function sampleHealth(cur) {
  if (!live(cur)) return;
  const info = attempt("LocalPlayer.stateInfo", () => LocalPlayer.stateInfo);
  if (info) {
    const read = name => attempt("stateInfo." + name, () => info[name]());
    const hp = read("getHealth"), max = read("getMaxHealth"), kneeling = read("isNearDeathKneeling"), dead = read("isDead");
    const known = cur.known;
    if (typeof hp === "number" && Number.isFinite(hp)) known.hp = Math.max(0, Math.round(hp));
    if (typeof max === "number" && Number.isFinite(max)) known.max = Math.max(0, Math.round(max));
    if (typeof kneeling === "boolean") known.downed = kneeling;
    if (typeof dead === "boolean") known.dead = dead;
  }
  const known = cur.known;
  if (known.hp !== null && known.max !== null) {
    const next = { hp: known.hp, max: known.max, downed: known.downed, dead: known.dead };
    const last = cur.sentHealth;
    if (!last || last.hp !== next.hp || last.max !== next.max || last.downed !== next.downed || last.dead !== next.dead) {
      cur.sentHealth = next;
      sendToPage(cur, "health", next);
    }
  }
  if (cur.editorOpen && (isDeadState(known) || known.downed === true)) closeEditor(cur, isDeadState(known) ? "DEAD" : "DOWNED");
}
function scheduleHealth(cur) {
  cur.healthTimer = setTimeout(guarded("health sampler", () => {
    if (!live(cur)) return;
    cur.healthTimer = null;
    sampleHealth(cur);
    sampleMenu(cur);
    if (live(cur)) scheduleHealth(cur);
  }), HEALTH_SAMPLE_MS);
}
function startHealth(cur) {
  cur.healthTimer = cancelTimer(cur.healthTimer);
  sampleHealth(cur);
  if (live(cur)) scheduleHealth(cur);
}
function sampleNow() { if (s !== null && s.phase === "active") sampleHealth(s); }

// ---- Native groups (U34): hide ALL but `keep`, only after the page confirmed "shown", give back exactly what we hid ---------

// Returns false only when Hud.groups() cannot be read (nothing was hidden: the caller fails open).
function hideNative(cur) {
  const all = attempt("Hud.groups", () => Hud.groups());
  if (!Array.isArray(all)) return false;
  const names = all.filter(name => typeof name === "string");
  log("Hud.groups() (" + names.length + "): " + names.join(","));
  const known = new Set(names), unknown = [], target = [];
  const { hide, keep } = cur.native;
  if (hide.includes("*")) {
    const keepSet = new Set(keep);
    for (const name of keep) if (!known.has(name) && !unknown.includes(name)) unknown.push(name);
    cur.keepGroups = keep.filter(name => known.has(name));   // hidden too while the player hides the HUD with /hud
    for (const name of names) if (!keepSet.has(name) && !target.includes(name)) target.push(name);
  } else {
    for (const name of hide) {
      if (!known.has(name)) { if (!unknown.includes(name)) unknown.push(name); } else if (!target.includes(name)) target.push(name);
    }
  }
  if (unknown.length) log("unknown native group names ignored: " + unknown.join(","));
  for (const name of target) {
    const ok = attempt("Hud.hideGroup " + name, () => Hud.hideGroup(name));
    if (ok === true) cur.hiddenGroups.push(name);
    else if (ok === false) log("Hud.hideGroup(" + name + ") returned false: skipped");
  }
  return true;
}
// Exactly once per group: the list is emptied before acting, every call is independent.
function showGroups(groups) {
  for (const name of groups) {
    const ok = attempt("Hud.showGroup " + name, () => Hud.showGroup(name));
    if (ok === false) log("Hud.showGroup(" + name + ") returned false");
  }
}
function showNative(cur) {
  const groups = cur.hiddenGroups;
  cur.hiddenGroups = [];
  showGroups(groups);
  showKeep(cur);
}
// The native groups of MS_HUD_NATIVE_KEEP stay on screen next to the HUD; while the player hides the HUD with /hud they are
// hidden too, and exactly those that were hidden come back when the HUD is shown again (or on any teardown, through showNative).
function hideKeep(cur) {
  for (const name of cur.keepGroups) {
    if (cur.hiddenKeep.includes(name)) continue;
    const ok = attempt("Hud.hideGroup " + name, () => Hud.hideGroup(name));
    if (ok === true) cur.hiddenKeep.push(name);
    else if (ok === false) log("Hud.hideGroup(" + name + ") returned false: skipped");
  }
}
function showKeep(cur) {
  const groups = cur.hiddenKeep;
  cur.hiddenKeep = [];
  showGroups(groups);
}
// The player's own hidden state (/hud, and F6 showing the HUD again) drives the kept native groups as well.
function setPlayerHidden(cur, hidden) {
  cur.hidden = hidden;
  if (hidden) hideKeep(cur); else showKeep(cur);
}

// ---- Keys -------------------------------------------------------------------------------------------------------------------

// Only the edit key is bound: hiding / showing the HUD is the /hud chat command since 0.3.0 (no key of its own).
function bindKeys(cur) {
  const key = cur.keys.edit;
  if (key === null) return;
  const handler = guarded("key " + key, onEditKey);
  attempt("Key.unbind " + key, () => Key.unbind(key));
  if (attempt("Key.bind " + key, () => Key.bind(key, "down", handler)) === true) cur.bound.push({ key, handler });
}
function unbindKeys(cur) {
  const bound = cur.bound;
  cur.bound = [];
  for (const { key, handler } of bound) attempt("Key.unbind " + key, () => Key.unbind(key, "down", handler));
}

// The page is hidden while ANY of three holds is on: the player's own /hud (cur.hidden), a server resource (ms-hud:suppress, from
// Hud.setHidden) or a game menu that holds the controls (cur.menuOpen, polled). Only a change of the combined state reaches the page;
// the "type /hud" hint exists only when the player's own command caused the change.
const effectiveHidden = cur => cur.hidden || cur.serverHidden || cur.menuOpen;
function pushVisibility(cur, hint = false) {
  const hidden = effectiveHidden(cur);
  if (hidden === cur.sentHidden) return;
  cur.sentHidden = hidden;
  sendToPage(cur, "visibility", hidden && hint === true ? { hidden: true, hint: true } : { hidden });
}
// The game's settings menus raise the control lock while open (in-game spike 2026-12-02: ArcaneMP settings flipped
// Game.areControlsLocked, the Field Guide did not). Skipped while our own editor holds the focus (it locks the controls itself).
function sampleMenu(cur) {
  if (!live(cur) || cur.phase !== "active" || cur.editorOpen || cur.releasing || cur.focusTouched) return;
  const locked = attempt("Game.areControlsLocked", () => Game.areControlsLocked()) === true;
  if (locked === cur.menuOpen) return;
  cur.menuOpen = locked;
  pushVisibility(cur);
}

// ms-hud:toggle (the server's answer to /hud). Inert with the editor open (the view has the focus, the chat is not reachable anyway).
function onToggle() {
  const cur = s;
  if (cur === null || cur.phase !== "active" || cur.editorOpen || cur.releasing) return;
  setPlayerHidden(cur, !cur.hidden);
  pushVisibility(cur, cur.hidden);
}

// F6. With the HUD hidden it first SHOWS it (U26) and the HUD stays visible whether or not the editor opens.
function onEditKey() {
  const cur = s;
  if (cur === null || cur.phase !== "active" || cur.editorOpen || cur.releasing) return;
  if (cur.hidden) { setPlayerHidden(cur, false); pushVisibility(cur); }
  if (cur.serverHidden || cur.menuOpen) return;   // a menu or a scene owns the screen: no editor now
  if (!cur.pageReady || cur.view === null) return;
  // Not provably open (the getter threw, or the controls are locked by someone): refuse.
  if (attempt("Game.areControlsLocked", () => Game.areControlsLocked()) !== false) return;
  sampleHealth(cur);
  if (isDeadState(cur.known) || cur.known.downed === true) return;
  cur.focusTouched = true;   // set first: a throw inside focusView must still be undone by the release
  const ok = attempt("Web.focusView(true)", () => Web.focusView(cur.view, true));
  if (ok !== true) { if (ok === false) cur.focusTouched = false; return; }   // a false result aborts without telling the page
  cur.editorOpen = true;
  cur.editorTimer = setTimeout(guarded("editor watchdog", () => { if (live(cur)) { cur.editorTimer = null; closeEditor(cur, "WATCHDOG"); } }), EDITOR_WATCHDOG_MS);
  sendToPage(cur, "editor", { open: true });
}

// ---- Editor focus release (U36) --------------------------------------------------------------------------------------------

// The page asked (editor:close), or a forced reason (DEAD, DOWNED, WATCHDOG). Flag first; the page is told, then focus is released.
function closeEditor(cur, reason) {
  if (!live(cur) || !cur.editorOpen) return;
  cur.editorOpen = false;
  cur.editorTimer = cancelTimer(cur.editorTimer);
  cur.releasing = true;
  sendToPage(cur, "editor", { open: false, reason });
  releaseFocus(cur, 1);
}
// focusView(false) is the normal way. After EDITOR_RELEASE_TRIES failures the fallback is destroyView (it also drops the focus),
// never hideView + showView (in game that leaves the player unable to get back to the chat), and the view is recreated.
function releaseFocus(cur, tryNo) {
  if (!live(cur)) return;
  cur.releaseTimer = null;
  if (!cur.focusTouched || cur.view === null) { cur.focusTouched = false; cur.releasing = false; return; }
  if (attempt("Web.focusView(false)", () => Web.focusView(cur.view, false)) === true) { cur.focusTouched = false; cur.releasing = false; return; }
  if (tryNo < EDITOR_RELEASE_TRIES) {
    cur.releaseTimer = setTimeout(guarded("focus release", () => releaseFocus(cur, tryNo + 1)), EDITOR_RELEASE_RETRY_MS);
    return;
  }
  log("focusView(false) kept failing: destroying the view");
  destroyView(cur);
  cur.releasing = false;
  startView(cur);   // the HUD must stay on: a fresh page repeats ready -> open (the native groups stay hidden)
}
function destroyView(cur) {
  const view = cur.view;
  cur.view = null; cur.pageReady = false; cur.focusTouched = false;
  cur.pageTimer = cancelTimer(cur.pageTimer);
  if (view !== null) attempt("Web.destroyView", () => Web.destroyView(view));
}

// ---- View and page events ---------------------------------------------------------------------------------------------------

function startView(cur) {
  cur.pageTimer = cancelTimer(cur.pageTimer);
  const view = attempt("Web.createView", () => Web.createView(VIEW_URL, { focus: false, zIndex: VIEW_Z_INDEX }));
  if (typeof view !== "number") { failOpen(cur, "page", "VIEW_FAILED"); return false; }
  cur.view = view; cur.pageReady = false;
  const mine = () => live(cur) && cur.view === view;
  const on = (name, fn) => attempt("Web.on " + name, () => Web.on(view, name, guarded("page " + name, (...args) => { if (mine()) fn(...args); })));
  on("ready", () => { cur.pageReady = true; flushToPage(cur); });
  on("shown", () => onShown(cur));
  on("save", payload => onSave(cur, parse(payload)));
  on("editor:close", () => closeEditor(cur, "USER"));
  on("failed", () => failOpen(cur, "page", "PAGE_FAILED"));
  cur.pageTimer = setTimeout(guarded("page watchdog", () => { if (live(cur) && cur.view === view) { cur.pageTimer = null; failOpen(cur, "page", "PAGE_TIMEOUT"); } }), PAGE_WATCHDOG_MS);
  return true;
}
// Answers the page's "ready": the open data as of now, then whatever it would otherwise have missed (Web.emit before "ready" is lost).
function flushToPage(cur) {
  const snap = cur.snapshot;
  sendToPage(cur, "open", { identity: snap.identity, clock: currentClock(cur), money: snap.money, hiddenWidgets: snap.hiddenWidgets,
    layout: snap.layout, layoutSource: snap.layoutSource, labels: { edit: cur.labels.edit } });
  if (cur.sentHealth) sendToPage(cur, "health", cur.sentHealth);
  cur.sentHidden = effectiveHidden(cur);
  if (cur.sentHidden) sendToPage(cur, "visibility", { hidden: true });   // no hint: it only exists at the moment of hiding
  const toasts = cur.pendingToasts;
  cur.pendingToasts = [];
  for (const toast of toasts) sendToPage(cur, "toast", toast);
}
// First "shown": the page is painted. Only now the native groups are hidden; then keys, health, and the ack to the server.
function onShown(cur) {
  cur.pageTimer = cancelTimer(cur.pageTimer);
  if (cur.phase !== "opening") return;   // a recreated page after the focus fallback: nothing to redo
  cur.phase = "active";
  if (!hideNative(cur)) { failOpen(cur, "native", "NATIVE_FAILED"); return; }
  bindKeys(cur);
  startHealth(cur);
  if (live(cur)) Events.emitServer("ms-hud:opened", {});
}
function onSave(cur, payload) {
  if (cur.phase !== "active" || !isObject(payload) || !isInt(payload.requestId, 1, MAX_REQUEST_ID) || !isObject(payload.layout)) return;
  if (cur.saves.size >= MAX_PENDING_SAVES) return;
  const requestId = payload.requestId;
  armSaveTimer(cur, requestId);
  const sent = attempt("ms-hud:save", () => { Events.emitServer("ms-hud:save", { requestId, layout: payload.layout }); return true; });
  if (sent !== true) { settleSave(cur, requestId); sendToPage(cur, "saved", { requestId, ok: false, code: "INTERNAL" }); }
}
function armSaveTimer(cur, requestId) {
  cancelTimer(cur.saves.get(requestId));
  cur.saves.set(requestId, setTimeout(guarded("save timeout", () => {
    if (!live(cur) || !cur.saves.has(requestId)) return;
    cur.saves.delete(requestId);
    sendToPage(cur, "saved", { requestId, ok: false, code: "UNAVAILABLE" });
  }), SAVE_TIMEOUT_MS));
}
function settleSave(cur, requestId) { cancelTimer(cur.saves.get(requestId)); cur.saves.delete(requestId); }

// ---- Teardown -----------------------------------------------------------------------------------------------------------------

// A failure path: native HUD back first (no fade), then the server is told. `stage` is "page" | "native" | "client".
function failOpen(cur, stage, reason) {
  if (!live(cur)) return;
  log("failing open (" + stage + ", " + reason + ")");
  teardown(reason, false);
  attempt("ms-hud:failed", () => Events.emitServer("ms-hud:failed", { stage }));
}
// ONE teardown, idempotent (the session is detached before anything is released). Order: editor focus, key bindings, health
// timer, watchdogs, native groups, view. `graceful` (normal server closes only): the page fades for 150 ms first, groups and
// view follow after it. Returns true when there was something to tear down.
function teardown(reason, graceful) {
  const cur = s;
  if (cur === null) return false;
  s = null;
  // 1. editor focus
  cur.releaseTimer = cancelTimer(cur.releaseTimer);
  cur.releasing = false;
  if (cur.focusTouched && cur.view !== null) {
    if (attempt("Web.focusView(false)", () => Web.focusView(cur.view, false)) !== true) destroyView(cur);   // the fallback also drops the focus
  }
  cur.focusTouched = false;
  const editorWasOpen = cur.editorOpen;
  cur.editorOpen = false;
  if (editorWasOpen && cur.view !== null) attempt("emit editor", () => cur.pageReady && Web.emit(cur.view, "editor", { open: false, reason: "TEARDOWN" }));
  // 2. key bindings
  unbindKeys(cur);
  // 3. health timer
  cur.healthTimer = cancelTimer(cur.healthTimer);
  // 4. watchdogs, save timers, buffers
  cur.pageTimer = cancelTimer(cur.pageTimer);
  cur.editorTimer = cancelTimer(cur.editorTimer);
  for (const timer of cur.saves.values()) cancelTimer(timer);
  cur.saves.clear();
  cur.pendingToasts = [];
  // 5-6. native groups, then the view
  if (graceful && cur.phase === "active" && cur.view !== null && cur.pageReady) {
    attempt("emit close", () => Web.emit(cur.view, "close", { reason }));
    finishing = { cur, timer: setTimeout(guarded("teardown finish", finishNow), CLOSE_FADE_MS) };
  } else {
    finishTeardown(cur);
  }
  return true;
}
function finishTeardown(cur) {
  showNative(cur);
  destroyView(cur);
}
function finishNow() {
  if (finishing === null) return;
  const { cur, timer } = finishing;
  finishing = null;
  cancelTimer(timer);
  finishTeardown(cur);
}

// ---- Server events ------------------------------------------------------------------------------------------------------------

function startSession(data) {
  const edit = normalizeKey(data.keys.edit);
  if (edit === null) log("an invalid edit key from the server was ignored");
  const keys = { edit };
  const cur = s = {
    phase: "opening", view: null, pageReady: false, keys, labels: { edit: null }, native: data.native,
    snapshot: { identity: data.identity, clock: data.clock, clockAt: Date.now(), money: data.money, hiddenWidgets: data.hiddenWidgets, layout: data.layout, layoutSource: data.layoutSource },
    hiddenGroups: [], keepGroups: [], hiddenKeep: [], bound: [], hidden: false, serverHidden: false, menuOpen: false, sentHidden: false, editorOpen: false, releasing: false, focusTouched: false,
    releaseTimer: null, editorTimer: null, pageTimer: null, healthTimer: null, saves: new Map(), pendingToasts: [],
    known: { hp: null, max: null, downed: false, dead: false }, sentHealth: null,
  };
  cur.labels = { edit: labelOf(keys.edit) };
  startView(cur);
}

Events.on("ms-hud:open", guarded("open", value => {
  const data = parseOpen(parse(value));
  if (!data) { log("malformed ms-hud:open ignored"); return; }
  finishNow();
  teardown("REOPEN", false);   // a second open: everything of the previous one goes back first
  startSession(data);
}));
Events.on("ms-hud:close", guarded("close", value => {
  const payload = parse(value);
  if (!isObject(payload)) return;
  const reason = typeof payload.reason === "string" && CLOSE_REASONS.has(payload.reason) ? payload.reason : "INTERNAL_ERROR";
  teardown(reason, GRACEFUL_CLOSE.has(reason));
}));
Events.on("ms-hud:clock", guarded("clock", value => {
  const cur = s, clock = validClock(parse(value));
  if (cur === null || !clock) return;
  cur.snapshot.clock = clock; cur.snapshot.clockAt = Date.now();
  sendToPage(cur, "clock", clock);
}));
Events.on("ms-hud:identity", guarded("identity", value => {
  const cur = s, identity = validIdentity(parse(value));
  if (cur === null || !identity) return;
  cur.snapshot.identity = identity;
  sendToPage(cur, "identity", identity);
}));
Events.on("ms-hud:money", guarded("money", value => {
  const cur = s, payload = parse(value);
  if (cur === null || !isObject(payload) || !validMoney(payload.amount)) return;
  cur.snapshot.money = payload.amount;
  sendToPage(cur, "money", { amount: payload.amount });
}));
Events.on("ms-hud:toast", guarded("toast", value => {
  const cur = s, toast = validToast(parse(value));
  if (cur === null || !toast) return;
  if (cur.pageReady) sendToPage(cur, "toast", toast);
  else if (cur.pendingToasts.length < MAX_PENDING_TOASTS) cur.pendingToasts.push(toast);
}));
Events.on("ms-hud:widgets", guarded("widgets", value => {
  const cur = s, payload = parse(value);
  const hidden = isObject(payload) ? validWidgets(payload.hidden) : null;
  if (cur === null || !hidden) return;
  cur.snapshot.hiddenWidgets = hidden;
  sendToPage(cur, "widgets", { hidden });
}));
Events.on("ms-hud:suppress", guarded("suppress", value => {
  const cur = s, payload = parse(value);
  if (cur === null || !isObject(payload) || typeof payload.hidden !== "boolean") return;
  cur.serverHidden = payload.hidden;
  pushVisibility(cur);
}));
Events.on("ms-hud:toggle", guarded("toggle", () => onToggle()));
Events.on("ms-hud:layout", guarded("layout", value => {
  const cur = s, payload = parse(value);
  if (cur === null || !isObject(payload) || !isObject(payload.layout) || (payload.source !== "saved" && payload.source !== "default")) return;
  cur.snapshot.layout = payload.layout; cur.snapshot.layoutSource = payload.source;
  sendToPage(cur, "layout", { layout: payload.layout, source: payload.source });
}));
Events.on("ms-hud:saved", guarded("saved", value => {
  const cur = s, payload = parse(value);
  if (cur === null || !isObject(payload) || !isInt(payload.requestId, 1, MAX_REQUEST_ID) || typeof payload.ok !== "boolean") return;
  const requestId = payload.requestId;
  let reply;
  if (payload.ok) {
    if (!isObject(payload.layout)) return;
    reply = { requestId, ok: true, layout: payload.layout };
  } else {
    if (!isText(payload.code, 32)) return;
    reply = { requestId, ok: false, code: payload.code };
  }
  settleSave(cur, requestId);
  if (reply.ok) { cur.snapshot.layout = reply.layout; cur.snapshot.layoutSource = "saved"; }
  sendToPage(cur, "saved", reply);
}));

// ---- Native client events ------------------------------------------------------------------------------------------------------

Events.on("localDowned", guarded("localDowned", sampleNow));
Events.on("localDownedEnd", guarded("localDownedEnd", sampleNow));
Events.on("browserLoadingFailed", guarded("browserLoadingFailed", event => {
  const cur = s;
  if (cur === null || cur.view === null || !event || event.viewId !== cur.view || event.isMainFrame === false) return;
  failOpen(cur, "page", "LOAD_FAILED");
}));
Events.on("resourceStop", guarded("resourceStop", name => {
  if (name !== "ms-hud") return;
  teardown("STOPPED", false);
  finishNow();
}));
