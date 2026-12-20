"use strict";

// Pure slot-grid model of ms-inventory (STORY-04.01; plan 3.4, 4.7, 4.12 and 4.13 rulings 1 and 2): one container (a player inventory, a stash,
// a container item's inventory or a ground drop) with its slot grid, weight limit and, for a player, the six-slot equipment map. Every
// operation is all-or-nothing: it is planned in full (limits, stacking, equipment, nesting, orphans), and only a plan that passes is applied,
// so a refused operation leaves every container byte-for-byte unchanged. No ArcaneMP globals, no Sql and no timers: the item definitions
// (`getDefinition`) and the clock (`now`) are injected. Revisions, hooks, locks and persistence belong to the service (STORY-04.02).
//
// Results are plain objects (plan P4): { ok: true, ... } or { ok: false, code, reason }, `code` being a service code of server/codes.js and
// `reason` a short stable name for the log (never a metadata value). A malformed stored document passed to createContainer is a data error
// and throws ContainerError instead: the service must not load a half-understood inventory.
//
// Orphans (P10): a row whose definition `getDefinition` no longer knows is kept as is. It can be neither moved (not even inside its own
// container, "cannot leave their slot"), nor stacked, nor swapped, nor given metadata or wear; `remove` can take it out (the admin path)
// and it weighs 0 g because its weight is unknown. Worn gear is outside the slot grid and outside the weight (P7, D21).

const { GEAR_SLOTS } = require("./items");
const rules = require("./rules");

const CONTAINER_KINDS = Object.freeze(["player", "stash", "container", "drop"]);
const SLOTS_MAX = 1000;
const MAX_WEIGHT_COLUMN = 2147483647; // INT column ms_inventories.max_weight

class ContainerError extends Error {
  constructor(reason) {
    super(`CONTAINER_INVALID: ${reason}`);
    this.name = "ContainerError";
    this.code = "CONTAINER_INVALID";
    this.reason = reason;
  }
}

const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const fail = (code, reason) => ({ ok: false, code, reason });
const clone = value => JSON.parse(JSON.stringify(value));

// Private state of every container, reachable by the module's own functions only (moveItem needs two containers at once).
const states = new WeakMap();

function validateNameList(list, field) {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list) || list.length > 100 || !list.every(rules.isValidItemName)) throw new ContainerError(`${field.toUpperCase()}_INVALID`);
  return Object.freeze([...list]);
}

