"use strict";
// ms-core shared utilities (since 0.11.0), the `Utils` export on both sides: const Utils = Exports.get("ms-core", "Utils");
// Loaded as a sharedScript (server and every client). The math is pure: createUtils takes its sources by injection and only
// runtimeFromGlobals touches the native API. The client registers Utils here; the server registers it from server/main.js,
// which adds the "players in game" filter that only the core knows. The client copy is public: no secrets, no authority.

// LevelObjects.near accepts radius up to 20000 cm. A few extra rows let us skip objects without a position.
const CLIENT_MAX_RADIUS = 20000;
const CLIENT_SCAN_LIMIT = 10;
// Default range of the ped and player functions: 2.0 m, in centimetres like every other ArcaneMP distance.
const DEFAULT_DISTANCE = 200;
// Client player queries go to the server (the client cannot list other players): these two events carry them.
const PLAYER_QUERY_EVENT = "ms-core:utils:players";
const PLAYER_RESULT_EVENT = "ms-core:utils:players:result";
const PLAYER_REQUEST_TIMEOUT_MS = 5000;
const PLAYER_MAX_PENDING = 32;
const MAX_REQUEST_ID = 2147483647;

const finite = value => typeof value === "number" && Number.isFinite(value);

/** A plain {x,y,z} copy of a Vector3/Vec3-like value, or null when any axis is missing or not finite. */
function toCoords(value) {
  if (!value || typeof value !== "object") return null;
  let x, y, z;
  try { ({ x, y, z } = value); } catch { return null; }
  return finite(x) && finite(y) && finite(z) ? { x, y, z } : null;
}

function distanceSquared(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

function checkArgs(name, coords, maxDistance) {
  const center = toCoords(coords);
  if (!center) throw new TypeError(name + ": coords must be { x, y, z } with finite numbers");
  if (!finite(maxDistance) || maxDistance < 0) throw new TypeError(name + ": maxDistance must be a finite number >= 0");
  return center;
}

function checkIncludePlayer(name, includePlayer) {
  if (includePlayer === undefined) return false;
  if (typeof includePlayer !== "boolean") throw new TypeError(name + ": includePlayer must be a boolean");
  return includePlayer;
}

/**
 * Every entry of `items` within `maxDistance` (inclusive) of `center`, nearest first: [{ item, coords, distance }].
 * Entries without a finite position (or whose position throws, e.g. destroyed mid-scan) are skipped; ties keep list order.
 */
function within(items, center, maxDistance, positionOf) {
  const limit = maxDistance * maxDistance, found = [];
  for (const item of items) {
    let position;
    try { position = toCoords(positionOf(item)); } catch { position = null; }
    if (!position) continue;
    const sq = distanceSquared(center, position);
    if (sq <= limit) found.push({ item, coords: position, sq });
  }
  found.sort((a, b) => a.sq - b.sq); // stable: equal distances keep list order
  return found.map(({ item, coords, sq }) => ({ item, coords, distance: Math.sqrt(sq) }));
}

/** Calls one injected list source; a missing one is a deployment problem, reported to the caller instead of an empty answer. */
function list(runtime, name, fn) {
  if (typeof runtime[name] !== "function") throw new Error(fn + ": native API unavailable (" + name + ")");
  const items = runtime[name]();
  return Array.isArray(items) ? items : [];
}

function codeError(code) {
  const error = new Error("ms-core Utils: " + code);
  error.code = code;
  return error;
}

// Plain object: `{}` or Object.create(null), also when made in another V8 context (another resource's realm).
const isPlainObject = value => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || (Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(value) === "[object Object]");
};

// ---- Math (lib.math): pure, the same on both sides ----

const MAX_PLACES = 15;

/** `value` rounded to `places` decimals (0..15, default 0), half away from zero (2.5 -> 3, -2.5 -> -3). */
function round(value, places = 0) {
  if (!finite(value)) throw new TypeError("math.round: value must be a finite number");
  if (!Number.isInteger(places) || places < 0 || places > MAX_PLACES) throw new TypeError("math.round: places must be an integer 0..15");
  const abs = Math.abs(value), text = String(abs);
  // Shifting by exponent avoids the binary error of abs * 10^n (1.005 -> 1.01, not 1.00).
  const rounded = text.includes("e") ? Math.round(abs * 10 ** places) / 10 ** places : Number(Math.round(Number(text + "e" + places)) + "e-" + places);
  const result = value < 0 ? -rounded : rounded;
  return result === 0 ? 0 : result; // never -0
}

