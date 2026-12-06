"use strict";

let view = null, pageReady = false, lastState = null, pendingCredential = null;
// The CEF storage of the first view of a game session can read as empty (even after seconds) while a later view reads
// the stored key. When the page finds no key it asks for a fresh view, a limited number of times per session.
const MAX_VIEW_RETRIES = 2, VIEW_RETRY_DELAY_MS = 800;
let viewAttempt = 0, retrySessionId = null, retryTimer = null;

function flush() {
  if (pageReady && view !== null && lastState) Web.emit(view, "session", { ...lastState, viewAttempt, maxViewRetries: MAX_VIEW_RETRIES });
  if (pageReady && view !== null && pendingCredential) Web.emit(view, "credential", pendingCredential);
}
function closeView() {
  if (view !== null) Web.destroyView(view);
  view = null; pageReady = false;
}
function onStorageEmpty() {
  if (view === null || lastState === null || viewAttempt >= MAX_VIEW_RETRIES || retryTimer !== null) return;
  viewAttempt++;
  closeView();
  retryTimer = setTimeout(() => { retryTimer = null; if (lastState !== null && lastState.status !== "ready") show(lastState); }, VIEW_RETRY_DELAY_MS);
}
// The pause menu stays available with the pages listed by the server (MS_LOCKED_MENU_PAGES) held shut, before and after the
// session is ready (only a resource stop gives them back). The list comes in the session payload; `heldPages` is what this script currently holds, so it gives back
// exactly that (also pages dropped from the list in a later payload).
const heldPages = new Set();
// ---- Single owner of the pause-menu and page holds (ms-core 0.9.0, STORY-05.02, P20) -------------------------------------------------
// `setLockedPages` and `applyGameMenus` are the only code that touches these two kinds of hold. With `customMenu` the native pause
// menu hold is always wanted (ESC belongs to our menu), except while a Map/Settings hand-off (4.7) has released it on purpose: a
// ms-core:session arriving in the middle must not lock it again before `menuRehold`. `handoff` is null or the live hand-off.
let handoff = null;
let menuCustom = false;          // customMenu of the last session payload
let wantedPages = [];            // MS_LOCKED_MENU_PAGES of the last payload (what rehold gives back)
let menuDisabled = [];           // MS_DISABLED_GAME_MENUS of the last payload
// ESC mode (ms-core 0.11.0): the pause-menu hold also shuts every page hotkey, M included, so while the menu is available and
// MS_LOCKED_MENU_PAGES does not keep "map", ms-core takes only ESC from the game (Game.setKeySwallowed) and M stays the game's
// own map key (no Map button in our menu). Trade-off measured in the spike (S13): a swallowed ESC does not close a native page,
// so the map closes with M. With "map" locked (or pauseMenu in MS_DISABLED_GAME_MENUS) the pause hold of 0.9.0 is used as before.
// `nativeAfterSettings`: a Settings hand-off opened the native pause menu in ESC mode; until the next ESC or M seen by Key.bind
// the pause hold is used instead (ESC must reach the game to close it, S2), and `nativeKeyHandler` is the M bound meanwhile.
let escapeSwallowed = false;     // what this script holds with Game.setKeySwallowed("escape")
let nativeAfterSettings = false;
let nativeKeyHandler = null;
const menuPauseConfigured = () => menuDisabled.includes("pauseMenu");
const menuMapLocked = () => wantedPages.includes("map");
const menuEscapeMode = () => menuCustom && menuAvail !== null && !menuMapLocked() && !menuPauseConfigured();
const menuEscapeHeld = () => menuEscapeMode() && handoff === null && !nativeAfterSettings;
// A swallow that failed falls back to the pause hold, so ESC never opens the native menu and ours at once.
const menuPauseHeld = () => menuPauseConfigured()
  || (menuCustom && handoff === null && (!menuEscapeMode() || nativeAfterSettings || !escapeSwallowed));
