/** ms-core 0.11.0 server-only API (the shared `Utils` export is typed in utils.d.ts). BIGINT public IDs use decimal strings for precision. */
export type PublicId = string;
export type SessionStatus = "connecting" | "identifying" | "registering" | "awaitingCredentialStorage" |
  "checkingAccess" | "awaitingApproval" | "waitingForWorld" | "ready" | "closed";
export type AllowlistStatus = "pending" | "approved" | "denied";
export interface User { userId: PublicId; allowlist: AllowlistStatus; metadata: Record<string, unknown>; createdAt: string; lastSeenAt: string; }
export interface Session {
  /** Numeric database ID; null only while the connecting session awaits its INSERT. */
  sessionId: PublicId | null; playerId: number; userId: PublicId | null;
  status: SessionStatus; authenticated: boolean; credentialConfirmed: boolean; allowlist: AllowlistStatus | null;
  roles: string[]; metadata: Record<string, unknown>; identifiers: { observed: Record<string, string> };
  /** True once a resource called Players.enterGame for this session. */
  inGame: boolean; characterId: PublicId | null;
}
/** In-memory record of a player that entered the game with a character. `roles` are the character's roles (always includes "player") and follow the polled database rows. */
export interface GamePlayer { playerId: number; userId: PublicId; sessionId: PublicId; characterId: PublicId; roles: string[]; enteredAt: string; }
/** ms:playerEnteredGame payload (same as GamePlayer). ms:playerLeftGame adds the session end `reason`. */
export type PlayerLeftGame = GamePlayer & { reason: string };
/** ms:playerDied payload (0.10.0): a player in game died. Same as GamePlayer. */
export type PlayerDied = GamePlayer;
/**
 * ms:playerRevived payload (0.10.0). `source` "revive": Players.revive stood the player up with `health` ("max" or a number).
 * `source` "game": the game's own respawn (or the end of the downed state); `health` is null.
 */
export type PlayerRevived = GamePlayer & { health: number | "max" | null; source: "revive" | "game" };
/** ms:playerReady payload: approved account, verified key, world loaded, quarantine released. */
export interface PlayerReady { playerId: number; sessionId: PublicId; userId: PublicId; }
/** Native game menu entries the custom ESC menu can hand over to. */
export type MenuAction = "map" | "settings";
/** Why a custom menu closed. The server emits exactly one `ms:menuClosed` per `ms:menuOpened`. */
export type MenuCloseReason = "USER" | "ACTION" | "PAGE_FAILED" | "CLIENT_ERROR" | "WORLD_CHANGED" | "SESSION_ENDED" | "SESSION_LOST" | "TIMEOUT" | "STOPPED";
/** ms:menuOpened payload (only with `MS_CUSTOM_MENU` on). Consumers re-check playerId + sessionId. */
export interface MenuOpened { playerId: number; sessionId: PublicId; userId: PublicId; characterId: PublicId; }
/**
 * ms:menuClosed payload. `action` is set only with reason `ACTION`.
 * `reason` (except SESSION_ENDED, SESSION_LOST, TIMEOUT, STOPPED) and `action` are reported by the client: UX information,
 * never authorisation.
 */
export interface MenuClosed extends MenuOpened { reason: MenuCloseReason; action: MenuAction | null; }
export interface Core {
  readonly version: string;
  readonly Menu: {
    /** The validated `MS_CUSTOM_MENU` flag. */
    readonly enabled: boolean;
    /** True from the moment the server accepted the opening until it closed; false with the flag off, no session or an invalid id. Never throws. */
    isOpen(playerId: number): boolean;
  };
  readonly Users: {
    get(playerId: number): Session | null;
    getOnlineById(userId: PublicId): Session | null;
    load(userId: PublicId, actorPlayerId: number): Promise<User | null>;
    isReady(playerId: number): boolean;
    hasPermission(playerId: number, permission: string): Promise<boolean>;
    setMetadata(userId: PublicId, key: string, value: unknown, actorPlayerId: number): Promise<Record<string, unknown>>;
  };
  readonly Players: {
    /**
     * The ready session `sessionId` enters the game with `characterId`: re-checks the account and keeps the player in memory. Idempotent for the same character.
     * From here ms-core owns death and respawn. `dead` (0.10.0): the character was saved dead; without respawn the player goes back down.
     * `deferDeath` (0.11.0): the caller is still presenting the entry (hidden body, no collision, e.g. ms-spawn's cover); that death
     * waits for `finishEntry`, or for `deferredDeathMs` (90 s) at the latest.
     */
    enterGame(playerId: number, input: { sessionId: PublicId; characterId: PublicId; dead?: boolean; deferDeath?: boolean }): Promise<GamePlayer>;
    get(playerId: number): GamePlayer | null;
    getByUserId(userId: PublicId): GamePlayer | null;
    isInGame(playerId: number): boolean;
    getAll(): GamePlayer[];
    /**
     * Makes a ready player invisible (or visible again). Each resource passes its own `owner` (1-64 chars of `A-Za-z0-9:_.-`):
     * the player stays invisible while at least one owner holds it. Returns whether the effect is now on. Throws `INVALID_EFFECT`
     * (not ready, bad owner/flag) or `SESSION_EXPIRED`. Cleared automatically when the session ends.
     */
    setInvisible(playerId: number, owner: string, enabled: boolean): boolean;
    /**
     * Removes (`enabled = true`) or gives back (`false`) the player's world collision, same owner rules as `setInvisible`.
     * Applied by the player's client together with suspended gravity, so the player floats instead of falling through the world.
     */
    setNoCollision(playerId: number, owner: string, enabled: boolean): boolean;
    isInvisible(playerId: number): boolean;
    hasNoCollision(playerId: number): boolean;
    /** (0.10.0) The validated `MS_RESPAWN_ENABLED`: true when the game respawns dead players on its own. */
    readonly respawn: boolean;
    /** (0.10.0) True when the player is in game and dead. Never throws. */
    isDead(playerId: number): boolean;
    /**
     * (0.10.0) Stands up a dead player in game with this health ("max" or 1..1000000) and emits ms:playerRevived.
     * False when they are not dead. Throws `NOT_IN_GAME`, `INVALID_HEALTH` or `SESSION_EXPIRED`.
     */
    revive(playerId: number, health: number | "max"): boolean;
    /**
     * (0.11.0) The entry presentation of this session is over: a death deferred by `enterGame({ dead: true, deferDeath: true })`
     * happens now (unless the player is already dead). True when one was pending. Never throws.
     */
    finishEntry(playerId: number, sessionId: PublicId): boolean;
  };
  readonly Allowlist: {
    approve(userId: PublicId, actorPlayerId: number): Promise<User>;
    deny(userId: PublicId, reason: string, actorPlayerId: number): Promise<User>;
  };
  readonly Roles: { set(characterId: PublicId, role: string, enabled: boolean, actorPlayerId: number): Promise<string[]>; };
  readonly Bans: {
    add(userId: PublicId, reason: string, expiresAt: number | null, actorPlayerId: number): Promise<PublicId>;
    revoke(userId: PublicId, actorPlayerId: number): Promise<void>;
  };
}
