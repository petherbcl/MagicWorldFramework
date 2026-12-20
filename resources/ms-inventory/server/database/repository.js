"use strict";
const { schemaFor } = require("./schema");

// Repository over the injected ms-sql `Sql` export (plan sections 3.1 to 3.3). It never imports a database driver and
// names no schema: all SQL is unqualified and portable (`?` placeholders, no dialect branches except the
// current-schema expression of the dependency check). It holds no state besides the injected `sql`, `clock` and `logger`.
// `sql` is the ms-sql API or a function that yields it, so a reloaded ms-sql export is never stale.

const SCHEMA_LOCK = "ms-inventory:schema";
const MAX_DEADLOCK_RETRIES = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const KINDS = Object.freeze(["player", "stash", "container", "drop"]);
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024; // ceiling of one items / equipment document
const MAX_LOG_DETAILS_BYTES = 2048; // plan 3.1: details of a log row, no secrets
const INT_MAX = 2147483647;
const DEFAULT_PURGE_BATCH = 1000;
const MAX_PURGE_BATCH = 5000;
const MAX_PURGE_ROUNDS = 100000; // bound of the retention loop, so it can never spin forever
const ID_PATTERN = /^[1-9][0-9]{0,18}$/;
const ACTION_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const COLUMNS = "id,inventory_key,kind,character_id,slots,max_weight,items,equipment,area_id,virtual_world,pos_x,pos_y,pos_z,expires_at,version,created_at,updated_at";

// Coded error: `code` is stable, the message never carries parameter values or driver text.
class InventoryRepositoryError extends Error {
  constructor(code) { super(code); this.name = "InventoryRepositoryError"; this.code = code; }
}
const check = (condition, code) => { if (!condition) throw new InventoryRepositoryError(code); };

const isText = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max;
const isInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const isNullish = value => value === undefined || value === null;
// BIGINT ids travel as decimal strings; a safe integer number is accepted and normalised.
function bigId(value, code) {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  check(typeof text === "string" && ID_PATTERN.test(text), code);
  return text;
}
function optionalBigId(value, code) { return isNullish(value) ? null : bigId(value, code); }
function toDate(value, code) {
  const date = value instanceof Date ? value : new Date(value);
  check(typeof value !== "boolean" && value !== null && Number.isFinite(date.getTime()), code);
  return date;
}
// Encodes a JSON document for a JSONB / JSON column and enforces the size ceiling. Never logs the document.
function encode(value, maxBytes, code) {
  let text;
  try { text = JSON.stringify(value); } catch { text = undefined; }
  check(typeof text === "string" && Buffer.byteLength(text, "utf8") <= maxBytes, code);
  return text;
}
// Drivers return JSON columns already parsed; MySQL family drivers may still hand back text.
function decode(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") { try { return JSON.parse(value); } catch { return null; } }
  return value;
}
// Names the failing entry on a repository / driver error without ever copying a value (STORY-04.04). A pure addition: the code and kind stay.
function tagKey(error, input) {
  if (error !== null && typeof error === "object" && error.inventoryKey === undefined && input !== null && typeof input === "object" && typeof input.key === "string") {
    try { error.inventoryKey = input.key; } catch { /* a frozen foreign error stays untagged */ }
  }
  return error;
}
function tagLog(error, index) {
  if (error !== null && typeof error === "object") { try { error.logIndex = index; } catch { /* untagged */ } }
  return error;
}
const toMs = value => (value === null || value === undefined ? null : new Date(value).getTime());
const numberOrNull = value => (value === null || value === undefined ? null : Number(value));

