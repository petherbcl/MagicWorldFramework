"use strict";
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Repository } = require("../server/database/repository");
const { DIALECTS, startDb } = require("./helpers/sql");


for (const target of DIALECTS) describe(`repository play_seconds (${target.name})`, { skip: target.skip }, () => {
  let db, sql, repo;
  const lines = [];
  before(async () => {
    db = await startDb(target); sql = db.sql;
    repo = new Repository(sql, { logger: { error: line => lines.push(line) } });
    await repo.createTables();
  });
  after(async () => { await db?.stop(); });
  beforeEach(async () => { await db.resetTables(); await db.seedUsers(1); });

  // Direct insert: repository.create needs a full look, which is irrelevant here.
  const seed = async () => {
    const id = await sql.insert("INSERT INTO ms_characters(user_id,first_name,last_name,house,state) VALUES(?,?,?,?,?)",
      ["1", "Ada", "Lovelace", "Gryffindor", JSON.stringify({ inventory: [], look: null, location: null })]);
    return repo.get(String(id));
  };
  const seconds = async id => Number(await sql.scalar("SELECT play_seconds FROM ms_characters WHERE id=?", [id]));

  test("createTables is idempotent, also concurrently, and play_seconds defaults to 0", async () => {
    await Promise.all([repo.createTables(), repo.createTables(), repo.createTables()]);
    const column = await sql.single(`SELECT column_default AS d FROM information_schema.columns WHERE table_schema=${db.currentSchema} AND table_name='ms_characters' AND column_name='play_seconds'`);
    assert.ok(column, "column exists");
    const c = await seed();
    assert.equal(c.playSeconds, 0);
    assert.equal((await repo.get(c.characterId)).playSeconds, 0);
  });

  test("an outdated table (no play_seconds) is upgraded in place and keeps its rows", async () => {
    await db.createOutdatedCharacterTable();
    const id = await sql.insert("INSERT INTO ms_characters(user_id,first_name,last_name,house,state) VALUES(?,?,?,?,?)",
      ["1", "Old", "Row", "Gryffindor", JSON.stringify({ inventory: [], look: null, location: null })]);
    lines.length = 0;
    await repo.createTables();
    await repo.createTables(); // idempotent once upgraded
    assert.equal(lines.length, 0, "no error logged");
    assert.equal(await seconds(id), 0, "existing rows get the default");
    assert.equal((await repo.get(String(id))).firstName, "Old");
    await db.dropCharacterTables(); await repo.createTables(); // leave a current table for the other tests
  });

  // A sql whose ALTER is refused with a rejection (as with a database user without the ALTER privilege).
  const withAlter = alter => ({
    get dialect() { return sql.dialect; },
    withLock: (name, fn) => sql.withLock(name, db2 => fn({
      single: (...a) => db2.single(...a),
      query: statement => /^\s*ALTER TABLE/i.test(statement) ? alter(statement) : db2.query(statement),
    })),
  });
  const refused = () => Promise.reject(Object.assign(new Error("permission denied for table ms_characters (secret-driver-detail)"), { name: "SqlError", kind: "QUERY_FAILED" }));

  test("when the ALTER is refused (rejects) it fails with MS_CHARACTER_SCHEMA_OUTDATED and logs the manual SQL", async () => {
    await db.createOutdatedCharacterTable();
    lines.length = 0;
    const attempted = [];
    const blocked = new Repository(withAlter(statement => { attempted.push(statement); return refused(); }), { logger: { error: line => lines.push(line) } });
    await assert.rejects(blocked.createTables(), { code: "MS_CHARACTER_SCHEMA_OUTDATED" });
    assert.ok(attempted.length >= 1, "the ALTER was really attempted and rejected");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /ALTER TABLE <schema>\.ms_characters ADD COLUMN (IF NOT EXISTS )?play_seconds (INTEGER|INT) NOT NULL DEFAULT 0;/);
    assert.doesNotMatch(lines[0], /secret-driver-detail/, "driver message is not logged");
    await db.dropCharacterTables(); await repo.createTables(); // leave a current table for the other tests
  });

  test("a refused ALTER does not skip the remaining schema statements", async () => {
    await db.createOutdatedCharacterTable();
    const seen = [];
    const blocked = new Repository({
      get dialect() { return sql.dialect; },
      withLock: (name, fn) => sql.withLock(name, db2 => fn({
        single: (...a) => db2.single(...a),
        query: statement => { seen.push(statement); return /^\s*ALTER TABLE/i.test(statement) ? refused() : db2.query(statement); },
      })),
    }, { logger: { error() {} } });
    await assert.rejects(blocked.createTables(), { code: "MS_CHARACTER_SCHEMA_OUTDATED" });
    assert.ok(seen.some(statement => /CREATE INDEX/i.test(statement)), "index statements still ran");
    await db.dropCharacterTables(); await repo.createTables();
  });

  test("with the column already present no ALTER is attempted and nothing is logged", async () => {
    lines.length = 0;
    const attempted = [];
    const current = new Repository(withAlter(statement => { attempted.push(statement); return Promise.resolve(); }), { logger: { error: line => lines.push(line) } });
    await current.createTables();
    if (sql.dialect === "postgres") assert.ok(attempted.every(s => /IF NOT EXISTS/i.test(s)), "only the idempotent schema statement may run");
    else assert.equal(attempted.length, 0);
    assert.equal(lines.length, 0);
  });

  test("save adds 0, 30 and 900 seconds and caps at 2000000000", async () => {
    const c = await seed();
    let version = c.version, total = 0;
    for (const add of [0, 30, 900]) {
      const saved = await repo.save(c.characterId, "1", version, { n: add }, add);
      version = saved.version; total += add;
      assert.equal(saved.playSeconds, total); assert.equal(await seconds(c.characterId), total);
    }
    await sql.update("UPDATE ms_characters SET play_seconds=? WHERE id=?", [1999999999, c.characterId]);
    const capped = await repo.save(c.characterId, "1", version, {}, 900);
    assert.equal(capped.playSeconds, 2000000000);
  });

  test("save without addSeconds keeps play_seconds", async () => {
    const c = await seed();
    await sql.update("UPDATE ms_characters SET play_seconds=? WHERE id=?", [77, c.characterId]);
    assert.equal((await repo.save(c.characterId, "1", c.version, {})).playSeconds, 77);
  });

  test("invalid addSeconds is rejected before touching the database and a conflict keeps play_seconds", async () => {
    const c = await seed();
    const calls = [];
    const spy = new Repository({ dialect: sql.dialect, transaction: () => { calls.push(1); throw new Error("touched"); } });
    for (const bad of [-1, 1.5, NaN, Infinity, 901, "30", null, "0"]) {
      await assert.rejects(spy.save(c.characterId, "1", c.version, {}, bad), { code: "INVALID_PLAY_SECONDS" }, String(bad));
    }
    assert.equal(calls.length, 0);
    await repo.save(c.characterId, "1", c.version, {}, 10);
    await assert.rejects(repo.save(c.characterId, "1", c.version, {}, 500), { code: "REVISION_CONFLICT" });
    assert.equal(await seconds(c.characterId), 10);
  });
});

test("repository sources use portable SQL, no schema prefix and no driver imports", () => {
  const dir = path.join(__dirname, "..", "server", "database");
  for (const file of ["repository.js", "schema.postgres.js", "schema.mysql.js"]) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(source, /ON CONFLICT|RETURNING|::|magic_school_rp\.|ms_test\./, file);
    assert.doesNotMatch(source, /require\(["'](pg|mysql2)["']\)/, file);
  }
});