// createContainer({ kind, slots, maxWeight, items, equipment, allow, deny, getDefinition, now })
//   kind          "player" | "stash" | "container" | "drop"; only a player has an equipment map
//   slots         1..1000 (the grid is 1..slots)
//   maxWeight     grams, 1..2147483647
//   items         stored rows [{ slot, name, count, metadata }]: exact keys, unique slots in 1..slots, count 1..999 999 999, metadata valid
//   equipment     stored map { <gearSlot>: { name, metadata } | null } (player only; missing = empty; any key outside the six is invalid)
//   allow, deny   optional item-name lists of a container item's inventory (plan 3.5)
//   getDefinition name -> frozen definition | undefined (undefined = orphan)
//   now           () -> epoch milliseconds (the injected clock; used for createdAt stamping and lazy durability)
// The rows are copied: the container never shares objects with its caller.
function createContainer(options = {}) {
  const { kind = "player", slots, maxWeight, getDefinition, now } = options;
  if (typeof getDefinition !== "function") throw new TypeError("getDefinition must be a function");
  if (typeof now !== "function") throw new TypeError("now must be a function returning milliseconds");
  if (!CONTAINER_KINDS.includes(kind)) throw new ContainerError("KIND_INVALID");
  if (!isInt(slots, 1, SLOTS_MAX)) throw new ContainerError("SLOTS_INVALID");
  if (!isInt(maxWeight, 1, MAX_WEIGHT_COLUMN)) throw new ContainerError("MAX_WEIGHT_INVALID");
  const allow = validateNameList(options.allow, "allow");
  const deny = validateNameList(options.deny, "deny");

  const rows = new Map(); // slot -> { name, count, metadata }
  const items = options.items === undefined ? [] : options.items;
  if (!Array.isArray(items)) throw new ContainerError("ITEMS_INVALID");
  for (const raw of items) {
    if (!isPlain(raw) || Object.keys(raw).some(key => !["slot", "name", "count", "metadata"].includes(key))) throw new ContainerError("ITEM_INVALID");
    if (!isInt(raw.slot, 1, slots) || rows.has(raw.slot)) throw new ContainerError("ITEM_SLOT_INVALID");
    if (!rules.isValidItemName(raw.name)) throw new ContainerError("ITEM_NAME_INVALID");
    if (!rules.isValidCount(raw.count)) throw new ContainerError("ITEM_COUNT_INVALID");
    const checked = rules.validateMetadata(raw.metadata);
    if (!checked.ok) throw new ContainerError(checked.reason);
    rows.set(raw.slot, { name: raw.name, count: raw.count, metadata: checked.metadata });
  }

  let equip = null;
  if (kind === "player") {
    const checked = rules.validateEquipment(options.equipment);
    if (!checked.ok) throw new ContainerError(checked.reason);
    equip = checked.equipment;
  } else if (options.equipment !== undefined && options.equipment !== null) {
    throw new ContainerError("EQUIPMENT_NOT_ALLOWED");
  }

  const state = { kind, slots, maxWeight, allow, deny, rows, equip, getDefinition, now };

  const weight = () => weightOf(state);
  const container = Object.freeze({
    kind, slots, maxWeight,
    hasEquipment: equip !== null,
    // Copy of the row at a grid slot (1..slots) or of the worn piece at a gear slot ("Neck"); null when empty or when the slot does not exist.
    get(slot) { const row = readSlot(state, slot); return row === null ? null : copyRow(slot, row); },
    // Copies of every grid row, ascending by slot.
    items() { return [...rows.keys()].sort((a, b) => a - b).map(slot => copyRow(slot, rows.get(slot))); },
    // Copy of the equipment map with all six keys (null when empty); null for a container without equipment.
    equipment() { return equip === null ? null : copyEquipment(equip); },
    // Grams in the slot grid. Worn gear and orphans are not counted (P7, D21, P10).
    weight,
    usedSlots() { return rows.size; },
    freeSlots() { return slots - rows.size; },
    // Units of `name` in the grid whose metadata contains `filter` (rules.metadataMatches; undefined matches every row).
    count(name, filter) { return matching(state, name, filter).reduce((sum, entry) => sum + entry.row.count, 0); },
    // Copies of the matching grid rows, ascending by slot.
    search(name, filter) { return matching(state, name, filter).map(entry => copyRow(entry.slot, entry.row)); },
    // Dry run of add(): { ok: true } or the refusal add() would give. Changes nothing.
    canCarry(name, count, metadata) {
      const plan = planAdd(state, name, count, metadata, undefined);
      return plan.ok ? { ok: true } : plan;
    },
    // Creates `count` units (the plan's "create": the only way, with remove, that totals change). Tops up stacks of the same item and
    // metadata first, then uses the lowest free slots; an item that does not stack takes one slot per unit. `slot` forces one slot: the whole
    // amount must then fit it (empty, or a stack of the same item). A decaying item gets createdAt = now() unless the caller gave one.
    add(name, count, metadata, slot) {
      const plan = planAdd(state, name, count, metadata, slot);
      if (!plan.ok) return plan;
      commit(state, plan.writes);
      return { ok: true, added: count, changed: plan.writes.map(write => ({ container, slot: write.slot })) };
    },
    // Removes `count` units of `name` ("remove", the other way totals change), ascending by slot. `options.slot` restricts to one row,
    // `options.metadata` to rows whose metadata contains it. Orphan names can be removed (the admin path). INSUFFICIENT_COUNT when fewer exist.
    remove(name, count, removeOptions = {}) {
      const plan = planRemove(state, name, count, removeOptions);
      if (!plan.ok) return plan;
      commit(state, plan.writes);
      return { ok: true, removed: count, changed: plan.writes.map(write => ({ container, slot: write.slot })) };
    },
    // Replaces the metadata of the item at `slot` (a grid slot or a gear slot). Only a single unit can change (a stack shares its metadata).
    // `createdAt` of a decaying item and `container` of a container item are kept when the new metadata omits them: replacing the metadata
    // must never reset an item's age nor detach a backpack from its contents.
    setMetadata(slot, metadata) {
      if (!isPlain(metadata)) return fail("INVALID_INPUT", "METADATA_NOT_OBJECT");
      const plan = planMetadata(state, slot, metadata, null);
      if (!plan.ok) return plan;
      commit(state, plan.writes);
      return { ok: true, changed: [{ container, slot }] };
    },
    // Sets the stored (use-wear) durability, an integer 0..100.
    setDurability(slot, value) {
      if (!rules.isDurabilityValue(value)) return fail("INVALID_INPUT", "DURABILITY_INVALID");
      const plan = planMetadata(state, slot, undefined, value);
      if (!plan.ok) return plan;
      commit(state, plan.writes);
      return { ok: true, changed: [{ container, slot }] };
    },
    // Durability read at now() (lazy, writes nothing): { ok: true, tracked, value, broken, remove }.
    durability(slot) {
      const row = readSlot(state, slot);
      if (row === null) return fail("INSUFFICIENT_COUNT", "SLOT_EMPTY");
      return { ok: true, ...rules.durabilityState(getDefinition(row.name), row.metadata, now()) };
    },
    // One use of the item at `slot`: lowers the stored durability by the definition's degradePerUse. A broken item is flagged by the returned
    // state ({ tracked, value, broken, remove }), never deleted here.
    wear(slot) {
      const row = readSlot(state, slot);
      if (row === null) return fail("INSUFFICIENT_COUNT", "SLOT_EMPTY");
      const definition = getDefinition(row.name);
      if (!definition) return fail("UNKNOWN_ITEM", "ORPHAN");
      if (row.count !== 1) return fail("INVALID_INPUT", "WEAR_STACK");
      const worn = rules.wearMetadata(definition, row.metadata, now());
      const plan = planMetadata(state, slot, worn.metadata, null);
      if (!plan.ok) return plan;
      commit(state, plan.writes);
      return { ok: true, changed: [{ container, slot }], durability: worn.durability };
    },
    // Deep copy of the stored document: { kind, slots, maxWeight, items, equipment? } (equipment only for a player).
    snapshot() {
      const doc = { kind, slots, maxWeight, items: container.items() };
      if (equip !== null) doc.equipment = copyEquipment(equip);
      return doc;
    },
  });
  states.set(container, state);
  return container;
}