function applyEscapeSwallow() {
  const wanted = menuEscapeHeld();
  if (wanted === escapeSwallowed) return;
  try { Game.setKeySwallowed("escape", wanted); escapeSwallowed = wanted; }
  catch (error) { console.log("[ms-core] escape swallow " + wanted + " failed: " + (error && error.message || error)); }
}
// Swallow first: the pause hold depends on whether the swallow took.
function applyEscapeHolds() {
  applyEscapeSwallow();
  Game.setPauseMenuEnabled(!menuPauseHeld());
}
function setLockedPages(pages) {
  wantedPages = Array.isArray(pages) ? pages.filter(page => typeof page === "string") : [];
  const wanted = new Set(wantedPages);
  if (handoff !== null && handoff.releasedPage !== null) wanted.delete(handoff.releasedPage);   // released for the hand-off
  for (const page of [...heldPages]) {
    if (wanted.has(page)) continue;
    try { Game.setMenuPageEnabled(page, true); heldPages.delete(page); }
    catch (error) { console.log("[ms-core] menu page '" + page + "' release failed: " + (error && error.message || error)); }
  }
  for (const page of wanted) {
    if (heldPages.has(page)) continue;
    try { Game.setMenuPageEnabled(page, false); heldPages.add(page); }
    catch (error) { console.log("[ms-core] menu page '" + page + "' lock failed: " + (error && error.message || error)); }
  }
}
// Game menus (and their keys) switched off by MS_DISABLED_GAME_MENUS. Before the session is ready the action screen and tool
// wheel are always off, and the pause menu stays on (with its locked pages) unless the server lists it.
function applyGameMenus(disabled, unauthenticated) {
  menuDisabled = Array.isArray(disabled) ? disabled.filter(name => typeof name === "string") : [];
  const off = new Set(menuDisabled);
  applyEscapeHolds();
  Game.setActionScreenEnabled(!(unauthenticated || off.has("actionScreen")));
  Game.setToolWheelEnabled(!(unauthenticated || off.has("toolWheel")));
}
// Ambient NPC crowd (MS_AMBIENT_POPULATION / MS_POPULATION_DENSITY). Client side only and reset when the session ends, so it is
// applied on every session message; a failing call is logged and never blocks the flow.
function applyPopulation(population) {
  if (!population || typeof population.ambient !== "boolean" || typeof population.density !== "number") return;
  try {
    World.setAmbientPopulation(population.ambient);
    World.setPopulationDensity(population.density);
  } catch (error) { console.log("[ms-core] population switch failed: " + (error && error.message || error)); }
}
// Native map icons (MS_HIDE_NATIVE_MAP_ICONS, ms-core 0.11.0). Hides every category of the game's own icons (shops, Floo Flames,
// collectibles, quests...) on the map and the minimap; a category rule also covers icons the game registers later and the few it
// registers without an id. Script blips, player blips and the player's own waypoint are untouched, and fast travel still works.
// Hide rules belong to this resource and go when it stops or the player disconnects. `hiddenMapCategories` is what this script
// hid, so it is applied on every session message (idempotent) and a payload with the flag off gives exactly those back.
const hiddenMapCategories = new Set();
function hideNativeMapIcons() {
  let categories;
  try { categories = MapIcons.categories(); }
  catch (error) { console.log("[ms-core] map icon categories failed: " + (error && error.message || error)); return; }
  if (!Array.isArray(categories)) return;
  for (const category of categories) {
    if (typeof category !== "string" || hiddenMapCategories.has(category)) continue;
    try { MapIcons.setHidden(category, true); hiddenMapCategories.add(category); }
    catch (error) { console.log("[ms-core] map icon category '" + category + "' hide failed: " + (error && error.message || error)); }
  }
}
function showNativeMapIcons() {
  for (const category of [...hiddenMapCategories]) {
    try { MapIcons.setHidden(category, false); hiddenMapCategories.delete(category); }
    catch (error) { console.log("[ms-core] map icon category '" + category + "' show failed: " + (error && error.message || error)); }
  }
}
function applyMapIcons(hide) {
  if (hide === true) hideNativeMapIcons();
  else if (hiddenMapCategories.size > 0) showNativeMapIcons();
}
function show(state) {
  if (state.sessionId !== retrySessionId) { retrySessionId = state.sessionId; viewAttempt = 0; }
  lastState = state;
  menuCustom = state.customMenu === true;   // before the holds are applied below
  applyPopulation(state.population);
  applyMapIcons(state.hideNativeMapIcons);
  if (state.status === "ready") {
    closeView();
    LocalPlayer.restorePlayerInput();
    setLockedPages(state.lockedMenuPages);
    applyGameMenus(state.disabledGameMenus, false);
    return;
  }
  LocalPlayer.stopPlayerInput();
  setLockedPages(state.lockedMenuPages);
  applyGameMenus(state.disabledGameMenus, true);
  if (view === null) {
    view = Web.createView("fw://resources/ms-core/client/ui/index.html", { focus: true });
    Web.on(view, "ready", () => { pageReady = true; flush(); });
    Web.on(view, "register", payload => Events.emitServer("ms-core:register", payload));
    Web.on(view, "storageEmpty", onStorageEmpty);
    Web.on(view, "credentialStored", payload => {
      pendingCredential = null;
      Events.emitServer("ms-core:credentialStored", payload);
    });
  }
  flush();
}

// ---- Custom ESC menu (ms-core 0.9.0, plan 4.4 to 4.7, STORY-05.01) ----------------------------------------------------------------
// Only active with `customMenu: true` in the session payload (false behaves exactly like 0.8.1: no Key.bind, no view, no request).
// ESC (Key.bind, bound only once the server says `availability.enabled`) creates the menu view, a hidden AvatarPreview and asks the
// server (ms-core:menu:open). Everything is presentation: the server decides, this script never authorises anything.
// Facts from docs/ms-menu-runtime-findings.md: with the view focused ESC reaches the page (Key.bind does not fire), the page closes
// itself with ms-menu:close; the preview shows ~2 s after create; the HUD hides on its own while controls are locked; there is no
// client Exports API, so other resources are told through Events.emit.
// STORY-05.02: the hand-off to the native Map/Settings (plan 4.7) and the single holds controller (above, P20) live here too.
const MENU_URL = "fw://resources/ms-core/client/menu/index.html";
const MENU_Z_INDEX = 20;
const MENU_COOLDOWN_MS = 300;             // after a close, ESC is ignored (the ESC that closes the page cannot reopen it)
const MENU_STATE_TIMEOUT_MS = 3000;       // request without a state: the page gets load "error" and may retry
const MENU_PAGE_WATCHDOG_MS = 10000;      // view created without ms-menu:ready
const MENU_MAX_OPEN_MS = 10 * 60 * 1000;  // same ceiling as the server
const MENU_HEALTH_SAMPLE_MS = 500;        // 2 Hz, only while the menu is open
const MENU_CLOSE_FADE_MS = 150;
const MENU_MAX_HOLE = 32768;
const MENU_SERVER_REASONS = new Set(["SESSION_LOST", "TIMEOUT", "STOPPED"]);
const MENU_DENIED_REASONS = new Set(["NOT_AVAILABLE", "RATE_LIMITED"]);
// Internal close reason -> the reason ms-core:menu:closed carries (the server accepts exactly these five).
const MENU_WIRE_REASON = { USER: "USER", ACTION: "ACTION", PAGE_FAILED: "PAGE_FAILED", CLIENT_ERROR: "CLIENT_ERROR", WORLD_CHANGED: "WORLD_CHANGED", STOPPED: "CLIENT_ERROR", TIMEOUT: "CLIENT_ERROR" };
const MENU_PREVIEW_OPTIONS = () => ({
  camera: { framing: "full", yaw: -15 },
  backdrop: { color: "#1A2A37", gradient: "#0F1B25", match: true },
  light: { rig: "studio" },
  world: { margin: 4 },
});

