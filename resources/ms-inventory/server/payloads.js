"use strict";

// Exact shapes of the client -> server events that STORY-04.02 owns (plan 4.3, section 8): `ms-inventory:open`, `:close`, `:move` and
// `:secondary:close`. Pure: no globals, no service. Every parser answers { ok: true, value } with a fresh object built from the checked
// fields only, or { ok: false } (the route then answers INVALID_INPUT before the service is called). Unknown keys, a missing key, a
// non-integer, a float, a string where a number belongs and any gear slot outside the six names of the 02.03 constant are all refused.
// A client never names an item, a metadata value, a coordinate or an identity: every accepted field is an id, an integer or a slot.

const { GEAR_SLOTS } = require("./items");

const REQ_ID_MAX_LENGTH = 24;
const SLOT_MAX = 1000; // the largest grid the container model builds (container.js SLOTS_MAX); the real slot count is checked by the service
const COUNT_MAX = 999999999; // rules.MAX_COUNT
const REV_MAX = Number.MAX_SAFE_INTEGER;
const INVENTORIES = Object.freeze(["player", "secondary", "equipment"]);

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
// Exactly these keys: all present, nothing else (symbols and non-enumerable keys cannot come out of a JSON payload).
const hasExactKeys = (object, keys) => isPlain(object) && Object.keys(object).length === keys.length && keys.every(key => has(object, key));
const BAD = Object.freeze({ ok: false });
const good = value => ({ ok: true, value });

const parseEmpty = input => (hasExactKeys(input, []) ? good({}) : BAD);

// { inv: "player" | "secondary", slot: integer } or { inv: "equipment", slot: one of the six gear slot names, case-exact }.
function parseEndpoint(value) {
  if (!hasExactKeys(value, ["inv", "slot"]) || typeof value.inv !== "string" || !INVENTORIES.includes(value.inv)) return BAD;
  if (value.inv === "equipment") return typeof value.slot === "string" && GEAR_SLOTS.includes(value.slot) ? good({ inv: "equipment", slot: value.slot }) : BAD;
  return isInt(value.slot, 1, SLOT_MAX) ? good({ inv: value.inv, slot: value.slot }) : BAD;
}

// { reqId, from, to, count, rev, toRev? } (plan 4.3: move, stack, swap, split, equip, unequip and drop-to-ground). `toRev` (STORY-04.15) is
// optional: the destination rev the client saw, checked by the service only when the destination is another inventory. Absent = not checked.
const MOVE_KEYS = Object.freeze(["reqId", "from", "to", "count", "rev"]);
function parseMove(input) {
  const withToRev = isPlain(input) && has(input, "toRev");
  if (!hasExactKeys(input, withToRev ? [...MOVE_KEYS, "toRev"] : MOVE_KEYS)) return BAD;
  if (typeof input.reqId !== "string" || input.reqId.length < 1 || input.reqId.length > REQ_ID_MAX_LENGTH) return BAD;
  const from = parseEndpoint(input.from);
  const to = parseEndpoint(input.to);
  if (!from.ok || !to.ok || !isInt(input.count, 1, COUNT_MAX) || !isInt(input.rev, 0, REV_MAX)) return BAD;
  if (withToRev && !isInt(input.toRev, 0, REV_MAX)) return BAD;
  const value = { reqId: input.reqId, from: from.value, to: to.value, count: input.count, rev: input.rev };
  if (withToRev) value.toRev = input.toRev;
  return good(value);
}

const validReqId = value => typeof value === "string" && value.length >= 1 && value.length <= REQ_ID_MAX_LENGTH;

// `ms-inventory:container:open` { reqId, slot, rev } (STORY-04.12): «Abrir» on a backpack of the player's own grid. `rev` is the player
// inventory's, as in `use`: the server refuses it as stale when the inventory moved on.
function parseContainerOpen(input) {
  if (!hasExactKeys(input, ["reqId", "slot", "rev"]) || !validReqId(input.reqId) || !isInt(input.slot, 1, SLOT_MAX) || !isInt(input.rev, 0, REV_MAX)) return BAD;
  return good({ reqId: input.reqId, slot: input.slot, rev: input.rev });
}

// `ms-inventory:drop` { reqId, slot, count, rev } (STORY-04.12): «Largar» from a grid slot of the player's own inventory while a stash, a
// backpack or a search is open (the Ground is not the secondary), so the move message cannot name the destination. The new drop's slot and
// position are the server's.
function parseDrop(input) {
  if (!hasExactKeys(input, ["reqId", "slot", "count", "rev"]) || !validReqId(input.reqId) || !isInt(input.slot, 1, SLOT_MAX)
    || !isInt(input.count, 1, COUNT_MAX) || !isInt(input.rev, 0, REV_MAX)) return BAD;
  return good({ reqId: input.reqId, slot: input.slot, count: input.count, rev: input.rev });
}

// `ms-inventory:drop:spawnfailed` { key } (STORY-04.19): the client names the ground drop whose world object it could not create. Exactly one
// key, and it must be the shape of a drop key (`drop:<uuid>`, 41 characters); a stored inventory key of another kind is never accepted.
const DROP_KEY = /^drop:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseSpawnFailed(input) {
  if (!hasExactKeys(input, ["key"]) || typeof input.key !== "string" || input.key.length !== 41 || !DROP_KEY.test(input.key)) return BAD;
  return good({ key: input.key });
}

module.exports = Object.freeze({
  parseOpen: parseEmpty, parseClose: parseEmpty, parseSecondaryClose: parseEmpty, parseMove, parseEndpoint, parseContainerOpen, parseDrop, parseSpawnFailed,
  SLOT_MAX, COUNT_MAX, REV_MAX, INVENTORIES,
});
