"use strict";

// Service core of ms-inventory (STORY-04.02; plan 4.4, 4.7 and 4.12 / 4.13 rulings 1, 2 and 4). Pure and injected like controller.js: the repository,
// ms-core / ms-character views, the lazy Hud, the clock, the item definitions and both senders are parameters, so only main.js touches
// ArcaneMP globals. It owns
//   - the registry of in-memory inventories (the authority; the database is only durability) with deduplicated loads,
//   - atomic synchronous mutations built on container.js (moveItem / add / remove / setMetadata / setDurability): validate -> hooks ->
//     apply -> bump every touched `rev` -> mark dirty -> emit updates, with NO await anywhere in that sequence,
//   - revisions (`rev`, in memory, +1 per mutation of an inventory; equipment shares the player inventory's rev) and slot locks,
//   - the open / close state of each player's inventory UI (client events open, close, move, secondary:close), the HUD hide / give-back
//     (D22, ruling 4: a server call, exactly once on every close path) and the opened / update / closed messages.
// Every refusal is { ok: false, code, reason }: `code` a service code of server/codes.js (the controller maps it to the wire code, so
// REVISION_CONFLICT / SLOT_LOCKED reach the page as STALE and TOO_HEAVY as WEIGHT), `reason` a short name for the log. Nothing here ever
// puts a metadata value, a payload or a player identity in a log line or in a client message.
//
// STORY-04.05 added to this file only: the `fit` and `seed` options of loadInventory and the `onChange` observer of every committed
// mutation (lifecycle.js reads it to feed the HUD with the galleons).
//
// STORY-04.15 added: the optional `toRev` of a move between two inventories (the destination rev the client saw) and `transaction`, several
// mutations as one atomic synchronous step (death and drops build on it). `transaction` is internal: it is NOT part of the frozen export.
//
// STORY-04.11 added the drop seams: the optional `ground` ({ slots, drop(request) }, drops.js) that makes the empty secondary the Ground and
// turns a move into it into a new drop, the `drop` veto hook of a move into a drop, `discard` (an emptied or expired drop leaves memory at
// once and its row is deleted by the next flush, `persistence.markDeleted` / `isDeleting`), `setDropPosition` and `log` (`persistence.log`).
//
// STORY-04.17 added the optional `persistence.link(keys)`, called by every commit that touched two or more inventories (see commit()).
//
// STORY-04.23 (SEC-04) added the optional `audit` of a secondary descriptor: a move that takes an item out of, or puts one into, an audited
// secondary (the admin view of /viewinv, a search) queues one `log` row per stack that crossed, in the same synchronous step as the move.
//
// STORY-04.12 added `secondaryOf` and made closeSecondary run the new secondary's guard and `open` hook (stashes.js picks stashes and backpacks).
//
// NOT here (leave the documented seams): hooks and the frozen Inventory export (04.03: `hooks`), the flush, the degraded mode and
// VERSION_CONFLICT (04.04: `persistence`, snapshotDirty / markFlushed), the player lifecycle, prepare and the starter kit (04.05:
// loadInventory + attachPlayer / detachPlayer), use / give / search / drops / stashes (04.07..04.12: lockSlot, move, withLoaded,
// `selectSecondary`). Persistence is an INTERLOCK: without an injected `persistence` the service is not operational and every mutation
// answers NOT_READY, so a build that has no flush yet can never accept a change it would then lose.

const { createContainer, moveItem, checkpoint, ContainerError } = require("./container");
const rules = require("./rules");
const { GEAR_SLOTS } = require("./items");
const { isServiceCode, isUseEndReason, toWire } = require("./codes");

const HUD_OWNER = "ms-inventory";
const UNLOAD_IDLE_MS = 5 * 60 * 1000; // plan 4.7: a stash / container / drop with no viewer for 5 min and not dirty is unloaded
const LOG_THROTTLE_MS = 60 * 1000;
const LABEL_MAX = 128;
const TRANSACTION_MAX_STEPS = 1000; // the largest grid (container.js SLOTS_MAX): emptying a whole inventory fits in one transaction
const TRANSACTION_OPS = Object.freeze(["move", "add", "remove"]);
const WIRE_KINDS = Object.freeze(["ground", "stash", "container", "search"]); // what the page calls a secondary (contract.js SECONDARY_KINDS)
const WIRE_KEY_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,95}$/i; // a selector's optional public key of a secondary (STORY-04.09)
const AUDIT_ACTION_PATTERN = /^[a-z][a-z0-9_]{0,31}$/; // the repository's own action pattern (a row that fails it is dropped by the flush)
const AUDIT_DETAILS_MAX_BYTES = 256; // the selector's fixed details; the log row keeps 2 KB, a move adds two short words
const DECIMAL_ID = /^[1-9][0-9]{0,18}$/;

const BIG = "[1-9][0-9]{0,18}";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Inventory keys (plan 3.1) and the container kind each one must hold. Keys come from the server only; the check is defence in depth.
const KEY_PATTERNS = Object.freeze([
  ["player", new RegExp(`^char:${BIG}$`)],
  ["stash", new RegExp(`^stash:[a-z0-9][a-z0-9_-]{0,47}(?::char:${BIG})?$`)],
  ["container", new RegExp(`^container:${UUID}$`, "i")],
  ["drop", new RegExp(`^drop:${UUID}$`, "i")],
]);
const kindOfKey = key => (typeof key === "string" && key.length <= 96 ? (KEY_PATTERNS.find(([, pattern]) => pattern.test(key)) || [null])[0] : null);

// Why an inventory closed, as the service code (or use-end reason) the wire reason is derived from. The wire never carries the internal name.
const CLOSE_REASONS = Object.freeze({
  CLIENT: "ACCESS_DENIED", DEAD: "DEAD", SESSION_END: "SESSION_MISMATCH", DISCONNECT: "SESSION_MISMATCH", STOPPED: "NOT_READY",
  TOO_FAR: "TOO_FAR", ACCESS_DENIED: "ACCESS_DENIED", DATABASE_UNAVAILABLE: "DATABASE_UNAVAILABLE",
});
function wireCloseReason(reason) {
  const mapped = Object.prototype.hasOwnProperty.call(CLOSE_REASONS, reason) ? CLOSE_REASONS[reason] : CLOSE_REASONS.CLIENT;
  return isUseEndReason(mapped) ? mapped : toWire(mapped);
}

const fail = (code, reason, extra) => (extra === undefined ? { ok: false, code, reason } : { ok: false, code, reason, ...extra });
const isUnavailable = error => Boolean(error) && (error.code === "SQL_UNAVAILABLE" || ["NOT_READY", "CONNECTION", "TIMEOUT"].includes(error.kind));
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const slotText = slot => String(slot);

