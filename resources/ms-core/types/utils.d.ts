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
/** A rotation in degrees (Unreal: yaw 0 faces +X, 90 faces +Y; positive pitch looks up). */
export interface Rotation { pitch?: number; yaw: number; roll?: number; }
/** World.lineTrace options passed through by raycastFromCamera (see the ArcaneMP TraceOptions). Unknown keys throw TypeError. */
export interface RaycastOptions {
  channel?: "visibility" | "camera";
  objectTypes?: string[];
  complex?: boolean;
  /** Network ids whose bodies the trace passes through. */
  ignore?: number[];
  /** Pass through the local player's body (default true). */
  ignoreSelf?: boolean;
}
/** The first blocking hit of raycastFromCamera. Actor and component names (local to each client) are left out on purpose. */
export interface RaycastHit {
  /** Impact point, world centimetres. */
  coords: Coords;
  /** Surface normal at the impact point, or null. */
  normal: Coords | null;
  /** Centimetres from the camera. */
  distance: number;
  /** The replicated entity hit, with its network id; null for the level and anything not replicated. */
  entity: { type: "player" | "npc" | "worldObject" | "beast" | "character"; id: number } | null;
  /** LevelObjects key of the placed level object hit (the same on every client, and what getClosestObject returns on the client). */
  levelObject: string | null;
  /** Physical surface ("Grass", "Stone", ...) or null. */
  surface: string | null;
  /** Object type of the hit body ("worldStatic", "pawn", ...) or null. */
  objectType: string | null;
  /** Where the line started (the camera) and where it would have ended. */
  start: Coords;
  end: Coords;
}
/** lib.math equivalents. Pure, the same on both sides; every function throws TypeError on malformed arguments. */
export interface UtilsMath {
  /** Rounded to `places` decimals (integer 0..15, default 0), half away from zero: round(1.005, 2) === 1.01, round(-2.5) === -3. */
  round(value: number, places?: number): number;
  /** `value` kept within [min, max]; throws when min > max. */
  clamp(value: number, min: number, max: number): number;
  /** Linear interpolation, t not clamped (0 = start, 1 = finish). Unlike ox_lib's lerp, no iterator over time. */
  lerp(start: number, finish: number, t: number): number;
  lerp(start: Coords, finish: Coords, t: number): Coords;
  /**
   * Integer digits grouped in threes, pt-PT by default: groupdigits(1234567.5) === "1 234 567,5". Takes a finite number or a
   * decimal string (BIGINT ids and amounts are strings); exponent forms (1e21) throw. separator and decimal: at most 4 chars.
   */
  groupdigits(value: number | string, separator?: string, decimal?: string): string;
}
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
   * Every object within `maxDistance` cm of `coords`, nearest first; same sources and rules as getClosestObject.
   * Client: at most 100 rows (LevelObjects.near limit), radius capped at 20000.
   */
  getNearbyObjects(coords: Coords, maxDistance: number): ClosestObject<Handle>[];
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
  /**
   * Client only (lib.raycast.fromCamera): traces from the game camera (Camera.capture) along its view for `maxDistance` cm
   * (default 1000 = 10 m, capped at 100000) with World.lineTrace; the first blocking hit, or null on a miss, in a menu or behind a
   * loading screen. Only streamed-in areas have collision. Throws TypeError on bad arguments; on the server it throws (code
   * CLIENT_ONLY). Anything sent to the server from a hit is client input: validate it there. Not verified in game.
   */
  raycastFromCamera(maxDistance?: number, options?: RaycastOptions): RaycastHit | null;
  /**
   * lib.getRelativeCoords: the point at `offset` from `coords` in the frame of `rotation` (a yaw in degrees, e.g. a facing, or a
   * Rotation). offset.x is forward, offset.y right, offset.z up, in cm: getRelativeCoords(pos, yaw, { x: 100, y: 0, z: 0 }) is
   * 1 m in front. Pure, both sides; the axis convention is Unreal's and is not verified in game.
   */
  getRelativeCoords(coords: Coords, rotation: number | Rotation, offset: Coords): Coords;
  /**
   * lib.waitFor: calls `check` now and every `interval` ms (default 50, 0..60000) until it returns (or resolves to) anything but
   * undefined, null or false, and resolves with it. Rejects with check's own error, or after `timeout` ms (default 1000; false
   * waits forever) with an Error whose code is "TIMEOUT" and whose message is `message` when given.
   */
  waitFor<T>(check: () => T | Promise<T>, message?: string | null, timeout?: number | false, interval?: number): Promise<Exclude<T, undefined | null | false>>;
  readonly math: UtilsMath;
}
