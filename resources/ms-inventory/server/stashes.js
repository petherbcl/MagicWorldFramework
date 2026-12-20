"use strict";

// Stashes, backpacks and the choice of the secondary (STORY-04.12; plan 4.9, 4.12 rulings 3 and 6, P6, P17, D9). Pure and injected like drops.js:
// the service, the drops index, the ms-core / ms-character views, the placement, the clock and the timers are parameters, so only main.js
// touches ArcaneMP globals.
//
//   createStashRegistry   the definitions: data/stashes.js (validated at the start) plus the ones `registerStash(resource, def)` adds. A
//                         registered stash is removed when its resource stops; its stored inventory stays in the database.
//   createStashes         what a player can open and how:
//     select(ctx)         the service's secondary selector for `ms-inventory:open`: the NEAREST accessible drop or stash in range, else null
//                         (the Ground). `secondary:close` (preferGround) always gets null: back to the Ground.
//     openFor(...)        the `openInventory(playerId, key)` export: a stash by key, with no distance check (the access rules still apply).
//     viewPlayer(...)     STORY-04.13, `/viewinv`: a live player's inventory as an admin's secondary (editable, no distance check, `inventory.admin`).
//     routes              `ms-inventory:container:open` «Abrir» on a backpack of the player's grid: `metadata.container` is created on the first
//                         open, the backpack's `container:<uuid>` becomes the secondary, and a container never nests (rules.placementCode).
//     points              the stash rows of `ms-inventory:points` (no contents), merged by drops.js into the one message the client replaces.
//     start / shutdown    the idle sweep (plan 4.7: no viewer for 5 minutes and not dirty leaves memory).
//
// Access (plan 4.9 "or"): any ONE of the stash's roles (`Core.Players.get(id).roles`), its houses (`Characters.getSelected(id).house`, exact
// spelling) or `inventory.admin` (asked of ms-core on every selection; the open secondary keeps it for a few seconds and asks again in the
// background, so a revoked permission ends within one request after ADMIN_RECHECK_MS). A stash with neither roles nor houses is open to
// every player in range. Refusals are service codes: ACCESS_DENIED and TOO_FAR (both CLOSED on the wire).
// The distance of a stash with `coords` is checked for a player's own request (the open key and every move through the secondary), not for
// `openInventory`, which a script calls on purpose; a stash without `coords` is only reachable that way. Whatever it picks, the service
// re-runs the descriptor's `guard` on every move that touches the secondary. Nothing is logged or sent with an item or a player identity.

const crypto = require("node:crypto");
const { validateStashDefinition, ItemDefinitionError } = require("./items");
const { isResourceName, resourceSlug } = require("./resources");
const payloads = require("./payloads");

const ADMIN_PERMISSION = "inventory.admin";
const ADMIN_RECHECK_MS = 10000;
const SWEEP_MS = 60 * 1000;
const FORCED_TTL_MS = 5000;
const PER_RESOURCE_MAX = 256;
const LOG_THROTTLE_MS = 60 * 1000;
const LABEL_MAX = 128;
const DECIMAL_ID = /^[1-9][0-9]{0,18}$/;
const ADMIN_VIEW_KEY = "admin-view"; // the key the admin's page sees for a viewed player's inventory (STORY-04.13)
const ADMIN_VIEW_LABEL = "Inventário (admin)";
const STASH_KEY = /^stash:([a-z0-9][a-z0-9_-]{0,47})$/; // `openInventory` names the stash; a personal one is resolved to the caller's own character
const OWN_STASH_ID = /^stash:([a-z0-9][a-z0-9_-]{0,47})(?::char:[0-9]+)?$/;

const isFn = value => typeof value === "function";
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const refuse = (code, reason) => ({ ok: false, code, reason });
const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";

// ---- the definitions ----

