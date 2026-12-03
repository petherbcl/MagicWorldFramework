"use strict";
const { schemaFor } = require("./schema");
const { CharacterError, check, json, characterInput, lookInput, publicId, houseRole } = require("../validation");

const SCHEMA_LOCK = "ms-character:schema";
const MAX_DEADLOCK_RETRIES = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PLAY_SECONDS = 2000000000; // ceiling of play_seconds (fits INTEGER / INT)
const MAX_ADD_SECONDS = 900; // most one save may add
// Tables created before play_seconds existed are upgraded in place. PostgreSQL keeps its ALTER in schema.postgres.js (ADD
// COLUMN IF NOT EXISTS), but createTables() runs that one statement apart, so a refused ALTER ends in
// MS_CHARACTER_SCHEMA_OUTDATED like on MySQL. MySQL has no IF NOT EXISTS for ADD COLUMN, so the MySQL/MariaDB family does it
// here, guarded by an information_schema check and run under the same lock. Unqualified: the connection is bound to MS_SQL_SCHEMA.
const SCHEMA_ALTER = /^\s*ALTER\s+TABLE\s+ms_characters\s+ADD\s+COLUMN/i;
const UPGRADE_SQL = Object.freeze({
  mariadb: "ALTER TABLE ms_characters ADD COLUMN IF NOT EXISTS play_seconds INT NOT NULL DEFAULT 0",
  mysql: "ALTER TABLE ms_characters ADD COLUMN play_seconds INT NOT NULL DEFAULT 0",
});
// Manual SQL, logged only if the automatic upgrade could not add the column (for example the database user cannot ALTER).
const OUTDATED_SQL = Object.freeze({
  postgres: "ALTER TABLE <schema>.ms_characters ADD COLUMN IF NOT EXISTS play_seconds INTEGER NOT NULL DEFAULT 0;",
  mariadb: "ALTER TABLE <schema>.ms_characters ADD COLUMN IF NOT EXISTS play_seconds INT NOT NULL DEFAULT 0;",
  mysql: "ALTER TABLE <schema>.ms_characters ADD COLUMN play_seconds INT NOT NULL DEFAULT 0;",
});
// CURRENT_TIMESTAMP(3) is valid on PostgreSQL, MySQL and MariaDB and matches the DATETIME(3) columns.
const NOW = "CURRENT_TIMESTAMP(3)";