// Fixed camera while the menu is open: the preview figure is drawn for the game camera, so a top-down or tilted player camera
// would tilt the figure too. The camera sits level behind the player, keeping the current yaw, and is given back on close.
const MENU_CAMERA_BACK_CM = 320;
const MENU_CAMERA_UP_CM = 110;
const MENU_CAMERA_RESTORE_S = 0.15;

const menuLogged = new Set();
function menuLog(line) { if (typeof console !== "undefined" && console.log) console.log("[ms-core] menu: " + line); }
// A native call never throws out of this script; a failure is logged once per label.
function menuAttempt(label, fn) {
  try { return fn(); } catch (error) {
    if (!menuLogged.has(label) && menuLogged.size < 100) { menuLogged.add(label); menuLog(label + " failed: " + (error && error.message ? error.message : error)); }
    return undefined;
  }
}
const menuCancel = timer => { if (timer !== null && timer !== undefined) clearTimeout(timer); return null; };
function menuParse(value) {
  if (typeof value === "string") { try { return JSON.parse(value); } catch { return null; } }
  return value !== null && typeof value === "object" ? value : null;
}
const isObj = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isInt = (value, min, max) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const BAD_LABEL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
function validLabel(value) {
  if (typeof value !== "string") return null;
  const text = value.trim(), length = Array.from(text).length;
  if (length < 1 || length > 16 || BAD_LABEL_CHARS.test(text) || !/^[\p{L}\p{N}][\p{L}\p{N} +./_-]{0,15}$/u.test(text)) return null;
  return text;
}
const menuLabelOf = key => validLabel(menuAttempt("Key.getLabel", () => Key.getLabel(key)));

let menuAvail = null;          // { sessionId, actions: { map, settings } } while the server says enabled
let menuEscape = null;         // the bound ESC handler (null = not bound)
let menu = null;               // the live menu (one at most); every async callback re-checks `menu === cur`
let menuClosedAt = -Infinity;
let swallowEscapeUntil = 0;    // swallowNextEscape: the next ESC before this time does not open our menu (0 = off)
const menuHandoffBusy = () => handoff !== null;

// A handler error closes the menu (view, preview and focus given back) instead of leaving it half alive.
const menuGuarded = (label, fn) => (...args) => {
  try { return fn(...args); } catch (error) {
    menuLog(label + " crashed: " + (error && error.message ? error.message : error));
    menuAttempt("emergency teardown", () => closeMenu("CLIENT_ERROR", { notify: true }));
    return undefined;
  }
};
// Local events on the shared client bus (Events.emit returns a promise that may reject).
function menuLocal(name, payload) {
  menuAttempt("Events.emit " + name, () => {
    const result = Events.emit(name, payload);
    if (result && typeof result.catch === "function") result.catch(error => menuLog(name + " handler failed: " + (error && error.message ? error.message : error)));
  });
}
function menuToPage(cur, name, payload) {
  if (menu !== cur || cur.view === null || !cur.pageReady) return false;
  return menuAttempt("Web.emit " + name, () => { Web.emit(cur.view, name, payload); return true; }) === true;
}

// ---- Server payload validation (plan 4.4; anything malformed is ignored) -------------------------------------------------------
function menuValidState(value) {
  if (!isObj(value) || value.v !== 1) return null;
  let character = null;
  if (value.character !== null) {
    const c = value.character;
    if (!isObj(c) || !isText(c.name, 128) || !isText(c.house, 32)) return null;
    if (c.year !== undefined && c.year !== null && !isInt(c.year, 0, 99)) return null;
    character = { name: c.name, house: c.house };
    if (typeof c.year === "number") character.year = c.year;
  }
  const a = value.account;
  if (!isObj(a) || typeof a.id !== "string" || !/^[0-9]{1,20}$/.test(a.id) || !isText(a.role, 32)) return null;
  if (value.money !== null && !(typeof value.money === "number" && Number.isSafeInteger(value.money) && value.money >= 0)) return null;
  let clock = null;
  if (value.clock !== null) {
    if (!isObj(value.clock) || !isInt(value.clock.h, 0, 23) || !isInt(value.clock.m, 0, 59)) return null;
    clock = { h: value.clock.h, m: value.clock.m };
  }
  let playtime = null;
  if (value.playtime !== null) {
    const p = value.playtime;
    if (!isObj(p) || !isInt(p.totalMinutes, 0, Number.MAX_SAFE_INTEGER) || !isInt(p.sessionMinutes, 0, Number.MAX_SAFE_INTEGER)) return null;
    playtime = { totalMinutes: p.totalMinutes, sessionMinutes: p.sessionMinutes };
  }
  if (!Array.isArray(value.stats) || value.stats.length > 8) return null;
  const stats = [];
  for (const stat of value.stats) {
    if (!isObj(stat) || !isText(stat.id, 32) || (stat.value !== null && !isText(stat.value, 64))) return null;
    stats.push({ id: stat.id, value: stat.value });
  }
  return { character, account: { id: a.id, role: a.role }, money: value.money, clock, playtime, stats };
}
function menuValidHole(value) {
  if (!isObj(value) || !isInt(value.x, 0, MENU_MAX_HOLE) || !isInt(value.y, 0, MENU_MAX_HOLE) || !isInt(value.w, 0, MENU_MAX_HOLE) || !isInt(value.h, 0, MENU_MAX_HOLE) || typeof value.visible !== "boolean") return null;
  return { x: value.x, y: value.y, w: value.w, h: value.h, visible: value.visible };
}