function createInventoryService(deps = {}) {
  const { repository, core, characters, getDefinition: lookup, clock, send, emit, persistence = null, hooks = null, selectSecondary = null, onChange = null, ground = null, logger = console } = deps;
  if (!repository || typeof repository.loadByKey !== "function") throw new TypeError("repository.loadByKey must be a function");
  if (!core || !core.Users || typeof core.Users.get !== "function" || typeof core.Users.isReady !== "function") throw new TypeError("core.Users.get and isReady must be functions");
  if (!characters || typeof characters.isPlaying !== "function" || typeof characters.getSelected !== "function") throw new TypeError("characters.isPlaying and getSelected must be functions");
  for (const [name, fn] of [["getDefinition", lookup], ["clock", clock], ["send", send], ["emit", emit]]) if (typeof fn !== "function") throw new TypeError(`${name} must be a function`);
  if (deps.hud !== undefined && deps.hud !== null && typeof deps.hud !== "function") throw new TypeError("hud must be a function returning the Hud export or null");
  if (persistence !== null && (!isPlain(persistence) || typeof persistence.markDirty !== "function")) throw new TypeError("persistence.markDirty must be a function");
  if (persistence !== null && persistence.link !== undefined && typeof persistence.link !== "function") throw new TypeError("persistence.link must be a function");
  if (hooks !== null && (!isPlain(hooks) || typeof hooks.check !== "function")) throw new TypeError("hooks.check must be a function");
  if (selectSecondary !== null && typeof selectSecondary !== "function") throw new TypeError("selectSecondary must be a function");
  if (onChange !== null && typeof onChange !== "function") throw new TypeError("onChange must be a function");
  if (ground !== null && (!isPlain(ground) || typeof ground.drop !== "function" || !isInt(ground.slots, 1, 1000))) throw new TypeError("ground must be { slots, drop }");
  const getHud = typeof deps.hud === "function" ? deps.hud : () => null;

  const registry = new Map(); // inventory key -> entry
  const byContainer = new WeakMap(); // container handle -> entry
  const loads = new Map(); // inventory key -> in-flight load promise (deduplicated)
  const players = new Map(); // playerId -> record of the attached player
  const lastLog = new Map(); // label -> clock of the last throttled line
  let tokenSeq = 0;
  let stopped = false;

  const getDefinition = name => lookup(name);

  // ---- logging and best-effort side effects (never throw into a mutation) ----

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break the service */ }
  }
  const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled(label, `[ms-inventory] ${label} failed: ${codeOf(error)}`); return undefined; }
  }
  const deliver = (rec, event, body) => safely("send " + event, () => send(rec.playerId, "ms-inventory:" + event, body));

  // ---- sessions ----

  // The ms-core session `sessionId` of `playerId` is the live one, ready, the player is in game and (when given) plays `characterId`.
  function sessionAlive(playerId, sessionId, characterId) {
    try {
      const session = core.Users.get(playerId);
      if (!session || session.sessionId !== sessionId || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return false;
      if (characterId === undefined) return true;
      const selected = characters.getSelected(playerId);
      return Boolean(selected) && selected.characterId === characterId;
    } catch { return false; }
  }

  // The attached record of a player, only when the session still is the one it was attached for (player ids are reused). A record whose
  // session ended without its event is detached here, so its HUD hide is still given back.
  function recordFor(playerId, sessionId) {
    const rec = players.get(playerId);
    if (!rec || rec.sessionId !== sessionId) return null;
    if (!sessionAlive(playerId, sessionId, rec.characterId) || registry.get(rec.key) !== rec.entry) { detach(rec, "SESSION_END"); return null; }
    return rec;
  }
  // Still the same attachment, same open attempt and a live session: the guard every async step of open / secondary:close re-checks.
  const current = (rec, ticket) => players.get(rec.playerId) === rec && rec.ticket === ticket && sessionAlive(rec.playerId, rec.sessionId, rec.characterId) && registry.get(rec.key) === rec.entry;

  // ---- loading and registry ----

  function buildContainer(kind, row, spec) {
    const source = row !== null ? row : { slots: spec.slots, maxWeight: spec.maxWeight, items: [], equipment: null };
    return createContainer({ kind, slots: source.slots, maxWeight: source.maxWeight, items: source.items, equipment: source.equipment, allow: spec.allow, deny: spec.deny, getDefinition, now: clock });
  }

  // Loads (or creates) the inventory `key` into the registry. `spec`: { create?: bool, slots, maxWeight, allow?, deny?, characterId?, areaId?,
  // virtualWorld?, position?, expiresAt? }; the stored row wins over the spec when it exists (spec only sizes a new inventory).
  // Concurrent callers share ONE promise (the first caller's spec is the one used). Resolves { ok: true, key, token, created } or a refusal; it
  // never rejects. A stored document the container model rejects is refused: INTERNAL_ERROR with reason CONTAINER_INVALID and `detail` (the
  // ContainerError reason), logged once. STORY-04.05 options:
  //   fit   true: `slots` / `maxWeight` of the spec are the CONFIGURED capacity and a stored inventory follows them. The weight limit becomes the
  //         spec's; the slot count becomes max(spec.slots, highest occupied slot), so no row is ever dropped. That is also the one repair made: a
  //         stored row in a slot above the stored slot count is kept by widening the grid (logged), never deleted. Any other invalid document
  //         is still refused. A changed size marks the inventory dirty, so the next flush stores it.
  //   seed  function(container) -> { ok: true }; runs ONCE, synchronously, on a brand-new container before it is registered, so what it adds
  //         is created in the same step as the inventory (the starter kit: one flush stores both or neither). A refusal or a throw fails the
  //         load (INTERNAL_ERROR, reason SEED_FAILED) and nothing is registered. Never called for a stored inventory.
  // A caller must re-check the session after the await, then use isLoaded(key, token).
  function loadInventory(key, spec = {}) {
    const kind = kindOfKey(key);
    if (kind === null || !isPlain(spec) || (spec.seed !== undefined && typeof spec.seed !== "function")) return Promise.resolve(fail("INVALID_INPUT", "KEY"));
    const present = registry.get(key);
    if (present) return Promise.resolve({ ok: true, key, token: present.token, created: false });
    if (stopped) return Promise.resolve(fail("NOT_READY", "STOPPED"));
    // A discarded drop whose row still waits for its DELETE would come back with items that already moved on.
    if (persistence && typeof persistence.isDeleting === "function" && persistence.isDeleting(key)) return Promise.resolve(fail("UNKNOWN_INVENTORY", "DELETED"));
    let pending = loads.get(key);
    if (!pending) {
      pending = readAndRegister(key, kind, spec)
        .catch(error => { logThrottled("load " + key, `[ms-inventory] loading ${key} crashed: ${codeOf(error)}`); return fail("INTERNAL_ERROR", "LOAD"); })
        .finally(() => loads.delete(key));
      loads.set(key, pending);
    }
    return pending;
  }

  async function readAndRegister(key, kind, spec) {
    let row;
    try { row = await repository.loadByKey(key); }
    catch (error) {
      if (isUnavailable(error)) return fail("DATABASE_UNAVAILABLE", "LOAD");
      logThrottled("load " + key, `[ms-inventory] loading ${key} failed: ${codeOf(error)}`);
      return fail("INTERNAL_ERROR", "LOAD");
    }
    if (stopped) return fail("NOT_READY", "STOPPED");
    const present = registry.get(key);
    if (present) return { ok: true, key, token: present.token, created: false };
    if (row !== null && row !== undefined && row.kind !== kind) { logThrottled("kind " + key, `[ms-inventory] ${key} is stored with another kind`); return fail("INTERNAL_ERROR", "KIND_MISMATCH"); }
    const stored = row === undefined ? null : row;
    if (stored === null && spec.create !== true) return fail("UNKNOWN_INVENTORY", "MISSING");
    const characterId = kind === "player" ? key.slice("char:".length) : (stored ? stored.characterId : spec.characterId) ?? null;
    if (kind === "player" && stored !== null && stored.characterId !== null && stored.characterId !== undefined && String(stored.characterId) !== characterId) {
      logThrottled("owner " + key, `[ms-inventory] ${key} is stored for another character`);
      return fail("INTERNAL_ERROR", "OWNER_MISMATCH");
    }
    let sized = stored;
    let resized = false;
    if (stored !== null && spec.fit === true && isInt(spec.slots, 1, 1000) && isInt(spec.maxWeight, 1, 2147483647)) {
      const highest = Array.isArray(stored.items) ? stored.items.reduce((top, row) => (row !== null && typeof row === "object" && isInt(row.slot, 1, 1000) && row.slot > top ? row.slot : top), 0) : 0;
      const slots = Math.max(spec.slots, highest);
      if (highest > stored.slots) logThrottled("widen " + key, `[ms-inventory] ${key} had an item above its stored slot count; the grid was widened to ${slots} slots and nothing was dropped`);
      if (slots !== stored.slots || spec.maxWeight !== stored.maxWeight) { sized = { ...stored, slots, maxWeight: spec.maxWeight }; resized = true; }
    }
    let container;
    let seeding = false;
    try {
      container = buildContainer(kind, sized, spec);
      if (stored === null && typeof spec.seed === "function") {
        seeding = true;
        const seeded = spec.seed(container);
        if (!seeded || seeded.ok !== true) { logThrottled("seed " + key, `[ms-inventory] seeding the new inventory ${key} was refused: ${(seeded && typeof seeded.code === "string" && seeded.code) || "UNKNOWN"}`); return fail("INTERNAL_ERROR", "SEED_FAILED"); }
        seeding = false;
      }
    } catch (error) {
      if (seeding) { logThrottled("seed " + key, `[ms-inventory] seeding the new inventory ${key} failed: ${codeOf(error)}`); return fail("INTERNAL_ERROR", "SEED_FAILED"); }
      if (error instanceof ContainerError) {
        logThrottled("invalid " + key, `[ms-inventory] stored document of ${key} is invalid: ${error.reason}`);
        return fail("INTERNAL_ERROR", "CONTAINER_INVALID", { detail: error.reason });
      }
      logThrottled("build " + key, `[ms-inventory] building ${key} failed: ${codeOf(error)}`);
      return fail("INTERNAL_ERROR", "BUILD");
    }
    const entry = {
      key, kind, container, token: ++tokenSeq, rev: 1, characterId,
      dbId: stored ? stored.id : null, version: stored ? stored.version : 0, isNew: stored === null, dirty: stored === null || resized,
      areaId: stored ? stored.areaId : spec.areaId ?? null, virtualWorld: stored ? stored.virtualWorld : spec.virtualWorld ?? null,
      position: stored ? stored.position : spec.position ?? null, expiresAt: stored ? stored.expiresAt : spec.expiresAt ?? null,
      viewers: new Map(), locks: new Map(), idleSince: clock(),
    };
    registry.set(key, entry);
    byContainer.set(container, entry);
    if (entry.dirty) nudge(entry);
    return { ok: true, key, token: entry.token, created: stored === null };
  }

  const isLoaded = (key, token) => registry.get(key)?.token === token;

  // Unloads `key`. Refused while someone views it, a slot is locked, a load of the same key is running, or it is dirty (the final flush comes
  // first); `force` skips the viewer / lock / dirty checks for a caller that already flushed and closed everything.
  function unloadInventory(key, { force = false } = {}) {
    const entry = registry.get(key);
    if (!entry) return { ok: true, unloaded: false };
    if (!force && (entry.viewers.size > 0 || entry.locks.size > 0 || entry.dirty)) return fail("BUSY", entry.dirty ? "DIRTY" : "IN_USE");
    registry.delete(key);
    return { ok: true, unloaded: true };
  }

  // Plan 4.7: a stash / container / drop with no viewer for 5 minutes and not dirty leaves memory. A player inventory is unloaded only by the lifecycle.
  function sweep() {
    const at = clock();
    const gone = [];
    for (const entry of [...registry.values()]) {
      if (entry.kind === "player" || entry.viewers.size > 0 || entry.locks.size > 0 || entry.dirty || entry.idleSince === null) continue;
      if (at - entry.idleSince >= UNLOAD_IDLE_MS) { registry.delete(entry.key); gone.push(entry.key); }
    }
    return gone;
  }

  // The pattern every async path uses (plan 4.7): load what is not in memory, then re-validate AFTER the await, then run `fn` synchronously.
  // `specs`: [{ key, spec? }]. `session`: { playerId, sessionId, characterId? } that must still be live, or omitted. Resolves fn's result, or a
  // refusal (SESSION_MISMATCH when the session ended during the load, UNKNOWN_INVENTORY when an inventory left memory meanwhile).
  async function withLoaded(specs, session, fn) {
    if (!Array.isArray(specs) || typeof fn !== "function") return fail("INVALID_INPUT", "WITH_LOADED");
    const tokens = [];
    for (const { key, spec } of specs) {
      const loaded = await loadInventory(key, spec);
      if (!loaded.ok) return loaded;
      tokens.push([key, loaded.token]);
    }
    if (stopped) return fail("NOT_READY", "STOPPED");
    if (session && !sessionAlive(session.playerId, session.sessionId, session.characterId)) return fail("SESSION_MISMATCH", "AFTER_LOAD");
    for (const [key, token] of tokens) if (!isLoaded(key, token)) return fail("UNKNOWN_INVENTORY", "UNLOADED");
    return fn();
  }

  // ---- drops (STORY-04.11) ----

  // Removes a drop that was emptied or expired: it leaves memory at once (nothing can be moved into it any more), its viewers get the Ground
  // back and its row is queued for deletion in the next flush transaction. Synchronous, so it shares the transaction of the emptying move.
  function discard(key) {
    const entry = registry.get(key);
    if (!entry) return { ok: true, discarded: false };
    if (entry.kind !== "drop") return fail("INVALID_INPUT", "NOT_A_DROP");
    if (!persistence || typeof persistence.markDeleted !== "function") return fail("NOT_READY", "NO_DELETE");
    registry.delete(key);
    safely("markDeleted", () => persistence.markDeleted({ key, id: entry.dbId, version: entry.version }));
    for (const playerId of [...entry.viewers.keys()]) {
      entry.viewers.delete(playerId);
      const rec = players.get(playerId);
      if (!rec || !rec.secondary || rec.secondary.entry !== entry) continue;
      rec.secondary = null;
      if (!sessionAlive(rec.playerId, rec.sessionId, rec.characterId)) detach(rec, "SESSION_END");
      else if (rec.open) sendOpened(rec);
    }
    return { ok: true, discarded: true };
  }

  // The settled position of a drop that has not been written yet (the repository writes a position only when it creates the row).
  function setDropPosition(key, position) {
    const entry = registry.get(key);
    if (!entry || entry.kind !== "drop" || !entry.isNew || !position) return false;
    entry.position = { x: position.x, y: position.y, z: position.z };
    return true;
  }

  // The audit seam of the persistence (`flush.log`): the row travels in the next flush transaction.
  function log(row) {
    if (!persistence || typeof persistence.log !== "function") return false;
    return safely("log", () => persistence.log(row)) === true;
  }

  // ---- revisions, dirty marks and update messages (synchronous) ----

  function nudge(entry) { if (persistence) safely("markDirty", () => persistence.markDirty(entry.key)); }
  const itemAt = (entry, slot) => { const row = entry.container.get(slot); return row === null ? null : { name: row.name, count: row.count, metadata: row.metadata }; };

  // `touched`: Map<entry, Set<slot>>. Bumps each rev once, marks dirty, then tells every viewer. Called only by the mutation functions below.
  // STORY-04.17: a commit that touched two or more inventories (a move between two inventories, a transaction) tells the persistence they
  // changed together (`persistence.link`), so the flush writes them in one transaction or not at all. Only an applied mutation gets here.
  function commit(touched) {
    for (const entry of touched.keys()) { entry.rev += 1; entry.dirty = true; entry.idleSince = null; }
    if (touched.size > 1 && persistence && typeof persistence.link === "function") safely("link", () => persistence.link([...touched.keys()].map(entry => entry.key)));
    for (const entry of touched.keys()) nudge(entry);
    for (const [entry, slots] of touched) publish(entry, slots);
    // 04.05: tell the lifecycle which inventories changed (it feeds the HUD with the galleons). Best effort, after the viewers heard it.
    if (onChange) safely("onChange", () => onChange([...touched.keys()].map(entry => ({ key: entry.key, kind: entry.kind, characterId: entry.characterId }))));
  }
  function touchedFrom(result) {
    const touched = new Map();
    for (const { container, slot } of result.changed) {
      const entry = byContainer.get(container);
      if (!entry) continue;
      if (!touched.has(entry)) touched.set(entry, new Set());
      touched.get(entry).add(slot);
    }
    return touched;
  }
  // Numeric grid slots ascending, then gear slots in the constant's order.
  const orderSlots = slots => [...slots].sort((a, b) => (typeof a === "number" && typeof b === "number" ? a - b : typeof a === "number" ? -1 : typeof b === "number" ? 1 : GEAR_SLOTS.indexOf(a) - GEAR_SLOTS.indexOf(b)));

  // The owner sees grid changes as inv "player" and worn-gear changes as inv "equipment" (same rev: equipment shares the player's); a viewer of
  // it as a secondary sees grid changes as inv "secondary" and always gets the new rev, even when only worn gear changed, so its next move is not STALE.
  function publish(entry, slots) {
    const ordered = orderSlots(slots);
    const grid = ordered.filter(slot => typeof slot === "number").map(slot => ({ slot, item: itemAt(entry, slot) }));
    const worn = ordered.filter(slot => typeof slot === "string").map(slot => ({ slot, item: itemAt(entry, slot) }));
    for (const [playerId, role] of [...entry.viewers]) {
      const rec = players.get(playerId);
      if (!rec) { entry.viewers.delete(playerId); continue; }
      if (!sessionAlive(rec.playerId, rec.sessionId, rec.characterId)) { detach(rec, "SESSION_END"); continue; }
      if (role === "owner") {
        if (grid.length > 0) deliver(rec, "update", { inv: "player", rev: entry.rev, slots: grid });
        if (worn.length > 0) deliver(rec, "update", { inv: "equipment", rev: entry.rev, slots: worn });
      } else deliver(rec, "update", { inv: "secondary", rev: entry.rev, slots: grid });
    }
  }

  // ---- gates shared by every mutation ----

  // The persistence interlock and, once 04.04 plugs it in, the degraded mode: `persistence.writable(keys)` may answer a code (DATABASE_UNAVAILABLE).
  function writeRefusal(entries) {
    if (stopped || !persistence) return "NOT_READY";
    if (typeof persistence.writable === "function") {
      try {
        const code = persistence.writable(entries.map(entry => entry.key));
        if (code) return isServiceCode(code) ? code : "DATABASE_UNAVAILABLE";
      } catch { return "DATABASE_UNAVAILABLE"; }
    }
    return null;
  }
  // Synchronous veto hooks (04.03): only an explicit `false` vetoes; a throw is a veto, logged throttled.
  function vetoed(event, ctx) {
    if (!hooks) return false;
    try { return hooks.check(event, ctx) === false; }
    catch (error) { logThrottled("hook " + event, `[ms-inventory] a ${event} hook threw: ${codeOf(error)}; the action was vetoed`); return true; }
  }
  const isLocked = (entry, slot) => entry.locks.has(slotText(slot));
  const revisionRefusal = (entry, expectedRev, reason = "REV") => (expectedRev !== undefined && expectedRev !== entry.rev ? fail("REVISION_CONFLICT", reason) : null);

  // ---- slot locks (04.07 locks a slot under an async use handler) ----

  // Locks one slot (a grid slot or a gear slot name). Resolves { ok: true, release() } (idempotent; a no-op once the inventory was unloaded and
  // reloaded) or SLOT_LOCKED. While locked, moves touching the slot, add / remove / metadata changes on it and unloading are refused.
  function lockSlot(key, slot) {
    const entry = registry.get(key);
    if (!entry) return fail("UNKNOWN_INVENTORY", "NOT_LOADED");
    if (!(isInt(slot, 1, entry.container.slots) || (entry.container.hasEquipment && rules.isGearSlot(slot)))) return fail("INVALID_INPUT", "SLOT");
    const id = slotText(slot);
    if (entry.locks.has(id)) return fail("SLOT_LOCKED", "LOCKED");
    const owner = {};
    entry.locks.set(id, owner);
    return { ok: true, release() { if (entry.locks.get(id) === owner) entry.locks.delete(id); } };
  }
  const isSlotLocked = (key, slot) => { const entry = registry.get(key); return Boolean(entry) && isLocked(entry, slot); };

  // ---- synchronous atomic mutations over loaded inventories (the primitives 04.03, 04.07..04.12 build on) ----
  // Options common to all: { expectedRev } (REVISION_CONFLICT when the inventory moved on). `event` is the veto-hook event (04.03), null for none.
  // The hook runs after the cheap checks (gate, revision, locks) and before the container validates and applies, so it can only veto a request.

  // A single-inventory request: { entry (undefined when not loaded), event (veto hook, null for none), ctx (hook context), slots (whose lock
  // refuses it), options ({ expectedRev }), run (the container change) }. applyRequest runs the checks and the container change WITHOUT the
  // commit (no rev bump, no dirty mark, no message): a single operation commits at once, a transaction step leaves that to the transaction.
  function applyRequest({ entry, event, ctx, slots, options, run }) {
    if (!entry) return fail("UNKNOWN_INVENTORY", "NOT_LOADED");
    const refused = writeRefusal([entry]);
    if (refused) return fail(refused, "WRITE_GATE");
    const stale = revisionRefusal(entry, options.expectedRev);
    if (stale) return stale;
    if (slots.some(slot => isLocked(entry, slot))) return fail("SLOT_LOCKED", "LOCKED");
    if (event !== null && vetoed(event, { ...ctx, key: entry.key })) return fail("VETOED", "HOOK");
    return run(entry.container);
  }
  function mutateOne(request) {
    const result = applyRequest(request);
    if (!result.ok) return result;
    commit(touchedFrom(result));
    return { ...result, rev: request.entry.rev };
  }

  // Creates `count` units (the plan's "create"). A forced `slot` must be free of locks; without one, a locked stack of the same item blocks the
  // add (it could be topped up), the conservative reading of "a slot under a use handler is locked".
  function addRequest(key, name, count, metadata, slot, options) {
    const entry = registry.get(key);
    const same = entry ? [...entry.locks.keys()].filter(id => entry.container.get(Number(id))?.name === name).map(Number) : [];
    return { entry, event: "create", ctx: { name, count, slot }, slots: slot !== undefined ? [slot] : same, options, run: container => container.add(name, count, metadata, slot) };
  }
  // Removes `count` units (the plan's "remove"); `options`: { slot?, metadata?, expectedRev? }. A locked row among the candidates is SLOT_LOCKED.
  function removeRequest(key, name, count, options) {
    const entry = registry.get(key);
    const candidates = entry ? entry.container.search(name, options.metadata).map(row => row.slot).filter(slot => options.slot === undefined || slot === options.slot) : [];
    return { entry, event: "remove", ctx: { name, count, slot: options.slot }, slots: candidates, options, run: container => container.remove(name, count, { slot: options.slot, metadata: options.metadata }) };
  }
  const add = (key, name, count, metadata, slot, options = {}) => mutateOne(addRequest(key, name, count, metadata, slot, options));
  const remove = (key, name, count, options = {}) => mutateOne(removeRequest(key, name, count, options));
  function setMetadata(key, slot, metadata, options = {}) {
    return mutateOne({ entry: registry.get(key), event: null, ctx: { slot }, slots: [slot], options, run: container => container.setMetadata(slot, metadata) });
  }
  function setDurability(key, slot, value, options = {}) {
    return mutateOne({ entry: registry.get(key), event: null, ctx: { slot }, slots: [slot], options, run: container => container.setDurability(slot, value) });
  }

  // The checks and the container change of a move, WITHOUT the commit (see applyRequest). `options.toRev` (04.15): the destination rev the
  // caller saw; checked only when source and destination are two inventories (player and equipment share one rev, so that is one check).
  function applyMove(from, to, count, options) {
    const src = registry.get(from?.key);
    const dst = registry.get(to?.key);
    if (!src || !dst) return fail("UNKNOWN_INVENTORY", "NOT_LOADED");
    const refused = writeRefusal(src === dst ? [src] : [src, dst]);
    if (refused) return fail(refused, "WRITE_GATE");
    const stale = revisionRefusal(src, options.expectedRev) || (src !== dst ? revisionRefusal(dst, options.toRev, "TO_REV") : null);
    if (stale) return stale;
    if (isLocked(src, from.slot) || isLocked(dst, to.slot)) return fail("SLOT_LOCKED", "LOCKED");
    const row = src.container.get(from.slot);
    const wearing = typeof from.slot === "string" || typeof to.slot === "string";
    if (row !== null && vetoed(wearing ? "equip" : "move", { playerId: options.playerId, name: row.name, count, from: { key: src.key, slot: from.slot }, to: { key: dst.key, slot: to.slot } })) return fail("VETOED", "HOOK");
    return moveItem({ container: src.container, slot: from.slot }, { container: dst.container, slot: to.slot }, count);
  }

  // The multi-inventory move: `from` and `to` are { key, slot } (slot a grid number or a gear slot name), possibly of two different inventories;
  // both change, both revs rise, both are marked dirty, both viewers hear it, all in this one synchronous call. options: { expectedRev (checked
  // against the SOURCE inventory), toRev? (against the DESTINATION when it is another inventory), playerId (hook context) }. This is what a
  // client move, a give (04.08) and a drop (04.11) are made of.
  function move(from, to, count, options = {}) {
    const src = registry.get(from?.key);
    const result = applyMove(from, to, count, options);
    if (!result.ok) return result;
    commit(touchedFrom(result));
    return { ok: true, op: result.op, rev: src.rev };
  }

  // ---- transaction (STORY-04.15): several mutations as ONE atomic synchronous step. Internal: not part of the frozen Inventory export. ----
  // transaction(steps, options?) with `steps` 1..TRANSACTION_MAX_STEPS of
  //   { op: "move",   from: { key, slot }, to: { key, slot }, count, expectedRev?, toRev?, playerId? }
  //   { op: "add",    key, name, count, metadata?, slot?, expectedRev? }
  //   { op: "remove", key, name, count, slot?, metadata?, expectedRev? }
  // and `options` { playerId? } (the hook context of the move steps that do not name one). Every step runs the exact checks of its single
  // operation (write gate, revisions against the revs BEFORE the transaction, slot locks, its veto hook, unknown items and every container
  // rule) against the state the previous steps left; the result stays only when all steps succeed. Then each touched inventory bumps its rev
  // once, is marked dirty once and its viewers hear one update (the coalesced flush writes them together); onChange is told once.
  // A refusal changes nothing (content, rev, dirty mark, message, event): { ok: false, code, reason, step } with `step` the 1-based index of
  // the failing step, or null when the transaction as a whole is refused (malformed list: INVALID_INPUT; called from inside a veto hook or
  // from inside another transaction: BUSY). Success: { ok: true, steps: [{ op, action | added | removed }], revs: { <key>: rev } }.
  // Implementation: each step applies at once to the containers, which were checkpointed before their first change; any refusal (or throw)
  // restores every checkpoint. No await anywhere, so no other caller can see the intermediate state.
  let transacting = false;
  function hooksRunning() {
    if (!hooks || typeof hooks.running !== "function") return false;
    try { return hooks.running() === true; } catch { return true; }
  }
  function malformedStep(step) {
    if (!isPlain(step) || !TRANSACTION_OPS.includes(step.op)) return true;
    return step.op === "move" ? !isPlain(step.from) || !isPlain(step.to) : typeof step.key !== "string";
  }
  // Entries a step may change (loaded ones only: an unknown key makes the step refuse before it changes anything).
  const stepEntries = step => (step.op === "move" ? [registry.get(step.from.key), registry.get(step.to.key)] : [registry.get(step.key)]).filter(Boolean);
  function applyStep(step, defaults) {
    if (step.op === "move") return applyMove(step.from, step.to, step.count, { expectedRev: step.expectedRev, toRev: step.toRev, playerId: step.playerId ?? defaults.playerId });
    if (step.op === "add") return applyRequest(addRequest(step.key, step.name, step.count, step.metadata, step.slot, { expectedRev: step.expectedRev }));
    return applyRequest(removeRequest(step.key, step.name, step.count, { slot: step.slot, metadata: step.metadata, expectedRev: step.expectedRev }));
  }
  const stepOutcome = (step, result) => (step.op === "move" ? { op: "move", action: result.op } : step.op === "add" ? { op: "add", added: result.added } : { op: "remove", removed: result.removed });

  function transaction(steps, options = {}) {
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > TRANSACTION_MAX_STEPS || !isPlain(options)) return fail("INVALID_INPUT", "TRANSACTION", { step: null });
    const malformed = steps.findIndex(malformedStep);
    if (malformed !== -1) return fail("INVALID_INPUT", "STEP", { step: malformed + 1 });
    if (transacting || hooksRunning()) return fail("BUSY", transacting ? "NESTED" : "IN_HOOK", { step: null });
    transacting = true;
    const saved = new Map(); // entry -> checkpoint of its container
    const restoreAll = () => { for (const point of saved.values()) point.restore(); };
    const touched = new Map();
    const outcomes = [];
    try {
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        let result;
        try {
          for (const entry of stepEntries(step)) if (!saved.has(entry)) saved.set(entry, checkpoint(entry.container));
          result = applyStep(step, options);
        }
        catch (error) {
          restoreAll();
          logThrottled("transaction", `[ms-inventory] a transaction step threw: ${codeOf(error)}; nothing was changed`);
          return fail("INTERNAL_ERROR", "STEP_THREW", { step: index + 1 });
        }
        if (!result.ok) { restoreAll(); return { ...result, step: index + 1 }; }
        for (const [entry, slots] of touchedFrom(result)) {
          if (!touched.has(entry)) touched.set(entry, new Set());
          for (const slot of slots) touched.get(entry).add(slot);
        }
        outcomes.push(stepOutcome(step, result));
      }
    } finally { transacting = false; }
    commit(touched);
    return { ok: true, steps: outcomes, revs: Object.fromEntries([...touched.keys()].map(entry => [entry.key, entry.rev])) };
  }

  // ---- reads (synchronous, never touch the database) ----

  const read = key => registry.get(key) || null;
  function inspect(key) {
    const entry = read(key);
    return entry ? { ok: true, key, kind: entry.kind, rev: entry.rev, dirty: entry.dirty, token: entry.token, characterId: entry.characterId, document: entry.container.snapshot() } : fail("UNKNOWN_INVENTORY", "NOT_LOADED");
  }
  function getSlot(key, slot) { const entry = read(key); return entry ? { ok: true, item: entry.container.get(slot) } : fail("UNKNOWN_INVENTORY", "NOT_LOADED"); }
  function count(key, name, filter) { const entry = read(key); return entry ? { ok: true, count: entry.container.count(name, filter) } : fail("UNKNOWN_INVENTORY", "NOT_LOADED"); }
  function search(key, name, filter) { const entry = read(key); return entry ? { ok: true, slots: entry.container.search(name, filter) } : fail("UNKNOWN_INVENTORY", "NOT_LOADED"); }
  function canCarry(key, name, amount, metadata) {
    const entry = read(key);
    if (!entry) return fail("UNKNOWN_INVENTORY", "NOT_LOADED");
    const result = entry.container.canCarry(name, amount, metadata);
    return result.ok ? { ok: true, canCarry: true } : result;
  }

  // ---- flush seam (STORY-04.04 owns the loop, the transaction, the degraded mode and VERSION_CONFLICT) ----

  // Copies of every dirty inventory with what a repository write needs. `rev` identifies the state the copy was taken at.
  function snapshotDirty() {
    return [...registry.values()].filter(entry => entry.dirty).map(entry => ({
      key: entry.key, kind: entry.kind, rev: entry.rev, isNew: entry.isNew, id: entry.dbId, version: entry.version, characterId: entry.characterId,
      areaId: entry.areaId, virtualWorld: entry.virtualWorld, position: entry.position, expiresAt: entry.expiresAt, document: entry.container.snapshot(),
    }));
  }
  // A successful write of the state at `rev`: remembers the row id / version, and stays dirty when the inventory changed during the write.
  function markFlushed(key, { id, version } = {}, rev) {
    const entry = registry.get(key);
    if (!entry) return false;
    if (id !== undefined && id !== null) entry.dbId = String(id);
    if (isInt(version, 0, 2147483647)) entry.version = version;
    entry.isNew = false;
    entry.dirty = entry.rev !== rev;
    if (!entry.dirty && entry.viewers.size === 0) entry.idleSince = clock();
    return true;
  }

  // ---- the player's inventory UI: attach, open, close ----

  // Attaches the live player to the inventory `key` (already loaded by loadInventory; the lifecycle is STORY-04.05). Replaces and closes the
  // record of a previous owner of a reused playerId.
  function attachPlayer({ playerId, sessionId, characterId, key } = {}) {
    if (!isInt(playerId, 0, Number.MAX_SAFE_INTEGER) || typeof sessionId !== "string" || typeof characterId !== "string") return fail("INVALID_INPUT", "ATTACH");
    if (stopped) return fail("NOT_READY", "STOPPED");
    const entry = registry.get(key);
    if (!entry || entry.kind !== "player" || entry.characterId !== characterId) return fail("UNKNOWN_INVENTORY", "ATTACH");
    if (!sessionAlive(playerId, sessionId, characterId)) return fail("SESSION_MISMATCH", "ATTACH");
    const previous = players.get(playerId);
    if (previous) detach(previous, "SESSION_END");
    players.set(playerId, { playerId, sessionId, characterId, key, entry, open: false, ticket: 0, secondary: null, hudHidden: false });
    return { ok: true };
  }

  // The active inventory of a live session, whether its UI is open or not: { key, characterId, open }, or null (STORY-04.08: both ends of a give).
  function viewOf(playerId, sessionId) {
    const rec = recordFor(playerId, sessionId);
    return rec ? { key: rec.key, characterId: rec.characterId, open: rec.open } : null;
  }

  function hudHide(rec) {
    const hud = safely("Hud lookup", getHud);
    if (!hud || typeof hud.setHidden !== "function") return;
    const result = safely("Hud.setHidden", () => hud.setHidden(rec.playerId, HUD_OWNER, true, { sessionId: rec.sessionId }));
    rec.hudHidden = Boolean(result) && result.ok === true;
  }
  // Gives the HUD back exactly once per hide, on every close path.
  function hudRelease(rec) {
    if (!rec.hudHidden) return;
    rec.hudHidden = false;
    const hud = safely("Hud lookup", getHud);
    if (hud && typeof hud.setHidden === "function") safely("Hud.setHidden", () => hud.setHidden(rec.playerId, HUD_OWNER, false, { sessionId: rec.sessionId }));
  }

  function releaseViewer(rec, entry) {
    entry.viewers.delete(rec.playerId);
    if (entry.viewers.size === 0 && !entry.dirty) entry.idleSince = clock();
  }
  const secondaryInfo = rec => (rec.secondary ? { key: rec.secondary.key, kind: rec.secondary.wireKind } : null);
  // The secondary a live session shows right now, { key, kind } (the REAL key, server side only), or null: STORY-04.12 checks what a selection did.
  function secondaryOf(playerId, sessionId) {
    const rec = recordFor(playerId, sessionId);
    return rec && rec.open ? secondaryInfo(rec) : null;
  }

  function snapshotOf(rec) {
    const own = rec.entry;
    const equipment = {};
    const worn = own.container.equipment() || {};
    for (const slot of GEAR_SLOTS) if (worn[slot]) equipment[slot] = { name: worn[slot].name, metadata: worn[slot].metadata };
    const player = { slots: own.container.slots, maxWeight: own.container.maxWeight, items: own.container.items(), equipment, rev: own.rev };
    const selected = safely("getSelected", () => characters.getSelected(rec.playerId));
    const label = selected ? `${selected.firstName ?? ""} ${selected.lastName ?? ""}`.trim() : "";
    if (label.length > 0 && label.length <= LABEL_MAX) player.label = label;
    let secondary = null;
    if (rec.secondary) {
      const entry = rec.secondary.entry;
      secondary = { key: rec.secondary.wireKey, kind: rec.secondary.wireKind, label: rec.secondary.label, slots: entry.container.slots,
        maxWeight: rec.secondary.unlimitedWeight ? null : entry.container.maxWeight, items: entry.container.items(), rev: entry.rev };
    } else if (ground !== null) {
      // The empty Ground: nothing is stored until something is moved into it (STORY-04.11).
      secondary = { key: "ground", kind: "ground", label: "Chão", slots: ground.slots, maxWeight: null, items: [], rev: 0 };
    }
    return { player, secondary };
  }
  // STORY-07.09: the page learns the degraded mode of the persistence (read only) with `offline { value }`: after every snapshot while the
  // database is unavailable, and on every change (setOffline, called by main.js from the flush). A version conflict is not "offline".
  function isOffline(rec) {
    try { return persistence?.writable?.([rec.key]) === "DATABASE_UNAVAILABLE"; } catch { return true; }
  }
  function sendOpened(rec) {
    deliver(rec, "opened", snapshotOf(rec));
    if (isOffline(rec)) deliver(rec, "offline", { value: true });
  }
  function setOffline(value) {
    for (const rec of players.values()) if (rec.open) deliver(rec, "offline", { value: value === true });
  }

  // What the injected selector (04.11 / 04.12) answers: null (no secondary) or { key, kind (a page kind), label, spec?, unlimitedWeight?, guard? }.
  // `guard(ctx)` returns null or a service code (TOO_FAR, ACCESS_DENIED) and is re-run on every move that touches the secondary.
  // The Ground shows no weight meter (`unlimitedWeight`, wire maxWeight null); the real drop still enforces its own ceiling.
  // STORY-04.09 added the optional `wireKey`: the key the page sees instead of the real one (a search shows `char:<id>` of another player,
  // which is an identity, D27). The real key stays server side (moves, ms:inventoryOpened / ms:inventoryClosed).
  // STORY-04.23: `audit` { take, put, actorUserId?, details? } makes every move that takes an item out of / puts one into the secondary leave an
  // audit row named `take` / `put` (action names), by the actor `actorUserId` (decimal string or null) with the fixed `details` (a small flat object).
  function validAudit(audit) {
    if (audit === undefined) return true;
    if (!isPlain(audit) || typeof audit.take !== "string" || !AUDIT_ACTION_PATTERN.test(audit.take) || typeof audit.put !== "string" || !AUDIT_ACTION_PATTERN.test(audit.put)) return false;
    if (audit.actorUserId !== undefined && audit.actorUserId !== null && !(typeof audit.actorUserId === "string" && DECIMAL_ID.test(audit.actorUserId))) return false;
    if (audit.details === undefined) return true;
    return isPlain(audit.details) && Buffer.byteLength(JSON.stringify(audit.details)) <= AUDIT_DETAILS_MAX_BYTES;
  }
  async function pickSecondary(rec, ticket, preferGround) {
    if (selectSecondary === null) return { ok: true, picked: null };
    let descriptor;
    try { descriptor = await selectSecondary({ playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId, preferGround }); }
    catch (error) { logThrottled("selectSecondary", `[ms-inventory] selecting the secondary failed: ${codeOf(error)}`); return fail("INTERNAL_ERROR", "SELECT"); }
    if (!current(rec, ticket)) return fail("SESSION_MISMATCH", "AFTER_SELECT");
    if (descriptor === null || descriptor === undefined) return { ok: true, picked: null };
    const valid = isPlain(descriptor) && kindOfKey(descriptor.key) !== null && descriptor.key !== rec.key && WIRE_KINDS.includes(descriptor.kind)
      && typeof descriptor.label === "string" && descriptor.label.length >= 1 && descriptor.label.length <= LABEL_MAX
      && (descriptor.guard === undefined || typeof descriptor.guard === "function") && (descriptor.unlimitedWeight === undefined || typeof descriptor.unlimitedWeight === "boolean")
      && (descriptor.wireKey === undefined || (typeof descriptor.wireKey === "string" && WIRE_KEY_PATTERN.test(descriptor.wireKey))) && validAudit(descriptor.audit);
    if (!valid) { logThrottled("descriptor", "[ms-inventory] the secondary selector answered a malformed descriptor"); return fail("INTERNAL_ERROR", "DESCRIPTOR"); }
    const loaded = await loadInventory(descriptor.key, descriptor.spec);
    if (!current(rec, ticket)) return fail("SESSION_MISMATCH", "AFTER_LOAD");
    if (!loaded.ok) return loaded;
    const entry = registry.get(descriptor.key);
    if (!entry) return fail("UNKNOWN_INVENTORY", "UNLOADED");
    return { ok: true, picked: { key: descriptor.key, wireKey: descriptor.wireKey ?? descriptor.key, entry, wireKind: descriptor.kind, label: descriptor.label, unlimitedWeight: descriptor.unlimitedWeight === true, guard: descriptor.guard || null,
      audit: descriptor.audit === undefined ? null : { take: descriptor.audit.take, put: descriptor.audit.put, actorUserId: descriptor.audit.actorUserId ?? null, details: { ...descriptor.audit.details } } } };
  }
  const guardCode = rec => {
    if (!rec.secondary || rec.secondary.guard === null) return null;
    try { return rec.secondary.guard({ playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId }) || null; } catch { return "ACCESS_DENIED"; }
  };
  function showSecondary(rec, picked) {
    rec.secondary = picked;
    if (picked) { picked.entry.viewers.set(rec.playerId, "secondary"); picked.entry.idleSince = null; }
  }
  function hideSecondary(rec) {
    if (!rec.secondary) return;
    const entry = rec.secondary.entry;
    rec.secondary = null;
    if (entry.viewers.get(rec.playerId) === "secondary") releaseViewer(rec, entry);
  }

  // ms-inventory:open. Picks the secondary (the injected selector may await a load), re-validates everything after each await, then in one
  // synchronous step marks the UI open, hides the HUD, sends `opened` and emits ms:inventoryOpened. Opening an open inventory only refreshes the snapshot.
  async function open(playerId, sessionId) {
    if (stopped || !persistence) return fail("NOT_READY", "NOT_OPERATIONAL");
    const rec = recordFor(playerId, sessionId);
    if (!rec) return fail("SESSION_MISMATCH", "NO_RECORD");
    if (rec.open) { sendOpened(rec); return { ok: true, refreshed: true }; }
    const ticket = ++rec.ticket;
    const selected = await pickSecondary(rec, ticket, false);
    if (!selected.ok) return selected;
    if (!current(rec, ticket) || rec.open || stopped) return fail("SESSION_MISMATCH", "AFTER_PICK");
    showSecondary(rec, selected.picked);
    const refusal = guardCode(rec) || (vetoed("open", { playerId, key: rec.secondary ? rec.secondary.key : rec.key }) ? "VETOED" : null);
    if (refusal) { hideSecondary(rec); return fail(refusal, "OPEN_REFUSED"); }
    rec.open = true;
    rec.entry.viewers.set(playerId, "owner");
    rec.entry.idleSince = null;
    hudHide(rec);
    sendOpened(rec);
    safely("emit ms:inventoryOpened", () => emit("ms:inventoryOpened", { playerId, sessionId, characterId: rec.characterId, secondary: secondaryInfo(rec) }));
    return { ok: true };
  }

  // ms-inventory:secondary:close: back to the Ground. The current secondary is released at once; the selector (asked to prefer the Ground)
  // answers the replacement, and the client gets a fresh snapshot.
  async function closeSecondary(playerId, sessionId) {
    const rec = recordFor(playerId, sessionId);
    if (!rec) return fail("SESSION_MISMATCH", "NO_RECORD");
    if (!rec.open) return fail("ACCESS_DENIED", "NOT_OPEN");
    const ticket = ++rec.ticket;
    hideSecondary(rec);
    const selected = await pickSecondary(rec, ticket, true);
    if (!current(rec, ticket) || !rec.open) return fail("SESSION_MISMATCH", "AFTER_PICK");
    if (selected.ok) showSecondary(rec, selected.picked);
    // STORY-04.12: a secondary picked here (an explicit openInventory, a backpack) passes the same guard and `open` hook as one picked by `open`.
    const refusal = selected.ok && rec.secondary ? guardCode(rec) || (vetoed("open", { playerId, key: rec.secondary.key }) ? "VETOED" : null) : null;
    if (refusal) hideSecondary(rec);
    sendOpened(rec);
    if (refusal) return fail(refusal, "OPEN_REFUSED");
    return selected.ok ? { ok: true } : selected;
  }

  // Closes the UI of an attached player (idempotent): the viewers go, the HUD is given back exactly once, the client hears `closed` (even for a
  // close it asked for, plan 4.13 ruling 17) and ms:inventoryClosed is emitted. `reason` is an internal name of CLOSE_REASONS.
  function closeRecord(rec, requested) {
    const reason = Object.prototype.hasOwnProperty.call(CLOSE_REASONS, requested) ? requested : "CLIENT";
    rec.ticket += 1; // cancels an open / secondary:close still waiting on an await
    if (!rec.open) return false;
    rec.open = false;
    const info = secondaryInfo(rec);
    hideSecondary(rec);
    if (rec.entry.viewers.get(rec.playerId) === "owner") releaseViewer(rec, rec.entry);
    hudRelease(rec);
    deliver(rec, "closed", { reason: wireCloseReason(reason) });
    safely("emit ms:inventoryClosed", () => emit("ms:inventoryClosed", { playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId, secondary: info, reason }));
    return true;
  }
  function detach(rec, reason) {
    closeRecord(rec, reason);
    if (players.get(rec.playerId) === rec) players.delete(rec.playerId);
    return true;
  }

  // ms-inventory:close and every server close path. `reason`: CLIENT (default), DEAD (04.10 uses this path), TOO_FAR, ACCESS_DENIED, ...
  function close(playerId, sessionId, reason = "CLIENT") {
    const rec = recordFor(playerId, sessionId);
    if (!rec) return fail("SESSION_MISMATCH", "NO_RECORD");
    closeRecord(rec, reason);
    return { ok: true };
  }
  // Disconnect or ended session: the record goes with the UI (the lifecycle story also flushes and unloads the inventory).
  function detachPlayer(playerId, reason = "DISCONNECT") { const rec = players.get(playerId); return rec ? detach(rec, reason) : false; }
  function sessionEnded(sessionId) { let any = false; for (const rec of [...players.values()]) if (rec.sessionId === sessionId) any = detach(rec, "SESSION_END") || any; return any; }

  // The client move (ms-inventory:move): resolves the three inv names, applies the equipment rule and the secondary's guard, then the shared move().
  // Synchronous on purpose: nothing between the revision check and the application can interleave.
  function moveFromClient(playerId, sessionId, request) {
    const rec = recordFor(playerId, sessionId);
    if (!rec) return fail("SESSION_MISMATCH", "NO_RECORD");
    if (stopped || !rec.open) return fail("ACCESS_DENIED", "NOT_OPEN");
    const { from, to } = request;
    // A move from the bag onto the empty Ground creates a drop (STORY-04.11). The only drop path a client reaches.
    if (ground !== null && rec.secondary === null && from.inv === "player" && to.inv === "secondary") return dropToGround(rec, request);
    // Gear moves only between the player's own bag and the body: equip from "player", unequip to "player" (a worn piece never goes from or to a
    // secondary or to another gear slot directly; the page says "Passa primeiro a peça para o teu inventário.").
    const worn = ref => ref.inv === "equipment";
    if ((worn(from) && to.inv !== "player") || (worn(to) && from.inv !== "player")) return fail("WRONG_SLOT", "EQUIPMENT_ROUTE");
    const resolve = ref => {
      if (ref.inv === "secondary") return rec.secondary ? { key: rec.secondary.key, entry: rec.secondary.entry } : null;
      return { key: rec.key, entry: rec.entry };
    };
    const src = resolve(from);
    const dst = resolve(to);
    if (src === null || dst === null) return fail("ACCESS_DENIED", "NO_SECONDARY");
    if (registry.get(src.key) !== src.entry || registry.get(dst.key) !== dst.entry) return fail("ACCESS_DENIED", "UNLOADED");
    if (from.inv === "secondary" || to.inv === "secondary") {
      const refusal = guardCode(rec);
      if (refusal) return fail(refusal, "SECONDARY_GUARD");
    }
    if (dst.entry.kind === "drop" && src.key !== dst.key) {
      const row = src.entry.container.get(from.slot);
      if (row !== null && vetoed("drop", { playerId, name: row.name, count: request.count, from: { key: src.key, slot: from.slot }, to: { key: dst.key, slot: to.slot } })) return fail("VETOED", "HOOK");
    }
    // STORY-04.23: an audited secondary (admin view, search) leaves one row per stack that crosses between the two inventories. The stacks are
    // read before the move (a swap replaces both rows); the row is queued right after it, with no await between, so it rides the move's flush.
    const audit = src.key !== dst.key && rec.secondary !== null && rec.secondary.audit ? rec.secondary.audit : null;
    const before = audit === null ? null : { from: stackOf(src.entry, from.slot), to: stackOf(dst.entry, to.slot) };
    const result = move({ key: src.key, slot: from.slot }, { key: dst.key, slot: to.slot }, request.count, { expectedRev: request.rev, toRev: request.toRev, playerId });
    if (audit !== null && result.ok) auditMove(rec, audit, { src: src.key, dst: dst.key, before, op: result.op, count: request.count });
    return result;
  }

  const stackOf = (entry, slot) => { const row = entry.container.get(slot); return row === null ? null : { name: row.name, count: row.count }; };
  // One row per stack that changed inventory: the moved units, plus the stack that came back on a swap. inventoryKey is the source of the stack
  // and targetKey its destination, so the row names exactly what the move did; a client never receives it.
  function auditMove(rec, audit, { src, dst, before, op, count }) {
    const takes = src === rec.secondary.key;
    const crossed = [{ name: before.from?.name, count, from: src, to: dst, take: takes }];
    if (op === "swap" && before.to) crossed.push({ name: before.to.name, count: before.to.count, from: dst, to: src, take: !takes });
    for (const stack of crossed) {
      const queued = stack.name !== undefined && log({
        action: stack.take ? audit.take : audit.put, inventoryKey: stack.from, targetKey: stack.to, itemName: stack.name, itemCount: stack.count,
        actorUserId: audit.actorUserId, actorCharacterId: rec.characterId, details: { ...audit.details, direction: stack.take ? "take" : "put", op },
      });
      if (!queued) logThrottled("audit move", "[ms-inventory] a move audit row could not be queued");
    }
  }

  // The Ground's move: drops.js creates the drop and moves the items (it re-validates after its await). On success the new drop becomes the
  // secondary, unless the player closed, reopened or picked something else meanwhile. Resolves the same shape move() answers.
  async function dropToGround(rec, request) {
    const ticket = rec.ticket;
    const result = await ground.drop({ playerId: rec.playerId, sessionId: rec.sessionId, characterId: rec.characterId,
      from: { key: rec.key, slot: request.from.slot }, toSlot: request.to.slot, count: request.count, expectedRev: request.rev });
    if (!result.ok) return result;
    const shown = result.secondary;
    const entry = shown ? registry.get(shown.key) : undefined;
    if (entry && current(rec, ticket) && rec.open && rec.secondary === null) {
      showSecondary(rec, { key: shown.key, wireKey: shown.key, entry, wireKind: shown.kind, label: shown.label, unlimitedWeight: shown.unlimitedWeight === true, guard: shown.guard || null });
      sendOpened(rec);
    }
    return { ok: true, op: "move", rev: rec.entry.rev };
  }

  // Resource stop: every open UI closes (the HUD is given back once each), nothing is accepted afterwards.
  function shutdown(reason = "STOPPED") {
    for (const rec of [...players.values()]) detach(rec, reason);
    stopped = true; // the registry stays: the final flush of 04.04 still reads snapshotDirty()
    return true;
  }

  return Object.freeze({
    isOperational: () => !stopped && persistence !== null,
    // registry
    loadInventory, isLoaded, unloadInventory, sweep, withLoaded, lockSlot, isSlotLocked, viewOf, secondaryOf,
    // atomic mutations and reads
    add, remove, setMetadata, setDurability, move, transaction, inspect, getSlot, count, search, canCarry,
    // drops
    discard, setDropPosition, log,
    // flush seam
    snapshotDirty, markFlushed,
    // players and client events
    attachPlayer, open, close, closeSecondary, moveFromClient, detachPlayer, sessionEnded, shutdown, setOffline,
  });
}

module.exports = { createInventoryService, HUD_OWNER, UNLOAD_IDLE_MS, TRANSACTION_MAX_STEPS, KEY_PATTERNS, kindOfKey, CLOSE_REASONS, wireCloseReason };