/** `value` kept within [min, max]. Throws TypeError when min > max or any argument is not a number. */
function clamp(value, min, max) {
  for (const n of [value, min, max]) if (typeof n !== "number" || Number.isNaN(n)) throw new TypeError("math.clamp: arguments must be numbers");
  if (min > max) throw new TypeError("math.clamp: min must not be greater than max");
  return Math.min(Math.max(value, min), max);
}

/** Linear interpolation from `start` to `finish` by `t` (0 = start, 1 = finish; not clamped). Numbers or { x, y, z }. */
function lerp(start, finish, t) {
  if (!finite(t)) throw new TypeError("math.lerp: t must be a finite number");
  if (finite(start) && finite(finish)) return start + (finish - start) * t;
  const a = toCoords(start), b = toCoords(finish);
  if (!a || !b) throw new TypeError("math.lerp: start and finish must both be finite numbers or both { x, y, z }");
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
}

/**
 * `value` with its integer digits grouped in threes, pt-PT style by default: groupdigits(1234567.5) === "1 234 567,5".
 * Takes a finite number or a decimal string (BIGINT ids and amounts come back as strings). Fractional digits are kept as given.
 */
function groupdigits(value, separator = " ", decimal = ",") {
  if (typeof separator !== "string" || separator.length > 4) throw new TypeError("math.groupdigits: separator must be a string of at most 4");
  if (typeof decimal !== "string" || decimal.length > 4) throw new TypeError("math.groupdigits: decimal must be a string of at most 4");
  const text = finite(value) ? String(value) : value;
  const match = typeof text === "string" ? /^(-?)(\d{1,64})(?:\.(\d{1,64}))?$/.exec(text) : null;
  if (!match) throw new TypeError("math.groupdigits: value must be a finite number or a decimal string");
  const [, sign, int, fraction] = match;
  return sign + int.replace(/\B(?=(\d{3})+(?!\d))/g, separator) + (fraction ? decimal + fraction : "");
}

const math = Object.freeze({ round, clamp, lerp, groupdigits });

// ---- Rotation (Unreal: X forward, Y right, Z up; degrees; yaw 0 faces +X, yaw 90 faces +Y) ----

const RAD = Math.PI / 180;

function toRotation(name, rotation) {
  if (finite(rotation)) return { pitch: 0, yaw: rotation, roll: 0 };
  if (rotation && typeof rotation === "object") {
    let pitch, yaw, roll;
    try { ({ pitch = 0, yaw, roll = 0 } = rotation); } catch { pitch = NaN; }
    if (finite(pitch) && finite(yaw) && finite(roll)) return { pitch, yaw, roll };
  }
  throw new TypeError(name + ": rotation must be a yaw in degrees or { pitch?, yaw, roll? } with finite numbers");
}

/** The unit axes of a rotation (FRotationMatrix rows): forward, right and up in world space. */
function axesOf({ pitch, yaw, roll }) {
  const sp = Math.sin(pitch * RAD), cp = Math.cos(pitch * RAD), sy = Math.sin(yaw * RAD), cy = Math.cos(yaw * RAD);
  const sr = Math.sin(roll * RAD), cr = Math.cos(roll * RAD);
  return {
    forward: { x: cp * cy, y: cp * sy, z: sp },
    right: { x: sr * sp * cy - cr * sy, y: sr * sp * sy + cr * cy, z: -sr * cp },
    up: { x: -(cr * sp * cy + sr * sy), y: cy * sr - cr * sp * sy, z: cr * cp },
  };
}

/**
 * The point at `offset` from `coords` in the frame of `rotation` (lib.getRelativeCoords): offset.x is forward, offset.y right,
 * offset.z up, in centimetres. `rotation` is a yaw in degrees (e.g. a player's facing) or a Rotator { pitch?, yaw, roll? }.
 */
