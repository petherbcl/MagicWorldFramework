"use strict";
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Repository } = require("../server/database/repository");
const { schemaFor } = require("../server/database/schema");
const layoutLib = require("../server/layout");
const { DIALECTS, startDb } = require("./helpers/sql");

// The suite runs once per SQL dialect; MySQL and MariaDB are skipped (with the reason) unless their
// MS_SQL_TEST_*_URL variable points at a real server.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function customLayout() {
  const layout = layoutLib.normalize(null);
  layout.widgets.identity = { anchor: "tr", dx: 1.5, dy: 2.25, scale: "lg", visible: true };
  layout.widgets.money = { anchor: "bc", dx: -10, dy: 3, scale: "sm", visible: false };
  layout.toastDuration = 2;
  return layout;
}

for (const target of DIALECTS) describe(target.name, { skip: target.skip }, () => {
  let db, sql, repository;
  before(async () => { db = await startDb(target); sql = db.sql; repository = new Repository(sql); await repository.createTables(); });
  after(async () => { await db?.stop(); });
  beforeEach(async () => { await db.resetTables(); await db.seedUsers(2); });

  const rows = userId => sql.query("SELECT user_id, created_at, updated_at FROM ms_hud_preferences WHERE user_id=?", [userId]);

  test("createTables is idempotent, runs concurrently, and leaves data untouched", async () => {
    await repository.save("1", customLayout());
    await Promise.all([repository.createTables(), repository.createTables()]);
    await repository.createTables();
    assert.deepEqual(await repository.load("1"), customLayout());
  });
  test("createTables recreates a dropped table", async () => {
    await db.dropHudTables();
    await Promise.all([repository.createTables(), repository.createTables()]);
    assert.equal(await repository.load("1"), null);
  });
  test("load returns null for an account without a row", async () => {
    assert.equal(await repository.load("1"), null);
    assert.equal(await repository.load(2), null);
  });
  test("load and save reject invalid account ids", async () => {
    for (const id of [null, undefined, "", "0", "abc", "1.5", "9".repeat(20), {}, -1, 1.5]) {
      await assert.rejects(repository.load(id), { code: "INVALID_ID" });
      await assert.rejects(repository.save(id, customLayout()), { code: "INVALID_ID" });
    }
  });
  test("save inserts then updates the same row and updated_at advances", async () => {
    await repository.save("1", layoutLib.normalize(null));
    const [first] = await rows("1");
    await sleep(25);
    await repository.save("1", customLayout());
    const updated = await rows("1");
    assert.equal(updated.length, 1);
    assert.equal(String(updated[0].user_id), "1");
    assert.equal(updated[0].created_at.getTime(), first.created_at.getTime());
    assert.ok(updated[0].updated_at.getTime() > first.updated_at.getTime(), "updated_at advanced");
    assert.deepEqual(await repository.load("1"), customLayout());
    assert.equal(await repository.load("2"), null, "another account is untouched");
  });
  test("saving an unchanged layout twice succeeds (the update counts found rows)", async () => {
    await repository.save("1", customLayout());
    await repository.save("1", customLayout());
    assert.equal((await rows("1")).length, 1);
  });
  test("two concurrent first saves for the same account both succeed (UNIQUE_VIOLATION retry)", async () => {
    // A barrier on the first two UPDATEs makes both see "no row" before either INSERTs, so one INSERT must
    // lose with UNIQUE_VIOLATION and take the retry path.
    // Both UPDATEs must also have returned before either INSERT starts.
    let waiting = 0, finished = 0, updates = 0, violations = 0, release, releaseDone;
    const gate = new Promise(resolve => { release = resolve; });
    const done = new Promise(resolve => { releaseDone = resolve; });
    const wrapped = {
      dialect: sql.dialect, single: (...a) => sql.single(...a), withLock: (...a) => sql.withLock(...a),
      async update(...args) {
        updates++;
        if (updates > 2) return sql.update(...args); // the retry
        if (++waiting === 2) release();
        await gate;
        const changed = await sql.update(...args);
        if (++finished === 2) releaseDone();
        await done;
        return changed;
      },
      async query(...args) {
        try { return await sql.query(...args); }
        catch (error) { if (error?.kind === "UNIQUE_VIOLATION") violations++; throw error; }
      },
    };
    const racing = new Repository(wrapped), a = customLayout(), b = layoutLib.normalize(null);
    const results = await Promise.all([racing.save("1", a), racing.save("1", b)]);
    assert.equal(results.length, 2);
    assert.equal(violations, 1, "the retry path ran");
    assert.equal(updates, 3, "two first updates plus one retry");
    assert.equal((await rows("1")).length, 1);
    const stored = await repository.load("1");
    assert.ok([a, b].some(layout => JSON.stringify(layout) === JSON.stringify(stored)));
  });
  test("a layout round-trips equal after normalisation", async () => {
    const layout = customLayout();
    layout.widgets.identity.dx = 1.234; // rounded to 2 decimals by layout.js
    layout.widgets.health.visible = false; // forced back to true
    const returned = await repository.save("1", layout);
    const loaded = await repository.load("1");
    assert.deepEqual(loaded, layoutLib.normalize(layout));
    assert.deepEqual(returned, loaded);
    assert.equal(loaded.widgets.identity.dx, 1.23);
    assert.equal(loaded.widgets.health.visible, true);
    assert.deepEqual(layoutLib.normalize(loaded), loaded, "idempotent");
  });
  test("a corrupt or hand-edited row loads as a normalised layout", async () => {
    const stored = { version: 1, toastDuration: 9, extra: 1,
      widgets: { identity: { anchor: "zz" }, clock: { anchor: "bl", dx: 5, dy: 6, scale: "lg", visible: true }, evil: {} } };
    await sql.query("INSERT INTO ms_hud_preferences(user_id,layout,layout_version) VALUES(?,?,?)", ["1", JSON.stringify(stored), 1]);
    const loaded = await repository.load("1"), defaults = layoutLib.normalize(null);
    assert.deepEqual(loaded.widgets.identity, defaults.widgets.identity);
    assert.deepEqual(loaded.widgets.clock, { anchor: "bl", dx: 5, dy: 6, scale: "lg", visible: true });
    assert.equal(loaded.toastDuration, defaults.toastDuration);
    assert.deepEqual(layoutLib.normalize(loaded), loaded);
    await sql.query("UPDATE ms_hud_preferences SET layout=? WHERE user_id=?", [JSON.stringify([1, 2, 3]), "1"]);
    assert.deepEqual(await repository.load("1"), defaults);
  });
  test("a save for a user that does not exist fails with FOREIGN_KEY_VIOLATION", async () => {
    await assert.rejects(repository.save("999", customLayout()), { kind: "FOREIGN_KEY_VIOLATION" });
    assert.equal((await rows("999")).length, 0);
  });
  test("with the ms-sql export removed every method rejects with SQL_UNAVAILABLE", async () => {
    let current = sql;
    const lazy = new Repository(() => current);
    assert.equal(await lazy.load("1"), null);
    current = null;
    for (const call of [() => lazy.load("1"), () => lazy.save("1", customLayout()), () => lazy.createTables()]) {
      await assert.rejects(call(), { code: "SQL_UNAVAILABLE", kind: "NOT_READY" });
    }
    current = await db.another(); // a reloaded ms-sql is picked up lazily
    assert.equal(await lazy.load("1"), null);
  });
});