// ---- Page state (plan 4.5) ---------------------------------------------------------------------------------------------------------
const menuIsDead = known => known.dead === true || (known.hp !== null && known.hp <= 0 && known.downed !== true);
function menuAction(cur, id, allowed) {
  if (id === "map" && !menuMapLocked()) return { enabled: false, hidden: true };   // M is the game's own map key (ESC mode)
  const action = { enabled: false };
  const label = id === "map" ? cur.labels.map : cur.labels.settings;
  if (!allowed || menuPauseConfigured()) action.reason = "LOCKED";   // pauseMenu in MS_DISABLED_GAME_MENUS: our menu wins, the hold never lifts
  else if (cur.known.downed === true && !cur.known.dead) action.reason = "DOWNED";
  else if (menuIsDead(cur.known) || menuHandoffBusy()) action.reason = "BUSY";
  else action.enabled = true;
  if (label !== null) action.keyLabel = label;
  return action;
}
function menuPageState(cur) {
  const ready = cur.load === "ready" && cur.server !== null;
  const known = cur.known;
  const allowed = menuAvail !== null && menuAvail.sessionId === cur.sessionId ? menuAvail.actions : { map: false, settings: false };
  const state = {
    load: cur.load,
    character: ready ? cur.server.character : null,
    account: ready ? cur.server.account : null,
    vitals: {
      health: ready && known.hp !== null && known.max !== null ? { hp: known.hp, max: known.max, downed: known.downed, dead: known.dead } : null,
      money: ready ? cur.server.money : null,
      clock: ready ? cur.server.clock : null,
    },
    playtime: ready ? cur.server.playtime : null,
    stats: ready ? cur.server.stats : [],
    actions: { map: menuAction(cur, "map", allowed.map), settings: menuAction(cur, "settings", allowed.settings) },
  };
  if (cur.labels.pause !== null) state.pauseKeyLabel = cur.labels.pause;
  return state;
}
// Sends the state only when it changed (force: after the page's ready or a retry).
function menuPushState(cur, force) {
  if (menu !== cur || cur.phase === "closing") return;
  const state = menuPageState(cur), serialized = JSON.stringify(state);
  if (!force && serialized === cur.sentState) return;
  if (menuToPage(cur, "ms-menu:state", state)) cur.sentState = serialized;
}
function menuPushPreview(cur) {
  if (cur.previewNote !== null) menuToPage(cur, "ms-menu:preview", cur.previewNote);
}

// ---- Health (client only, 2 Hz while open; null keeps the last known value) ------------------------------------------------------
function menuSampleHealth(cur) {
  const info = menuAttempt("LocalPlayer.stateInfo", () => LocalPlayer.stateInfo);
  if (!info) return;
  const read = name => menuAttempt("stateInfo." + name, () => info[name]());
  const hp = read("getHealth"), max = read("getMaxHealth"), kneeling = read("isNearDeathKneeling"), dead = read("isDead");
  const known = cur.known;
  if (typeof hp === "number" && Number.isFinite(hp)) known.hp = Math.max(0, Math.round(hp));
  if (typeof max === "number" && Number.isFinite(max)) known.max = Math.max(0, Math.round(max));
  if (typeof kneeling === "boolean") known.downed = kneeling;
  if (typeof dead === "boolean") known.dead = dead;
}
// The preview can be replaced by another resource's create (tolerated: the menu goes on without the figure) and HDR is only
// reported by the match some time after create.
function menuCheckPreview(cur) {
  if (cur.preview <= 0 || cur.previewNote === null) return;
  const st = menuAttempt("AvatarPreview.state", () => AvatarPreview.state(cur.preview));
  if (!st || typeof st !== "object") return;
  let note = null;
  if (st.ok === false) { cur.preview = 0; note = { status: "unavailable", reason: "REFUSED" }; }
  else if (isObj(st.match) && st.match.status === "unsupported" && cur.previewNote.reason !== "HDR") note = { status: "unavailable", reason: "HDR" };
  if (note !== null) { cur.previewNote = note; menuPushPreview(cur); }
}
function menuScheduleSample(cur) {
  cur.timers.health = setTimeout(menuGuarded("health sampler", () => {
    if (menu !== cur || cur.phase === "closing") return;
    cur.timers.health = null;
    menuSampleHealth(cur);
    menuCheckPreview(cur);
    menuPushState(cur, false);
    if (menu === cur && cur.phase !== "closing") menuScheduleSample(cur);
  }), MENU_HEALTH_SAMPLE_MS);
}

