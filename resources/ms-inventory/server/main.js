"use strict";
// Runtime glue of ms-inventory (plan 4.4, STORY-02.01): the only server file that touches ArcaneMP globals. It forwards them to the
// pure layers (controller.js, the service of inventory.js and the routes of routes.js; the flush, lifecycle and game adapter arrive in the
// following stories). It holds no rules.
const { createController, CLIENT_EVENTS } = require("./controller");
const { createInventoryService } = require("./inventory");
const { createRoutes } = require("./routes");
const { Repository } = require("./database/repository");
const { createFlush } = require("./flush");
const { messages } = require("./messages");
const { createHooks } = require("./hooks");
const { createCatalog } = require("./catalog");
const { createHandlers } = require("./handlers");
const { createInventoryApi } = require("./api");
const { createLifecycle } = require("./lifecycle");
const { loadAndCheck, createTableGate } = require("./startup");
const { createMirror } = require("./mirror");
const { createUseFlow } = require("./use");
const { createGiveFlow, createNearestResolver } = require("./give");
const { createSearchFlow } = require("./search");
const { createDrops } = require("./drops");
const { createLogRetention } = require("./retention");
const { createStashRegistry, createStashes } = require("./stashes");
const { createDeath } = require("./death");
const { createLoot } = require("./loot");
const { createCommands } = require("./commands");
const game = require("./game"); // the only file that calls player.inventory, player.gear, player.emit and WorldObject (STORY-04.06 / 04.11)

const STARTUP_DB_WAIT_MS = 10000; // how long resourceStart waits for ms-sql before it goes on "not ready" and retries on ms-sql:ready

const VERSION = "0.1.0"; // keep in step with package.json
let controller = null, service = null, flush = null, lifecycle = null, mirror = null, gate = null, ready = false, startToken = 0;
let useFlow = null; // item use and context-menu actions (STORY-04.07)
let giveFlow = null; // give to the nearest player (STORY-04.08)
// Search of the nearest player (STORY-04.09). Its entry point is searchFlow.start(playerId, sessionId), called by the /revistar command of 04.13.
let searchFlow = null;
let drops = null; // persistent ground drops (STORY-04.11)
let death = null; // death modes (STORY-04.10)
let loot = null; // native loot adoption (STORY-04.14)
let logRetention = null; // the periodic purge of ms_inventory_log (STORY-04.19)
let adminCommands = null; // /giveitem, /removeitem, /clearinv, /viewinv and /revistar over ms-core's Commands (STORY-04.13)
let definitions = null; // { nativeMap, stashes } validated at the start; the stashes go into stashRegistry, the native map to the loot (04.14)
let stashes = null; // the stash flow: nearest selection, openInventory, backpacks and the stash points (STORY-04.12)
// The item catalog (base layer from data/items.js, loaded by STORY-04.05 through catalog.setBase; plus the items other resources register), the veto
// hooks and the use / action handlers (STORY-04.03). They live as long as this script: a registration is dropped on its resource's resourceStop.
// The base layer is loaded at the start (startup.js loadAndCheck, STORY-04.05); until then every stored item is an orphan.
// A change of the catalog (a resource registered or lost items) reaches the active players through the lifecycle (STORY-04.05).
const catalog = createCatalog({ nativeCatalog: () => (typeof InventoryCatalog !== "undefined" ? InventoryCatalog : null), onChange: () => { if (lifecycle) lifecycle.catalogChanged(); if (mirror) mirror.catalogChanged(); } });
const hooks = createHooks({ clock: Date.now, logger: console });
const handlers = createHandlers();
// The stash definitions (data/stashes.js plus the ones other resources register). Like the catalog they live as long as this script, so a
// registration made before the resource is ready works and goes when its resource stops (releaseResource).
const stashRegistry = createStashRegistry({ logger: console });
stashRegistry.onChange(() => { if (stashes) stashes.registryChanged(); });

