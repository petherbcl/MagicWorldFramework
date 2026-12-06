"use strict";
const { loadConfig } = require("./config");
const { Repository } = require("./database/repository");
const { createCore } = require("./core");
const { createGameAdapter } = require("./game");
const { CoreError } = require("./validation");
const { createSemaphore } = require("./semaphore");
const { createBucket } = require("./bucket");
const { createPlayerQuery } = require("./playerQuery");
const { createCallbacks, EVENTS: CALLBACK_EVENTS } = require("./callbacks");
const { createCommands } = require("./commands");
const { createUtils, runtimeFromGlobals, PLAYER_QUERY_EVENT, PLAYER_RESULT_EVENT } = require("../shared/utils");
let core, repository, game, config, tickTimer, ready = false;
const calls = new Map();
const STARTUP_DB_WAIT_MS = 10000;
// ms-sql owns the connection. Resolved lazily on every use so an `ensure ms-sql` reload never leaves a stale export.
function sqlApi() { try { return Exports.get("ms-sql", "Sql") || null; } catch { return null; } }
// Admissions are open only while the core is started and the database is reachable.
const open = () => ready && sqlApi()?.isReady() === true;
const messages = { NOT_AUTHENTICATED: "Aguarda a identificação da tua conta.", INVALID_SESSION_STATE: "Aguarda a etapa atual.",
  RATE_LIMITED: "Aguarda antes de repetir.", FORBIDDEN: "Não tens permissão.", INVALID_ID: "ID inválido." };
function safe(player, fn) {
  const same = core?.guard(player.id) || (() => false);
  Promise.resolve().then(() => { if (same()) return fn(); }).catch(error => {
    if (!same()) return;
    if (error instanceof CoreError) player.emit("ms-core:notice", JSON.stringify({ text: messages[error.code] || "Não foi possível concluir a operação." }));
    else { console.error("[ms-core] operation failed: " + (error.code || error.name)); player.kick("Erro da framework. Tenta novamente."); }
  });
}
const admissionErrors = { IDENTIFIER_REQUIRED: "Não foi possível obter um identificador Steam, Epic, Discord ou de hardware. Contacta a equipa.",
  IDENTIFIER_CONFLICT: "Os teus identificadores estão associados a mais do que um registo. Contacta a equipa.",
  SESSION_LIMIT: "O servidor está cheio. Tenta novamente mais tarde.", CORE_STOPPING: "A framework está a reiniciar. Tenta novamente.",
  QUEUE_FULL: "O servidor está com muitas ligações. Tenta novamente dentro de instantes.", TASK_TIMEOUT: "A verificação do registo demorou demasiado. Tenta novamente." };
// SEC-03 / R-02: handshakes go through a bounded FIFO semaphore so a burst can not hold every pooled ms-sql
// connection at once and starve tick(). Abandoned connections are dropped before they run, a stuck job frees its
// slot after a timeout, and a full queue refuses explicitly.
let admissions, lastQueueFullLog = 0;
const admissionLimits = () => { admissions ||= createSemaphore({ limit: config.admission.concurrency, maxQueue: config.admission.maxQueue,
  taskTimeoutMs: config.admission.taskTimeoutMs }); return admissions; };