// ---- Open ----------------------------------------------------------------------------------------------------------------------------
function menuSessionOk(sessionId) {
  return menuCustom && lastState !== null && lastState.status === "ready" && lastState.sessionId === sessionId;
}
function menuRequest(cur) {
  cur.load = "loading";
  cur.timers.state = menuCancel(cur.timers.state);
  cur.timers.state = setTimeout(menuGuarded("state timeout", () => {
    if (menu !== cur || cur.phase === "closing" || cur.server !== null) return;
    cur.timers.state = null;
    cur.load = "error";
    menuPushState(cur, true);
  }), MENU_STATE_TIMEOUT_MS);
  Events.emitServer("ms-core:menu:open", {});
}
function menuOnEscape() {
  menuEndNative("ESC");   // the native menu of a Settings hand-off is closed (or closing): ESC mode again
  if (handoff !== null) {   // ESC never opens our menu during a hand-off; for Settings it is the native key
    if (handoff.id === "settings") menuHandoffPress();
    return;
  }
  if (!menuCustom || menuAvail === null || !menuSessionOk(menuAvail.sessionId)) return;
  if (swallowEscapeUntil !== 0) {   // probably the ESC that closes the native menu
    const live = Date.now() < swallowEscapeUntil;
    swallowEscapeUntil = 0;
    if (live) return;
  }
  if (menu !== null || Date.now() - menuClosedAt < MENU_COOLDOWN_MS) return;
  menuOpen(menuAvail.sessionId);
}