function getRelativeCoords(coords, rotation, offset) {
  const origin = toCoords(coords);
  if (!origin) throw new TypeError("getRelativeCoords: coords must be { x, y, z } with finite numbers");
  const { forward, right, up } = axesOf(toRotation("getRelativeCoords", rotation));
  const local = toCoords(offset);
  if (!local) throw new TypeError("getRelativeCoords: offset must be { x, y, z } with finite numbers");
  const axis = key => origin[key] + forward[key] * local.x + right[key] * local.y + up[key] * local.z;
  return { x: axis("x"), y: axis("y"), z: axis("z") };
}

// ---- waitFor (lib.waitFor) ----

const WAIT_DEFAULT_TIMEOUT_MS = 1000;
const WAIT_DEFAULT_INTERVAL_MS = 50;
const WAIT_MAX_INTERVAL_MS = 60000;
const settled = value => value !== undefined && value !== null && value !== false;

/** waitFor over injected timers: setTimer(fn, ms) and now() -> ms. */
function createWaitFor({ setTimer, now }) {
  /**
   * Calls `check` now and then every `interval` ms until it returns (or resolves to) something other than undefined, null or
   * false, and resolves with that value. Rejects with check's own error, or on `timeout` ms (default 1000; false waits forever)
   * with an Error whose code is TIMEOUT and whose message is `message` when given.
   */
  return function waitFor(check, message, timeout = WAIT_DEFAULT_TIMEOUT_MS, interval = WAIT_DEFAULT_INTERVAL_MS) {
    if (typeof check !== "function") return Promise.reject(new TypeError("waitFor: check must be a function"));
    if (message !== undefined && message !== null && typeof message !== "string") return Promise.reject(new TypeError("waitFor: message must be a string"));
    if (timeout !== false && (!finite(timeout) || timeout < 0)) return Promise.reject(new TypeError("waitFor: timeout must be a number >= 0 or false"));
    if (!finite(interval) || interval < 0 || interval > WAIT_MAX_INTERVAL_MS) return Promise.reject(new TypeError("waitFor: interval must be 0..60000 ms"));
    if (typeof setTimer !== "function" || typeof now !== "function") return Promise.reject(new Error("waitFor: native API unavailable (timers)"));
    const started = now();
    return new Promise((resolve, reject) => {
      const attempt = () => {
        Promise.resolve().then(check).then(value => {
          if (settled(value)) { resolve(value); return; }
          if (timeout !== false && now() - started >= timeout) {
            const error = new Error(message || "waitFor: timed out after " + timeout + " ms");
            error.code = "TIMEOUT";
            reject(error);
            return;
          }
          setTimer(attempt, interval);
        }).catch(reject);
      };
      attempt();
    });
  };
}

// ---- Raycast from the camera (lib.raycast.fromCamera): client only ----

const RAYCAST_DEFAULT_DISTANCE = 1000; // 10 m
const RAYCAST_MAX_DISTANCE = 100000;   // 1 km; beyond what is streamed in there is no collision anyway
const TRACE_OPTIONS = Object.freeze(["channel", "objectTypes", "complex", "ignore", "ignoreSelf"]);
const NEARBY_OBJECTS_LIMIT = 100;

/**
 * runtime.side "server": worldObjects(), npcs(), characters() and players() list the live native entities;
 *   isPlayerEligible(player) (optional) keeps only some players (main.js: players in game).
 * runtime.side "client": levelObjectsNear(options) is LevelObjects.near, scheduledEntities() is World.scheduledEntities, and
 *   requestPlayers(query) asks the server for players and resolves with [{ id, coords, distance }] (createPlayerRequester).
 */