function createStashRegistry({ logger = console } = {}) {
  const base = new Map(); // id -> frozen definition (data/stashes.js)
  const registered = new Map(); // id -> { resource, definition }
  const listeners = new Set();
  const changed = () => { for (const listener of [...listeners]) { try { listener(); } catch (error) { try { logger.error(`[ms-inventory] a stash listener failed: ${codeOf(error)}`); } catch { /* ignore */ } } } };

  return Object.freeze({
    // The startup definitions (already validated by items.js).
    setBase(list) {
      base.clear();
      for (const definition of list) base.set(definition.id, definition);
      changed();
    },
    // { ok: true, id } or { ok: false, code: "INVALID_INPUT", reason }. The id must start with the resource slug and an underscore (like an item
    // name: "ms-housing" -> "ms_housing_<something>"), must be new, and passes the same validator as the data file.
    register(resource, definition) {
      if (!isResourceName(resource)) return refuse("INVALID_INPUT", "RESOURCE");
      let valid;
      try { valid = validateStashDefinition(definition); } catch (error) { return refuse("INVALID_INPUT", error instanceof ItemDefinitionError ? error.code : "DEFINITION"); }
      const prefix = resourceSlug(resource) + "_";
      if (!valid.id.startsWith(prefix) || valid.id.length === prefix.length) return refuse("INVALID_INPUT", "PREFIX");
      if (base.has(valid.id) || registered.has(valid.id)) return refuse("INVALID_INPUT", "DUPLICATE");
      if ([...registered.values()].filter(entry => entry.resource === resource).length >= PER_RESOURCE_MAX) return refuse("INVALID_INPUT", "LIMIT");
      registered.set(valid.id, { resource, definition: valid });
      changed();
      return { ok: true, id: valid.id };
    },
    // The resourceStop of `resource`: its stashes go (the stored inventories stay). Returns how many.
    removeResource(resource) {
      let removed = 0;
      for (const [id, entry] of [...registered]) if (entry.resource === resource) { registered.delete(id); removed += 1; }
      if (removed > 0) changed();
      return removed;
    },
    get: id => base.get(id) ?? registered.get(id)?.definition ?? null,
    list: () => [...base.values(), ...[...registered.values()].map(entry => entry.definition)],
    hasCoords: () => [...base.values()].some(definition => definition.coords) || [...registered.values()].some(entry => entry.definition.coords),
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  });
}

// ---- the flow ----