// ---- Hand-off to the native Map/Settings (plan 4.7; mechanism confirmed in docs/ms-menu-runtime-findings.md) -------------------------
// idle -> handoff -> idle. The hold of the native pause menu (and, if ms-core keeps it, the one of the page) is released; the player
// presses the native key (M for Map; ESC for Settings, same as the plan and the server hint) and ~600 ms later everything is held
// again, so the native menu already open stays open until the player closes it (S2). Holds are UX, never security (T6).
const HANDOFF_WINDOW_MS = 10000;       // no key press in this time: hold again
const HANDOFF_REHOLD_DELAY_MS = 600;   // after the first press, time for the game to open the native menu
const SWALLOW_ESCAPE_MS = 120000;
const HANDOFF_KEYS = { map: "m", settings: "escape" };
function menuActionAllowed(cur, id) {
  const allowed = menuAvail !== null && menuAvail.sessionId === cur.sessionId ? menuAvail.actions : { map: false, settings: false };
  return menuAction(cur, id, id === "map" ? allowed.map : allowed.settings).enabled;
}
function menuPauseState(label) {   // diagnostics only (S4), never decides anything
  const state = menuAttempt("Game.pauseMenuState", () => (typeof Game.pauseMenuState === "function" ? Game.pauseMenuState() : null));
  if (state) menuAttempt("pauseMenuState log", () => menuLog("pauseMenuState " + label + " " + JSON.stringify(state).slice(0, 200)));
}
// One idempotent function; the flag is cleared before acting. It gives back exactly what the hand-off released and nothing else.
function menuRehold(reason) {
  const h = handoff;
  if (h === null) return false;
  handoff = null;
  h.timers.window = menuCancel(h.timers.window); h.timers.rehold = menuCancel(h.timers.rehold);
  if (h.keyHandler !== null) menuAttempt("Key.unbind " + h.key, () => Key.unbind(h.key, "down", h.keyHandler));
  if (reason === "KEY" && h.id === "settings" && menuEscapeMode()) menuBeginNative();   // the native menu is open now
  menuAttempt("applyEscapeSwallow", applyEscapeSwallow);
  if (h.pauseReleased) menuAttempt("Game.setPauseMenuEnabled", () => Game.setPauseMenuEnabled(!menuPauseHeld()));
  if (h.releasedPage !== null) menuAttempt("setLockedPages", () => setLockedPages(wantedPages));
  menuPauseState("rehold " + reason);
  menuLog("hand-off ended: " + reason);
  return true;
}
function menuHandoffPress() {
  const h = handoff;
  if (h === null || h.pressed) return;
  h.pressed = true;
  h.timers.window = menuCancel(h.timers.window);
  swallowEscapeUntil = Date.now() + SWALLOW_ESCAPE_MS;
  h.timers.rehold = setTimeout(menuGuarded("rehold", () => menuRehold("KEY")), HANDOFF_REHOLD_DELAY_MS);
}
// ESC mode after a Settings hand-off: pause hold on and ESC left to the game (it closes the native menu, S2) until Key.bind sees
// ESC or M again, which means the native menu no longer has the input. That M press itself is lost (the pause hold ignored it).
function menuBeginNative() {
  if (nativeAfterSettings) return;
  nativeAfterSettings = true;
  // Key.bind saw M, so the native menu is closed: the next ESC is a real one and is not swallowed either.
  const handler = menuGuarded("native M", () => { swallowEscapeUntil = 0; menuEndNative("KEY_M"); });
  if (menuAttempt("Key.bind m", () => Key.bind("m", "down", handler)) === true) nativeKeyHandler = handler;
}
function menuEndNative(reason, apply = true) {
  if (!nativeAfterSettings) return false;
  nativeAfterSettings = false;
  const handler = nativeKeyHandler;
  nativeKeyHandler = null;
  if (handler !== null) menuAttempt("Key.unbind m", () => Key.unbind("m", "down", handler));
  if (apply) menuAttempt("applyEscapeHolds", applyEscapeHolds);
  menuLog("native menu presumed closed: " + reason);
  return true;
}
function menuActionStart(cur, id) {
  const failed = () => menuToPage(cur, "ms-menu:transition", { id, state: "failed" });
  if (handoff !== null) return;   // one hand-off at a time: further clicks are ignored
  if (menu !== cur || cur.phase !== "open" || !menuActionAllowed(cur, id)) { failed(); return; }
  const key = HANDOFF_KEYS[id];
  const h = handoff = { id, key, pauseReleased: false, releasedPage: null, pressed: false, keyHandler: null, timers: { window: null, rehold: null } };
  // Release only what ms-core holds: its pause-menu hold, and the page hold if it keeps that page (P21).
  const ownsPage = heldPages.has(id);
  h.pauseReleased = true;
  let ok = menuAttempt("Game.setPauseMenuEnabled(true)", () => { Game.setPauseMenuEnabled(true); return true; }) === true;
  if (ok) { menuAttempt("applyEscapeSwallow", applyEscapeSwallow); ok = !escapeSwallowed; }   // ESC mode: ESC back to the game
  if (ok && ownsPage) {
    h.releasedPage = id;
    heldPages.delete(id);
    ok = menuAttempt("Game.setMenuPageEnabled(true)", () => { Game.setMenuPageEnabled(id, true); return true; }) === true;
  }
  // Verify: another resource still holding a switch shut would make the native menu unreachable.
  if (ok) ok = menuAttempt("Game.isPauseMenuEnabled", () => Game.isPauseMenuEnabled()) === true
    && menuAttempt("Game.isMenuPageEnabled", () => Game.isMenuPageEnabled(id)) === true;
  if (!ok) { menuRehold("VERIFY_FAILED"); failed(); return; }
  menuPauseState("released");
  h.timers.window = setTimeout(menuGuarded("hand-off window", () => menuRehold("WINDOW")), HANDOFF_WINDOW_MS);
  if (key !== "escape") {   // ESC is already bound by menuBindEscape and routes to menuHandoffPress
    const handler = menuGuarded("native key", menuHandoffPress);
    if (menuAttempt("Key.bind " + key, () => Key.bind(key, "down", handler)) === true) h.keyHandler = handler;
  }
  const label = id === "map" ? cur.labels.map : cur.labels.settings;
  Events.emitServer("ms-core:menu:action", label !== null ? { id, keyLabel: label } : { id });
  menuToPage(cur, "ms-menu:transition", label !== null ? { id, state: "ready", keyLabel: label } : { id, state: "ready" });
  cur.action = id;
  closeMenu("ACTION", { graceful: true, notify: true });
}
const menuActionHook = menuActionStart;
// Takes the view only when no other system owns it (Camera.active), and only gives back what it took.
function menuTakeCamera(cur) {
  cur.camera = false;
  menuAttempt("menu camera", () => {
    if (Camera.active) return;
    const view = Camera.capture(), at = LocalPlayer.getPosition();
    if (!view || !at || !view.rotation || !Number.isFinite(view.rotation.yaw)) return;
    const yaw = view.rotation.yaw, rad = yaw * Math.PI / 180;
    cur.camera = true;   // set first: a throw inside activate must still be undone by menuRestoreCamera
    Camera.clearLookAt();
    Camera.activate({ ...view, position: { x: at.x - Math.cos(rad) * MENU_CAMERA_BACK_CM, y: at.y - Math.sin(rad) * MENU_CAMERA_BACK_CM, z: at.z + MENU_CAMERA_UP_CM }, rotation: { pitch: 0, yaw, roll: 0 } }, { duration: 0 });
  });
}
function menuRestoreCamera(cur) {
  if (!cur.camera) return;
  cur.camera = false;
  menuAttempt("menu camera restore", () => {
    if (!Camera.active) return;
    Camera.stop();
    Camera.clearLookAt();
    Camera.restore({ duration: MENU_CAMERA_RESTORE_S });
  });
}
function menuOpen(sessionId) {
  const view = menuAttempt("Web.createView", () => Web.createView(MENU_URL, { focus: true, zIndex: MENU_Z_INDEX }));
  if (typeof view !== "number") return;   // no view, nothing to ask the server
  const cur = menu = {
    sessionId, phase: "opening", view, pageReady: false, load: "loading", server: null, localOpened: false, preview: 0, previewNote: null, camera: false,
    sentState: null, known: { hp: null, max: null, downed: false, dead: false }, reason: "USER", action: null, notify: false, finished: false,
    labels: { map: menuLabelOf("m"), settings: menuLabelOf("escape"), pause: menuLabelOf("escape") },
    timers: { page: null, state: null, max: null, health: null, fade: null },
  };
  const mine = () => menu === cur && cur.phase !== "closing";
  const on = (name, fn) => menuAttempt("Web.on " + name, () => Web.on(view, name, menuGuarded("page " + name, (...args) => { if (mine()) fn(...args); })));
  on("ms-menu:ready", () => {
    cur.pageReady = true; cur.timers.page = menuCancel(cur.timers.page);
    menuPushState(cur, true); menuPushPreview(cur);
  });
  on("ms-menu:hole", payload => menuOnHole(cur, menuValidHole(menuParse(payload))));
  on("ms-menu:close", () => closeMenu("USER", { graceful: true, notify: true }));
  on("ms-menu:action", payload => {
    const data = menuParse(payload);
    if (!isObj(data) || (data.id !== "map" && data.id !== "settings")) return;
    menuActionHook(cur, data.id);
  });
  on("ms-menu:retry", () => {
    if (cur.load !== "error") return;
    menuRequest(cur);
    menuPushState(cur, true);
  });
  menuTakeCamera(cur);
  // Hidden preview (anchor rect not visible until the first valid ms-menu:hole). create 0 means refused.
  const id = menuAttempt("AvatarPreview.create", () => AvatarPreview.create({ anchor: { view, rect: { x: 0, y: 0, w: 0, h: 0, visible: false } }, ...MENU_PREVIEW_OPTIONS() }));
  if (typeof id === "number" && id > 0) { cur.preview = id; cur.previewNote = { status: "ok" }; }
  else {
    cur.previewNote = { status: "unavailable", reason: "REFUSED" };
    const why = menuAttempt("AvatarPreview.state", () => AvatarPreview.state(0));
    if (why && typeof why.status === "string") menuLog("preview refused: " + why.status.slice(0, 120));
  }
  cur.timers.page = setTimeout(menuGuarded("page watchdog", () => {
    if (menu === cur && cur.phase !== "closing" && !cur.pageReady) closeMenu("PAGE_FAILED", { notify: true });
  }), MENU_PAGE_WATCHDOG_MS);
  cur.timers.max = setTimeout(menuGuarded("max open watchdog", () => closeMenu("TIMEOUT", { graceful: true, notify: true })), MENU_MAX_OPEN_MS);
  menuSampleHealth(cur);   // first reading now, so the first state already carries it
  menuScheduleSample(cur);
  menuRequest(cur);
}
function menuOnHole(cur, rect) {
  if (rect === null || cur.preview <= 0) return;
  const ok = menuAttempt("AvatarPreview.update", () => AvatarPreview.update(cur.preview, { anchor: { view: cur.view, rect } }));
  if (ok === false) menuCheckPreview(cur);
}