function createUtils(runtime) {
  if (!runtime || (runtime.side !== "server" && runtime.side !== "client")) throw new TypeError("createUtils: unknown runtime side");
  const server = runtime.side === "server";

  // ---- Objects ----

  function closestObjectServer(center, maxDistance) {
    const found = within(list(runtime, "worldObjects", "getClosestObject"), center, maxDistance, handle => handle?.position)[0];
    return found ? { handle: found.item, coords: found.coords, distance: found.distance } : null;
  }

  function closestObjectClient(center, maxDistance) {
    if (typeof runtime.levelObjectsNear !== "function") throw new Error("getClosestObject: native API unavailable (levelObjectsNear)");
    const radius = Math.min(maxDistance, CLIENT_MAX_RADIUS);
    // Nearest first, measured by the platform to the nearest point of each actor's bounds (0 inside them).
    const rows = runtime.levelObjectsNear({ center, radius, limit: CLIENT_SCAN_LIMIT }) || [];
    for (const info of rows) {
      const position = toCoords(info?.position);
      if (!position || typeof info.key !== "string") continue;
      const distance = finite(info.distance) ? info.distance : Math.sqrt(distanceSquared(center, position));
      if (distance > radius) continue;
      return { handle: info.key, coords: position, distance };
    }
    return null;
  }

  /** The closest object to `coords` within `maxDistance` (cm), or null. See types/utils.d.ts for what each side searches. */
  function getClosestObject(coords, maxDistance) {
    const center = checkArgs("getClosestObject", coords, maxDistance);
    return server ? closestObjectServer(center, maxDistance) : closestObjectClient(center, maxDistance);
  }

  /** Every object within `maxDistance` (cm) of `coords`, nearest first: [{ handle, coords, distance }]. Client: at most 100. */
  function getNearbyObjects(coords, maxDistance) {
    const center = checkArgs("getNearbyObjects", coords, maxDistance);
    if (server) {
      return within(list(runtime, "worldObjects", "getNearbyObjects"), center, maxDistance, handle => handle?.position)
        .map(found => ({ handle: found.item, coords: found.coords, distance: found.distance }));
    }
    if (typeof runtime.levelObjectsNear !== "function") throw new Error("getNearbyObjects: native API unavailable (levelObjectsNear)");
    const radius = Math.min(maxDistance, CLIENT_MAX_RADIUS);
    const rows = runtime.levelObjectsNear({ center, radius, limit: NEARBY_OBJECTS_LIMIT }) || [];
    return rows.flatMap(info => {
      const position = toCoords(info?.position);
      if (!position || typeof info.key !== "string") return [];
      const distance = finite(info.distance) ? info.distance : Math.sqrt(distanceSquared(center, position));
      return distance <= radius ? [{ handle: info.key, coords: position, distance }] : [];
    }).sort((a, b) => a.distance - b.distance);
  }

  // ---- Peds (never players, never beasts) ----

  function pedsWithin(name, center, maxDistance) {
    if (server) {
      // NPC and Character ids are network ids, unique across entities.
      const peds = [
        ...list(runtime, "npcs", name).map(entity => ({ entity, kind: "npc" })),
        ...list(runtime, "characters", name).map(entity => ({ entity, kind: "character" })),
      ].filter(ped => finite(ped.entity?.id));
      return within(peds, center, maxDistance, ped => ped.entity.position)
        .map(found => ({ ped: found.item.entity.id, coords: found.coords, distance: found.distance, kind: found.item.kind }));
    }
    // The game's own NPCs spawned here and not kept out by setPopulationExclusions. They have no numeric id: ped is the name.
    const peds = list(runtime, "scheduledEntities", name)
      .filter(info => info && info.spawned === true && info.excluded !== true && typeof info.name === "string");
    return within(peds, center, maxDistance, info => info.position)
      .map(found => ({ ped: found.item.name, coords: found.coords, distance: found.distance, kind: "native", type: String(found.item.type ?? "") }));
  }

  /** The closest ped to `coords` within `maxDistance` (cm, default 200 = 2.0 m), or null. */
  function getClosestPed(coords, maxDistance = DEFAULT_DISTANCE) {
    return pedsWithin("getClosestPed", checkArgs("getClosestPed", coords, maxDistance), maxDistance)[0] ?? null;
  }

  /** Every ped within `maxDistance` (cm, default 200) of `coords`, nearest first. */
  function getNearbyPeds(coords, maxDistance = DEFAULT_DISTANCE) {
    return pedsWithin("getNearbyPeds", checkArgs("getNearbyPeds", coords, maxDistance), maxDistance);
  }

  // ---- Players: synchronous on the server, a Promise answered by the server on the client ----

  function playersWithinServer(name, center, maxDistance) {
    const eligible = player => {
      if (typeof runtime.isPlayerEligible !== "function") return true;
      try { return runtime.isPlayerEligible(player) === true; } catch { return false; }
    };
    const players = list(runtime, "players", name).filter(player => finite(player?.id) && eligible(player));
    // A player's entity is its own "ped": both ids are the player's network id.
    return within(players, center, maxDistance, player => player.position)
      .map(found => ({ id: found.item.id, ped: found.item.id, coords: found.coords, distance: found.distance }));
  }

  function playersWithinClient(name, mode, center, maxDistance, includePlayer) {
    if (typeof runtime.requestPlayers !== "function") return Promise.reject(new Error(name + ": native API unavailable (requestPlayers)"));
    return Promise.resolve()
      .then(() => runtime.requestPlayers({ mode, coords: center, maxDistance, includePlayer }))
      .then(rows => (Array.isArray(rows) ? rows : []).flatMap(row => {
        const coords = toCoords(row?.coords);
        if (!coords || !finite(row.id)) return [];
        return [{ id: row.id, ped: row.id, coords, distance: finite(row.distance) ? row.distance : Math.sqrt(distanceSquared(center, coords)) }];
      }).sort((a, b) => a.distance - b.distance));
  }

  const asClosest = row => (row ? { playerId: row.id, playerPed: row.ped, playerCoords: row.coords, distance: row.distance } : null);

  /**
   * The closest player to `coords` within `maxDistance` (cm, default 200): { playerId, playerPed, playerCoords, distance } or null.
   * Server: synchronous, `includePlayer` ignored. Client: returns a Promise; without `includePlayer` the local player is left out.
   */
  function getClosestPlayer(coords, maxDistance = DEFAULT_DISTANCE, includePlayer = false) {
    if (server) {
      const center = checkArgs("getClosestPlayer", coords, maxDistance);
      checkIncludePlayer("getClosestPlayer", includePlayer);
      return asClosest(playersWithinServer("getClosestPlayer", center, maxDistance)[0]);
    }
    let center, include;
    try { center = checkArgs("getClosestPlayer", coords, maxDistance); include = checkIncludePlayer("getClosestPlayer", includePlayer); }
    catch (error) { return Promise.reject(error); }
    return playersWithinClient("getClosestPlayer", "closest", center, maxDistance, include).then(rows => asClosest(rows[0]));
  }

  /**
   * Every player within `maxDistance` (cm, default 200) of `coords`, nearest first: [{ id, ped, coords, distance }].
   * Server: synchronous, `includePlayer` ignored. Client: returns a Promise; without `includePlayer` the local player is left out.
   */
  function getNearbyPlayers(coords, maxDistance = DEFAULT_DISTANCE, includePlayer = false) {
    if (server) {
      const center = checkArgs("getNearbyPlayers", coords, maxDistance);
      checkIncludePlayer("getNearbyPlayers", includePlayer);
      return playersWithinServer("getNearbyPlayers", center, maxDistance);
    }
    let center, include;
    try { center = checkArgs("getNearbyPlayers", coords, maxDistance); include = checkIncludePlayer("getNearbyPlayers", includePlayer); }
    catch (error) { return Promise.reject(error); }
    return playersWithinClient("getNearbyPlayers", "nearby", center, maxDistance, include);
  }

  // ---- Raycast ----

  function traceOptions(options) {
    if (options === undefined) return {};
    if (!isPlainObject(options)) throw new TypeError("raycastFromCamera: options must be an object");
    const out = {};
    for (const key of Object.keys(options)) {
      if (!TRACE_OPTIONS.includes(key)) throw new TypeError("raycastFromCamera: unknown option " + key + " (allowed: " + TRACE_OPTIONS.join(", ") + ")");
      if (options[key] !== undefined) out[key] = Array.isArray(options[key]) ? [...options[key]] : options[key];
    }
    return out; // World.lineTrace validates the values themselves (TypeError)
  }

  /**
   * Traces from the game camera along its view for `maxDistance` cm (default 1000 = 10 m, at most 100000) and returns the first
   * blocking hit, or null on a miss or without a camera (menu, loading screen). Client only: the server has no world to trace.
   */
  function raycastFromCamera(maxDistance = RAYCAST_DEFAULT_DISTANCE, options) {
    if (server) throw Object.assign(new Error("raycastFromCamera: client only (the server has no world to trace)"), { code: "CLIENT_ONLY" });
    if (!finite(maxDistance) || maxDistance <= 0) throw new TypeError("raycastFromCamera: maxDistance must be a finite number > 0");
    const trace = traceOptions(options);
    if (typeof runtime.captureCamera !== "function" || typeof runtime.lineTrace !== "function") throw new Error("raycastFromCamera: native API unavailable (Camera.capture, World.lineTrace)");
    const view = runtime.captureCamera();
    const start = toCoords(view?.position);
    if (!start || !view.rotation) return null;
    const { forward } = axesOf(toRotation("raycastFromCamera", { pitch: view.rotation.pitch, yaw: view.rotation.yaw, roll: 0 }));
    const range = Math.min(maxDistance, RAYCAST_MAX_DISTANCE);
    const end = { x: start.x + forward.x * range, y: start.y + forward.y * range, z: start.z + forward.z * range };
    const hit = runtime.lineTrace(start, end, trace);
    const coords = toCoords(hit?.impactPoint) || toCoords(hit?.location);
    if (!coords) return null;
    const entity = hit.entity && typeof hit.entity.type === "string" && finite(hit.entity.id) ? { type: hit.entity.type, id: hit.entity.id } : null;
    return {
      coords,
      normal: toCoords(hit.impactNormal) || toCoords(hit.normal),
      distance: finite(hit.distance) ? hit.distance : Math.sqrt(distanceSquared(start, coords)),
      entity,
      levelObject: typeof hit.levelObject === "string" ? hit.levelObject : null,
      surface: typeof hit.surface === "string" ? hit.surface : null,
      objectType: typeof hit.objectType === "string" ? hit.objectType : null,
      start, end,
    };
  }

  const waitFor = createWaitFor({
    setTimer: runtime.setTimer ?? (typeof setTimeout === "function" ? (fn, ms) => setTimeout(fn, ms) : undefined),
    now: runtime.now ?? Date.now,
  });

  return Object.freeze({ side: runtime.side, getClosestObject, getNearbyObjects, getClosestPed, getNearbyPeds, getClosestPlayer, getNearbyPlayers,
    raycastFromCamera, getRelativeCoords, waitFor, math });
}