// The export is registered at the very start of resourceStart, before the config is read or the database is awaited, so a broken
// configuration still counts as "present" for ms-character (plan 4.5 step 4). isReady() is false until the service layers exist
// and the database is ready. The frozen view (plan 4.1, server/api.js) is built below, once the ms-core / ms-character views it needs exist.

// Everything below is resolved on every call so an "ensure ms-sql|ms-core|ms-character|ms-hud" reload never leaves a stale export behind.
function sqlApi() { try { return Exports.get("ms-sql", "Sql") || null; } catch { return null; } }
// The source of truth for the flush (plan 4.7): Sql.isReady() on the export of this very moment, never a cached flag from the events.
function sqlReady() { try { return Boolean(sqlApi()?.isReady()); } catch { return false; } }
function coreApi() { try { return Exports.get("ms-core", "Core") || null; } catch { return null; } }
function charactersApi() { try { return Exports.get("ms-character", "Characters") || null; } catch { return null; } }
function hudApi() { try { return Exports.get("ms-hud", "Hud") || null; } catch { return null; } } // optional: absent = no toasts, no money widget
function utilsApi() { try { return Exports.get("ms-core", "Utils") || null; } catch { return null; } } // the nearest-player rule (give, search)
function commandsApi() { try { return Exports.get("ms-core", "Commands") || null; } catch { return null; } } // the chat commands (STORY-04.13)
const Core = {
  Users: {
    get: id => coreApi()?.Users.get(id) ?? null, isReady: id => Boolean(coreApi()?.Users.isReady(id)),
    // STORY-04.09: asked on every search start, never cached. No ms-core (or a throw) is a denial.
    hasPermission: async (id, permission) => { const api = coreApi(); return typeof api?.Users?.hasPermission === "function" && (await api.Users.hasPermission(id, permission)) === true; },
  },
  Players: {
    getAll: () => coreApi()?.Players?.getAll?.() ?? [], // the late activation walk of STORY-05.03
    get: id => { try { return coreApi()?.Players?.get?.(id) ?? null; } catch { return null; } }, // the roles of a stash (STORY-04.12)
    isDead: id => { try { return coreApi()?.Players?.isDead?.(id) === true; } catch { return false; } }, // ms-core 0.10.0; no search of or give to the dead
  },
};
const Characters = {
  isPlaying: id => Boolean(charactersApi()?.isPlaying(id)), getSelected: id => charactersApi()?.getSelected(id) ?? null,
  // ms-character 0.10.0: true only while that lobby is applying that session and character (what `prepare` needs); an older ms-character has no such member.
  confirmApplying: (id, sessionId, characterId) => { const api = charactersApi(); return typeof api?.confirmApplying === "function" && api.confirmApplying(id, sessionId, characterId) === true; },
};
// What the nearest-player rule of give and search sees: a dead player is neither given to nor searched, at the request and again at the confirm.
const LivingCharacters = { isPlaying: id => Characters.isPlaying(id) && !Core.Players.isDead(id), getSelected: id => Characters.getSelected(id) };
// The exported `Inventory` (frozen, never throws). `service` is read lazily: the export exists before the service is built.
const { api, releaseResource } = createInventoryApi({
  version: VERSION, isReady: () => ready, isAvailable: sqlReady, getService: () => service, getLifecycle: () => lifecycle, getStashes: () => stashes, stashRegistry,
  core: Core, characters: Characters, catalog, hooks, handlers, clock: Date.now, logger: console,
});