function createStashes(deps = {}) {
  const { service, registry, drops, core, characters, getDefinition, placement, clock, setTimer, clearTimer, logger = console } = deps;
  const activePlayers = isFn(deps.activePlayers) ? deps.activePlayers : () => [];
  const newUuid = isFn(deps.newUuid) ? deps.newUuid : () => crypto.randomUUID();
  if (!service || !["loadInventory", "inspect", "getSlot", "search", "setMetadata", "isSlotLocked", "unloadInventory", "viewOf", "secondaryOf", "closeSecondary", "open", "sweep"].every(name => isFn(service[name]))) {
    throw new TypeError("service must be the inventory service");
  }
  if (!registry || !["get", "list", "hasCoords", "onChange"].every(name => isFn(registry[name]))) throw new TypeError("registry must be the stash registry");
  if (!drops || !isFn(drops.nearest) || !isFn(drops.descriptor) || !isFn(drops.wake)) throw new TypeError("drops must provide nearest, descriptor and wake");
  if (!core || !core.Users || !isFn(core.Users.get) || !isFn(core.Users.isReady) || !isFn(core.Users.hasPermission)) throw new TypeError("core.Users.get, isReady and hasPermission must be functions");
  if (!characters || !isFn(characters.isPlaying) || !isFn(characters.getSelected)) throw new TypeError("characters.isPlaying and getSelected must be functions");
  for (const [name, fn] of [["getDefinition", getDefinition], ["placement", placement], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }

  const forced = new Map(); // playerId -> a selection a script or a backpack asked for; consumed by the very next selector call
  const admins = new Map(); // playerId -> { sessionId, at, checking }: who the last inventory.admin answer said yes to
  const lastLog = new Map();
  let sweepTimer = null;
  let stopped = false;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a selection */ }
  }
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled(label, `[ms-inventory] ${label} failed: ${codeOf(error)}`); return undefined; }
  }

  // ---- who is asking ----

  // The live party of `playerId` in session `sessionId`: { playerId, sessionId, characterId, house }, or null (player ids are reused).
  function partyOf(playerId, sessionId) {
    try {
      const session = core.Users.get(playerId);
      if (!session || session.sessionId !== sessionId || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return null;
      const selected = characters.getSelected(playerId);
      return selected && typeof selected.characterId === "string" ? { playerId, sessionId, characterId: selected.characterId, house: selected.house } : null;
    } catch { return null; }
  }
  const sameParty = (party, ctx) => party !== null && party.characterId === ctx.characterId;
  const dead = playerId => { try { return core.Players?.isDead?.(playerId) === true; } catch { return false; } };
  // The roles of the character this party plays (ms-core's in-memory record, which follows the polled database rows).
  function rolesOf(party) {
    try {
      const game = core.Players?.get?.(party.playerId);
      return game && game.sessionId === party.sessionId && game.characterId === party.characterId && Array.isArray(game.roles) ? game.roles : [];
    } catch { return []; }
  }

  // ---- access ----

  // True when the stash is open to this party without asking ms-core for the permission: no roles and no houses, a listed role or a listed house.
  function listedAccess(stash, party) {
    if (stash.roles === undefined && stash.houses === undefined) return true;
    if (stash.roles !== undefined && rolesOf(party).some(role => stash.roles.includes(role))) return true;
    return stash.houses !== undefined && typeof party.house === "string" && stash.houses.includes(party.house);
  }
  async function askAdmin(party) {
    let granted = false;
    try { granted = (await core.Users.hasPermission(party.playerId, ADMIN_PERMISSION)) === true; } catch { granted = false; }
    if (granted) admins.set(party.playerId, { sessionId: party.sessionId, at: clock(), checking: false });
    else if (admins.get(party.playerId)?.sessionId === party.sessionId) admins.delete(party.playerId);
    return granted;
  }
  const adminSeen = party => admins.get(party.playerId)?.sessionId === party.sessionId;
  // The cached answer, asked again in the background once it is old: a revoked permission refuses the next request after that.
  function adminKnown(party) {
    const entry = admins.get(party.playerId);
    if (!entry || entry.sessionId !== party.sessionId) return false;
    if (!entry.checking && clock() - entry.at >= ADMIN_RECHECK_MS) { entry.checking = true; askAdmin(party).catch(() => {}); }
    return true;
  }

  // ---- stashes in the world ----

  // The distance to the stash when the player is on its map and world and within its radius, else null (also null for a stash without coords).
  function distanceTo(stash, at) {
    const c = stash.coords;
    if (!c || !at || at.areaId !== c.areaId || at.virtualWorld !== (c.virtualWorld ?? 0)) return null;
    const distance = Math.hypot(at.position.x - c.x, at.position.y - c.y, at.position.z - c.z);
    return distance <= stash.radius ? distance : null;
  }
  const keyFor = (stash, party) => (stash.personal ? `stash:${stash.id}:char:${party.characterId}` : `stash:${stash.id}`);
  function specFor(stash, party) {
    const spec = { create: true, fit: true, slots: stash.slots, maxWeight: stash.maxWeight };
    if (stash.personal) spec.characterId = party.characterId;
    return spec;
  }
  // Run by the service on open and again on every move that touches the secondary. `remote`: opened by a script (no distance check).
  function stashGuard(id, ctx, remote) {
    const stash = registry.get(id);
    if (!stash) return "ACCESS_DENIED"; // its resource stopped
    const party = partyOf(ctx.playerId, ctx.sessionId);
    if (!sameParty(party, ctx) || dead(ctx.playerId)) return "ACCESS_DENIED";
    if (!listedAccess(stash, party) && !adminKnown(party)) return "ACCESS_DENIED";
    if (!remote && stash.coords && distanceTo(stash, placement(ctx.playerId)) === null) return "TOO_FAR";
    return null;
  }
  const stashDescriptor = (stash, party, remote) => ({ key: keyFor(stash, party), kind: "stash", label: stash.label, spec: specFor(stash, party), guard: ctx => stashGuard(stash.id, ctx, remote) });

  // ---- the selector (`ms-inventory:open` and `secondary:close`) ----

  function takeForced(ctx) {
    const entry = forced.get(ctx.playerId);
    if (!entry) return null;
    forced.delete(ctx.playerId);
    return entry.sessionId === ctx.sessionId && entry.characterId === ctx.characterId && clock() - entry.at <= FORCED_TTL_MS ? entry.descriptor : null;
  }

  // What the service's secondary selector answers: a descriptor or null (the Ground). A selection a script or a backpack asked for goes first;
  // `secondary:close` (preferGround) and a dead player get the Ground; otherwise the nearest accessible drop or stash in range. A candidate
  // that cannot be loaded is skipped (the player still gets their own inventory).
  async function select(ctx) {
    if (stopped || !isObject(ctx)) return null;
    const party = partyOf(ctx.playerId, ctx.sessionId);
    if (!sameParty(party, ctx)) return null;
    const asked = takeForced(ctx);
    if (asked) return asked;
    if (ctx.preferGround === true || dead(ctx.playerId)) return null;
    const at = placement(ctx.playerId);
    if (!at) return null;
    const candidates = [];
    const drop = drops.nearest(ctx.playerId);
    if (drop) candidates.push({ distance: drop.distance, rank: 0, id: drop.key, drop });
    for (const stash of registry.list()) {
      const distance = distanceTo(stash, at);
      if (distance !== null) candidates.push({ distance, rank: 1, id: stash.id, stash });
    }
    candidates.sort((a, b) => a.distance - b.distance || a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let admin = null; // asked at most once per selection
    for (const candidate of candidates) {
      let descriptor = null;
      let spec;
      if (candidate.drop) {
        descriptor = drops.descriptor(candidate.drop.key);
      } else {
        let allowed = listedAccess(candidate.stash, party) || adminKnown(party);
        if (!allowed) {
          if (admin === null) admin = await askAdmin(party);
          allowed = admin;
          if (!sameParty(partyOf(ctx.playerId, ctx.sessionId), ctx)) return null;
        }
        if (allowed) { descriptor = stashDescriptor(candidate.stash, party, false); spec = descriptor.spec; }
      }
      if (!descriptor) continue;
      const loaded = await service.loadInventory(descriptor.key, spec);
      if (!sameParty(partyOf(ctx.playerId, ctx.sessionId), ctx)) return null;
      if (loaded.ok) return descriptor;
      logThrottled("select load", `[ms-inventory] a stash or drop near a player could not be loaded (${loaded.code}); it was skipped`);
    }
    return null;
  }

  // ---- openInventory(playerId, key) ----

  // Shows a stash as the secondary of `playerId`'s inventory, opening the inventory when it is closed. No distance check; the access rules
  // (roles, houses, inventory.admin) and the `open` hook apply. `key` is `stash:<id>`: a personal stash resolves to the caller's own character.
  // Resolves { ok: true } or a refusal { ok: false, code }: INVALID_INPUT, NOT_READY, UNKNOWN_INVENTORY (no such stash), SESSION_MISMATCH, DEAD,
  // ACCESS_DENIED, VETOED, DATABASE_UNAVAILABLE, ...
  async function openFor(playerId, key) {
    if (stopped) return refuse("NOT_READY", "STOPPED");
    const match = typeof key === "string" ? STASH_KEY.exec(key) : null;
    if (match === null || !Number.isSafeInteger(playerId) || playerId < 0) return refuse("INVALID_INPUT", "KEY");
    const stash = registry.get(match[1]);
    if (!stash) return refuse("UNKNOWN_INVENTORY", "NO_STASH");
    let session;
    try { session = core.Users.get(playerId); } catch { session = null; }
    const party = session && typeof session.sessionId === "string" ? partyOf(playerId, session.sessionId) : null;
    if (!party) return refuse("SESSION_MISMATCH", "NO_PARTY");
    if (dead(playerId)) return refuse("DEAD", "DEAD");
    if (!listedAccess(stash, party) && !adminKnown(party) && !(await askAdmin(party))) return refuse("ACCESS_DENIED", "ACCESS");
    const view = service.viewOf(playerId, party.sessionId);
    if (!view || view.characterId !== party.characterId || !sameParty(partyOf(playerId, party.sessionId), party)) return refuse("SESSION_MISMATCH", "AFTER_ACCESS");
    return present(party, stashDescriptor(stash, party, true), view.open);
  }

  // Makes `descriptor` the secondary of `party`: through the selector, so the load, the guard, the `open` hook, the snapshot and the viewer
  // bookkeeping are the ones of every other opening. The entry lives for this call only. A search that is active keeps the secondary: refused.
  async function present(party, descriptor, isOpen) {
    const entry = { sessionId: party.sessionId, characterId: party.characterId, descriptor, at: clock() };
    forced.set(party.playerId, entry);
    let result;
    try { result = isOpen ? await service.closeSecondary(party.playerId, party.sessionId) : await service.open(party.playerId, party.sessionId); }
    finally { if (forced.get(party.playerId) === entry) forced.delete(party.playerId); }
    if (!result || result.ok !== true) return refuse(result ? result.code : "INTERNAL_ERROR", "PRESENT");
    return service.secondaryOf(party.playerId, party.sessionId)?.key === descriptor.key ? { ok: true } : refuse("ACCESS_DENIED", "NOT_SHOWN");
  }

  // ---- the admin view of a player's inventory (STORY-04.13, `/viewinv`) ----

  // The target is still the live character it was when the command started (player ids are reused).
  function targetLive(target) {
    const party = partyOf(target.playerId, target.sessionId);
    return party !== null && party.characterId === target.characterId;
  }
  // The page sees the public key "admin-view" and a fixed label: the target's real key and name never reach the admin's client.
  // STORY-04.23 (SEC-04): every item the admin takes out of or puts into the viewed inventory is audited as `admin_move` (the direction is in
  // the row); the actor is the admin's account, read when the view is built.
  function adminAudit(party) {
    let userId = null;
    try { const value = core.Users.get(party.playerId)?.userId; userId = typeof value === "string" && DECIMAL_ID.test(value) ? value : null; } catch { userId = null; }
    return { take: "admin_move", put: "admin_move", actorUserId: userId };
  }
  function playerDescriptor(target, party) {
    return {
      key: "char:" + target.characterId, kind: "stash", label: ADMIN_VIEW_LABEL, wireKey: ADMIN_VIEW_KEY, audit: adminAudit(party),
      guard: ctx => {
        const party = partyOf(ctx.playerId, ctx.sessionId);
        // The permission is the cached one (rechecked in the background like a stash's); the admin may be dead or the target gone meanwhile.
        return !sameParty(party, ctx) || dead(ctx.playerId) || !adminKnown(party) || !targetLive(target) ? "ACCESS_DENIED" : null;
      },
    };
  }
  // Shows the inventory of `target` ({ playerId, sessionId, characterId }, a live character) as the secondary of `playerId`'s inventory, opening
  // it when closed. The service's own checks apply (guard on every move through it, the `open` hook), the edits are the atomic ones of every
  // other move. `inventory.admin` is asked of ms-core here. Resolves { ok: true } or { ok: false, code }: INVALID_INPUT (also the own
  // inventory), NOT_READY, SESSION_MISMATCH, DEAD, ACCESS_DENIED, UNKNOWN_INVENTORY (the target has no active inventory), VETOED, ...
  async function viewPlayer(playerId, target) {
    if (stopped) return refuse("NOT_READY", "STOPPED");
    if (!Number.isSafeInteger(playerId) || playerId < 0 || !isObject(target) || !Number.isSafeInteger(target.playerId) || typeof target.sessionId !== "string" || typeof target.characterId !== "string") {
      return refuse("INVALID_INPUT", "TARGET");
    }
    let session;
    try { session = core.Users.get(playerId); } catch { session = null; }
    const party = session && typeof session.sessionId === "string" ? partyOf(playerId, session.sessionId) : null;
    if (!party) return refuse("SESSION_MISMATCH", "NO_PARTY");
    if (dead(playerId)) return refuse("DEAD", "DEAD");
    if (target.characterId === party.characterId) return refuse("INVALID_INPUT", "SELF");
    if (!adminKnown(party) && !(await askAdmin(party))) return refuse("ACCESS_DENIED", "ACCESS");
    const view = service.viewOf(playerId, party.sessionId);
    if (!view || view.characterId !== party.characterId || !sameParty(partyOf(playerId, party.sessionId), party) || dead(playerId)) return refuse("SESSION_MISMATCH", "AFTER_ACCESS");
    const seen = service.viewOf(target.playerId, target.sessionId);
    if (!seen || seen.characterId !== target.characterId || !targetLive(target)) return refuse("UNKNOWN_INVENTORY", "NO_TARGET");
    return present(party, playerDescriptor(target, party), view.open);
  }

  // ---- backpacks (`ms-inventory:container:open`) ----

  function containerGuard(ctx, name, uuid) {
    const party = partyOf(ctx.playerId, ctx.sessionId);
    if (!sameParty(party, ctx) || dead(ctx.playerId)) return "ACCESS_DENIED";
    // The player must still carry this very backpack: giving it away or dropping it closes its contents for them.
    const found = service.search("char:" + party.characterId, name, { container: uuid });
    return found.ok && found.slots.length > 0 ? null : "ACCESS_DENIED";
  }

  // The request of «Abrir»: { reqId, slot, rev } on the player's own grid. Opens the backpack at `slot` as the secondary; the first time, its
  // `container:<uuid>` is created and the uuid stored in the item's metadata in the same synchronous step that re-checks the slot.
  async function openContainer(ctx, input) {
    const parsed = payloads.parseContainerOpen(input);
    if (!parsed.ok) return refuse("INVALID_INPUT", "PAYLOAD");
    const { slot, rev } = parsed.value;
    const { playerId, sessionId } = ctx;
    const view = service.viewOf(playerId, sessionId);
    if (!view || !view.open) return refuse("ACCESS_DENIED", "NOT_OPEN");
    const ownerKey = view.key;
    const state = service.inspect(ownerKey);
    if (!state.ok) return refuse("UNKNOWN_INVENTORY", "OWNER");
    if (state.rev !== rev) return refuse("REVISION_CONFLICT", "REV");
    const read = service.getSlot(ownerKey, slot);
    const item = read.ok ? read.item : null;
    if (item === null) return refuse("INSUFFICIENT_COUNT", "SLOT_EMPTY");
    const definition = getDefinition(item.name);
    if (!definition || definition.kind !== "container" || !definition.container) return refuse("ITEM_NOT_USABLE", "NOT_A_CONTAINER");
    if (service.isSlotLocked(ownerKey, slot)) return refuse("SLOT_LOCKED", "LOCKED");

    const stored = typeof item.metadata.container === "string" ? item.metadata.container : null;
    const uuid = stored ?? newUuid();
    const key = "container:" + uuid;
    const { slots, maxWeight, allow, deny } = definition.container;
    const spec = { create: true, fit: true, slots, maxWeight };
    if (allow !== undefined) spec.allow = allow;
    if (deny !== undefined) spec.deny = deny;
    const loaded = await service.loadInventory(key, spec);
    if (!loaded.ok) return refuse(loaded.code, loaded.reason);
    // After the await: a brand-new container nobody references is dropped from memory again, so it is never written as an empty orphan row.
    const undo = refusal => { if (stored === null) service.unloadInventory(key, { force: true }); return refusal; };
    const party = partyOf(playerId, sessionId);
    const again = service.viewOf(playerId, sessionId);
    if (!sameParty(party, view) || !again || !again.open || again.characterId !== view.characterId) return undo(refuse("SESSION_MISMATCH", "AFTER_LOAD"));
    const now = service.inspect(ownerKey);
    if (!now.ok || now.rev !== rev) return undo(refuse("REVISION_CONFLICT", "AFTER_LOAD"));
    if (service.isSlotLocked(ownerKey, slot)) return undo(refuse("SLOT_LOCKED", "LOCKED"));
    if (stored === null) {
      const set = service.setMetadata(ownerKey, slot, { ...item.metadata, container: uuid }, { expectedRev: rev });
      if (!set.ok) return undo(refuse(set.code, set.reason));
    }
    const label = typeof item.metadata.label === "string" && item.metadata.label.length >= 1 && item.metadata.label.length <= LABEL_MAX ? item.metadata.label : definition.label;
    const descriptor = { key, kind: "container", label, spec, guard: guardCtx => containerGuard(guardCtx, item.name, uuid) };
    const shown = await present(party, descriptor, true);
    return shown.ok ? { ok: true } : { ok: false, code: shown.code };
  }

  // ---- points ----

  // The `ms-inventory:points` rows of the stashes this player can see: on their map and world, open to them by role or house (an admin who
  // has been seen too). The key is the stash's, never a character's; no contents.
  function points(playerId) {
    const at = placement(playerId);
    if (!at) return [];
    let session;
    try { session = core.Users.get(playerId); } catch { session = null; }
    const party = session && typeof session.sessionId === "string" ? partyOf(playerId, session.sessionId) : null;
    if (!party) return [];
    const rows = [];
    for (const stash of registry.list()) {
      const c = stash.coords;
      if (!c || at.areaId !== c.areaId || at.virtualWorld !== (c.virtualWorld ?? 0)) continue;
      if (!listedAccess(stash, party) && !adminSeen(party)) continue;
      rows.push({ key: "stash:" + stash.id, kind: "stash", label: stash.label, x: c.x, y: c.y, z: c.z, radius: stash.radius });
    }
    return rows;
  }

  // ---- registry changes, idle sweep, lifecycle ----

  // A stash was registered or removed: everyone gets the points again, and a viewer of a stash that is gone is sent back to the Ground.
  function registryChanged() {
    if (stopped) return;
    safely("points", () => drops.wake());
    for (const { playerId, sessionId } of safely("players", () => activePlayers()) || []) {
      const secondary = service.secondaryOf(playerId, sessionId);
      const match = secondary && secondary.kind === "stash" ? OWN_STASH_ID.exec(secondary.key) : null;
      if (match && !registry.get(match[1])) Promise.resolve(safely("closeSecondary", () => service.closeSecondary(playerId, sessionId))).catch(() => {});
    }
  }

  function armSweep() {
    if (stopped || sweepTimer !== null) return;
    sweepTimer = setTimer(() => { sweepTimer = null; safely("sweep", () => service.sweep()); armSweep(); }, SWEEP_MS);
  }
  function release(playerId) { forced.delete(playerId); admins.delete(playerId); }
  function shutdown() {
    stopped = true;
    if (sweepTimer !== null) { const handle = sweepTimer; sweepTimer = null; safely("clearTimer", () => clearTimer(handle)); }
    forced.clear();
    admins.clear();
  }

  return Object.freeze({
    select, openFor, viewPlayer, points, hasPoints: () => registry.hasCoords(), registryChanged, release, shutdown, start: armSweep,
    routes: Object.freeze({ "ms-inventory:container:open": openContainer }),
  });
}

module.exports = { createStashRegistry, createStashes, ADMIN_PERMISSION, ADMIN_RECHECK_MS, SWEEP_MS, FORCED_TTL_MS, PER_RESOURCE_MAX };