function logAdmissionFailure(error) {
  if (error instanceof CoreError || error.code === "ABANDONED") return;
  if (error.code === "QUEUE_FULL") { const now = Date.now(); if (now - lastQueueFullLog < 10000) return; lastQueueFullLog = now; }
  console.error("[ms-core] admission failed: " + (error.code || error.name));
}
// The handshake waits for the returned promise: the result is shown on the joining screen.
Events.on("playerConnecting", connection => {
  if (!open()) { connection.reject("Framework indisponível: verifica a base de dados."); return; }
  connection.update("A verificar o registo...");
  return admissionLimits().run(() => { if (!open()) throw new CoreError("CORE_STOPPING"); return core.admit(connection); },
    { isAbandoned: () => !connection.isPending() }).then(result => {
    if (!connection.isPending()) return;
    if (result.allowed) connection.update(result.message); else connection.reject(result.message);
  }, error => {
    logAdmissionFailure(error);
    if (connection.isPending()) connection.reject(admissionErrors[error.code] || "Não foi possível verificar o registo. Tenta novamente.");
  });
});
Events.on("playerConnect", player => {
  if (!open()) { player.kick("Framework indisponível."); return; }
  player.setSpawn(config.spawn);
  // attach establishes the private world synchronously before its first query.
  core.attach(player).catch(error => console.error("[ms-core] session start failed: " + (error.code || error.name)));
});
Events.on("loadingFinished", player => { if (open() && core.api.Users.get(player.id)) safe(player, () => core.loaded(player.id)); });
Events.on("playerDisconnect", player => {
  playerQuery?.forget(player.id); callbacks?.playerLeft(player.id); commands?.playerLeft(player.id); calls.delete(player.id); menuBuckets.delete(player.id); menuClosedBuckets.delete(player.id); menuDrops.delete(player.id); if (core) core.disconnect(player.id).catch(() => console.error("[ms-core] disconnect persistence failed"));
});
// Death and respawn (0.10.0): ms-core owns them once the player is in game; it re-emits them as ms:playerDied /
// ms:playerRevived for the resources that persist the character. Never needs the database, so only `ready` is checked.
const healthEvent = (label, fn) => { try { fn(); } catch { console.error("[ms-core] " + label + " handling failed"); } };
Events.on("playerDied", player => { if (ready && core) healthEvent("death", () => core.died(player.id)); });
Events.on("playerDownedEnded", player => { if (ready && core) healthEvent("stand-up", () => core.gotUp(player.id)); });
Events.onClient("ms-core:sync", player => {
  if (!open() || !core.api.Users.get(player.id)) return;
  const now = Date.now(); if (now - (calls.get(player.id) || 0) < 1000) return;
  calls.set(player.id, now); safe(player, () => core.sync(player.id));
});
Events.onClient("ms-core:register", (player, input) => { if (open()) safe(player, () => core.register(player.id, input)); });
Events.onClient("ms-core:credentialStored", (player, input) => { if (open()) safe(player, () => core.credentialStored(player.id, input)); });
// Custom ESC menu glue (plan TASK-05). Only queueing, ingress and lazy providers live here; the rules are in menu.js.
// Optional providers are resolved on every call so an `ensure ms-character|ms-hud` never leaves a stale export.
const optionalApi = (resource, name) => { try { return Exports.get(resource, name) || null; } catch { return null; } };
const world = { read: () => ({ hour: World.hour, minute: World.minute }) };
const menuProviders = Object.freeze({
  character: playerId => optionalApi("ms-character", "Characters")?.menuInfo?.(playerId),
  money: (playerId, context) => optionalApi("ms-hud", "Hud")?.getMoney?.(playerId, context),
  clock: () => {
    const { hour, minute } = world.read();
    return Number.isFinite(hour) && Number.isFinite(minute) ? { h: Math.floor(hour), m: Math.floor(minute) } : null;
  },
  notify: (playerId, input, context) => optionalApi("ms-hud", "Hud")?.notify?.(playerId, input, context),
});
// State saved when a player in game leaves (core.js persistLeave): the character resource owns the character's state, so it
// saves it; ms-core waits for it before closing the session. Resolved on every call (an `ensure ms-character` never leaves a
// stale export); an unavailable resource is reported, never silently skipped.
const persistence = Object.freeze([Object.freeze({ owner: "ms-character", save: info => {
  const api = optionalApi("ms-character", "Characters");
  if (typeof api?.saveOnLeave !== "function") throw new CoreError("PERSISTENCE_UNAVAILABLE");
  return api.saveOnLeave(info);
} })]);
const menuBuckets = new Map();
// `closed` has its own bucket: a burst of open/action must never cost the client the event that clears the server-side
// menu (a stuck record would hide the HUD until the 10 min TIMEOUT). Still bounded against floods. menuDrops counts
// discarded events per player in memory only (diagnostics, never logged per event).
const menuClosedBuckets = new Map();
const menuDrops = new Map();
let menuTimer;
const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const hasExactKeys = (value, required, optional = []) => isPlainObject(value) && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
  && required.every(key => Object.prototype.hasOwnProperty.call(value, key));
