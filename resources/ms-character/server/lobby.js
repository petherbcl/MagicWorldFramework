"use strict";
const { check, clone, publicId, CharacterError } = require("./validation");
const MAX_SAVE_FAILURES = 3;
const COORDINATE_BOUND = 1e7;     // centimetres, same bound as ms-spawn's configuration (SEC-05)
const MAX_ACCRUE_SECONDS = 900;   // most one accrual (and one save) may add: also the largest clock jump that counts
const SPAWN_WATCH_GRACE_MS = 5000; // a request younger than this is never judged lost (the answer may still be in flight)
const errorCode = error => error?.code || error?.name || "UNKNOWN";

// Character lobby state machine. Dependencies are injected so tests replace them:
// repository (PostgreSQL), game (native adapter), core (ms-core's Core export), emit (server events).
// Lifecycle per player: loading → lobby ⇄ creating | deleting → applying → playing → (closed)
// With ms-spawn ready, selecting a character inserts choosingSpawn before applying: the player is held while ms-spawn
// answers (ms:spawnSelected / ms:spawnCancelled). `spawn.isReady()` is the lazy availability probe (default: absent).
// 0.10.0: with ms-inventory present, the native inventory of a selected character comes from `inventory.prepare` (or is empty while it is not
// ready) and every save of that session writes `inventory: []`. `inventory.present()` / `isReady()` are lazy probes (default: absent).
function createLobby({ repository, config, game, core, spawn = { isReady: () => false }, inventory = { present: () => false, isReady: () => false, prepare: async () => null }, emit = () => {}, logger = console, clock = Date.now }) {
  const lobbies = new Map();
  const recent = new Map(); // playerId -> last closed lobby, so a late saveOnLeave still gets that close's save result
  let closing = false, worldSequence = 0, tokenSequence = 0;
  // Native playerIds are reused and ms-core sessions can end mid-operation: re-check after every await.
  const valid = l => !closing && lobbies.get(l.playerId) === l &&
    core.Users.get(l.playerId)?.sessionId === l.sessionId && core.Users.isReady(l.playerId);
  const ensure = l => check(valid(l), "SESSION_EXPIRED");
  const lobbyOf = id => { const l = lobbies.get(id); check(l && valid(l), "SESSION_EXPIRED"); return l; };
  // Last position offered to ms-spawn: Overland only, with finite numbers (a missing yaw counts as 0, like game.apply).
  const lastPosition = character => {
    const at = character.state?.location;
    if (at?.areaId !== "Overland") return null;
    const yaw = at.yaw === undefined ? 0 : at.yaw;
    return [at.x, at.y, at.z, yaw].every(Number.isFinite) ? { x: at.x, y: at.y, z: at.z, yaw } : null;
  };
  // CHG-04: the character's roles for ms-spawn: always a fresh array, at most 32 entries of 1..32 characters (non-strings, empty and
  // longer entries are dropped, never cut, so a cut role can never match another one).
  const spawnRoles = value => (Array.isArray(value) ? value : []).filter(item => typeof item === "string" && item.length >= 1 && item.length <= 32).slice(0, 32);
  const destinationOf = value => {
    const at = value?.destination;
    return at && [at.x, at.y, at.z].every(n => Number.isFinite(n) && Math.abs(n) <= COORDINATE_BOUND) && Number.isFinite(at.yaw) && Math.abs(at.yaw) <= 360 ? { x: at.x, y: at.y, z: at.z, yaw: at.yaw } : null;
  };
  const probe = () => { try { return spawn.isReady() === true; } catch { return false; } };
  // "absent" (0.9.1 behaviour), "notReady" (D18: enter without a native inventory) or "ready" (prepare). A failing probe counts as absent.
  const inventoryMode = () => {
    try { return inventory.present() !== true ? "absent" : inventory.isReady() === true ? "ready" : "notReady"; } catch { return "absent"; }
  };
  const summary = ({ characterId, firstName, lastName, house }) => ({ characterId, firstName, lastName, house });
  // Lobby payload for the account owner only: adds lastPlayedAt and the stored look (null for old characters).
  const lobbyCharacter = character => ({ ...summary(character), lastPlayedAt: character.lastPlayedAt || null, look: character.state?.look ?? null });
  const event = (name, value) => {
    try { Promise.resolve(emit(name, clone(value))).catch(() => logger.error("[ms-character] event handler failed: " + name)); }
    catch { logger.error("[ms-character] event handler failed: " + name); }
  };
  function send(l) {
    if (lobbies.get(l.playerId) !== l) return;
    game.send(l.player, "ms-character:state", { status: l.status, characters: l.characters.map(lobbyCharacter),
      maxCharacters: config.maxCharacters, characterId: l.character?.characterId || null,
      groundSnapped: l.groundSnapped === true });
  }
  // A refused ownership check leaves a trace (the throttle already caps how often this can happen), then rethrows.
  async function denied(l, action, characterId, error) {
    if (error?.code === "CHARACTER_NOT_FOUND") {
      await repository.audit(action, l.userId, { characterId: String(characterId).slice(0, 19) }).catch(() => logger.error("[ms-character] audit failed: " + action));
    }
    throw error;
  }
  function throttle(l) { check(clock() - l.lastActionAt >= 750, "RATE_LIMITED"); l.lastActionAt = clock(); }
  // Play time (plan 3.4). Synchronous, called at the instant of the state snapshot. Only while playing and still this lobby
  // (the ms-core session is deliberately not required: a disconnect or stop must still count the time actually played).
  // A clock going backwards counts nothing; a jump above 900 s counts 900 s and drops the rest (the clock is reset to now).
  function accrue(l) {
    if (l.status !== "playing" || lobbies.get(l.playerId) !== l) return;
    const now = clock(), delta = Math.floor((now - l.playClockAt) / 1000);
    if (delta < 0) { l.playClockAt = now; return; }
    if (delta === 0) return;
    if (delta > MAX_ACCRUE_SECONDS) {
      if (!l.clockJumpLogged) { l.clockJumpLogged = true; logger.error("[ms-character] PLAY_CLOCK_JUMP_CAPPED"); }
      l.playClockAt = now; l.pendingPlay += MAX_ACCRUE_SECONDS; l.sessionSeconds += MAX_ACCRUE_SECONDS; return;
    }
    l.playClockAt += delta * 1000; l.pendingPlay += delta; l.sessionSeconds += delta; // the sub-second remainder stays for next time
  }
  function save(l) {
    if (l.status !== "playing" || !l.character) return Promise.resolve(false);
    // Snapshot synchronously while a disconnect handle is still valid.
    let state;
    try {
      accrue(l); state = game.capture(l.player, clone(l.character.state));
      if (l.inventoryOwned === true) state = { ...state, inventory: [] }; // ms-inventory owns the inventory: it is never restored from here
    } catch (error) { return Promise.reject(error); }
    const task = l.saveChain.catch(() => {}).then(async () => {
      const roles = l.character.roles || []; // the save returns the row only: the roles stay in memory
      // Taken when the save actually runs (saves are chained), so a still-pending earlier save is never counted twice.
      const add = Math.min(l.pendingPlay, MAX_ACCRUE_SECONDS);
      const row = await repository.save(l.character.characterId, l.userId, l.character.version, state, add);
      l.pendingPlay -= add; // only after success: a failed save leaves everything pending for the next attempt
      l.character = { ...row, roles };
      return true;
    });
    l.saveChain = task; return task;
  }
  // Idempotent: closing an already closed lobby returns the same task. `l.saveResult` keeps the raw save outcome (true saved,
  // false nothing to save, rejected on failure) for saveOnLeave; the returned task never rejects.
  function detach(l, kickMessage) {
    if (lobbies.get(l.playerId) !== l) return l.closeTask || Promise.resolve();
    const saving = save(l);
    l.saveResult = saving; recent.set(l.playerId, l);
    l.status = "closed"; lobbies.delete(l.playerId);
    if (l.spawnWait) { const { reject } = l.spawnWait; l.spawnWait = null; reject(new CharacterError("SESSION_EXPIRED")); }
    try { game.cancel(l); } catch { logger.error("[ms-character] native cleanup failed"); }
    if (kickMessage) game.kick(l.player, kickMessage);
    l.closeTask = saving.then(() => {}, error => logger.error(`[ms-character] save failed during close: character ${l.character?.characterId} (${errorCode(error)})`));
    return l.closeTask;
  }
  // ms-core asks this when a player in game leaves (disconnect, kick, ban, ms-core stop), synchronously while the native
  // handle is still valid: close the lobby and save the current state. Whichever of ms-core or this resource's own
  // playerDisconnect comes first does the save; the other gets the same result. Resolves true when the state was written,
  // false when there was nothing to save (another session, not playing); rejects when the save failed.
  function saveOnLeave(payload) {
    const id = payload?.playerId;
    if (!Number.isInteger(id) || typeof payload.sessionId !== "string") return Promise.resolve(false);
    const l = lobbies.get(id) || recent.get(id);
    if (!l || l.sessionId !== payload.sessionId) return Promise.resolve(false);
    if (lobbies.get(id) === l) detach(l);
    return l.saveResult;
  }
  // Called on ms:playerReady (approved account, quarantine already released by ms-core).
  async function open(player, { sessionId, userId }) {
    check(!closing, "LOBBY_STOPPING");
    if (lobbies.has(player.id)) await detach(lobbies.get(player.id));
    recent.delete(player.id);
    const l = { playerId: player.id, player, sessionId, userId, status: "loading", characters: [], character: null,
      world: config.lobbyWorldBase + (++worldSequence), token: ++tokenSequence, lastActionAt: 0, saveChain: Promise.resolve(), saveFailures: 0 };
    lobbies.set(player.id, l);
    try {
      ensure(l);
      game.enterLobby(player, l);
      send(l);
      // The characters load while the game confirms the ground under the lobby spawn; the lobby opens when both are done.
      const [characters, groundSnapped] = await Promise.all([repository.list(userId), game.settleLobby(player, l)]); ensure(l);
      l.characters = characters; l.groundSnapped = groundSnapped === true;
      l.status = "lobby"; send(l);
      event("ms:characterLobby", { playerId: l.playerId, sessionId, userId, characters: l.characters.length });
      return l.characters.map(summary);
    } catch (error) {
      if (lobbies.get(l.playerId) === l) await detach(l, "Não foi possível abrir a seleção de personagens.");
      throw error;
    }
  }
  async function create(playerId, input) {
    const l = lobbyOf(playerId); check(l.status === "lobby", "INVALID_STATE"); throttle(l);
    l.status = "creating";
    try {
      const character = await repository.create(l.userId, input, config.maxCharacters, config.maxCreationsPerDay); ensure(l);
      l.characters = await repository.list(l.userId); ensure(l);
      return summary(character);
    } finally { if (lobbies.get(l.playerId) === l && l.status === "creating") { l.status = "lobby"; send(l); } }
  }
  // Soft delete, only from the lobby; the repository checks ownership and writes the audit row.
  async function remove(playerId, characterId) {
    const l = lobbyOf(playerId); check(l.status === "lobby", "INVALID_STATE"); throttle(l);
    l.status = "deleting";
    try {
      await repository.delete(publicId(characterId), l.userId).catch(error => denied(l, "character.delete_denied", characterId, error)); ensure(l);
      l.characters = await repository.list(l.userId); ensure(l);
    } finally { if (lobbies.get(l.playerId) === l && l.status === "deleting") { l.status = "lobby"; send(l); } }
  }
  async function select(playerId, characterId) {
    const l = lobbyOf(playerId); check(l.status === "lobby", "INVALID_STATE"); throttle(l);
    l.status = "applying"; send(l);
    let character;
    try {
      character = await repository.get(publicId(characterId)); ensure(l);
      if (!character || character.userId !== l.userId) await denied(l, "character.select_denied", characterId, new CharacterError("CHARACTER_NOT_FOUND"));
      // Old characters get the role of their house too; the roles stay in memory with the selected character.
      character.roles = await repository.ensureHouseRole(character.characterId, character.house); ensure(l);
    } catch (error) {
      if (lobbies.get(l.playerId) === l && l.status === "applying") { l.status = "lobby"; send(l); }
      throw error;
    }
    try {
      l.character = character;
      // ms-spawn ready: hold the player in the lobby until it answers. There is no timeout for an idle player (the choice
      // is theirs); a lost ms-spawn (stopped, reloaded, client never opened its page) is released by watchSpawn / ms-spawn's own watchdog.
      let destination;
      if (probe()) {
        const answer = new Promise((resolve, reject) => { l.spawnWait = { resolve, reject }; });
        // detach() may reject this before anything awaits it (send throwing below): never an unhandled rejection (SEC-02).
        answer.catch(() => {});
        l.spawnAskedAt = clock();
        l.status = "choosingSpawn"; send(l);
        // The wait exists before the event goes out: a synchronous ms:spawnCancelled must find it.
        event("ms:spawnSelectionRequested", { playerId: l.playerId, sessionId: l.sessionId, userId: l.userId, characterId: character.characterId, last: lastPosition(character), roles: spawnRoles(character.roles) });
        destination = await answer; ensure(l);
        l.status = "applying"; send(l);
      }
      // 0.10.0: with ms-inventory present, replace() receives what Inventory.prepare returns (or [] while it is not ready, D18) instead
      // of the stored native inventory, and every save of this session writes inventory: []. Absent: the stored inventory is restored (0.9.1).
      const applied = clone(character);
      const mode = inventoryMode();
      if (mode !== "absent") {
        l.inventoryOwned = true; applied.state.inventory = [];
        if (mode === "ready") {
          let outcome = null;
          // prepare runs while the status is "applying": ms-inventory asks Characters.confirmApplying (this lobby, session and character).
          try { outcome = await inventory.prepare({ playerId: l.playerId, sessionId: l.sessionId, characterId: character.characterId }); }
          catch (error) { logger.error(`[ms-character] Inventory.prepare failed (${errorCode(error)}), entering without a native inventory`); }
          ensure(l);
          if (outcome?.ok === true && Array.isArray(outcome.rows)) applied.state.inventory = clone(outcome.rows);
          else if (outcome !== null) logger.error(`[ms-character] Inventory.prepare refused (${errorCode(outcome)}), entering without a native inventory`);
        }
      }
      const restored = await game.apply(l.player, applied, () => valid(l) && l.status === "applying", l.token, destination || undefined); ensure(l);
      // 0.9.1: a character saved dead without respawn comes back with a fresh, living body until ms-core puts it down. Until then
      // every save keeps health 0 (otherwise a disconnect in between would save it alive). After an ms-spawn choice the client
      // still hides the body without collision: dying then left the body invisible, so ms-core waits for ms:spawnFinished.
      const deadEntry = restored?.dead === true && core.Players.respawn === false;
      if (deadEntry) game.deathPending(l.player);
      game.release(l.player, l); l.status = "playing";
      // Counters start here, before touch: previousPlayedAt is the last session as read by repository.get (touch not yet run).
      l.playClockAt = clock(); l.pendingPlay = 0; l.sessionSeconds = 0; l.previousPlayedAt = character.lastPlayedAt || null;
      await repository.touch(character.characterId, l.userId); ensure(l);
      await save(l); ensure(l); send(l);
      // Tell ms-core the player enters the game with this character: it re-checks the account and keeps the player in memory.
      // From here death and respawn are ms-core's; a character saved dead is handed over as such.
      await core.Players.enterGame(l.playerId, { sessionId: l.sessionId, characterId: character.characterId,
        ...(restored?.dead === true ? { dead: true } : {}), ...(deadEntry && destination ? { deferDeath: true } : {}) }); ensure(l);
      event("ms:characterReady", { playerId: l.playerId, sessionId: l.sessionId, userId: l.userId, characterId: character.characterId });
      return summary(character);
    } catch (error) {
      // The native state may be half applied: never leave the player in the world like this.
      if (lobbies.get(l.playerId) === l) await detach(l, "Não foi possível carregar a personagem.");
      throw error;
    }
  }
  // Transient failures (DB timeout, native capture) are retried on the next tick; the player is only
  // kicked after MAX_SAVE_FAILURES in a row. A version conflict means the row changed outside this
  // session (admin edit, duplicate session): the in-memory copy is stale, so stop it at once.
  // Liveness of ms-spawn for players held in choosingSpawn (SEC-03). Runs on the autosave tick. Releases a player with the
  // default destination when ms-spawn is gone (probe false) or no longer holds the selection (reload without the cancel event).
  function watchSpawn() {
    for (const l of [...lobbies.values()]) {
      if (l.status !== "choosingSpawn" || !l.spawnWait || !valid(l) || clock() - (l.spawnAskedAt || 0) < SPAWN_WATCH_GRACE_MS) continue;
      let holds = true;
      try { holds = typeof spawn.holds === "function" ? spawn.holds(l.playerId, l.sessionId) !== false : true; } catch { holds = false; }
      if (probe() && holds) continue;
      logger.error("[ms-character] ms-spawn no longer holds the selection, using the default spawn");
      const { resolve } = l.spawnWait; l.spawnWait = null; resolve(null);
    }
  }
  // Health events from ms-core (ms:playerDied / ms:playerRevived, main.js), re-validated by playerId + sessionId + characterId.
  // A death is saved at once (health 0); a revive only starts ignoring stale vitals until the new health is reported.
  const playingFor = payload => {
    const l = payload && Number.isInteger(payload.playerId) ? lobbies.get(payload.playerId) : null;
    return l && valid(l) && l.status === "playing" && l.sessionId === payload.sessionId && l.character?.characterId === payload.characterId ? l : null;
  };
  function died(payload) {
    const l = playingFor(payload); if (!l) return Promise.resolve(false);
    return save(l).catch(error => { logger.error(`[ms-character] death save failed: character ${l.character?.characterId} (${errorCode(error)})`); return false; });
  }
  function revived(payload) {
    const l = playingFor(payload); if (!l) return false;
    game.revived(l.player, payload.health); return true;
  }
  // 0.9.1: ms-spawn's client has given the body back (ms:spawnFinished): a death ms-core deferred for this entry happens now.
  // Re-validated by playerId + sessionId + status; ms-core checks the session again and ignores it when nothing is pending.
  function spawnFinished(payload) {
    const l = payload && Number.isInteger(payload.playerId) ? lobbies.get(payload.playerId) : null;
    if (!l || !valid(l) || l.status !== "playing" || l.sessionId !== payload.sessionId) return false;
    return core.Players.finishEntry(l.playerId, l.sessionId) === true;
  }
  async function saveAll() {
    watchSpawn();
    await Promise.all([...lobbies.values()].map(async l => {
      try { if (await save(l)) l.saveFailures = 0; }
      catch (error) {
        if (lobbies.get(l.playerId) !== l) return;
        const code = errorCode(error);
        l.saveFailures += 1;
        logger.error(`[ms-character] autosave failed: character ${l.character?.characterId} (${code}, ${l.saveFailures}/${MAX_SAVE_FAILURES})`);
        if (code === "REVISION_CONFLICT") await detach(l, "A personagem foi alterada fora do jogo. Volta a ligar.");
        else if (l.saveFailures >= MAX_SAVE_FAILURES) await detach(l, "Não foi possível guardar a personagem.");
      }
    }));
  }
  function answerSpawn(payload, resolveWith) {
    const l = payload && Number.isInteger(payload.playerId) ? lobbies.get(payload.playerId) : null;
    if (!l || l.sessionId !== payload.sessionId || l.status !== "choosingSpawn" || !l.spawnWait || !valid(l)) return false;
    const { resolve } = l.spawnWait; l.spawnWait = null;
    const destination = resolveWith(payload);
    // A selected answer without a usable destination falls back to the default instead of leaving the player stuck.
    if (destination === null && payload.destination !== undefined) logger.error("[ms-character] ms:spawnSelected without a usable destination, using the default");
    resolve(destination);
    return true;
  }
  const api = Object.freeze({
    version: "0.10.0",
    isPlaying: id => { const l = lobbies.get(id); return Boolean(l && valid(l) && l.status === "playing"); },
    getSelected: id => { const l = lobbies.get(id); return l && valid(l) && l.status === "playing" ? clone(l.character) : null; },
    // 0.10.0, for ms-inventory's prepare: true only while this very lobby is applying the named character for the named session.
    // isPlaying and getSelected keep their meaning (null / false until the player is playing).
    confirmApplying: (id, sessionId, characterId) => {
      const l = Number.isInteger(id) ? lobbies.get(id) : null;
      return Boolean(l && valid(l) && l.status === "applying" && typeof sessionId === "string" && l.sessionId === sessionId
        && typeof characterId === "string" && l.character?.characterId === characterId);
    },
    list: async id => { const l = lobbyOf(id); return (await repository.list(l.userId)).map(summary); },
    save: async id => save(lobbyOf(id)),
    // Called by ms-core when a player in game leaves (0.9.0): saves the current state before ms-core closes the session.
    saveOnLeave,
    // Deprecated (0.9.0): reviving belongs to ms-core. Kept for old callers; forwards to Core.Players.revive.
    revive: (id, health) => {
      const l = lobbyOf(id); check(l.status === "playing", "INVALID_STATE");
      return core.Players.revive(id, health);
    },
    // Read-only, synchronous, no database: a fresh object with the 4.3 keys only. The live part (time since the last
    // accrual, at most 900 s) is added without touching any counter.
    menuInfo: id => {
      const l = lobbies.get(id);
      if (!l || !valid(l) || l.status !== "playing" || !l.character) return null;
      const live = Math.max(0, Math.min(MAX_ACCRUE_SECONDS, Math.floor((clock() - l.playClockAt) / 1000)));
      const { characterId, firstName, lastName, house } = l.character;
      return { characterId, firstName, lastName, house, year: null,
        playtime: { totalSeconds: Math.min((l.character.playSeconds || 0) + l.pendingPlay + live, 2000000000), sessionSeconds: l.sessionSeconds + live },
        lastSessionAt: l.previousPlayedAt || null };
    },
  });
  return { api, open, create, delete: remove, select, saveAll, watchSpawn, died, revived, spawnFinished,
    guard(id) { const l = lobbies.get(id); return () => Boolean(l && lobbies.get(id) === l); },
    // Ignored (no notice) when repeated within 500 ms: each one serializes the whole state, looks included (L-02).
    sync(id) { const l = lobbyOf(id); if (clock() - (l.lastSyncAt || 0) < 500) return; l.lastSyncAt = clock(); send(l); },
    // Answers of ms-spawn. Ignored unless playerId + sessionId + status === "choosingSpawn" still match (stale or spoofed).
    spawnSelected(payload) { return answerSpawn(payload, value => destinationOf(value)); },
    spawnCancelled(payload) { return answerSpawn(payload, () => null); },
    disconnect(id) { const l = lobbies.get(id); return l ? detach(l) : Promise.resolve(); },
    sessionEnded(sessionId) { for (const l of lobbies.values()) if (l.sessionId === sessionId) return detach(l); return Promise.resolve(); },
    async stop() { if (closing) return; closing = true; await Promise.all([...lobbies.values()].map(l => detach(l, "A seleção de personagens reiniciou. Volta a ligar."))); },
  };
}
module.exports = { createLobby };
