"use strict";
const { loadConfig } = require("./config");
const { createHud } = require("./hud");
const { createGameAdapter } = require("./game");
const { createBucket } = require("./bucket");
const { Repository } = require("./database/repository");
let hud, repository, tickTimer, ready = false, startToken = 0, removeCommand = null;
const STARTUP_DB_WAIT_MS = 10000;
const TICK_MS = 250;
const REQUEST_ID_MAX = 2147483647;
// Ingress limit on every client event (plan 4.3): per-player token bucket, burst 10, refill 2 per second; excess is dropped silently.
const INGRESS = Object.freeze({ burst: 10, refillMs: 500 });
const ingress = new Map(); // playerId -> bucket

// Everything below is resolved on every call so an "ensure ms-sql|ms-core|ms-character" reload never leaves a stale export behind.
function sqlApi() { try { return Exports.get("ms-sql", "Sql") || null; } catch { return null; } }
function coreApi() { try { return Exports.get("ms-core", "Core") || null; } catch { return null; } }
function charactersApi() { try { return Exports.get("ms-character", "Characters") || null; } catch { return null; } }
function commandsApi() { try { return Exports.get("ms-core", "Commands") || null; } catch { return null; } }
const Core = {
  Users: { get: id => coreApi()?.Users.get(id) ?? null, isReady: id => Boolean(coreApi()?.Users.isReady(id)) },
  Players: { get: id => coreApi()?.Players.get(id) ?? null },
};
const Characters = {
  isPlaying: id => Boolean(charactersApi()?.isPlaying(id)),
  getSelected: id => charactersApi()?.getSelected(id) ?? null,
};
const world = { read: () => ({ hour: World.hour, minute: World.minute, second: World.second, timeScale: World.timeScale }) };
const databaseReady = () => sqlApi()?.isReady() === true;

// Failures are logged by code only (never a payload) and never kick: the HUD is cosmetic.
function logFailure(what, error) { console.error(`[ms-hud] ${what} failed: ` + (error?.code || error?.kind || error?.name || "UNKNOWN")); }
function safe(what, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") result.then(undefined, error => logFailure(what, error));
  } catch (error) { logFailure(what, error); }
}

// Shape checks of client payloads: the exact keys and primitive types of plan 4.3, nothing more. Rules live in hud.js.
const isPlain = value => value !== null && typeof value === "object" && Object.prototype.toString.call(value) === "[object Object]";
const hasExactKeys = (value, keys) => { const own = Object.keys(value); return own.length === keys.length && keys.every(key => own.includes(key)); };
function admit(player) {
  if (!ready || !player || !Number.isSafeInteger(player.id)) return false;
  let bucket = ingress.get(player.id);
  if (!bucket) { bucket = createBucket({ ...INGRESS, now: Date.now }); ingress.set(player.id, bucket); }
  return bucket.take();
}

Events.on("ms:characterReady", payload => { if (ready) safe("opening the HUD", () => hud.open(payload)); });
Events.on("ms:sessionEnded", payload => { if (ready) safe("closing the HUD", () => hud.sessionEnded(payload)); });
// ms-core menu open/close (payload of ms:menuOpened|ms:menuClosed): the whole HUD is hidden for the owner "ms-core:menu".
// Malformed payloads are ignored; a close without an open only releases an owner nobody holds (a no-op).
const MENU_OWNER = "ms-core:menu";
function menuSuppress(payload, hidden) {
  if (!hud || !isPlain(payload) || !Number.isSafeInteger(payload.playerId) || payload.playerId <= 0 || typeof payload.sessionId !== "string") return;
  hud.api.setHidden(payload.playerId, MENU_OWNER, hidden, { sessionId: payload.sessionId });
}
Events.on("ms:menuOpened", payload => { if (ready) safe("hiding the HUD for the menu", () => menuSuppress(payload, true)); });
Events.on("ms:menuClosed", payload => { if (ready) safe("showing the HUD after the menu", () => menuSuppress(payload, false)); });
Events.on("playerDisconnect", player => {
  if (!player) return;
  ingress.delete(player.id);
  if (hud) safe("closing the HUD", () => hud.disconnect(player.id));
});
Events.onClient("ms-hud:opened", (player, input) => {
  if (admit(player) && isPlain(input) && hasExactKeys(input, [])) safe("ack", () => hud.opened(player.id));
});
Events.onClient("ms-hud:failed", (player, input) => {
  if (admit(player) && isPlain(input) && hasExactKeys(input, ["stage"]) && typeof input.stage === "string" && input.stage.length <= 16) {
    safe("failure report", () => hud.failed(player.id, { stage: input.stage }));
  }
});
Events.onClient("ms-hud:save", (player, input) => {
  if (!admit(player) || !isPlain(input) || !hasExactKeys(input, ["requestId", "layout"])) return;
  const { requestId, layout } = input;
  if (!Number.isInteger(requestId) || requestId < 1 || requestId > REQUEST_ID_MAX || !isPlain(layout)) return;
  safe("saving the layout", () => hud.save(player.id, { requestId, layout }));
});