function validateRow(input, { forCreate }) {
  check(input !== null && typeof input === "object", "INVALID_ROW");
  check(Array.isArray(input.items), "INVALID_ROW");
  check(isInt(input.slots, 1, INT_MAX) && isInt(input.maxWeight, 1, INT_MAX), "INVALID_ROW");
  check(isNullish(input.equipment) || (typeof input.equipment === "object" && !Array.isArray(input.equipment)), "INVALID_ROW");
  const out = {
    slots: input.slots, maxWeight: input.maxWeight,
    items: encode(input.items, MAX_DOCUMENT_BYTES, "INVALID_ROW"),
    equipment: isNullish(input.equipment) ? null : encode(input.equipment, MAX_DOCUMENT_BYTES, "INVALID_ROW"),
  };
  if (!forCreate) return out;
  check(isText(input.key, 96), "INVALID_ROW");
  check(KINDS.includes(input.kind), "INVALID_ROW");
  out.key = input.key; out.kind = input.kind;
  out.characterId = optionalBigId(input.characterId, "INVALID_ROW");
  check(input.kind !== "player" || out.characterId !== null, "INVALID_ROW"); // a player inventory always belongs to a character
  check(isNullish(input.areaId) || isText(input.areaId, 64), "INVALID_ROW");
  check(isNullish(input.virtualWorld) || isInt(input.virtualWorld, -INT_MAX, INT_MAX), "INVALID_ROW");
  out.areaId = input.areaId ?? null; out.virtualWorld = input.virtualWorld ?? null;
  const position = input.position ?? null;
  check(position === null || (typeof position === "object" && [position.x, position.y, position.z].every(Number.isFinite)), "INVALID_ROW");
  out.position = position === null ? null : { x: position.x, y: position.y, z: position.z };
  check(input.kind !== "drop" || !isNullish(input.expiresAt), "INVALID_ROW"); // a drop without expiry would never load nor purge
  out.expiresAt = isNullish(input.expiresAt) ? null : toDate(input.expiresAt, "INVALID_ROW");
  return out;
}

function validateUpdate(input) {
  check(input !== null && typeof input === "object", "INVALID_ROW");
  const id = bigId(input.id, "INVALID_ROW");
  check(isInt(input.version, 0, INT_MAX - 1), "INVALID_ROW");
  return { id, version: input.version, ...validateRow(input, { forCreate: false }) };
}

function validateDelete(input) {
  check(input !== null && typeof input === "object", "INVALID_ROW");
  const id = bigId(input.id, "INVALID_ROW");
  check(isInt(input.version, 0, INT_MAX), "INVALID_ROW");
  return { id, version: input.version };
}

function validateLog(entry) {
  check(entry !== null && typeof entry === "object", "INVALID_LOG");
  check(typeof entry.action === "string" && ACTION_PATTERN.test(entry.action), "INVALID_LOG");
  check(isText(entry.inventoryKey, 96), "INVALID_LOG");
  check(isNullish(entry.targetKey) || isText(entry.targetKey, 96), "INVALID_LOG");
  check(isNullish(entry.itemName) || isText(entry.itemName, 64), "INVALID_LOG");
  check(isNullish(entry.itemCount) || isInt(entry.itemCount, 0, INT_MAX), "INVALID_LOG");
  return {
    action: entry.action, inventoryKey: entry.inventoryKey,
    actorUserId: optionalBigId(entry.actorUserId, "INVALID_LOG"), actorCharacterId: optionalBigId(entry.actorCharacterId, "INVALID_LOG"),
    targetKey: entry.targetKey ?? null, itemName: entry.itemName ?? null, itemCount: entry.itemCount ?? null,
    details: encode(entry.details ?? {}, MAX_LOG_DETAILS_BYTES, "INVALID_LOG"),
    at: isNullish(entry.at) ? null : toDate(entry.at, "INVALID_LOG"),
  };
}