// ---- reading ----

function copyRow(slot, row) { return { slot, name: row.name, count: row.count, metadata: clone(row.metadata) }; }
function copyEquipment(equip) {
  const out = {};
  for (const slot of GEAR_SLOTS) out[slot] = equip[slot] === null ? null : { name: equip[slot].name, metadata: clone(equip[slot].metadata) };
  return out;
}

// The row at a grid slot or gear slot as { name, count, metadata } (a worn piece has count 1), or null.
function readSlot(state, slot) {
  if (isInt(slot, 1, state.slots)) return state.rows.get(slot) || null;
  if (state.equip !== null && rules.isGearSlot(slot)) {
    const worn = state.equip[slot];
    return worn === null ? null : { name: worn.name, count: 1, metadata: worn.metadata };
  }
  return null;
}

function weightOf(state) {
  let total = 0;
  for (const row of state.rows.values()) total += rules.rowWeight(state.getDefinition(row.name), row.count);
  return total;
}

function matching(state, name, filter) {
  if (!rules.isValidItemName(name)) return [];
  return [...state.rows.keys()].sort((a, b) => a - b)
    .map(slot => ({ slot, row: state.rows.get(slot) }))
    .filter(entry => entry.row.name === name && rules.metadataMatches(entry.row.metadata, filter));
}

// ---- writing: a plan is a list of { slot, before, after }; `after` null empties the slot. Only commit() mutates. ----

function commit(state, writes) {
  for (const write of writes) {
    if (rules.isGearSlot(write.slot)) state.equip[write.slot] = write.after === null ? null : { name: write.after.name, metadata: write.after.metadata };
    else if (write.after === null) state.rows.delete(write.slot);
    else state.rows.set(write.slot, { name: write.after.name, count: write.after.count, metadata: write.after.metadata });
  }
}

function checkWeight(state, delta) {
  return delta > 0 && weightOf(state) + delta > state.maxWeight ? fail("TOO_HEAVY", "WEIGHT_LIMIT") : null;
}