function send(player, name, body) { game.send(player, name, body); } // server -> client is always a JSON string (game.js owns player.emit)
// The service speaks in player ids; a player that is gone (or whose id was reused by the time this runs) is handled by its own session checks.
function sendToPlayerId(playerId, name, body) { const player = PlayerManager.getById(playerId); if (player) send(player, name, body); }
// One chat line to a player (the replies of the chat commands). A player that is gone is ignored.
function chatTo(playerId, text) { const player = PlayerManager.getById(playerId); if (player) Chat.sendToPlayer(player, text); }
// Where a player is (position plus world and map) for the nearest-player rule of give and search, null while unknown.
function whereaboutsOf(playerId) { return game.whereabouts(PlayerManager.getById(playerId)); }
// The players of the live ms-core sessions; the drops send each active one the points of their world and map.
function sessionPlayers() {
  return Core.Players.getAll()
    .map(entry => (entry !== null && typeof entry === "object" ? entry.playerId : entry))
    .filter(Number.isSafeInteger)
    .map(playerId => ({ playerId, sessionId: Core.Users.get(playerId)?.sessionId }))
    .filter(player => typeof player.sessionId === "string");
}

// Server notices that are not a service code (messages.js is exactly the table of the codes). Generic pt-PT text written by the developer, reviewed in STORY-07.10.
const notices = Object.freeze({
  INVENTORY_AVAILABLE: "O teu inventário já está disponível.", // STORY-05.03: sent once when the late activation loads it
});
// The server's own pt-PT notice (messages.js): an ms-hud toast when it is there, else one chat line. Best effort, never throws.
function notify(playerId, sessionId, code) {
  const text = Object.hasOwn(notices, code) ? notices[code] : messages[code];
  if (typeof text !== "string") return;
  const hud = hudApi();
  if (typeof hud?.notify === "function") {
    const result = hud.notify(playerId, { type: Object.hasOwn(notices, code) ? "success" : "error", text }, { sessionId });
    if (result?.ok === true) return;
  }
  const player = PlayerManager.getById(playerId);
  if (player) Chat.sendToPlayer(player, text);
}

for (const name of CLIENT_EVENTS) {
  // Payload shapes, rules and answers belong to the route each story registers; the controller applies the guard to all of them.
  Events.onClient(name, (player, input) => {
    if (!controller) return;
    // P15 (STORY-04.07): a move / give request on the slot in use cancels it, also when the request is then refused by the guard or the service.
    if (useFlow && player) useFlow.requested(name, player.id, input);
    controller.handle(name, player, input);
  });
}
Events.on("playerDisconnect", player => {
  if (!player) return;
  if (controller) controller.release(player.id);
  if (useFlow) useFlow.release(player.id);
  if (giveFlow) giveFlow.release(player.id);
  if (searchFlow) searchFlow.release(player.id); // a search or a consent request of either side ends
  if (drops) drops.release(player.id);
  if (stashes) stashes.release(player.id);
  if (service) service.detachPlayer(player.id, "DISCONNECT"); // closes the UI and gives the HUD back
  if (lifecycle) lifecycle.disconnected(player.id); // final flush, then unload
});
// Close paths of plan 4.12 ruling 4 / STORY-04.02: a session that ends (the event names the session, not the player) and a death. The lifecycle
// story (04.05) adds the final flush and the unload; the death modes (04.10) reuse the same close.
Events.on("ms:sessionEnded", payload => {
  if (useFlow && payload && typeof payload.sessionId === "string") useFlow.sessionEnded(payload.sessionId);
  if (giveFlow && payload && typeof payload.sessionId === "string") giveFlow.sessionEnded(payload.sessionId);
  if (searchFlow && payload && typeof payload.sessionId === "string") searchFlow.sessionEnded(payload.sessionId);
  if (service && payload && typeof payload.sessionId === "string") service.sessionEnded(payload.sessionId);
  if (lifecycle && payload && typeof payload.sessionId === "string") lifecycle.sessionEnded(payload.sessionId);
});
// The player lifecycle (STORY-04.05, plan 4.5): the character entered -> load / activate; left the game -> final flush and unload. The HUD may have
// opened after the money was sent, so ms:hudReady sends it again. Payloads are re-verified by the lifecycle, never trusted.
Events.on("ms:characterReady", payload => { if (lifecycle) lifecycle.activate(payload).catch(() => {}); });
Events.on("ms:playerLeftGame", payload => { if (lifecycle) lifecycle.left(payload); });
Events.on("ms:hudReady", payload => { if (lifecycle) lifecycle.hudReady(payload); });
Events.on("ms:playerDied", payload => {
  if (service && payload && Number.isSafeInteger(payload.playerId) && typeof payload.sessionId === "string") service.close(payload.playerId, payload.sessionId, "DEAD");
  if (searchFlow) searchFlow.died(payload); // after the close: a search of either side ends (STORY-04.09)
  if (death) death.died(payload); // last: what MS_INVENTORY_DEATH_MODE takes goes into a drop (STORY-04.10); never rejects
});