// ---- Close: ONE idempotent teardown ----------------------------------------------------------------------------------------------
// Order: page (150 ms exit) -> timers -> AvatarPreview.destroy -> Web.destroyView (drops the focus) -> local events ->
// ms-core:menu:closed. `graceful` plays the exit fade first; `notify` tells the server (false when it already knows or never
// accepted). A second call changes nothing, except that a forcing close finishes a fade at once.
function closeMenu(reason, { graceful = false, notify = false } = {}) {
  const cur = menu;
  if (cur === null) return false;
  if (cur.phase === "closing") { if (!graceful) menuFinish(cur); return false; }
  cur.phase = "closing"; cur.reason = reason; cur.notify = notify;
  if (graceful && cur.pageReady && cur.view !== null) {
    menuAttempt("Web.emit closing", () => Web.emit(cur.view, "ms-menu:closing", null));
    for (const name of ["page", "state", "max", "health"]) cur.timers[name] = menuCancel(cur.timers[name]);
    cur.timers.fade = setTimeout(menuGuarded("close finish", () => menuFinish(cur)), MENU_CLOSE_FADE_MS);
  } else {
    menuFinish(cur);
  }
  return true;
}
function menuFinish(cur) {
  if (cur.finished) return;
  cur.finished = true;
  for (const name of Object.keys(cur.timers)) cur.timers[name] = menuCancel(cur.timers[name]);
  const preview = cur.preview, view = cur.view;
  cur.preview = 0; cur.view = null; cur.pageReady = false;
  if (preview > 0) menuAttempt("AvatarPreview.destroy", () => AvatarPreview.destroy(preview));
  menuRestoreCamera(cur);
  if (view !== null) {
    try { Web.destroyView(view); }
    catch (error) {
      menuLog("Web.destroyView failed: " + (error && error.message ? error.message : error));
      menuAttempt("Web.focusView(false)", () => Web.focusView(view, false));   // at least drop the focus
    }
  }
  if (menu === cur) menu = null;
  menuClosedAt = Date.now();
  if (cur.localOpened) menuLocal("ms:menuClosed", { sessionId: cur.sessionId, reason: cur.reason, action: cur.action });
  if (cur.notify) menuAttempt("ms-core:menu:closed", () => Events.emitServer("ms-core:menu:closed", { reason: MENU_WIRE_REASON[cur.reason] || "CLIENT_ERROR" }));
}

