"use strict";

// The one table that maps every service code to the wire code the page receives (plan section 4.12, ruling 1).
// Service codes are what the server, the export API and types/inventory.d.ts speak (plan 4.1 plus the new codes of ruling 1).
// Wire codes are the handoff's reason codes (handoff section 11). Handlers answer through toWire() and nothing else, so a code that
// is not in this table can never reach a client as free text. The page owns the pt-PT text of wire codes (STORY-07.01);
// the server's own chat / toast notices live in messages.js.
//
// Service codes the ruling does not list travel unchanged (tickets OP-4). They are still listed here, mapped to themselves, so the
// completeness test can tell "unchanged on purpose" from "forgotten".

const WIRE = Object.freeze({
  // Plan 4.1 error codes.
  NOT_READY: "OFFLINE",
  INVALID_INPUT: "INVALID_INPUT",
  UNKNOWN_ITEM: "UNKNOWN_ITEM",
  UNKNOWN_INVENTORY: "UNKNOWN_INVENTORY",
  NO_SPACE: "NO_SPACE",
  TOO_HEAVY: "WEIGHT",
  INSUFFICIENT_COUNT: "INSUFFICIENT_COUNT",
  SLOT_LOCKED: "STALE",
  REVISION_CONFLICT: "STALE",
  VETOED: "VETOED",
  ACCESS_DENIED: "CLOSED",
  TOO_FAR: "CLOSED",
  ITEM_NOT_USABLE: "ITEM_NOT_USABLE",
  ITEM_BROKEN: "BROKEN",
  COOLDOWN: "COOLDOWN",
  CONTAINER_NESTING: "CONTAINER_NESTING",
  DATABASE_UNAVAILABLE: "OFFLINE",
  RATE_LIMITED: "RATE_LIMITED",
  SESSION_MISMATCH: "SESSION_MISMATCH",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  // New service codes of ruling 1: they travel as themselves.
  WRONG_SLOT: "WRONG_SLOT",
  BUSY: "BUSY",
  TARGET_GONE: "TARGET_GONE",
  NO_TARGET: "NO_TARGET",
  AMBIGUOUS_TARGET: "AMBIGUOUS_TARGET",
  TARGET_CHANGED: "TARGET_CHANGED",
  ALREADY_SEARCHED: "ALREADY_SEARCHED",
  // User decision of 2026-12-09 (STORY-04.16): a request of a player whose search is active; it travels as itself.
  BEING_SEARCHED: "BEING_SEARCHED",
  // User decision of 2026-12-09 (STORY-04.18): a request of a dead player; same name as the use-end and close reason.
  DEAD: "DEAD",
});

// Why a use with a duration ended (ruling 1; the page shows a pt-PT text per reason, generic ones are reviewed in STORY-07.10).
// "OK" (done) and "user" (cancelled by the player) are the user decision of 2026-12-09 (STORY-04.07).
const USE_END_REASONS = Object.freeze(["DEAD", "MOVED", "CHANGED", "CLOSED", "OK", "user"]);

const SERVICE_CODES = Object.freeze(Object.keys(WIRE));
const WIRE_CODES = Object.freeze([...new Set(Object.values(WIRE))]);

const has = (table, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key);

function isServiceCode(code) { return has(WIRE, code); }
function isUseEndReason(reason) { return USE_END_REASONS.includes(reason); }

// Service code -> wire code. A value that is not a known service code (a typo, a thrown foreign error, a client-supplied string)
// becomes INTERNAL_ERROR: the wire never carries a code this table does not own.
function toWire(code) { return has(WIRE, code) ? WIRE[code] : WIRE.INTERNAL_ERROR; }

module.exports = Object.freeze({ SERVICE_CODES, WIRE_CODES, USE_END_REASONS, isServiceCode, isUseEndReason, toWire });