// The game's own reports of the native inventory (STORY-04.06). playerInventoryUpdated follows a change of the rows; a native stat write (the Loom)
// only produces playerInventoryChanged (spike finding (b)), so BOTH wake the mirror, which reads inventory.native() itself.
for (const name of ["playerInventoryUpdated", "playerInventoryChanged"]) Events.on(name, player => { if (mirror && player) mirror.nativeReported(player); });
// STORY-04.14: native loot. The whole decision and the game call happen inside this synchronous handler run (no await, query or timer before
// it: a later call is STALE_NATIVE_DELTA); loot.js decides from memory and only game.js calls the game.
Events.on("playerInventoryNativeDelta", (player, delta) => { if (loot) loot.nativeDelta(player, delta); });

// STORY-05.03: walks the players in game and activates the ones that have no active inventory (the lifecycle skips the active, stale and not-ready
// ones and never throws). Triggers: the end of resourceStart (also an "ensure ms-inventory" with players in game) and every ms-sql:ready.
function lateActivation() {
  if (lifecycle && ready) lifecycle.activateAll().catch(() => {});
}

// ms-sql events only wake the flush; whether the database is usable is always asked of Sql.isReady() (STORY-04.04).
Events.on("ms-sql:ready", () => {
  if (flush) flush.notifyReady().catch(() => {});
  if (gate) { // the tables may still be missing when the database was not up at the start
    const wasOpen = gate.isOpen();
    gate.ensure().then(open => {
      if (open && !wasOpen && ready) console.log("[ms-inventory] tables ready, started");
      if (open && drops) drops.load().catch(() => {}); // a load that failed is retried; a loaded index stays
      if (open && logRetention) logRetention.notifyReady(); // the first audit-log purge, if none finished yet (STORY-04.19)
      lateActivation(); // players who entered while the database was away (STORY-05.03); a repeated signal finds them active and does nothing
    }).catch(() => {});
  }
});
Events.on("ms-sql:down", () => { if (flush) flush.notifyDown(); });

// Returns the promise of the final flush (it never rejects); the caller may ignore it. The flush keeps its own reference to the service,
// which still holds the dirty inventories after shutdown() (plan 4.7: a flush on resource stop).
function stopAll() {
  ready = false; startToken++;
  if (adminCommands) adminCommands.unregister(); // first: no command reaches a half-stopped resource
  adminCommands = null;
  if (gate) gate.cancel();
  if (lifecycle) lifecycle.shutdown(); // no more activations, the retry timers stop
  if (mirror) mirror.shutdown(); // no more native operations
  if (loot) loot.shutdown(); // no more native loot is adopted (STORY-04.14)
  loot = null;
  if (useFlow) useFlow.shutdown(); // waiting uses are dropped; a running use keeps the cost it paid before its handler (SEC-01), its slot is unlocked
  useFlow = null;
  if (giveFlow) giveFlow.shutdown(); // live tokens are dropped
  giveFlow = null;
  if (searchFlow) searchFlow.shutdown(); // requests withdrawn, searches ended (banner off, search_end queued before the final flush)
  searchFlow = null;
  if (service) service.shutdown("STOPPED"); // every open UI closes and the HUD is given back once
  const finalFlush = flush ? flush.stop().catch(error => { console.error("[ms-inventory] final flush crashed: " + (error?.code || error?.name || "UNKNOWN")); }) : Promise.resolve();
  if (logRetention) logRetention.stop(); // the purge timer is cleared; a purge already running finishes by itself
  logRetention = null;
  if (drops) drops.stop(); // after the final snapshot read the settled positions: the world objects go
  drops = null;
  if (stashes) stashes.shutdown(); // the idle sweep stops; the registered definitions stay until their resource stops
  stashes = null;
  death = null;
  flush = null;
  lifecycle = null;
  mirror = null;
  gate = null;
  service = null;
  if (controller) controller.clear();
  controller = null;
  return finalFlush;
}