function planAdd(state, name, count, metadata, slot) {
  if (!rules.isValidItemName(name) || !rules.isValidCount(count)) return fail("INVALID_INPUT", "ADD_ARGUMENTS");
  if (slot !== undefined && !isInt(slot, 1, state.slots)) return fail("INVALID_INPUT", "SLOT_INVALID");
  const definition = state.getDefinition(name);
  if (!definition) return fail("UNKNOWN_ITEM", "UNDEFINED");
  const refusal = rules.placementCode(definition, state);
  if (refusal) return fail(refusal, "PLACEMENT");
  const checked = rules.newItemMetadata(definition, metadata, state.now());
  if (!checked.ok) return checked;
  const heavy = checkWeight(state, rules.rowWeight(definition, count));
  if (heavy) return heavy;

  const limit = rules.stackLimit(definition);
  const probe = { name, metadata: checked.metadata };
  const writes = [];
  const fresh = () => clone(checked.metadata);
  if (slot !== undefined) {
    const row = state.rows.get(slot);
    if (!row) {
      if (count > limit) return fail("NO_SPACE", "SLOT_CAPACITY");
      writes.push({ slot, before: null, after: { name, count, metadata: fresh() } });
    } else if (rules.canStack(definition, probe, state.getDefinition(row.name), row) && row.count + count <= rules.MAX_COUNT) {
      writes.push({ slot, before: row, after: { name, count: row.count + count, metadata: row.metadata } });
    } else return fail("NO_SPACE", "SLOT_OCCUPIED");
    return { ok: true, writes };
  }

  let remaining = count;
  if (limit > 1) {
    for (const slotNumber of [...state.rows.keys()].sort((a, b) => a - b)) {
      if (remaining === 0) break;
      const row = state.rows.get(slotNumber);
      if (!rules.canStack(definition, probe, state.getDefinition(row.name), row) || row.count >= rules.MAX_COUNT) continue;
      const take = Math.min(remaining, rules.MAX_COUNT - row.count);
      writes.push({ slot: slotNumber, before: row, after: { name, count: row.count + take, metadata: row.metadata } });
      remaining -= take;
    }
  }
  // Rows still to create: one per `limit` units. For an item that does not stack that is `count` rows, so the free slots are counted first.
  const needed = Math.ceil(remaining / limit);
  if (needed > state.slots - state.rows.size) return fail("NO_SPACE", "NO_FREE_SLOT");
  for (let slotNumber = 1; remaining > 0; slotNumber += 1) {
    if (state.rows.has(slotNumber)) continue;
    const take = Math.min(limit, remaining);
    writes.push({ slot: slotNumber, before: null, after: { name, count: take, metadata: fresh() } });
    remaining -= take;
  }
  return { ok: true, writes };
}

function planRemove(state, name, count, options) {
  if (!rules.isValidItemName(name) || !rules.isValidCount(count) || !isPlain(options)) return fail("INVALID_INPUT", "REMOVE_ARGUMENTS");
  if (options.slot !== undefined && !isInt(options.slot, 1, state.slots)) return fail("INVALID_INPUT", "SLOT_INVALID");
  let filter;
  if (options.metadata !== undefined) {
    const checked = rules.validateMetadata(options.metadata);
    if (!checked.ok) return checked;
    filter = checked.metadata;
  }
  const candidates = matching(state, name, filter).filter(entry => options.slot === undefined || entry.slot === options.slot);
  if (candidates.reduce((sum, entry) => sum + entry.row.count, 0) < count) return fail("INSUFFICIENT_COUNT", "NOT_ENOUGH");
  const writes = [];
  let remaining = count;
  for (const { slot, row } of candidates) {
    if (remaining === 0) break;
    const take = Math.min(remaining, row.count);
    writes.push({ slot, before: row, after: take === row.count ? null : { name: row.name, count: row.count - take, metadata: row.metadata } });
    remaining -= take;
  }
  return { ok: true, writes };
}