const menuShapes = Object.freeze({
  open: value => hasExactKeys(value, []),
  action: value => hasExactKeys(value, ["id"], ["keyLabel"]) && (value.id === "map" || value.id === "settings")
    && (value.keyLabel === undefined || (typeof value.keyLabel === "string" && value.keyLabel.length <= 64)),
  closed: value => hasExactKeys(value, ["reason"]) && ["USER", "ACTION", "PAGE_FAILED", "CLIENT_ERROR", "WORLD_CHANGED"].includes(value.reason),
});
// Per-player token bucket first (a flood of malformed payloads costs tokens too), then the exact shape; never throws.
function menuIngress(kind, player, payload, handle) {
  try {
    if (!open() || core.api.Menu.enabled !== true) return;
    const buckets = kind === "closed" ? menuClosedBuckets : menuBuckets;
    let bucket = buckets.get(player.id);
    if (!bucket) {
      bucket = kind === "closed" ? createBucket({ burst: config.menu.closedBurst, refillMs: config.menu.closedRefillMs, now: Date.now })
        : createBucket({ burst: config.menu.ingressBurst, refillMs: config.menu.ingressRefillMs, now: Date.now });
      buckets.set(player.id, bucket);
    }
    if (!bucket.take()) { menuDrops.set(player.id, (menuDrops.get(player.id) ?? 0) + 1); return; }
    if (!menuShapes[kind](payload)) return;
    handle();
  } catch { console.error("[ms-core] menu ingress failed"); }
}
Events.onClient("ms-core:menu:open", (player, payload) => menuIngress("open", player, payload, () => {
  const result = core.menuRequest(player.id);
  // menu.js answers the client when it knows the session; with none it cannot, so the denial is sent from here.
  if (result && result.ok === false && !core.api.Users.get(player.id)) player.emit("ms-core:menu:denied", JSON.stringify({ reason: result.reason === "RATE_LIMITED" ? "RATE_LIMITED" : "NOT_AVAILABLE" }));
}));
Events.onClient("ms-core:menu:action", (player, payload) => menuIngress("action", player, payload, () => core.menuAction(player.id, payload)));
Events.onClient("ms-core:menu:closed", (player, payload) => menuIngress("closed", player, payload, () => core.menuClosed(player.id, payload)));
// Shared Utils (0.11.0). Registered here on the server, not by shared/utils.js, because only the core knows who is in game:
// players count only once they entered the game with a character. Without a core (database down) no player is in game.
const inGame = id => core?.api.Players.isInGame(id) === true;
let playerQuery = null;
function registerUtils() {
  const runtime = runtimeFromGlobals({ ExecutionEnvironment, WorldObjectManager, NPCManager, CharacterManager, PlayerManager, setTimeout });
  if (!runtime) { console.error("[ms-core] Utils not registered: native object API missing"); return; }
  runtime.isPlayerEligible = player => inGame(player.id);
  if (!Exports.register("Utils", createUtils(runtime))) console.error("[ms-core] Utils export registration failed");
}
// The client cannot list other players: its getClosestPlayer/getNearbyPlayers ask here (server/playerQuery.js decides).
Events.onClient(PLAYER_QUERY_EVENT, (player, payload) => {
  try {
    if (!playerQuery) return;
    const reply = playerQuery.handle(player, payload);
    if (reply) player.emit(PLAYER_RESULT_EVENT, JSON.stringify(reply));
  } catch { console.error("[ms-core] player query failed"); }
});
// Callback export (0.11.0, server/callbacks.js). Created before the database so dependents can register at their start;
// access "ready"/"inGame" simply fails while there is no core. The session key makes a reused playerId a different caller.
let callbacks = null;
function callbackSession(playerId) {
  const user = core?.api.Users.get(playerId);
  if (!user) return null;
  return { key: user.sessionId ?? "pending", ready: core.api.Users.isReady(playerId), inGame: core.api.Players.isInGame(playerId) };
}
function startCallbacks() {
  callbacks?.stop();
  callbacks = createCallbacks({ config: config.callbacks, session: callbackSession, getPlayer: id => PlayerManager.getById(id),
    send: (player, event, payload) => player.emit(event, JSON.stringify(payload)), now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout });
  if (!Exports.register("Callback", callbacks.api)) console.error("[ms-core] Callback export registration failed");
}
Events.onClient(CALLBACK_EVENTS.request, (player, payload) => {
  try { callbacks?.handleRequest(player, payload); } catch { console.error("[ms-core] callback request failed"); }
});
Events.onClient(CALLBACK_EVENTS.reply, (player, payload) => {
  try { callbacks?.handleReply(player, payload); } catch { console.error("[ms-core] callback reply failed"); }
});
// Commands export (0.11.0, server/commands.js): chat commands with parameters, access and permissions for every resource.
let commands = null;
function startCommands() {
  commands?.stop();
  commands = createCommands({ config: config.commands, session: callbackSession,
    hasPermission: async (playerId, permission) => (core ? core.api.Users.hasPermission(playerId, permission) : false),
    isConnectedPlayer: id => PlayerManager.getById(id)?.connected === true,
    reply: (player, text) => Chat.sendToPlayer(player, text), now: Date.now });
  if (!Exports.register("Commands", commands.api)) console.error("[ms-core] Commands export registration failed");
}
Events.on("chatCommand", (player, message, command, args) => { commands?.handle(player, message, command, args); });
// Callbacks are named "<resource>:<name>" and commands carry their resource: a stopping resource takes its own with it.
Events.on("resourceStop", name => { if (name !== "ms-core") { callbacks?.resourceStopped(name); commands?.resourceStopped(name); } });
Events.on("chatCommand", (player, message, command) => { if (open() && ["id", "registo"].includes(command)) safe(player, () => core.sync(player.id)); });
Events.on("resourceStart", async name => {
  if (name !== "ms-core") return;
  config = loadConfig();
  // Before the database: objects and peds do not need it, and a query from a player who is not in game is refused anyway.
  try { registerUtils(); } catch (error) { console.error("[ms-core] Utils not registered: " + (error.message || error.name)); }
  try { startCallbacks(); } catch (error) { console.error("[ms-core] Callback not registered: " + (error.message || error.name)); }
  try { startCommands(); } catch (error) { console.error("[ms-core] Commands not registered: " + (error.message || error.name)); }
  playerQuery = createPlayerQuery({ config: config.playerQuery, listPlayers: () => PlayerManager.getAll(), isInGame: inGame, now: Date.now });
  try {
    if (!sqlApi()) { console.error("[ms-core] the ms-sql export is unavailable (is ms-sql started?); admissions remain closed"); return; }
    try { await sqlApi().awaitConnection(STARTUP_DB_WAIT_MS); }
    catch (error) {
      if (error?.kind !== "NOT_READY") throw error;
      console.error("[ms-core] ms-sql has no database configured (set MS_SQL_URL in resources/ms-sql/.env); admissions remain closed"); return;
    }
    repository = new Repository(sqlApi); await repository.createTables(); await repository.endAbandonedSessions(config.serverKey);
    game = createGameAdapter(config); core = createCore({ repository, config, game, databaseReady: () => sqlApi()?.isReady() === true, emit: (event, payload) => Events.emit(event, payload), menu: { providers: menuProviders }, persistence });
    if (!Exports.register("Core", core.api)) throw new Error("EXPORT_REGISTRATION_FAILED");
    admissions = null; ready = true;
    // Flag off: no timer exists at all.
    if (menuTimer) clearInterval(menuTimer);
    menuTimer = null;
    if (config.customMenu === true) { menuTimer = setInterval(() => { try { core.menuTick(); } catch { console.error("[ms-core] menu refresh failed"); } }, config.menu.refreshMs); menuTimer.unref?.(); }
    tickTimer = setInterval(() => core.tick().catch(() => console.error("[ms-core] access polling failed")), config.accessPollMs);
    for (const player of PlayerManager.getAll()) core.attach(player, Boolean(player.location()))
      .catch(error => console.error("[ms-core] session start failed: " + (error.code || error.name)));
    console.log("[ms-core] database ready (" + sqlApi().dialect + "); numeric registration IDs and external allowlist enabled");
  } catch (error) {
    ready = false; if (menuTimer) { clearInterval(menuTimer); menuTimer = null; } if (core) await core.stop();
    console.error("[ms-core] startup failed: " + (error.code || error.name)); throw new Error("MS_CORE_STARTUP_FAILED");
  }
});
Events.on("resourceStop", async name => {
  if (name !== "ms-core") return;
  ready = false; if (tickTimer) clearInterval(tickTimer);
  if (menuTimer) { clearInterval(menuTimer); menuTimer = null; }
  menuBuckets.clear(); menuClosedBuckets.clear(); menuDrops.clear(); playerQuery?.clear(); playerQuery = null; callbacks?.stop(); callbacks = null; commands?.stop(); commands = null;
  if (core) await core.stop();
});