// All SQL is portable (`?` placeholders, no dialect branches). `sql` is the ms-sql API (or a function that
// returns it, so a reloaded ms-sql export is never stale). `db` arguments are either `sql` or a transaction.
// `clock` only computes the cutoffs of the 24 h creation cap and of the retention purge (passed as Date
// parameters); every stored timestamp comes from the database clock.
class Repository {
  constructor(sql, { clock = Date.now, logger = console } = {}) { this.source = sql; this.clock = clock; this.logger = logger; }
  get sql() {
    const sql = typeof this.source === "function" ? this.source() : this.source;
    // While ms-sql is stopped the runtime has removed its export: fail with a coded error, not a TypeError.
    if (!sql) throw Object.assign(new Error("ms-sql export is unavailable"), { code: "SQL_UNAVAILABLE", kind: "NOT_READY" });
    return sql;
  }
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
  async createTables() {
    const statements = schemaFor(this.sql.dialect);
    // DDL is not transactional on MySQL/MariaDB, so the application lock (not a transaction) is the common mechanism.
    await this.sql.withLock(SCHEMA_LOCK, async db => {
      // ms-core's tables live in the same schema, the one ms-sql bound this connection to (no schema name here).
      const current = this.sql.dialect === "postgres" ? "current_schema()" : "DATABASE()";
      check(await db.single(`SELECT 1 AS present FROM information_schema.tables WHERE table_schema=${current} AND table_name='ms_users'`), "MS_CORE_SCHEMA_MISSING");
      // ms-core owns the character roles table; the house role of every character is saved there.
      check(await db.single(`SELECT 1 AS present FROM information_schema.tables WHERE table_schema=${current} AND table_name='ms_character_roles'`), "MS_CORE_SCHEMA_MISSING");
      // The play_seconds ALTER may be refused (no privilege): its failure is judged below by the column check, not here.
      for (const statement of statements) {
        if (!SCHEMA_ALTER.test(statement)) { await db.query(statement); continue; }
        try { await db.query(statement); } catch { /* verified below; the driver message is never logged */ }
      }
      const hasColumn = () => db.single(`SELECT 1 AS present FROM information_schema.columns WHERE table_schema=${current} AND table_name='ms_characters' AND column_name='play_seconds'`);
      // CREATE TABLE IF NOT EXISTS never alters an existing table: add play_seconds to a pre-0.7.0 table (MySQL family only,
      // PostgreSQL already ran its ALTER above).
      if (!await hasColumn() && this.sql.dialect !== "postgres") {
        try { await db.query(UPGRADE_SQL[this.sql.dialect] ?? UPGRADE_SQL.mysql); } catch { /* verified below */ }
      }
      // Fail closed and readable if the column is still missing (for example no ALTER privilege).
      if (!await hasColumn()) {
        const manual = OUTDATED_SQL[this.sql.dialect] ?? OUTDATED_SQL.mysql;
        this.logger.error?.(`[ms-character] ms_characters has no play_seconds column and it could not be added. Run once (replace <schema> with MS_SQL_SCHEMA): ${manual}`);
        throw new CharacterError("MS_CHARACTER_SCHEMA_OUTDATED");
      }
    });
  }
  map(row, roles = []) {
    return row ? { roles, characterId: String(row.id), userId: String(row.user_id), firstName: row.first_name, lastName: row.last_name,
      house: row.house, state: row.state, version: row.version, lastPlayedAt: row.last_played_at ? row.last_played_at.toISOString() : null,
      playSeconds: Number(row.play_seconds ?? 0) } : null;
  }
  // Soft-deleted characters are hidden unless explicitly requested (no current caller does).
  async get(id, { includeDeleted = false } = {}) {
    const row = await this.sql.single(`SELECT * FROM ms_characters WHERE id=?${includeDeleted === true ? "" : " AND deleted_at IS NULL"}`, [publicId(id)]);
    return this.map(row, row ? await this.roles(row.id) : []);
  }
  // Roles of a character, sorted (the table belongs to ms-core, which also adds the implicit "player"). `db` is the pool or a transaction.
  async roles(id, db = this.sql) {
    return (await db.query("SELECT role FROM ms_character_roles WHERE character_id=? ORDER BY role", [publicId(id)])).map(row => row.role);
  }
  async grantRole(db, id, role, actor) {
    if (await db.single("SELECT 1 AS present FROM ms_character_roles WHERE character_id=? AND role=?", [id, role])) return false;
    await db.query("INSERT INTO ms_character_roles(character_id,role) VALUES(?,?)", [id, role]);
    if (actor === null) return true; // the creation already has its own audit row
    await db.query("INSERT INTO ms_audit_log(actor,action,user_id,details) VALUES(?,?,(SELECT user_id FROM ms_characters WHERE id=?),?)",
      [actor, "character.role.granted", id, JSON.stringify({ characterId: String(id), role })]);
    return true;
  }
  // Gives the character the role of its house if it is missing (characters created before the roles existed) and
  // returns all of its roles. Idempotent; two concurrent calls end with the same single row.
  async ensureHouseRole(id, house) {
    const characterId = publicId(id), role = houseRole(house);
    try { return await this.transaction(async db => { await this.grantRole(db, characterId, role, "system:ms-character"); return this.roles(characterId, db); }); }
    catch (error) { if (error?.kind === "UNIQUE_VIOLATION") return this.roles(characterId); throw error; }
  }
  // Active characters only, most recently played first, so the lobby can highlight the last character.
  // (col IS NULL) sorts never-played characters last without NULLS LAST, which MySQL lacks.
  async list(userId) {
    return (await this.sql.query("SELECT * FROM ms_characters WHERE user_id=? AND deleted_at IS NULL ORDER BY (last_played_at IS NULL), last_played_at DESC, id",
      [publicId(userId)])).map(row => this.map(row));
  }
  async create(userId, input, maxCharacters, maxCreationsPerDay = 5) {
    const value = characterInput(input);
    // Name/house errors win over look errors; the look is validated and sanitised before any DB work.
    const state = { inventory: [], look: lookInput(input.look, value), location: null };
    const encoded = json(state, 2 * 1024 * 1024);
    return this.transaction(async db => {
      // Locking the account row serialises concurrent creations against the limit.
      check(await db.single("SELECT id FROM ms_users WHERE id=? FOR UPDATE", [publicId(userId)]), "USER_NOT_FOUND");
      // Cap on creations in 24 h, deleted ones included: a create/delete loop must not grow the table (M-01).
      const since = new Date(this.clock() - DAY_MS);
      check(Number(await db.scalar("SELECT count(*) FROM ms_characters WHERE user_id=? AND created_at > ?", [userId, since])) < maxCreationsPerDay, "CREATE_COOLDOWN");
      check(Number(await db.scalar("SELECT count(*) FROM ms_characters WHERE user_id=? AND deleted_at IS NULL", [userId])) < maxCharacters, "CHARACTER_LIMIT");
      const id = await db.insert("INSERT INTO ms_characters(user_id,first_name,last_name,house,state) VALUES(?,?,?,?,?)",
        [userId, value.firstName, value.lastName, value.house, encoded]);
      const row = await db.single("SELECT * FROM ms_characters WHERE id=?", [id]);
      // The house chosen at creation becomes the character's role, saved in the same transaction.
      await this.grantRole(db, row.id, houseRole(value.house), null);
      await db.query("INSERT INTO ms_audit_log(actor,action,user_id,details) VALUES(?,?,?,?)",
        ["user:" + userId, "character.created", userId, JSON.stringify({ characterId: String(row.id) })]);
      return this.map(row, await this.roles(row.id, db));
    });
  }
  async touch(id, userId) {
    await this.sql.update(`UPDATE ms_characters SET last_played_at=${NOW} WHERE id=? AND user_id=? AND deleted_at IS NULL`, [publicId(id), publicId(userId)]);
  }
  // `addSeconds` (integer 0..900) is added to play_seconds in the same UPDATE, capped at 2000000000. Validated
  // before any database work; a revision conflict changes nothing.
  async save(id, userId, expectedVersion, state, addSeconds = 0) {
    check(Number.isSafeInteger(addSeconds) && addSeconds >= 0 && addSeconds <= MAX_ADD_SECONDS, "INVALID_PLAY_SECONDS");
    const characterId = publicId(id), encoded = json(state, 2 * 1024 * 1024);
    return this.transaction(async db => {
      const changed = await db.update(`UPDATE ms_characters SET state=?,version=version+1,play_seconds=LEAST(play_seconds+?,?),updated_at=${NOW}
        WHERE id=? AND user_id=? AND version=? AND deleted_at IS NULL`, [encoded, addSeconds, MAX_PLAY_SECONDS, characterId, publicId(userId), expectedVersion]);
      check(changed === 1, "REVISION_CONFLICT");
      return this.map(await db.single("SELECT * FROM ms_characters WHERE id=?", [characterId]));
    });
  }
  // Soft delete by the owner only; the audit row is written in the same transaction.
  async delete(id, userId) {
    const characterId = publicId(id), owner = publicId(userId);
    await this.transaction(async db => {
      const changed = await db.update(`UPDATE ms_characters SET deleted_at=${NOW} WHERE id=? AND user_id=? AND deleted_at IS NULL`,
        [characterId, owner]);
      check(changed === 1, "CHARACTER_NOT_FOUND");
      await db.query("INSERT INTO ms_audit_log(actor,action,user_id,details) VALUES(?,?,?,?)",
        ["user:" + owner, "character.deleted", owner, JSON.stringify({ characterId })]);
    });
  }
  // Trace of a refused ownership check (L-06): someone probing character IDs of other accounts.
  async audit(action, userId, details) {
    await this.sql.query("INSERT INTO ms_audit_log(actor,action,user_id,details) VALUES(?,?,?,?)",
      ["user:" + publicId(userId), action, publicId(userId), JSON.stringify(details)]);
  }
  // Retention (M-01): removes characters deleted more than `days` days ago. Returns how many.
  async purgeDeleted(days) {
    const cutoff = new Date(this.clock() - days * DAY_MS);
    // ms_character_roles has no foreign key (it belongs to ms-core), so the roles of the purged characters go first.
    return this.transaction(async db => {
      await db.update("DELETE FROM ms_character_roles WHERE character_id IN (SELECT id FROM ms_characters WHERE deleted_at IS NOT NULL AND deleted_at < ?)", [cutoff]);
      return db.update("DELETE FROM ms_characters WHERE deleted_at IS NOT NULL AND deleted_at < ?", [cutoff]);
    });
  }
}
module.exports = { Repository };