// Shared by setMetadata (metadata given), setDurability (durability given) and wear (metadata given).
function planMetadata(state, slot, metadata, durability) {
  const row = readSlot(state, slot);
  if (row === null) return fail("INSUFFICIENT_COUNT", "SLOT_EMPTY");
  const definition = state.getDefinition(row.name);
  if (!definition) return fail("UNKNOWN_ITEM", "ORPHAN");
  if (row.count !== 1) return fail("INVALID_INPUT", "METADATA_STACK");
  const base = metadata === undefined ? clone(row.metadata) : metadata;
  const checked = rules.validateMetadata(base);
  if (!checked.ok) return checked;
  const next = checked.metadata;
  if (durability !== null) next.durability = durability;
  const old = row.metadata;
  if (definition.durability && definition.durability.decayMinutes !== undefined && next.createdAt === undefined && old.createdAt !== undefined) next.createdAt = old.createdAt;
  if (definition.kind === "container" && next.container === undefined && old.container !== undefined) next.container = old.container;
  const rechecked = rules.validateMetadata(next);
  if (!rechecked.ok) return rechecked;
  return { ok: true, writes: [{ slot, before: row, after: { name: row.name, count: row.count, metadata: rechecked.metadata } }] };
}

// ---- moving between slots and containers ----

// Resolves { container, slot } to an endpoint. A numeric slot is a grid slot of 1..slots; a gear slot name is an equipment slot of a player
// container. Anything else ("head" in lower case, 0, slots + 1, a key outside the six, a container without equipment) is INVALID_INPUT.
function resolveEndpoint(ref) {
  if (!isPlain(ref) || typeof ref.container !== "object" || ref.container === null) return fail("INVALID_INPUT", "ENDPOINT_INVALID");
  const state = states.get(ref.container);
  if (!state) return fail("INVALID_INPUT", "ENDPOINT_CONTAINER");
  const gear = typeof ref.slot === "string";
  if (gear ? !(state.equip !== null && rules.isGearSlot(ref.slot)) : !isInt(ref.slot, 1, state.slots)) return fail("INVALID_INPUT", gear ? "GEAR_SLOT_INVALID" : "SLOT_INVALID");
  return { ok: true, container: ref.container, state, slot: ref.slot, gear };
}

// Why `definition` cannot be placed at endpoint `to` (coming from endpoint `from`), or null. Equipment: kind gear and native.slot equal to the
// slot. Grid: the nesting and allow / deny rules, checked only when the item changes container (an item already inside stays valid).
function acceptCode(from, to, definition) {
  if (to.gear) return rules.canEquip(definition, to.slot) ? null : "WRONG_SLOT";
  if (from.state === to.state) return null;
  return rules.placementCode(definition, to.state);
}