// /hud (0.3.0, replaces the old F7 key): hides or shows the player's own HUD. Registered through ms-core's Commands export, which
// already checks the rate limit and that the player has a character in game (access "inGame") and answers in pt-PT otherwise.
// Without the export (an older ms-core) the HUD still works, it just cannot be hidden by the player.
const HUD_COMMAND = "hud";
const HUD_UNAVAILABLE = "O HUD não está disponível de momento.";
function tellPlayer(playerId, text) {
  try { const player = PlayerManager.getById(playerId); if (player) Chat.sendToPlayer(player, text); } catch { /* disconnected */ }
}
function unregisterCommand() {
  const remove = removeCommand;
  removeCommand = null;
  if (remove) { try { remove(); } catch { /* ms-core already dropped it */ } }
}
function registerCommand() {
  unregisterCommand();
  const commands = commandsApi();
  if (typeof commands?.add !== "function") { console.error("[ms-hud] the ms-core Commands export is unavailable: /hud is disabled"); return; }
  try {
    removeCommand = commands.add(HUD_COMMAND, { resource: "ms-hud", help: "Esconde ou mostra o HUD" }, playerId => {
      if (!ready || !hud || !hud.toggle(playerId)) tellPlayer(playerId, HUD_UNAVAILABLE);
    });
  } catch (error) { console.error("[ms-hud] registering /hud failed: " + (error?.code || error?.name || "Error")); }
}

const unavailable = error => ["NOT_READY", "TIMEOUT", "CONNECTION"].includes(error?.kind);
function stopAll() {
  ready = false; startToken++;
  unregisterCommand();
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  if (hud) hud.stop();
  hud = null; ingress.clear();
}

Events.on("resourceStart", async name => {
  // A restarted ms-core starts with an empty Commands registry: /hud is registered again.
  if (name === "ms-core") { if (ready) registerCommand(); return; }
  if (name !== "ms-hud") return;
  // Fail closed: an invalid configuration stops the resource (no export, no HUD).
  let config;
  try { config = loadConfig(); }
  catch (error) { console.error("[ms-hud] invalid configuration, HUD disabled: " + (error?.code || error?.name)); throw new Error("MS_HUD_STARTUP_FAILED"); }
  const token = ++startToken;
  try {
    if (!sqlApi()) { console.error("[ms-hud] the ms-sql export is unavailable (is ms-sql started?); HUD disabled"); return; }
    try { await sqlApi().awaitConnection(STARTUP_DB_WAIT_MS); }
    catch (error) {
      if (!unavailable(error)) throw error;
      console.error("[ms-hud] the database is not ready (check resources/ms-sql/.env); HUD disabled"); return;
    }
    if (token !== startToken) return; // the resource was stopped while waiting
    repository = new Repository(sqlApi); await repository.createTables();
    if (token !== startToken) return;
    if (typeof coreApi()?.Users?.isReady !== "function" || typeof coreApi()?.Players?.get !== "function") throw new Error("MS_CORE_EXPORT_MISSING");
    if (typeof charactersApi()?.isPlaying !== "function" || typeof charactersApi()?.getSelected !== "function") throw new Error("MS_CHARACTER_EXPORT_MISSING");
    const game = createGameAdapter({ getPlayer: id => PlayerManager.getById(id) });
    hud = createHud({ config, repository, core: Core, characters: Characters, world, game, emit: (event, payload) => Events.emit(event, payload),
      logger: console, clock: Date.now, databaseReady });
    if (!Exports.register("Hud", hud.api)) throw new Error("EXPORT_REGISTRATION_FAILED");
    ready = true;
    registerCommand();
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => safe("tick", () => hud.tick()), TICK_MS);
    if (typeof tickTimer?.unref === "function") tickTimer.unref();
    // Players already in game before a (re)start get their HUD too.
    for (const player of PlayerManager.getAll()) {
      const session = Core.Users.get(player.id), entered = Core.Players.get(player.id);
      if (session && entered && Characters.isPlaying(player.id)) {
        safe("opening the HUD", () => hud.open({ playerId: player.id, sessionId: session.sessionId, userId: session.userId, characterId: entered.characterId }));
      }
    }
    console.log("[ms-hud] HUD ready");
  } catch (error) {
    stopAll();
    console.error("[ms-hud] startup failed: " + (error?.code || error?.message || error?.name)); throw new Error("MS_HUD_STARTUP_FAILED");
  }
});
Events.on("resourceStop", name => {
  if (name !== "ms-hud") return;
  stopAll();
});
