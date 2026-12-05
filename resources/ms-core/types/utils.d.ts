/** ms-core shared `Utils` export (since 0.11.0): the same name on the server and on the client, `Exports.get("ms-core", "Utils")`. */
export interface Coords { x: number; y: number; z: number; }
/** Server: the live WorldObject handle. Client: the level object key (what LevelObjects.describe and the server's LevelObjects.hide take). */
export interface ClosestObject<Handle> {
  handle: Handle;
  /** Plain copy of the object's position, in world centimetres. */
  coords: Coords;
  /** Centimetres from the given coords. On the client, to the nearest point of the object's bounds (0 inside them). */
  distance: number;
}
/** Server: an NPC or Character, `ped` being its network id (`new NPC(ped)` / `new Character(ped)` per `kind`). */
export interface ServerClosestPed { ped: number; coords: Coords; distance: number; kind: "npc" | "character"; }
/** Client: one of the game's own spawned NPCs (World.scheduledEntities); `ped` is its scheduler name, `type` its game subtype. */
export interface ClientClosestPed { ped: string; coords: Coords; distance: number; kind: "native"; type: string; }
/** getNearbyPeds row: the same shapes as getClosestPed. */
export type NearbyPed = ServerClosestPed | ClientClosestPed;
/** getClosestPlayer result. A player's entity is its own ped: playerPed === playerId (network id). */
export interface ClosestPlayer { playerId: number; playerPed: number; playerCoords: Coords; distance: number; }
/** getNearbyPlayers row (id === ped, the network id). */
export interface NearbyPlayer { id: number; ped: number; coords: Coords; distance: number; }
/**
 * Why a client player query was rejected (Error.code): the server's RATE_LIMITED, INVALID, NOT_IN_GAME, OUT_OF_RANGE,
 * or the client's TIMEOUT (5 s), TOO_MANY_PENDING (32), STOPPED, FAILED.
 */
export type PlayerQueryError = "RATE_LIMITED" | "INVALID" | "NOT_IN_GAME" | "OUT_OF_RANGE" | "TIMEOUT" | "TOO_MANY_PENDING" | "STOPPED" | "FAILED";
export interface Utils<Handle = unknown> {
  readonly side: "server" | "client";
  /**
   * The closest object to `coords` within `maxDistance` centimetres, or null.
   * Server: among the world objects spawned with WorldObject.create, in every virtual world.
   * Client: among the placed objects of the levels loaded on this client (LevelObjects.near; runtime spawns excluded),
   * with maxDistance capped at 20000. Throws TypeError on non-finite coords or a negative/non-finite maxDistance.
   */
  getClosestObject(coords: Coords, maxDistance: number): ClosestObject<Handle> | null;
  /**
   * The closest ped to `coords` within `maxDistance` centimetres (default 200 = 2.0 m), or null.
   * Server: NPCManager and CharacterManager entities, in every virtual world (players and beasts are never peds).
   * Client: the game's own spawned, not excluded NPCs; the server's NPCs and Characters cannot be listed on the client.
   * Throws TypeError on malformed arguments.
   */
  getClosestPed(coords: Coords, maxDistance?: number): ServerClosestPed | ClientClosestPed | null;
  /** Every ped within `maxDistance` cm (default 200) of `coords`, nearest first; same sources and rules as getClosestPed. */
  getNearbyPeds(coords: Coords, maxDistance?: number): NearbyPed[];
  /**
   * The closest player within `maxDistance` cm (default 200), or null. Only players in game (with a character) count.
   * Server: synchronous, every virtual world, `includePlayer` ignored.
   * Client: a Promise answered by the server: only players in the requester's virtual world and map, coords within 50 m of the
   * requester, radius capped at 5000; `includePlayer` (default false) adds the local player. Rejects with PlayerQueryError codes.
   */
  getClosestPlayer(coords: Coords, maxDistance?: number, includePlayer?: boolean): ClosestPlayer | null | Promise<ClosestPlayer | null>;
  /** Every player in range, nearest first (client: at most 32). Same rules as getClosestPlayer. */
  getNearbyPlayers(coords: Coords, maxDistance?: number, includePlayer?: boolean): NearbyPlayer[] | Promise<NearbyPlayer[]>;
}
