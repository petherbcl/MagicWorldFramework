"use strict";

// Pure item rules of ms-inventory (STORY-04.01; plan 3.4, 3.5, 4.12 and 4.13 rulings 1 and 2): item document bounds, metadata validation,
// stacking, weight, equipment slots, placement restrictions and lazily computed durability. No ArcaneMP globals, no Sql, no timers and no
// clock of its own: every function that needs "now" takes it as an argument. Nothing here mutates its inputs.
//
// Failures are plain results `{ ok: false, code, reason }` (plan P4: callers are event handlers), where `code` is a service code of
// server/codes.js and `reason` is a short stable name for the log. A reason never contains a metadata value.

const { GEAR_SLOTS, ITEM_NAME_PATTERN, MAX_STACK_COUNT } = require("./items");

const MAX_COUNT = MAX_STACK_COUNT; // 999 999 999 per slot (plan 3.4, P9)
const METADATA_MAX_BYTES = 2048; // UTF-8 length of the JSON text
const METADATA_MAX_DEPTH = 4; // nesting levels; the metadata object itself is level 1, so {a:{b:{c:{d:1}}}} is the deepest accepted
const METADATA_KEY_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const METADATA_MAX_NODES = 2048; // early bail-out for absurdly wide input: 2048 bytes cannot hold more nodes than this anyway
const LABEL_MAX = 120;
const DESCRIPTION_MAX = 400;
const DURABILITY_MAX = 100;
const CONTAINER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // `container:<uuid>` inventory key (plan 4.9)
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const RESERVED_METADATA_KEYS = Object.freeze(["durability", "createdAt", "container", "gear", "label", "description"]);

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const fail = (code, reason) => ({ ok: false, code, reason });
const textLength = text => Array.from(text).length;

// ---- counts, slots, gear slots ----

function isValidCount(value) { return isInt(value, 1, MAX_COUNT); }
function isGearSlot(key) { return typeof key === "string" && GEAR_SLOTS.includes(key); }
function isDurabilityValue(value) { return isInt(value, 0, DURABILITY_MAX); }
function isValidItemName(name) { return typeof name === "string" && ITEM_NAME_PATTERN.test(name); }

// ---- metadata (plan 3.4) ----

// Checks one reserved key. Reserved keys have fixed shapes; every other key is free-form JSON under the generic bounds.
function checkReserved(key, value) {
  switch (key) {
    case "durability": return isInt(value, 0, DURABILITY_MAX) ? null : "METADATA_DURABILITY_INVALID";
    case "createdAt": return isInt(value, 1, Number.MAX_SAFE_INTEGER) ? null : "METADATA_CREATED_AT_INVALID";
    case "container": return typeof value === "string" && CONTAINER_ID_PATTERN.test(value) ? null : "METADATA_CONTAINER_INVALID";
    case "gear": return isPlain(value) ? null : "METADATA_GEAR_INVALID";
    case "label": return typeof value === "string" && textLength(value) >= 1 && textLength(value) <= LABEL_MAX && !CONTROL_CHARACTERS.test(value) ? null : "METADATA_LABEL_INVALID";
    case "description": return typeof value === "string" && textLength(value) >= 1 && textLength(value) <= DESCRIPTION_MAX && !CONTROL_CHARACTERS.test(value.replace(/\n/g, "")) ? null : "METADATA_DESCRIPTION_INVALID";
    default: return null;
  }
}

// Deep-copies one JSON value, enforcing keys, depth and node budget. Returns { value } or { reason }. `level` is the nesting level of `value`.
function copyValue(value, level, budget) {
  if (--budget.nodes < 0) return { reason: "METADATA_TOO_LARGE" };
  if (value === null || typeof value === "boolean") return { value };
  if (typeof value === "string") return { value };
  if (typeof value === "number") return Number.isFinite(value) ? { value } : { reason: "METADATA_VALUE_INVALID" };
  if (Array.isArray(value)) {
    if (level > METADATA_MAX_DEPTH) return { reason: "METADATA_TOO_DEEP" };
    const out = [];
    for (const entry of value) {
      const copied = copyValue(entry, level + 1, budget);
      if (copied.reason) return copied;
      out.push(copied.value);
    }
    return { value: out };
  }
  if (isPlain(value)) {
    if (level > METADATA_MAX_DEPTH) return { reason: "METADATA_TOO_DEEP" };
    const out = {};
    for (const key of Object.keys(value)) {
      // "__proto__" matches the key pattern but would rewrite the prototype of the copy on assignment.
      if (!METADATA_KEY_PATTERN.test(key) || key === "__proto__") return { reason: "METADATA_KEY_INVALID" };
      const copied = copyValue(value[key], level + 1, budget);
      if (copied.reason) return copied;
      out[key] = copied.value;
    }
    return { value: out };
  }
  return { reason: "METADATA_VALUE_INVALID" }; // undefined, function, symbol, bigint, class instance, ...
}

