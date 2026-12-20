"use strict";

// Test database targets for ms-inventory, one per SQL dialect (same approach as ms-character/test/helpers/sql.js).
// PostgreSQL runs in-process on PGlite exposed over a TCP socket, so the real `pg` driver and the real ms-sql
// `createSql` are exercised. MySQL and MariaDB need a real throwaway server, supplied through MS_SQL_TEST_MYSQL_URL /
// MS_SQL_TEST_MARIADB_URL; without them the dialect is skipped with a visible reason. ms-inventory itself never imports a
// database driver. It needs ms-core's and ms-character's tables first (same schema), so startDb creates them.

const { loadConfig } = require("../../../ms-sql/server/config");
const { createSql } = require("../../../ms-sql/server");
const { schemaFor: coreSchemaFor } = require("../../../ms-core/server/database/schema");
const { schemaFor: characterSchemaFor } = require("../../../ms-character/server/database/schema");

const TEST_SCHEMA = "ms_test"; // created by ms-sql at startup; ms-inventory never names it
const EXTERNAL = { mysql: "MS_SQL_TEST_MYSQL_URL", mariadb: "MS_SQL_TEST_MARIADB_URL" };
const CORE_TABLES = ["ms_audit_log", "ms_bans", "ms_character_roles", "ms_connection_identifiers", "ms_sessions", "ms_user_credentials", "ms_users"];

async function startPostgres() {
  const { PGlite } = require("@electric-sql/pglite");
  const { PGLiteSocketServer } = require("@electric-sql/pglite-socket");
  const engine = await PGlite.create();
  const server = new PGLiteSocketServer({ db: engine, host: "127.0.0.1", port: 0, maxConnections: 16 });
  await server.start();
  return { url: "postgresql://postgres:postgres@" + server.getServerConn() + "/postgres",
    async stop() { await server.stop(); await engine.close(); } };
}

function describeDialect(name, env = process.env) {
  if (name === "postgres") return { name, skip: false, start: startPostgres };
  const variable = EXTERNAL[name], url = env[variable];
  if (!url) return { name, skip: `${variable} is not set`, start: null };
  return { name, skip: false, start: async () => ({ url, async stop() {} }) };
}

// { name, skip, start }: `skip` is a string with the reason when the dialect is unavailable.
const DIALECTS = ["postgres", "mysql", "mariadb"].map(name => describeDialect(name));

function newSql(url, poolSize = 4) {
  const config = loadConfig({ MS_SQL_SCHEMA: TEST_SCHEMA, MS_SQL_URL: url, MS_SQL_POOL_SIZE: String(poolSize), MS_SQL_SLOW_QUERY_MS: "0" }, { envFile: null });
  return createSql({ config, logger: { info() {}, warn() {}, error() {} } });
}

// Starts the target, creates ms-core's and ms-character's tables and returns the real ms-sql API plus per-dialect helpers.
// ms-inventory's own schema is created by the Repository under test. Call `stop()` when finished.
async function startDb(target) {
  const server = await target.start();
  const sql = newSql(server.url);
  await sql.awaitConnection(10000);
  const mysqlFamily = target.name !== "postgres";
  for (const statement of coreSchemaFor(sql.dialect)) await sql.query(statement);
  for (const statement of characterSchemaFor(sql.dialect)) await sql.query(statement);
  return {
    name: target.name, sql,
    // Empties every table and restarts the identities. Requires ms-inventory's schema to exist.
    async resetTables() {
      if (!mysqlFamily) { await sql.query("TRUNCATE ms_inventory_log, ms_inventories, ms_character_roles, ms_characters, ms_users RESTART IDENTITY CASCADE"); return; }
      // FOREIGN_KEY_CHECKS is per connection: run everything on one dedicated connection.
      await sql.withLock("test-reset", async tx => {
        await tx.query("SET FOREIGN_KEY_CHECKS=0");
        try {
          await tx.query("TRUNCATE TABLE ms_inventory_log");
          await tx.query("TRUNCATE TABLE ms_inventories");
          await tx.query("TRUNCATE TABLE ms_characters");
          for (const table of CORE_TABLES) await tx.query(`TRUNCATE TABLE ${table}`);
        } finally { await tx.query("SET FOREIGN_KEY_CHECKS=1"); }
      });
    },
    // Creates one account (id 1 after a reset) and `count` characters (ids 1..count after a reset).
    async seedCharacters(count) {
      await sql.query("INSERT INTO ms_users(allowlist,metadata) VALUES(?,?)", ["pending", "{}"]);
      for (let i = 0; i < count; i++) {
        await sql.query("INSERT INTO ms_characters(user_id,first_name,last_name,house,state) VALUES(?,?,?,?,?)",
          ["1", "Ada" + i, "Lovelace", "Gryffindor", JSON.stringify({ inventory: [], look: null, location: null })]);
      }
    },
    schema: TEST_SCHEMA,
    // Condition that selects the current schema in information_schema.
    currentSchema: mysqlFamily ? "DATABASE()" : "current_schema()",
    // Drops ms-inventory's tables (the log first) so the DDL can be re-run from nothing.
    async dropInventoryTables() {
      await sql.query("DROP TABLE IF EXISTS ms_inventory_log");
      await sql.query("DROP TABLE IF EXISTS ms_inventories");
    },
    // Drops everything the dependency check needs, so the missing-dependency path can be exercised.
    async dropCharacterDependency() {
      await this.dropInventoryTables();
      if (mysqlFamily) await sql.withLock("test-drop", async tx => { await tx.query("SET FOREIGN_KEY_CHECKS=0"); try { await tx.query("DROP TABLE IF EXISTS ms_characters"); } finally { await tx.query("SET FOREIGN_KEY_CHECKS=1"); } });
      else await sql.query("DROP TABLE IF EXISTS ms_characters CASCADE");
    },
    async restoreCharacterDependency() { for (const statement of characterSchemaFor(sql.dialect)) await sql.query(statement); },
    async stop() { await sql.close(); await server.stop(); },
  };
}

module.exports = { DIALECTS, describeDialect, startDb, TEST_SCHEMA };