// Moves, merges, swaps, splits, equips or unequips in one atomic step: `count` units from `from` to `to`, both { container, slot }.
//   destination empty            -> move (all units) or split (fewer); into / out of an equipment slot: equip / unequip
//   same item, stackable, equal metadata -> merge (units are added; a stack never passes 999 999 999)
//   otherwise occupied           -> swap, only for a whole row (count equals the row); both pieces must be accepted where they land
// Refusals: INVALID_INPUT (bad ref, slot, gear key, count), INSUFFICIENT_COUNT (nothing there or fewer units), UNKNOWN_ITEM (an orphan on
// either side), WRONG_SLOT, CONTAINER_NESTING / VETOED, NO_SPACE (occupied and not swappable, stack full), TOO_HEAVY.
// Success: { ok: true, op: "move" | "split" | "merge" | "swap" | "equip" | "unequip", changed: [{ container, slot }, ...] }.
function moveItem(from, to, count) {
  const src = resolveEndpoint(from);
  if (!src.ok) return src;
  const dst = resolveEndpoint(to);
  if (!dst.ok) return dst;
  if (src.state === dst.state && src.slot === dst.slot) return fail("INVALID_INPUT", "SAME_SLOT");
  if (!rules.isValidCount(count)) return fail("INVALID_INPUT", "COUNT_INVALID");

  const srcRow = readSlot(src.state, src.slot);
  if (srcRow === null || count > srcRow.count) return fail("INSUFFICIENT_COUNT", srcRow === null ? "SLOT_EMPTY" : "COUNT_EXCEEDS");
  const srcDef = src.state.getDefinition(srcRow.name);
  if (!srcDef) return fail("UNKNOWN_ITEM", "ORPHAN");
  const refusal = acceptCode(src, dst, srcDef);
  if (refusal) return fail(refusal, "DESTINATION");
  if (dst.gear && count !== 1) return fail("INVALID_INPUT", "GEAR_COUNT");

  const dstRow = readSlot(dst.state, dst.slot);
  const whole = count === srcRow.count;
  const writes = [];
  let op;
  if (dstRow === null) {
    writes.push({ ep: dst, before: null, after: { name: srcRow.name, count, metadata: whole ? srcRow.metadata : clone(srcRow.metadata) } });
    writes.push({ ep: src, before: srcRow, after: whole ? null : { name: srcRow.name, count: srcRow.count - count, metadata: srcRow.metadata } });
    op = dst.gear ? "equip" : src.gear ? "unequip" : whole ? "move" : "split";
  } else {
    const dstDef = dst.state.getDefinition(dstRow.name);
    if (!dstDef) return fail("UNKNOWN_ITEM", "ORPHAN");
    if (!src.gear && !dst.gear && rules.canStack(srcDef, srcRow, dstDef, dstRow)) {
      if (dstRow.count + count > rules.MAX_COUNT) return fail("NO_SPACE", "STACK_FULL");
      writes.push({ ep: dst, before: dstRow, after: { name: dstRow.name, count: dstRow.count + count, metadata: dstRow.metadata } });
      writes.push({ ep: src, before: srcRow, after: whole ? null : { name: srcRow.name, count: srcRow.count - count, metadata: srcRow.metadata } });
      op = "merge";
    } else {
      if (!whole) return fail("NO_SPACE", "SLOT_OCCUPIED");
      const back = acceptCode(dst, src, dstDef);
      if (back) return fail(back, "SWAP_BACK");
      if (dstRow.count !== 1 && src.gear) return fail("NO_SPACE", "GEAR_STACK");
      writes.push({ ep: dst, before: dstRow, after: { name: srcRow.name, count: srcRow.count, metadata: srcRow.metadata } });
      writes.push({ ep: src, before: srcRow, after: { name: dstRow.name, count: dstRow.count, metadata: dstRow.metadata } });
      op = dst.gear ? "equip" : src.gear ? "unequip" : "swap";
    }
  }

  // Weight (grid only: worn gear is outside it). A limit is only enforced on a container that gains weight, so a container that is already
  // over (a definition changed) can still be rearranged and emptied.
  const deltas = new Map();
  for (const write of writes) {
    if (write.ep.gear) continue;
    const before = write.before === null ? 0 : rules.rowWeight(write.ep.state.getDefinition(write.before.name), write.before.count);
    const after = write.after === null ? 0 : rules.rowWeight(write.ep.state.getDefinition(write.after.name), write.after.count);
    deltas.set(write.ep.state, (deltas.get(write.ep.state) || 0) + after - before);
  }
  for (const [state, delta] of deltas) {
    const heavy = checkWeight(state, delta);
    if (heavy) return heavy;
  }

  for (const write of writes) commit(write.ep.state, [{ slot: write.ep.slot, before: write.before, after: write.after }]);
  return { ok: true, op, changed: writes.map(write => ({ container: write.ep.container, slot: write.ep.slot })) };
}

// ---- checkpoints (STORY-04.15: the service's multi-step transaction) ----

// Captures the slot grid and the equipment of `container`; `restore()` puts back exactly the rows and worn pieces of that moment (it can be
// called more than once). Keeping the row references is a faithful copy because commit() never changes a stored row, a worn piece or their
// metadata in place: it always stores a new object, and every metadata it stores is a fresh copy (rules.validateMetadata / clone).
function checkpoint(container) {
  const state = states.get(container);
  if (!state) throw new TypeError("checkpoint needs a container created by this module");
  const rows = new Map(state.rows);
  const equip = state.equip === null ? null : { ...state.equip };
  return Object.freeze({
    restore() {
      state.rows.clear();
      for (const [slot, row] of rows) state.rows.set(slot, row);
      if (equip !== null) for (const slot of GEAR_SLOTS) state.equip[slot] = equip[slot];
    },
  });
}

module.exports = { createContainer, moveItem, checkpoint, ContainerError, CONTAINER_KINDS };