test("the schema is chosen by dialect and MySQL/MariaDB share one DDL", () => {
  assert.equal(schemaFor("postgres"), require("../server/database/schema.postgres"));
  assert.equal(schemaFor("mysql"), schemaFor("mariadb"));
  assert.throws(() => schemaFor("sqlite"), /UNSUPPORTED_SQL_DIALECT/);
  for (const dialect of ["postgres", "mysql"]) assert.ok(schemaFor(dialect).every(statement => typeof statement === "string" && !statement.trim().endsWith(";")));
  assert.ok(schemaFor("mysql").every(statement => !/\bDEFAULT\s+'\{/.test(statement)), "no literal JSON default on MySQL");
});
test("createTables refuses to run without ms-core's schema and creates nothing", async () => {
  const statements = [];
  const sql = { dialect: "postgres", withLock: (name, fn) => { statements.push("lock:" + name); return fn({ single: async () => null, query: async text => { statements.push(text); } }); } };
  await assert.rejects(new Repository(sql).createTables(), { code: "MS_CORE_SCHEMA_MISSING" });
  assert.deepEqual(statements, ["lock:ms-hud:schema"]);
});
test("createTables runs the engine statements under the lock once ms_users exists", async () => {
  for (const dialect of ["postgres", "mysql", "mariadb"]) {
    const statements = [];
    const sql = { dialect, withLock: (name, fn) => fn({ single: async text => { statements.push(text); return { present: 1 }; }, query: async text => { statements.push(text); } }) };
    await new Repository(sql).createTables();
    assert.match(statements[0], new RegExp(dialect === "postgres" ? "current_schema\\(\\)" : "DATABASE\\(\\)"));
    assert.deepEqual(statements.slice(1), [...schemaFor(dialect)]);
  }
});
test("the schema and repository sources use portable SQL with no schema prefix", () => {
  const dir = path.join(__dirname, "..", "server", "database");
  for (const name of fs.readdirSync(dir).filter(file => file.endsWith(".js"))) {
    const source = fs.readFileSync(path.join(dir, name), "utf8");
    // Comments are not SQL: strip them before checking the code.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
    assert.doesNotMatch(code, /ON CONFLICT/i, `${name} uses ON CONFLICT`);
    assert.doesNotMatch(code, /\bRETURNING\b/i, `${name} uses RETURNING`);
    assert.doesNotMatch(code, /::/, `${name} uses a :: cast`);
    assert.doesNotMatch(code, /\b(?:FROM|INTO|UPDATE|JOIN|TABLE(?: IF NOT EXISTS)?|REFERENCES)\s+(?!information_schema\.)\w+\.\w+/i, `${name} prefixes a table`);
    assert.doesNotMatch(code, /CREATE\s+(?:SCHEMA|DATABASE)/i, `${name} creates a schema`);
    assert.doesNotMatch(code, /require\(["'](?:pg|mysql2)["']\)/, `${name} imports a database driver`);
  }
});
