"use strict";
// Client proximity points (ox_lib style lib.points, ms-core 0.11.0), the client's `Points` export:
//   const point = Exports.get("ms-core", "Points").add({ resource: "my-res", coords, distance: 300,
//     onEnter: p => Hud.showPrompt(...), onExit: p => Hud.hidePrompt(), nearby: p => { ... } });
// The local player's distance to every point is checked every `intervalMs` (250 ms) while at least one point exists. There is no
// per-frame client event in ArcaneMP: `nearby` runs on that same check, which suits Shapes and Hud prompts (they persist).
// Pure core (createPoints, injected position, level and timers) plus the registration at the bottom. UX only, never authority.

const POINT_LIMITS = Object.freeze({ intervalMs: 250, maxPoints: 2048, maxDistance: 20000 });
const POINT_RESOURCE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const pointFinite = value => typeof value === "number" && Number.isFinite(value);

function pointCoords(value) {
  if (!value || typeof value !== "object") return null;
  const { x, y, z } = value;
  return pointFinite(x) && pointFinite(y) && pointFinite(z) ? { x, y, z } : null;
}

function createPoints({ getPosition, getLevel = () => "", setTimer, clearTimer, limits = POINT_LIMITS, logger = console }) {
  const points = new Map(); // id -> internal record
  let nextId = 0, timer = null, closest = null;

  function call(record, name) {
    const fn = record.callbacks[name];
    if (typeof fn !== "function") return;
    try { fn(record.point); }
    catch (error) {
      // One log per point and callback: a broken handler must not flood the console every 250 ms.
      if (record.logged.has(name)) return;
      record.logged.add(name);
      logger.log("[ms-core] point " + record.point.id + " (" + record.point.resource + ") " + name + " failed: " + (error && (error.code || error.message) || error));
    }
  }

  function setInside(record, inside) {
    record.point.inside = inside;
    if (!inside) record.point.isClosest = false; // a point the player left is never the closest one
    call(record, inside ? "onEnter" : "onExit");
  }

  function schedule() {
    if (points.size > 0 && timer === null) timer = setTimer(tick, limits.intervalMs);
    else if (points.size === 0 && timer !== null) { clearTimer(timer); timer = null; }
  }

  function tick() {
    let position = null, level = "";
    try { position = pointCoords(getPosition()); level = String(getLevel() ?? ""); } catch { position = null; }
    // Without a pawn (loading, travel) nothing changes: the next check with a position decides.
    if (!position) return;
    let best = null;
    for (const record of [...points.values()]) {
      if (!points.has(record.point.id)) continue; // removed by a callback during this check
      const { point } = record;
      const dx = position.x - point.coords.x, dy = position.y - point.coords.y, dz = position.z - point.coords.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      point.currentDistance = distance;
      const inside = distance <= point.distance && (point.level === null || point.level === level);
      if (inside !== point.inside) setInside(record, inside);
      if (inside && points.has(point.id) && (!best || distance < best.point.currentDistance)) best = record;
    }
    if (closest && closest !== best) closest.point.isClosest = false;
    closest = best;
    if (best) best.point.isClosest = true;
    for (const record of [...points.values()]) if (record.point.inside && points.has(record.point.id)) call(record, "nearby");
  }

  function removeRecord(record) {
    if (!points.delete(record.point.id)) return false;
    record.point.isClosest = false;
    if (closest === record) closest = null;
    schedule();
    return true;
  }

  /** Adds a point. Throws TypeError on bad options; the returned point carries remove(), inside, currentDistance and isClosest. */
  function add(options) {
    if (!options || typeof options !== "object") throw new TypeError("Points.add: options must be an object");
    const coords = pointCoords(options.coords);
    if (!coords) throw new TypeError("Points.add: coords must be { x, y, z } with finite numbers");
    if (!pointFinite(options.distance) || options.distance <= 0 || options.distance > limits.maxDistance) throw new TypeError("Points.add: distance must be 0 < distance <= " + limits.maxDistance);
    if (typeof options.resource !== "string" || !POINT_RESOURCE.test(options.resource)) throw new TypeError("Points.add: resource (the calling resource's name) is required");
    if (options.level !== undefined && options.level !== null && (typeof options.level !== "string" || options.level.length > 128)) throw new TypeError("Points.add: level must be a level name");
    for (const name of ["onEnter", "onExit", "nearby"]) {
      if (options[name] !== undefined && typeof options[name] !== "function") throw new TypeError("Points.add: " + name + " must be a function");
    }
    if (points.size >= limits.maxPoints) throw Object.assign(new Error("ms-core Points: TOO_MANY_POINTS"), { code: "TOO_MANY_POINTS" });
    const id = ++nextId;
    const point = {
      id, coords, distance: options.distance, resource: options.resource, level: options.level ?? null,
      data: options.data === undefined ? null : options.data,
      inside: false, currentDistance: null, isClosest: false,
      remove: () => removeRecord(record),
    };
    const record = { point, callbacks: { onEnter: options.onEnter, onExit: options.onExit, nearby: options.nearby }, logged: new Set() };
    points.set(id, record);
    schedule();
    return point;
  }

  function remove(pointOrId) {
    const id = typeof pointOrId === "number" ? pointOrId : pointOrId?.id;
    const record = points.get(id);
    return record ? removeRecord(record) : false;
  }

  /** A stopping resource's points go away without calling back into it. */
  function resourceStopped(resourceName) {
    for (const record of [...points.values()]) if (record.point.resource === resourceName) removeRecord(record);
  }

  function stop() {
    points.clear(); closest = null;
    if (timer !== null) { clearTimer(timer); timer = null; }
  }

  const api = Object.freeze({
    add, remove,
    /** The nearest point the player is inside, or null. */
    getClosest: () => (closest ? closest.point : null),
    count: () => points.size,
  });
  return Object.freeze({ api, tick, resourceStopped, stop, running: () => timer !== null });
}

if (typeof module === "object" && module && module.exports) {
  module.exports = { createPoints, POINT_LIMITS };
}

// Registration inside the ArcaneMP client only (tests require this file without the globals). Logged, never thrown.
if (typeof Exports !== "undefined" && typeof LocalPlayer !== "undefined" && typeof Events !== "undefined") {
  try {
    const points = createPoints({
      getPosition: () => LocalPlayer.getPosition(),
      getLevel: () => (typeof World !== "undefined" && typeof World.currentLevelName === "function" ? World.currentLevelName() : ""),
      setTimer: (fn, ms) => setInterval(fn, ms), clearTimer: id => clearInterval(id),
    });
    Events.on("resourceStop", name => { if (name === "ms-core") points.stop(); else points.resourceStopped(name); });
    if (!Exports.register("Points", points.api)) console.log("[ms-core] Points export registration failed");
  } catch (error) {
    console.log("[ms-core] Points not registered: " + (error && error.message ? error.message : String(error)));
  }
}
