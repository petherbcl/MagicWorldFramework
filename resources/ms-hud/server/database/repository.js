"use strict";
const { schemaFor } = require("./schema");
const { check, publicId } = require("../validation");
const layoutLib = require("../layout");

const SCHEMA_LOCK = "ms-hud:schema";
// CURRENT_TIMESTAMP(3) is valid on PostgreSQL, MySQL and MariaDB and matches the DATETIME(3) columns.
const NOW = "CURRENT_TIMESTAMP(3)";

// Per-account HUD layout storage over the ms-sql API (portable SQL, `?` placeholders, no dialect branches).
// `sql` is the ms-sql API or a function that returns it, so a reloaded ms-sql export is never stale.
class Repository {
  constructor(sql) { this.source = sql; }
  get sql() {
    const sql = typeof this.source === "function" ? this.source() : this.source;
    // While ms-sql is stopped the runtime has removed its export: fail with a coded error, not a TypeError.
    if (!sql) throw Object.assign(new Error("ms-sql export is unavailable"), { code: "SQL_UNAVAILABLE", kind: "NOT_READY" });
    return sql;
  }
  async createTables() {
    const sql = this.sql, statements = schemaFor(sql.dialect);
    // DDL is not transactional on MySQL/MariaDB, so the application lock (not a transaction) is the common mechanism.
    await sql.withLock(SCHEMA_LOCK, async db => {
      // ms-core's tables live in the same schema, the one ms-sql bound this connection to (no schema name here).
      const current = sql.dialect === "postgres" ? "current_schema()" : "DATABASE()";
      check(await db.single(`SELECT 1 AS present FROM information_schema.tables WHERE table_schema=${current} AND table_name='ms_users'`), "MS_CORE_SCHEMA_MISSING");
      for (const statement of statements) await db.query(statement);
    });
  }
  // The normalised layout of the account, or null when it never saved one. A hand-edited row can never break the
  // HUD: whatever is stored goes through the lenient layout.normalize.
  async load(userId) {
    const id = publicId(userId);
    const row = await this.sql.single("SELECT layout, layout_version FROM ms_hud_preferences WHERE user_id=?", [id]);
    if (!row) return null;
    let stored = row.layout;
    if (typeof stored === "string") { try { stored = JSON.parse(stored); } catch { stored = null; } }
    return layoutLib.normalize(stored);
  }
  // Stores the layout (normalised, <= MAX_LAYOUT_BYTES) and returns the stored form. UPDATE first; when no row
  // exists INSERT; if a concurrent first save won the INSERT (UNIQUE_VIOLATION) repeat the UPDATE once.
  // Any other error (e.g. FOREIGN_KEY_VIOLATION for an unknown account) is not swallowed.
  async save(userId, layout) {
    const id = publicId(userId), encoded = layoutLib.serialize(layout);
    const update = () => this.sql.update(`UPDATE ms_hud_preferences SET layout=?,layout_version=?,updated_at=${NOW} WHERE user_id=?`,
      [encoded, layoutLib.LAYOUT_VERSION, id]);
    if (await update() === 0) {
      try { await this.sql.query("INSERT INTO ms_hud_preferences(user_id,layout,layout_version) VALUES(?,?,?)", [id, encoded, layoutLib.LAYOUT_VERSION]); }
      catch (error) {
        if (error?.kind !== "UNIQUE_VIOLATION") throw error;
        check(await update() === 1, "INTERNAL_ERROR");
      }
    }
    return JSON.parse(encoded);
  }
}

module.exports = { Repository };
