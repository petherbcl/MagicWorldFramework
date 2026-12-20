/** ms-character 0.10.0 server-only API (Exports.get("ms-character", "Characters")). IDs are decimal strings. */
export type PublicId = string;
export type House = "Unaffiliated" | "Gryffindor" | "Hufflepuff" | "Ravenclaw" | "Slytherin";
export type LobbyStatus = "loading" | "lobby" | "creating" | "deleting" | "applying" | "playing" | "closed";
export interface CharacterSummary { characterId: PublicId; firstName: string; lastName: string; house: House; }
/** Lobby payload sent only to the account owner in ms-character:state. `look` is null for characters created before the creator existed. */
export interface LobbyCharacter extends CharacterSummary { lastPlayedAt: string | null; look: Record<string, unknown> | null; }
/** S->C ms-character:state (JSON string). */
export interface LobbyState { status: LobbyStatus; characters: LobbyCharacter[]; maxCharacters: number; characterId: PublicId | null; }
/** Client payload of ms-character:create. `look` is required and is sanitised server-side (name and house are imposed). */
export interface CreateCharacterInput { firstName: string; lastName: string; house: House; look: Record<string, unknown>; }
export interface Character extends CharacterSummary {
  userId: PublicId;
  /** `health`: last saved health (0 = dead, ms-core decides on the next login; null/absent = unknown or full). */
  state: { inventory: unknown[]; look: unknown | null; health?: number | null; location: { areaId: string; x: number; y: number; z: number; yaw: number } | null };
  version: number;
}
/** Server events: ms:characterLobby (lobby opened) and ms:characterReady (character restored, player released). */
export interface CharacterReady { playerId: number; sessionId: PublicId; userId: PublicId; characterId: PublicId; }
export interface CharacterLobby { playerId: number; sessionId: PublicId; userId: PublicId; characters: number; }
/** Result of Characters.menuInfo: a fresh object, never the character itself (no state, look, inventory, location or userId). */
export interface CharacterMenuInfo {
  characterId: PublicId; firstName: string; lastName: string; house: House;
  /** No source in v1 (always null). */
  year: null;
  /** Integers >= 0. Includes the live part (at most 900 s) since the last accrual; AFK time counts. */
  playtime: { totalSeconds: number; sessionSeconds: number };
  /** Start of the previous session (ISO), null the first time. */
  lastSessionAt: string | null;
}
export interface Characters {
  readonly version: string;
  isPlaying(playerId: number): boolean;
  /** Copy of the selected character while playing, otherwise null. */
  getSelected(playerId: number): Character | null;
  /**
   * (0.10.0, for ms-inventory's prepare) True only while that player's lobby is in "applying" for that session and that character
   * (valid lobby and ms-core session). False otherwise, also once the player is playing.
   */
  confirmApplying(playerId: number, sessionId: string, characterId: PublicId): boolean;
  list(playerId: number): Promise<CharacterSummary[]>;
  save(playerId: number): Promise<boolean>;
  /**
   * (0.9.0) Called by ms-core when a player in game leaves (disconnect, kick, ban, ms-core stop), synchronously while the native
   * handle is still valid: closes the lobby and saves the current state. True when the state was written, false when there was
   * nothing to save (other session, not playing); rejects when the save failed. Idempotent with ms-character's own disconnect.
   */
  saveOnLeave(input: { playerId: number; sessionId: string }): Promise<boolean>;
  /**
   * @deprecated 0.9.0: death and respawn belong to ms-core; use Core.Players.revive. Forwards to it while the player is playing.
   * Throws INVALID_STATE (not playing), REVIVE_UNAVAILABLE (no ms-core revive) or ms-core's INVALID_HEALTH / NOT_IN_GAME.
   */
  revive(playerId: number, health: number | "max"): boolean;
  /** Null unless the player is playing with a valid session. Synchronous, read-only, never touches the database. */
  menuInfo(playerId: number): CharacterMenuInfo | null;
}