/**
 * Client side of the player queries: sends { requestId, mode, coords, maxDistance, includePlayer } to the server and resolves
 * with the server's rows. Rejects with an Error whose `code` is the server's reason, TIMEOUT, TOO_MANY_PENDING or STOPPED.
 */
function createPlayerRequester({ emitServer, setTimer, clearTimer, timeoutMs = PLAYER_REQUEST_TIMEOUT_MS, maxPending = PLAYER_MAX_PENDING }) {
  let nextId = 0;
  const pending = new Map();

  function request(query) {
    if (pending.size >= maxPending) return Promise.reject(codeError("TOO_MANY_PENDING"));
    do { nextId = nextId >= MAX_REQUEST_ID ? 1 : nextId + 1; } while (pending.has(nextId));
    const requestId = nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { if (pending.delete(requestId)) reject(codeError("TIMEOUT")); }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      try { emitServer(PLAYER_QUERY_EVENT, { requestId, ...query }); }
      catch (error) { pending.delete(requestId); clearTimer(timer); reject(error); }
    });
  }

  function handleResult(payload) {
    if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { return; } }
    if (!payload || typeof payload !== "object" || !Number.isInteger(payload.requestId)) return;
    const entry = pending.get(payload.requestId);
    if (!entry) return; // late answer after a timeout, or not ours
    pending.delete(payload.requestId);
    clearTimer(entry.timer);
    if (payload.ok === true && Array.isArray(payload.players)) entry.resolve(payload.players);
    else entry.reject(codeError(typeof payload.reason === "string" && /^[A-Z_]{1,32}$/.test(payload.reason) ? payload.reason : "FAILED"));
  }

  function cancelAll(code) {
    for (const [requestId, entry] of pending) { pending.delete(requestId); clearTimer(entry.timer); entry.reject(codeError(code)); }
  }

  return Object.freeze({ request, handleResult, cancelAll, pendingCount: () => pending.size });
}