Events.on("resourceStart", async name => {
  // A restarted ms-core starts with an empty Commands registry: the commands are registered again (STORY-04.13).
  if (name === "ms-core") { if (adminCommands) adminCommands.register(); return; }
  if (name !== "ms-inventory") return;
  const token = ++startToken;
  ready = false;
  // Fail closed and visible: without the export registered first, ms-character could not tell "present but not ready" from "absent".
  if (!Exports.register("Inventory", api)) { console.error("[ms-inventory] export registration failed"); throw new Error("MS_INVENTORY_STARTUP_FAILED"); }
  try {
    const config = require("./config").loadConfig();
    // STORY-04.05 gates 1 and 2, deterministic and fail closed (a named code stops the resource, like an invalid config): the definitions load and
    // validate against the game's InventoryCatalog, and the starter kit names existing items that fit an empty player inventory. The native map and
    // the stashes are kept for the stories that use them (04.12, 04.14).
    definitions = loadAndCheck({ nativeCatalog: typeof InventoryCatalog !== "undefined" ? InventoryCatalog : null, catalog, config });
    stashRegistry.setBase(definitions.stashes); // STORY-04.12; the stash flow does not exist yet, so nothing is sent
    // STORY-04.04: the coalesced flush is the service's `persistence` (markDirty + the degraded-mode gate), so the service becomes operational and
    // `ready` follows isOperational(). The flush and the service share one repository over the lazily resolved ms-sql export; the flush is bound
    // to the service after both exist (each needs the other). 04.03 injects `hooks`, 04.11 / 04.12 `selectSecondary`.
    const repository = new Repository(sqlApi, { clock: Date.now, logger: console });
    let createdDrops = null; // STORY-04.11, built after the service it works on
    let createdStashes = null; // STORY-04.12, built after the drops it chooses between
    const createdFlush = createFlush({
      repository, isReady: sqlReady, clock: Date.now, logger: console,
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle),
      onBlocked: info => { if (lifecycle) lifecycle.blocked(info); }, // a version conflict: the inventory is read-only, never auto-reloaded
      beforeSnapshot: () => { if (createdDrops) createdDrops.refreshPositions(); },
      onState: ({ degraded }) => { if (service) service.setOffline(degraded); }, // STORY-07.09: the read-only banner of the open pages
    });
    const createdService = createInventoryService({
      repository, core: Core, characters: Characters, hud: hudApi,
      getDefinition: name => catalog.get(name), hooks, clock: Date.now, send: sendToPlayerId, logger: console,
      // the use flow follows open / close; the search ends when its searcher closes the inventory (STORY-04.09)
      emit: (name, payload) => { if (useFlow) useFlow.serviceEvent(name, payload); if (searchFlow) searchFlow.serviceEvent(name, payload); Events.emit(name, payload); },
      // STORY-04.09: a shown search is the searcher's secondary. Otherwise (STORY-04.12) the nearest accessible drop or stash in range, else the Ground.
      selectSecondary: ctx => {
        const searched = searchFlow ? searchFlow.selectSecondary(ctx) : null;
        return searched !== null && searched !== undefined ? searched : createdStashes ? createdStashes.select(ctx) : null;
      },
      persistence: { markDirty: createdFlush.markDirty, writable: createdFlush.writable, log: createdFlush.log, markDeleted: createdFlush.markDeleted, isDeleting: createdFlush.isDeleting, link: createdFlush.link }, // link: STORY-04.17
      onChange: changes => { if (useFlow) useFlow.inventoryChanged(changes); if (lifecycle) lifecycle.inventoryChanged(changes); if (mirror) mirror.inventoryChanged(changes); if (createdDrops) createdDrops.inventoryChanged(changes); }, // the galleons feed the HUD; the native mirror follows; an emptied drop goes
      ground: { slots: config.playerSlots, drop: request => createdDrops.playerDrop(request) },
    });
    createdFlush.bind(createdService);
    // STORY-04.19: the audit log is purged once the service is ready and every 6 hours, only while the database is writable. The timer is
    // unref'd so it never keeps a process alive; stopAll clears it.
    const createdRetention = createLogRetention({
      repository, retentionDays: config.logRetentionDays, isWritable: () => ready && !createdFlush.isDegraded(), clock: Date.now, logger: console,
      setTimer: (fn, ms) => { const handle = setTimeout(fn, ms); if (handle && typeof handle.unref === "function") handle.unref(); return handle; },
      clearTimer: handle => clearTimeout(handle),
    });
    // STORY-04.11: persistent ground drops. systemDrop (death, loot without space) is called by server code only, never by a client event.
    createdDrops = createDrops({
      service: createdService, repository, objects: game.worldObjects(() => (typeof WorldObject !== "undefined" ? WorldObject : null)),
      placement: playerId => game.placement(PlayerManager.getById(playerId)), send: sendToPlayerId, activePlayers: sessionPlayers,
      getDefinition: name => catalog.get(name), hooks, writable: key => createdFlush.writable([key]), config,
      // STORY-04.12: the stash points travel in the same ms-inventory:points message, which the client replaces as a whole
      extraPoints: playerId => (createdStashes ? createdStashes.points(playerId) : []), hasExtraPoints: () => stashRegistry.hasCoords(),
      clock: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle), logger: console,
    });
    // STORY-04.12: stashes, backpacks and the nearest-secondary choice. The roles come from ms-core, the house from ms-character.
    createdStashes = createStashes({
      service: createdService, registry: stashRegistry, drops: createdDrops, core: Core, characters: Characters, getDefinition: name => catalog.get(name),
      placement: playerId => game.placement(PlayerManager.getById(playerId)), activePlayers: sessionPlayers,
      // The idle sweep runs for as long as the script does; it must never be what keeps a process (a test run) alive.
      clock: Date.now, setTimer: (fn, ms) => { const handle = setTimeout(fn, ms); if (handle && typeof handle.unref === "function") handle.unref(); return handle; },
      clearTimer: handle => clearTimeout(handle), logger: console,
    });
    // STORY-04.10: death modes. The position is the player's at the moment of the death event. STORY-04.18: a dead player's routes that change an
    // inventory answer DEAD (see death.js DEAD_OPEN_ROUTES); ms-core is asked on every request.
    const createdDeath = createDeath({
      service: createdService, drops: createdDrops, getDefinition: name => catalog.get(name), mode: config.deathMode,
      placement: playerId => game.placement(PlayerManager.getById(playerId)), isDead: playerId => Core.Players.isDead(playerId), logger: console,
    });
    // STORY-04.07: item use and context-menu actions. Only the handlers other resources registered run (D12).
    const createdUseFlow = createUseFlow({
      service: createdService, handlers, getDefinition: name => catalog.get(name), hooks, writable: key => createdFlush.writable([key]),
      core: Core, characters: Characters, getHud: hudApi, send: sendToPlayerId, emit: (name, payload) => Events.emit(name, payload),
      clock: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle), logger: console,
    });
    // STORY-04.08: give to the nearest player. The distance comes from the config (P19); who is nearest never leaves the server (D27).
    const createdGiveFlow = createGiveFlow({
      service: createdService, getDefinition: name => catalog.get(name), hooks, writable: key => createdFlush.writable([key]), getHud: hudApi,
      resolveNearest: createNearestResolver({ utils: utilsApi, core: Core, characters: LivingCharacters, whereabouts: whereaboutsOf }),
      maxDistance: config.interactDistance, send: sendToPlayerId, clock: Date.now, logger: console,
    });
    // STORY-04.13: the chat commands. Everything they use is read lazily from the live layers (they are built below), so a command that runs
    // while the resource is stopping or not ready finds nothing and answers "not available".
    const createdCommands = createCommands({
      getCommands: commandsApi, getService: () => service, getSearch: () => searchFlow, getStashes: () => stashes, core: Core, characters: Characters,
      getDefinition: name => catalog.get(name), getHud: hudApi, reply: chatTo, interactDistance: config.interactDistance, clock: Date.now, logger: console,
    });
    // STORY-04.09: search of the nearest player (consent or the inventory.search permission). Same nearest-player rule as the give, over the
    // living players only; the start range is the configured distance (the catalog's distances.search), the 500 cm end is fixed.
    const createdSearchFlow = createSearchFlow({
      service: createdService, core: Core, characters: Characters, whereabouts: whereaboutsOf,
      resolveNearest: createNearestResolver({ utils: utilsApi, core: Core, characters: LivingCharacters, whereabouts: whereaboutsOf }),
      maxDistance: config.interactDistance, send: sendToPlayerId, emit: (name, payload) => Events.emit(name, payload), audit: entry => createdFlush.log(entry),
      getHud: hudApi, clock: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle), logger: console,
      onOutcome: entry => createdCommands.outcome(entry), // STORY-04.13: the searcher's HUD toasts
      // STORY-04.16: the search became active: the target's use still waiting on its timer ends with CHANGED (a running one finishes).
      onLock: party => { if (useFlow) useFlow.cancelWaiting(party.playerId, party.sessionId); },
    });
    // STORY-04.06: the native mirror (gear, tools and mounts through player.gear / player.inventory). It reaches the game only through game.js;
    // the handle is bound to the Player object of the moment the inventory became active, never re-resolved by player id afterwards.
    const createdMirror = createMirror({
      service: createdService, getDefinition: name => catalog.get(name), listDefinitions: () => catalog.all(),
      bind: playerId => { const player = PlayerManager.getById(playerId); return player ? game.bind(player) : null; },
      isCurrent: ({ playerId, sessionId, characterId }) => {
        try {
          const session = Core.Users.get(playerId);
          if (!session || session.sessionId !== sessionId || !Core.Users.isReady(playerId) || !Characters.isPlaying(playerId)) return false;
          const selected = Characters.getSelected(playerId);
          return Boolean(selected) && selected.characterId === characterId;
        } catch { return false; }
      },
      clock: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle), logger: console,
    });
    // STORY-04.05: the player lifecycle (prepare, activation on ms:characterReady, final flush and unload on leave) and the table gate (gate 3).
    const createdLifecycle = createLifecycle({
      service: createdService, flush: createdFlush, core: Core, characters: Characters, getHud: hudApi, catalog, config,
      send: sendToPlayerId, emit: (name, payload) => Events.emit(name, payload), notify, isOperational: () => ready, clock: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle), logger: console,
      onActive: info => { if (mirror) mirror.attach(info); },
      points: playerId => { createdDrops.release(playerId); return createdDrops.points(playerId); }, // sent outside the drops: forget what they last sent
      onLeave: info => { if (searchFlow) searchFlow.left(info); if (mirror) mirror.detach(info); }, // a search of either side ends before the unload
    });
    // STORY-04.14: native loot under the allowlist of data/native-map.js, decided from memory inside the delta handler. The mapped item is added
    // with the service's add, or goes into a system drop (04.11) when it does not fit; the adopted native row leaves through the mirror's queue.
    const createdLoot = createLoot({
      nativeMap: definitions.nativeMap, service: createdService, getDefinition: name => catalog.get(name), isReady: () => ready,
      isActive: playerId => createdLifecycle.isActive(playerId), sessionOf: playerId => Core.Users.get(playerId)?.sessionId,
      isConnected: player => PlayerManager.getById(player.id) === player, writable: key => createdFlush.writable([key]),
      adopt: (player, adoptionId, itemIds) => game.adopt(player, adoptionId, itemIds), placement: player => game.placement(player),
      systemDrop: request => createdDrops.systemDrop(request), retire: (info, row) => createdMirror.retire(info, row), clock: Date.now, logger: console,
    });
    const createdGate = createTableGate({ repository, sqlReady, logger: console, onReady: () => {
      if (token !== startToken) return;
      ready = createdService.isOperational();
      createdDrops.load().catch(() => {}); // the stored drops need the tables
      createdRetention.notifyReady();
    } });
    // The per-player bucket comes from config.limits ({ burst, refillMs }); an invalid value throws here, so the resource does not start.
    const created = createController({
      // Each story registers the handlers of the events it owns (plan 4.12 ruling 3). STORY-04.16: the searched player's routes that change an
      // inventory (move, use, action, give) answer BEING_SEARCHED while their search is active (deny by default, see search.js UNLOCKED_ROUTES).
      // STORY-04.12: `drop` («Largar» while something else is the secondary) and `container:open` are locked for a searched or dead sender too.
      routes: createdDeath.guardRoutes(createdSearchFlow.guardRoutes({ ...createRoutes({ service: createdService, notify }), ...createdUseFlow.routes, ...createdGiveFlow.routes, ...createdSearchFlow.routes, ...createdDrops.routes, ...createdStashes.routes })),
      limits: config.limits, core: Core, characters: Characters, isReady: () => ready, send, notify, logger: console, clock: Date.now,
    });
    if (token !== startToken) return; // the resource was stopped while starting
    controller = created; service = createdService; flush = createdFlush; lifecycle = createdLifecycle; mirror = createdMirror; gate = createdGate;
    useFlow = createdUseFlow;
    giveFlow = createdGiveFlow;
    searchFlow = createdSearchFlow;
    drops = createdDrops;
    logRetention = createdRetention;
    stashes = createdStashes;
    stashes.start(); // the idle sweep
    death = createdDeath;
    loot = createdLoot;
    adminCommands = createdCommands;
    adminCommands.register(); // never throws; without ms-core's Commands export the inventory still works, only the commands are missing
  } catch (error) {
    stopAll();
    console.error("[ms-inventory] invalid configuration, inventory disabled: " + (error?.code || error?.name || "UNKNOWN"));
    throw new Error("MS_INVENTORY_STARTUP_FAILED");
  }
  if (!sqlApi()) console.error("[ms-inventory] the ms-sql export is unavailable (is ms-sql started?)");
  // Gate 3: the tables. The database not being up yet is NOT fatal: the wait is bounded, the resource stays not ready and the gate retries on
  // ms-sql:ready. `ready` (the controller's gate) is the service interlock AND the tables; the exported isReady() also asks Sql.isReady() (api.js).
  if (gate) {
    try { await sqlApi()?.awaitConnection?.(STARTUP_DB_WAIT_MS); } catch { /* not ready: retried on ms-sql:ready */ }
    if (token !== startToken) return;
    await gate.ensure();
    if (token !== startToken) return;
  }
  console.log(ready ? "[ms-inventory] started" : "[ms-inventory] service wired, not ready");
  lateActivation(); // a reload with players in game: they entered before this start, so no ms:characterReady will come for them
});
Events.on("resourceStop", name => {
  if (name !== "ms-inventory") { releaseResource(name); return; } // another resource stopped: its items, hooks, use handlers and actions go (P11)
  return stopAll(); // the final flush; the runtime may or may not await it
});