class Repository {
  constructor(sql, { clock = Date.now, logger = console } = {}) { this.source = sql; this.clock = clock; this.logger = logger; }
  get sql() {
    const sql = typeof this.source === "function" ? this.source() : this.source;
    // While ms-sql is stopped the runtime has removed its export: fail with a coded error, not a TypeError.
    if (!sql) throw Object.assign(new Error("ms-sql export is unavailable"), { code: "SQL_UNAVAILABLE", kind: "NOT_READY" });
    return sql;
  }
  now() { return new Date(this.clock()); }
  async transaction(fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.sql.transaction(fn); }
      catch (error) {
        // MySQL/MariaDB may pick a transaction as deadlock victim; everything inside is rolled back, so replay it.
        if (error?.kind === "DEADLOCK" && attempt < MAX_DEADLOCK_RETRIES) continue;
        throw error;
      }
    }
  }
  // Creates both tables if missing. DDL is not transactional on MySQL/MariaDB, so the application lock (not a
  // transaction) is the common mechanism. The dependency check runs first: nothing is created without ms_characters.
  async createTables() {
    const sql = this.sql;
    const statements = schemaFor(sql.dialect);
    await sql.withLock(SCHEMA_LOCK, async db => {
      const current = sql.dialect === "postgres" ? "current_schema()" : "DATABASE()";
      check(await db.single(`SELECT 1 AS present FROM information_schema.tables WHERE table_schema=${current} AND table_name='ms_characters'`), "MS_CHARACTER_SCHEMA_MISSING");
      for (const statement of statements) await db.query(statement);
    });
  }
  map(row) {
    if (!row) return null;
    const hasPosition = row.pos_x !== null && row.pos_x !== undefined && row.pos_y !== null && row.pos_y !== undefined && row.pos_z !== null && row.pos_z !== undefined;
    return {
      id: String(row.id), key: row.inventory_key, kind: row.kind,
      characterId: row.character_id === null || row.character_id === undefined ? null : String(row.character_id),
      slots: Number(row.slots), maxWeight: Number(row.max_weight),
      items: decode(row.items) ?? [], equipment: decode(row.equipment),
      areaId: row.area_id ?? null, virtualWorld: numberOrNull(row.virtual_world),
      position: hasPosition ? { x: Number(row.pos_x), y: Number(row.pos_y), z: Number(row.pos_z) } : null,
      expiresAt: toMs(row.expires_at), version: Number(row.version),
      createdAt: toMs(row.created_at), updatedAt: toMs(row.updated_at),
    };
  }
  async loadByKey(key) {
    check(isText(key, 96), "INVALID_KEY");
    return this.map(await this.sql.single(`SELECT ${COLUMNS} FROM ms_inventories WHERE inventory_key=?`, [key]));
  }
  // Live drops (expires_at in the future, by the injected clock), oldest first.
  async loadDrops() {
    const rows = await this.sql.query(`SELECT ${COLUMNS} FROM ms_inventories WHERE kind='drop' AND expires_at > ? ORDER BY id`, [this.now()]);
    return rows.map(row => this.map(row));
  }
  // Drops whose lifetime ended and are still stored (STORY-04.11: the purge deletes and logs them), oldest first.
  async loadExpiredDrops() {
    const rows = await this.sql.query(`SELECT ${COLUMNS} FROM ms_inventories WHERE kind='drop' AND expires_at <= ? ORDER BY id`, [this.now()]);
    return rows.map(row => this.map(row));
  }
  // The four writers below take `db` (the pool or a transaction) so writeBatch can run them in one transaction.
  async insertInventory(db, input) {
    const row = validateRow(input, { forCreate: true });
    const at = this.now();
    const id = await db.insert(
      "INSERT INTO ms_inventories(inventory_key,kind,character_id,slots,max_weight,items,equipment,area_id,virtual_world,pos_x,pos_y,pos_z,expires_at,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)",
      [row.key, row.kind, row.characterId, row.slots, row.maxWeight, row.items, row.equipment, row.areaId, row.virtualWorld,
        row.position?.x ?? null, row.position?.y ?? null, row.position?.z ?? null, row.expiresAt, at, at]);
    return { key: row.key, id: String(id), version: 0 };
  }
  // Optimistic update: another writer (or a stale copy) leaves the row unchanged and raises VERSION_CONFLICT.
  async updateInventory(db, input) {
    const row = validateUpdate(input);
    const changed = await db.update(
      "UPDATE ms_inventories SET items=?,equipment=?,slots=?,max_weight=?,version=version+1,updated_at=? WHERE id=? AND version=?",
      [row.items, row.equipment, row.slots, row.maxWeight, this.now(), row.id, row.version]);
    check(changed === 1, "VERSION_CONFLICT");
    return { id: row.id, version: row.version + 1 };
  }
  // Only a drop can be deleted (the emptied-drop case); the version guard detects a concurrent writer like an update.
  async deleteInventory(db, input) {
    const row = validateDelete(input);
    const changed = await db.update("DELETE FROM ms_inventories WHERE id=? AND version=? AND kind='drop'", [row.id, row.version]);
    check(changed === 1, "VERSION_CONFLICT");
    return { id: row.id };
  }
  async insertLog(db, entry) {
    const row = validateLog(entry);
    await db.query(
      "INSERT INTO ms_inventory_log(at,action,actor_user_id,actor_character_id,inventory_key,target_key,item_name,item_count,details) VALUES(?,?,?,?,?,?,?,?,?)",
      [row.at ?? this.now(), row.action, row.actorUserId, row.actorCharacterId, row.inventoryKey, row.targetKey, row.itemName, row.itemCount, row.details]);
  }
  // The flush transaction: creates, updates, deletes and log rows are written atomically. Everything is validated before
  // the transaction opens. A stale update or delete (VERSION_CONFLICT) rolls the whole batch back. A UNIQUE_VIOLATION on
  // a create is an invariant break (one owner per process): logged, never retried, and rethrown for the caller to degrade.
  async writeBatch({ creates = [], updates = [], deletes = [], logs = [] } = {}) {
    for (const list of [creates, updates, deletes, logs]) check(Array.isArray(list), "INVALID_BATCH");
    // Dry validation pass (pure, no database): a malformed entry never reaches a half-open transaction.
    // A failing entry is identified on the error (STORY-04.04): `inventoryKey` is the optional `key` of the create / update / delete input
    // (an extra field the writers ignore) and `logIndex` the position in `logs`, so the flush can isolate one bad inventory or log row
    // instead of failing every flush for ever. Neither field carries a value from the document.
    const tagged = (input, run) => {
      try { return run(); } catch (error) { throw tagKey(error, input); }
    };
    creates.forEach(input => tagged(input, () => validateRow(input, { forCreate: true })));
    updates.forEach(input => tagged(input, () => validateUpdate(input)));
    deletes.forEach(input => tagged(input, () => validateDelete(input)));
    logs.forEach((entry, index) => { try { validateLog(entry); } catch (error) { throw tagLog(error, index); } });
    if (creates.length + updates.length + deletes.length + logs.length === 0) return { created: [], updated: [], deleted: [] };
    try {
      return await this.transaction(async db => {
        const created = [], updated = [], deleted = [];
        // The database errors of one row (VERSION_CONFLICT, UNIQUE_VIOLATION, foreign key) are tagged with that inventory's key too.
        const step = async (input, run) => { try { return await run(); } catch (error) { throw tagKey(error, input); } };
        for (const input of creates) created.push(await step(input, () => this.insertInventory(db, input)));
        for (const input of updates) updated.push(await step(input, () => this.updateInventory(db, input)));
        for (const input of deletes) deleted.push(await step(input, () => this.deleteInventory(db, input)));
        for (const entry of logs) await this.insertLog(db, entry);
        return { created, updated, deleted };
      });
    } catch (error) {
      if (error?.kind === "UNIQUE_VIOLATION") this.logger.error?.("[ms-inventory] invariant broken: a create hit an existing inventory key; the batch was rolled back and is not retried");
      throw error;
    }
  }
  // Retention: deletes log rows older than `days` days, `batchSize` rows per statement so no single DELETE runs long.
  // MySQL has no LIMIT inside an IN subquery, so the ids are selected first and then deleted by id. Returns the total.
  async purgeLog(days, { batchSize = DEFAULT_PURGE_BATCH } = {}) {
    check(isInt(days, 1, 36500) && isInt(batchSize, 1, MAX_PURGE_BATCH), "INVALID_RETENTION");
    const cutoff = new Date(this.clock() - days * DAY_MS);
    let total = 0;
    for (let round = 0; round < MAX_PURGE_ROUNDS; round++) {
      const rows = await this.sql.query("SELECT id FROM ms_inventory_log WHERE at < ? ORDER BY id LIMIT ?", [cutoff, batchSize]);
      if (rows.length === 0) break;
      total += await this.sql.update(`DELETE FROM ms_inventory_log WHERE id IN (${rows.map(() => "?").join(",")})`, rows.map(row => String(row.id)));
      if (rows.length < batchSize) break;
    }
    return total;
  }
}
module.exports = { Repository, InventoryRepositoryError, KINDS };