// Validates a metadata object and returns a deep, normalized copy the caller can keep: { ok: true, metadata } or
// { ok: false, code: "INVALID_INPUT", reason }. `undefined` is accepted as "no metadata" ({}); null is not.
function validateMetadata(value) {
  if (value === undefined) return { ok: true, metadata: {} };
  if (!isPlain(value)) return fail("INVALID_INPUT", "METADATA_NOT_OBJECT");
  const copied = copyValue(value, 1, { nodes: METADATA_MAX_NODES });
  if (copied.reason) return fail("INVALID_INPUT", copied.reason);
  const metadata = copied.value;
  for (const key of RESERVED_METADATA_KEYS) {
    if (has(metadata, key)) {
      const reason = checkReserved(key, metadata[key]);
      if (reason) return fail("INVALID_INPUT", reason);
    }
  }
  if (new TextEncoder().encode(JSON.stringify(metadata)).length > METADATA_MAX_BYTES) return fail("INVALID_INPUT", "METADATA_TOO_LARGE");
  return { ok: true, metadata };
}

// Structural deep equality of two JSON values; object key order does not matter, array order does.
function metadataEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((entry, index) => metadataEqual(entry, b[index]));
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return keysA.length === keysB.length && keysA.every(key => has(b, key) && metadataEqual(a[key], b[key]));
}

// Search / remove filter (the ox rule): every key of `filter` must be present in `metadata` with a deep-equal value, objects recursively as
// a subset. `undefined` and `{}` match everything. Arrays compare whole.
function metadataMatches(metadata, filter) {
  if (filter === undefined || filter === null) return true;
  if (!isPlain(filter) || !isPlain(metadata)) return metadataEqual(metadata, filter);
  return Object.keys(filter).every(key => has(metadata, key)
    && (isPlain(filter[key]) && isPlain(metadata[key]) ? metadataMatches(metadata[key], filter[key]) : metadataEqual(metadata[key], filter[key])));
}

// ---- equipment (plan 4.13 rulings 1 and 2) ----

// Validates an equipment document { <gearSlot>: { name, metadata } | null }. Only the six keys of GEAR_SLOTS exist (case-exact); any other key
// (an unknown name, or "head" in lower case) is INVALID_INPUT. Any of the six may be missing, null or empty: a body without clothes is valid. Returns
// { ok: true, equipment } with a normalized copy holding all six keys (null when empty), or { ok: false, code: "INVALID_INPUT", reason }.
function validateEquipment(value) {
  if (value === undefined || value === null) value = {};
  if (!isPlain(value)) return fail("INVALID_INPUT", "EQUIPMENT_NOT_OBJECT");
  for (const key of Object.keys(value)) if (!isGearSlot(key)) return fail("INVALID_INPUT", "EQUIPMENT_SLOT_UNKNOWN");
  const equipment = {};
  for (const slot of GEAR_SLOTS) {
    const entry = has(value, slot) ? value[slot] : null;
    if (entry === null || entry === undefined) { equipment[slot] = null; continue; }
    if (!isPlain(entry)) return fail("INVALID_INPUT", "EQUIPMENT_ITEM_INVALID");
    for (const key of Object.keys(entry)) if (key !== "name" && key !== "metadata") return fail("INVALID_INPUT", "EQUIPMENT_ITEM_INVALID");
    if (!isValidItemName(entry.name)) return fail("INVALID_INPUT", "EQUIPMENT_ITEM_INVALID");
    const checked = validateMetadata(entry.metadata);
    if (!checked.ok) return checked;
    equipment[slot] = { name: entry.name, metadata: checked.metadata };
  }
  return { ok: true, equipment };
}

// An item goes into an equipment slot only if it is kind "gear" and its native.slot equals that slot (ruling 4.13-1).
function canEquip(definition, gearSlot) {
  return Boolean(definition) && definition.kind === "gear" && isGearSlot(gearSlot)
    && Boolean(definition.native) && definition.native.slot === gearSlot;
}

// ---- stacking, weight, placement ----

// Units one slot holds: 1 for an item that does not stack, MAX_COUNT otherwise.
function stackLimit(definition) { return definition && definition.stack === true && definition.kind !== "gear" && definition.kind !== "container" ? MAX_COUNT : 1; }

// Two rows stack only when both definitions exist, the name is equal, the definition has stack: true and the metadata is deep-equal (plan 3.4).
// Gear never stacks whatever its metadata (ruling 4.13-2); neither does a container item (each owns an inventory that is created on its first
// open, so two blank ones must never share a row). An orphan row (no definition) never stacks (P10).
function canStack(definitionA, rowA, definitionB, rowB) {
  if (!definitionA || !definitionB) return false;
  if (rowA.name !== rowB.name || definitionA.name !== definitionB.name) return false;
  if (stackLimit(definitionA) === 1 || stackLimit(definitionB) === 1) return false;
  return metadataEqual(rowA.metadata, rowB.metadata);
}