// ---- Availability, ESC binding, session ------------------------------------------------------------------------------------------
function menuBindEscape() {
  if (menuEscape !== null) return;
  const handler = menuGuarded("escape", menuOnEscape);
  if (menuAttempt("Key.bind escape", () => Key.bind("escape", "down", handler)) === true) menuEscape = handler;
}
function menuUnbindEscape() {
  const handler = menuEscape;
  if (handler === null) return;
  menuEscape = null;
  menuAttempt("Key.unbind escape", () => Key.unbind("escape", "down", handler));
}
// Leaving ESC mode gives the swallow back and puts the pause hold on again (only when ESC mode or its leftovers were live).
function menuDropAvailability() {
  const wasEscape = menuEscapeMode() || escapeSwallowed || nativeAfterSettings;
  menuAvail = null; swallowEscapeUntil = 0;
  menuEndNative("SESSION_LOST", false);
  const reheld = menuRehold("SESSION_LOST");
  menuUnbindEscape();
  if (wasEscape && !reheld) menuAttempt("applyEscapeHolds", applyEscapeHolds);
}
// Called with every valid ms-core:session payload (after the login flow handled it).
function menuSession(state) {
  menuCustom = state.customMenu === true;
  const stale = menuAvail !== null && menuAvail.sessionId !== state.sessionId;
  if (!menuCustom || state.status !== "ready" || stale) {
    menuDropAvailability();
    closeMenu("SESSION_LOST");
  } else if (menu !== null && menu.sessionId !== state.sessionId) {
    closeMenu("SESSION_LOST");
  }
}
function menuOnAvailability(value) {
  const data = menuParse(value);
  if (!isObj(data) || !isText(data.sessionId, 64) || typeof data.enabled !== "boolean" || !isObj(data.actions)
    || typeof data.actions.map !== "boolean" || typeof data.actions.settings !== "boolean") return;
  if (!menuSessionOk(data.sessionId)) return;
  if (!data.enabled) { menuDropAvailability(); closeMenu("SESSION_LOST"); return; }
  menuAvail = { sessionId: data.sessionId, actions: { map: data.actions.map, settings: data.actions.settings } };
  menuBindEscape();
  if (menuEscapeMode() || escapeSwallowed) menuAttempt("applyEscapeHolds", applyEscapeHolds);   // ESC mode starts in game
  if (menu !== null && menu.sessionId !== data.sessionId) closeMenu("SESSION_LOST");
  else if (menu !== null) menuPushState(menu, false);
}
function menuOnState(value) {
  const cur = menu, state = menuValidState(menuParse(value));
  if (cur === null || cur.phase === "closing" || state === null || !menuSessionOk(cur.sessionId)) return;
  cur.server = state; cur.load = "ready";
  cur.timers.state = menuCancel(cur.timers.state);
  if (cur.phase === "opening") cur.phase = "open";
  if (!cur.localOpened) { cur.localOpened = true; menuLocal("ms:menuOpened", { sessionId: cur.sessionId }); }
  menuPushState(cur, false);
}
function menuOnDenied(value) {
  const cur = menu, data = menuParse(value);
  if (cur === null || cur.phase === "closing" || cur.server !== null || !isObj(data) || !MENU_DENIED_REASONS.has(data.reason)) return;
  closeMenu("DENIED");   // silently: no notice, the server never opened it
}
function menuOnServerClose(value) {
  const data = menuParse(value);
  if (!isObj(data) || !MENU_SERVER_REASONS.has(data.reason)) return;
  menuRehold("SERVER_CLOSE");   // also while the view is already gone (hand-off window)
  if (menu === null) return;
  closeMenu(data.reason);   // forced by the server: it is already closed there, no ack
}
Events.on("ms-core:menu:availability", menuGuarded("availability", menuOnAvailability));
Events.on("ms-core:menu:state", menuGuarded("state", menuOnState));
Events.on("ms-core:menu:denied", menuGuarded("denied", menuOnDenied));
Events.on("ms-core:menu:close", menuGuarded("close", menuOnServerClose));
// Other resources ask "is the menu open?" (no client Exports API): answered on the shared bus, and once at start.
const menuAnswer = () => menuLocal("ms:menuState", { open: menu !== null && menu.localOpened });
Events.on("ms:menuQuery", menuGuarded("menuQuery", menuAnswer));
Events.on("browserLoadingFailed", menuGuarded("browserLoadingFailed", event => {
  if (menu === null || menu.view === null || !event || event.viewId !== menu.view || event.isMainFrame === false) return;
  closeMenu("PAGE_FAILED", { notify: true });
}));
menuAnswer();

Events.on("ms-core:session", state => {
  if (!state || typeof state !== "object" || typeof state.status !== "string") return;
  show(state);
  menuGuarded("session", menuSession)(state);
});
Events.on("ms-core:credential", payload => {
  if (!payload || typeof payload.sessionId !== "string" || typeof payload.credential !== "string") return;
  pendingCredential = payload; flush();
});
Events.on("ms-core:notice", value => {
  if (!value || typeof value.text !== "string") return;
  Game.notify(value.text);
  if (pageReady && view !== null) Web.emit(view, "notice", { text: value.text });
});
// Collision switch requested by the server (Core.Players.setNoCollision). Without collision the player would fall through the
// world, so gravity is suspended with it; they are given back in the order resetFall, setCollision(true), restoreGravity.
// Both calls return false while there is no pawn yet: retry briefly, latest request wins.
let collisionTimer = null, collisionWanted = true;
function applyCollision(tries) {
  collisionTimer = null;
  try {
    if (collisionWanted) { LocalPlayer.resetFall(); LocalPlayer.setCollision(true); LocalPlayer.restoreGravity(); return; }
    const g = LocalPlayer.suspendGravity(), c = LocalPlayer.setCollision(false);
    if ((g === false || c === false) && tries < 40) collisionTimer = setTimeout(() => applyCollision(tries + 1), 250);
  } catch (error) { console.log("[ms-core] collision switch failed: " + (error && error.message || error)); }
}
function setCollision(enabled) {
  collisionWanted = enabled;
  if (collisionTimer !== null) { clearTimeout(collisionTimer); collisionTimer = null; }
  applyCollision(0);
}
Events.on("ms-core:collision", value => {
  if (!value || typeof value.enabled !== "boolean") return;
  setCollision(value.enabled);
});
Events.on("resourceStart", name => { if (name === "ms-core") Events.emitServer("ms-core:sync"); });
Events.on("worldReady", () => {
  menuGuarded("worldReady", () => { menuEndNative("WORLD_CHANGED"); menuRehold("WORLD_CHANGED"); closeMenu("WORLD_CHANGED", { notify: true }); })();   // the preview ends when another map loads
  Events.emitServer("ms-core:sync");
});
Events.on("resourceStop", name => {
  if (name !== "ms-core") return;
  menuGuarded("resourceStop", () => { menuRehold("STOPPED"); menuDropAvailability(); closeMenu("STOPPED", { notify: true }); })();
  if (!collisionWanted) setCollision(true);
  closeView();
  try { World.setAmbientPopulation(false); World.setPopulationDensity(1); } catch (error) { /* resource is stopping */ }
  // The engine drops this resource's hide rules on stop anyway; reset() makes it explicit (ms-core sets no labels).
  try { MapIcons.reset(); } catch (error) { /* resource is stopping */ }
  hiddenMapCategories.clear();
  LocalPlayer.restorePlayerInput();
  setLockedPages([]);
  if (escapeSwallowed) { try { Game.setKeySwallowed("escape", false); } catch (error) { /* resource is stopping */ } escapeSwallowed = false; }
  Game.setPauseMenuEnabled(true);
  Game.setActionScreenEnabled(true);
  Game.setToolWheelEnabled(true);
});