const timerOf = g => (typeof g.setTimeout === "function" ? (fn, ms) => g.setTimeout(fn, ms) : undefined);
const getAll = manager => (manager && typeof manager.getAll === "function" ? () => manager.getAll() : undefined);

/** The runtime for the current side from the native globals, or null when neither side's API is present. */
function runtimeFromGlobals(g) {
  const env = g.ExecutionEnvironment;
  if (env?.isServer) {
    const worldObjects = getAll(g.WorldObjectManager);
    if (!worldObjects) return null;
    return { side: "server", worldObjects, npcs: getAll(g.NPCManager), characters: getAll(g.CharacterManager), players: getAll(g.PlayerManager),
      setTimer: timerOf(g) };
  }
  // The server also has a LevelObjects global, without near: only the client's has it.
  if (env?.isClient && g.LevelObjects && typeof g.LevelObjects.near === "function") {
    const world = g.World;
    return {
      side: "client",
      levelObjectsNear: options => g.LevelObjects.near(options),
      scheduledEntities: world && typeof world.scheduledEntities === "function" ? () => world.scheduledEntities() : undefined,
      lineTrace: world && typeof world.lineTrace === "function" ? (start, end, options) => world.lineTrace(start, end, options) : undefined,
      captureCamera: g.Camera && typeof g.Camera.capture === "function" ? () => g.Camera.capture() : undefined,
      setTimer: timerOf(g),
    };
  }
  return null;
}