// Grams of `count` units. An orphan (no definition) weighs 0: its weight is unknown, and it must not make the whole inventory unusable.
function rowWeight(definition, count) { return definition ? definition.weight * count : 0; }

// Whether an item may be placed into an inventory: { kind, allow?, deny? } describe the destination. Containers never go into containers
// (CONTAINER_NESTING); a container's own allow / deny lists (plan 3.5) refuse with VETOED, the generic "refused by a rule" code, because no
// dedicated code exists. Returns null when allowed, else the service code.
function placementCode(definition, destination) {
  if (definition.kind === "container" && destination.kind === "container") return "CONTAINER_NESTING";
  if (Array.isArray(destination.allow) && !destination.allow.includes(definition.name)) return "VETOED";
  if (Array.isArray(destination.deny) && destination.deny.includes(definition.name)) return "VETOED";
  return null;
}

// ---- durability / decay (computed lazily; nothing is stored by reading) ----

function assertNow(nowMs) { if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite number"); }

// Durability state of a row at `nowMs` (injected). `metadata.durability` (0..100, default 100) is the wear caused by use only; time decay is a
// pure function of `metadata.createdAt` and the definition's `decayMinutes` and is subtracted on read, so a read never writes and use wear
// never double-counts the decay. Without a createdAt the decay cannot be computed and is not applied (an item is never broken by a guess).
//   tracked: durability applies (definition has degradePerUse / decayMinutes, or the row stores a durability)
//   value:   0..100 integer, null when not tracked
//   broken:  tracked and value 0 (the item is flagged, never deleted here)
//   remove:  broken and the definition says removeWhenBroken (the service decides when to act)
function durabilityState(definition, metadata, nowMs) {
  assertNow(nowMs);
  const config = (definition && definition.durability) || {};
  const stored = metadata && isInt(metadata.durability, 0, DURABILITY_MAX) ? metadata.durability : null;
  const tracked = stored !== null || config.degradePerUse !== undefined || config.decayMinutes !== undefined;
  if (!tracked) return { tracked: false, value: null, broken: false, remove: false };
  let value = stored === null ? DURABILITY_MAX : stored;
  if (config.decayMinutes !== undefined && metadata && isInt(metadata.createdAt, 1, Number.MAX_SAFE_INTEGER)) {
    const elapsed = Math.max(0, nowMs - metadata.createdAt);
    const fraction = Math.min(1, elapsed / (config.decayMinutes * 60000));
    // ceil: the value reaches 0 only once the whole decay time has elapsed.
    value = Math.max(0, Math.ceil(value - DURABILITY_MAX * fraction));
  }
  const broken = value <= 0;
  return { tracked: true, value, broken, remove: broken && config.removeWhenBroken === true };
}

// One use of an item: lowers the stored durability by `degradePerUse` (floor 0). Returns { metadata (a copy), durability (the state after) }.
// A definition without degradePerUse leaves the metadata as it is.
function wearMetadata(definition, metadata, nowMs) {
  assertNow(nowMs);
  const copy = JSON.parse(JSON.stringify(metadata || {}));
  const degrade = definition && definition.durability ? definition.durability.degradePerUse : undefined;
  if (degrade !== undefined) {
    const stored = isInt(copy.durability, 0, DURABILITY_MAX) ? copy.durability : DURABILITY_MAX;
    copy.durability = Math.max(0, stored - degrade);
  }
  return { metadata: copy, durability: durabilityState(definition, copy, nowMs) };
}

// Metadata for a freshly created item: a validated copy plus `createdAt = nowMs` when the definition decays and the caller gave none.
// Returns the validateMetadata result shape.
function newItemMetadata(definition, metadata, nowMs) {
  const checked = validateMetadata(metadata);
  if (!checked.ok) return checked;
  if (definition && definition.durability && definition.durability.decayMinutes !== undefined && !has(checked.metadata, "createdAt")) {
    assertNow(nowMs);
    checked.metadata.createdAt = Math.floor(nowMs) >= 1 ? Math.floor(nowMs) : 1;
    return validateMetadata(checked.metadata); // re-check the size bound with the stamp included
  }
  return checked;
}

module.exports = {
  MAX_COUNT, METADATA_MAX_BYTES, METADATA_MAX_DEPTH, METADATA_KEY_PATTERN, LABEL_MAX, DESCRIPTION_MAX, DURABILITY_MAX, RESERVED_METADATA_KEYS,
  isValidCount, isGearSlot, isValidItemName, isDurabilityValue,
  validateMetadata, metadataEqual, metadataMatches, validateEquipment, canEquip,
  stackLimit, canStack, rowWeight, placementCode,
  durabilityState, wearMetadata, newItemMetadata,
};