if (typeof module === "object" && module && module.exports) {
  module.exports = { createUtils, createPlayerRequester, createWaitFor, runtimeFromGlobals, within, toCoords, checkArgs, math, getRelativeCoords,
    CLIENT_MAX_RADIUS, NEARBY_OBJECTS_LIMIT, RAYCAST_DEFAULT_DISTANCE, RAYCAST_MAX_DISTANCE, WAIT_DEFAULT_TIMEOUT_MS, WAIT_DEFAULT_INTERVAL_MS, CLIENT_SCAN_LIMIT, DEFAULT_DISTANCE, PLAYER_QUERY_EVENT, PLAYER_RESULT_EVENT, PLAYER_REQUEST_TIMEOUT_MS, PLAYER_MAX_PENDING };
}

// Client registration only (the server registers from server/main.js; tests require this file without the globals).
// A failure is logged, never thrown: a missing utility must not stop ms-core (errorBehavior "stop").
if (typeof Exports !== "undefined" && typeof ExecutionEnvironment !== "undefined" && ExecutionEnvironment.isClient) {
  try {
    // typeof reads, not globalThis: the runtime may provide these globals in the script's scope only.
    const runtime = runtimeFromGlobals({
      ExecutionEnvironment,
      LevelObjects: typeof LevelObjects !== "undefined" ? LevelObjects : undefined,
      World: typeof World !== "undefined" ? World : undefined,
      Camera: typeof Camera !== "undefined" ? Camera : undefined,
      setTimeout: typeof setTimeout !== "undefined" ? setTimeout : undefined,
    });
    if (!runtime) console.error("[ms-core] Utils not registered: native object API missing");
    else {
      const requester = createPlayerRequester({ emitServer: (name, payload) => Events.emitServer(name, payload), setTimer: setTimeout, clearTimer: clearTimeout });
      runtime.requestPlayers = requester.request;
      Events.on(PLAYER_RESULT_EVENT, payload => requester.handleResult(payload));
      Events.on("resourceStop", name => { if (name === "ms-core") requester.cancelAll("STOPPED"); });
      if (!Exports.register("Utils", createUtils(runtime))) console.error("[ms-core] Utils export registration failed");
    }
  } catch (error) {
    console.error("[ms-core] Utils not registered: " + (error && error.message ? error.message : String(error)));
  }
}
