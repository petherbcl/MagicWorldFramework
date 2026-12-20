"use strict";
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Repository } = require("../server/database/repository");
const { schemaFor } = require("../server/database/schema");
const { DIALECTS, startDb } = require("./helpers/sql");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const FORBIDDEN = /ON CONFLICT|RETURNING|::|NULLS LAST|magic_school_rp\.|ms_test\.|\binterval\b/i;

// Wraps a real ms-sql API (and its transaction / lock scopes) so the tests can see every statement and lock name.
function spySql(sql) {
  const seen = { statements: [], locks: [], transactions: 0 };
  const wrap = db => ({
    query: (text, params) => { seen.statements.push(text); return db.query(text, params); },
    single: (text, params) => { seen.statements.push(text); return db.single(text, params); },
    scalar: (text, params) => { seen.statements.push(text); return db.scalar(text, params); },
    insert: (text, params) => { seen.statements.push(text); return db.insert(text, params); },
    update: (text, params) => { seen.statements.push(text); return db.update(text, params); },
  });
  return {
    seen,
    get dialect() { return sql.dialect; },
    ...wrap(sql),
    transaction: fn => { seen.transactions++; return sql.transaction(tx => fn(wrap(tx))); },
    withLock: (name, fn, timeout) => { seen.locks.push(name); return sql.withLock(name, db => fn(wrap(db)), timeout); },
  };
}

const row = (key, kind, characterId, extra = {}) => ({
  key, kind, characterId, slots: 20, maxWeight: 30000,
  items: [{ slot: 1, name: "galleon", count: 5, metadata: {} }], equipment: kind === "player" ? { Outfit: { name: "robe", metadata: {} } } : null, ...extra,
});

for (const target of DIALECTS) describe(`ms-inventory repository (${target.name})`, { skip: target.skip }, () => {
  let db, sql, spy, repo, clock;
  const errors = [];
  before(async () => {
    db = await startDb(target); sql = db.sql;
    clock = { now: NOW };
    spy = spySql(sql);
    repo = new Repository(spy, { clock: () => clock.now, logger: { error: line => errors.push(line) } });
    await repo.createTables();
  });
  after(async () => { await db?.stop(); });
  beforeEach(async () => {
    await db.resetTables(); await db.seedCharacters(3);
    clock.now = NOW; errors.length = 0;
    spy.seen.statements.length = 0; spy.seen.locks.length = 0; spy.seen.transactions = 0;
  });

  const create = async (...args) => (await repo.writeBatch({ creates: [row(...args)] })).created[0];
  const stored = id => sql.single("SELECT version, slots FROM ms_inventories WHERE id=?", [id]);

  test("createTables is idempotent under the schema lock, one statement per call, with the unique key index", async () => {
    await db.dropInventoryTables();
    spy.seen.statements.length = 0;
    await repo.createTables();
    await Promise.all([repo.createTables(), repo.createTables()]);
    assert.deepEqual([...new Set(spy.seen.locks)], ["ms-inventory:schema"]);
    assert.equal(spy.seen.locks.length, 3, "every run took the lock");
    const ddl = schemaFor(sql.dialect);
    const executed = spy.seen.statements.filter(text => /^\s*CREATE/i.test(text));
    assert.equal(executed.length, ddl.length * 3);
    for (const text of executed) assert.ok(ddl.includes(text), "only schema statements are executed");
    for (const text of spy.seen.statements) assert.doesNotMatch(text.replace(/;\s*$/, ""), /;/, "no multi-statement text");
    const tables = await sql.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema=${db.currentSchema} AND table_name IN ('ms_inventories','ms_inventory_log')`);
    assert.equal(tables.length, 2);
    const unique = sql.dialect === "postgres"
      ? await sql.single("SELECT indexdef AS def FROM pg_indexes WHERE schemaname=current_schema() AND indexname='ms_inventories_key_unique'")
      : await sql.single("SELECT non_unique AS def FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='ms_inventories' AND index_name='ms_inventories_key_unique'");
    assert.ok(unique, "unique index exists");
    if (sql.dialect === "postgres") assert.match(unique.def, /CREATE UNIQUE INDEX/); else assert.equal(Number(unique.def), 0);
  });

  test("the key unique index rejects a second row with the same inventory_key", async () => {
    await create("char:1", "player", "1");
    await assert.rejects(repo.writeBatch({ creates: [row("char:1", "player", "1")] }), { kind: "UNIQUE_VIOLATION" });
  });

  test("missing ms_characters fails with MS_CHARACTER_SCHEMA_MISSING and creates nothing", async () => {
    await db.dropCharacterDependency();
    try {
      spy.seen.statements.length = 0;
      await assert.rejects(repo.createTables(), { code: "MS_CHARACTER_SCHEMA_MISSING" });
      assert.ok(spy.seen.statements.every(text => !/^\s*CREATE/i.test(text)), "no DDL ran");
      const tables = await sql.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema=${db.currentSchema} AND table_name IN ('ms_inventories','ms_inventory_log')`);
      assert.equal(tables.length, 0);
    } finally {
      await db.restoreCharacterDependency(); await repo.createTables();
    }
  });

  test("create then load by key returns a typed row (BIGINT ids as strings, JSON documents, drop columns)", async () => {
    const player = await create("char:1", "player", "1");
    assert.match(player.id, /^[0-9]+$/); assert.equal(typeof player.id, "string"); assert.equal(player.version, 0);
    const loaded = await repo.loadByKey("char:1");
    assert.equal(loaded.id, player.id); assert.equal(loaded.characterId, "1"); assert.equal(loaded.kind, "player");
    assert.equal(loaded.slots, 20); assert.equal(loaded.maxWeight, 30000); assert.equal(loaded.version, 0);
    assert.deepEqual(loaded.items, [{ slot: 1, name: "galleon", count: 5, metadata: {} }]);
    assert.deepEqual(loaded.equipment, { Outfit: { name: "robe", metadata: {} } });
    assert.equal(loaded.position, null); assert.equal(loaded.expiresAt, null);
    const expiresAt = NOW + 60 * 60 * 1000;
    await create("drop:abc", "drop", null, { areaId: "Hogwarts", virtualWorld: 3, position: { x: 1.5, y: -2.25, z: 300 }, expiresAt, equipment: undefined });
    const drop = await repo.loadByKey("drop:abc");
    assert.equal(drop.characterId, null); assert.equal(drop.equipment, null); assert.equal(drop.areaId, "Hogwarts"); assert.equal(drop.virtualWorld, 3);
    assert.deepEqual(drop.position, { x: 1.5, y: -2.25, z: 300 }); assert.equal(drop.expiresAt, expiresAt);
    assert.equal(await repo.loadByKey("char:999"), null);
  });

  test("an update with a stale version raises VERSION_CONFLICT and leaves the row unchanged; the current version stores and bumps", async () => {
    const created = await create("char:1", "player", "1");
    for (let i = 0; i < 3; i++) await repo.writeBatch({ updates: [{ id: created.id, version: i, ...row("char:1", "player", "1") }] });
    assert.equal((await stored(created.id)).version, 3);
    const fresh = { slots: 25, maxWeight: 31000, items: [{ slot: 2, name: "wand", count: 1, metadata: {} }], equipment: null };
    await assert.rejects(repo.writeBatch({ updates: [{ id: created.id, version: 2, ...fresh }] }), { code: "VERSION_CONFLICT" });
    const unchanged = await repo.loadByKey("char:1");
    assert.equal(unchanged.version, 3); assert.equal(unchanged.slots, 20); assert.equal(unchanged.items[0].name, "galleon");
    const result = await repo.writeBatch({ updates: [{ id: created.id, version: 3, ...fresh }] });
    assert.deepEqual(result.updated, [{ id: created.id, version: 4 }]);
    const after = await repo.loadByKey("char:1");
    assert.equal(after.version, 4); assert.equal(after.slots, 25); assert.equal(after.maxWeight, 31000);
    assert.deepEqual(after.items, fresh.items); assert.equal(after.equipment, null);
  });

  test("a batch with a stale update rolls back every write (updates, creates, deletes and log rows)", async () => {
    const a = await create("char:1", "player", "1"), b = await create("char:2", "player", "2"), c = await create("char:3", "player", "3");
    const drop = await create("drop:x", "drop", null, { expiresAt: NOW + DAY });
    await repo.writeBatch({ updates: [{ id: c.id, version: 0, ...row("char:3", "player", "3") }] }); // c is now at version 1
    const changed = { slots: 30, maxWeight: 1, items: [], equipment: null };
    await assert.rejects(repo.writeBatch({
      creates: [row("stash:new", "stash", null)],
      updates: [{ id: a.id, version: 0, ...changed }, { id: b.id, version: 0, ...changed }, { id: c.id, version: 0, ...changed }],
      deletes: [{ id: drop.id, version: 0 }],
      logs: [{ action: "give", inventoryKey: "char:1" }],
    }), { code: "VERSION_CONFLICT" });
    assert.equal((await stored(a.id)).version, 0); assert.equal((await stored(b.id)).version, 0);
    assert.equal(Number((await stored(c.id)).version), 1);
    assert.equal((await repo.loadByKey("char:1")).slots, 20);
    assert.equal(await repo.loadByKey("stash:new"), null, "the create rolled back");
    assert.ok(await repo.loadByKey("drop:x"), "the delete rolled back");
    assert.equal(Number(await sql.scalar("SELECT count(*) FROM ms_inventory_log")), 0, "the log row rolled back");
  });

  test("a valid batch writes creates, updates, a drop delete and log rows in one transaction", async () => {
    const a = await create("char:1", "player", "1");
    const drop = await create("drop:x", "drop", null, { expiresAt: NOW + DAY });
    spy.seen.transactions = 0;
    const result = await repo.writeBatch({
      creates: [row("stash:s", "stash", null)],
      updates: [{ id: a.id, version: 0, slots: 20, maxWeight: 30000, items: [], equipment: {} }],
      deletes: [{ id: drop.id, version: 0 }],
      logs: [{ action: "give", actorUserId: "1", actorCharacterId: "2", inventoryKey: "char:1", targetKey: "char:2", itemName: "galleon", itemCount: 3, details: { reason: "test" } }],
    });
    assert.equal(spy.seen.transactions, 1);
    assert.equal(result.created.length, 1); assert.equal(result.deleted.length, 1);
    assert.ok(await repo.loadByKey("stash:s")); assert.equal(await repo.loadByKey("drop:x"), null);
    const log = await sql.single("SELECT * FROM ms_inventory_log");
    assert.equal(log.action, "give"); assert.equal(String(log.actor_user_id), "1"); assert.equal(String(log.actor_character_id), "2");
    assert.equal(log.inventory_key, "char:1"); assert.equal(log.target_key, "char:2"); assert.equal(log.item_name, "galleon"); assert.equal(Number(log.item_count), 3);
    assert.deepEqual(typeof log.details === "string" ? JSON.parse(log.details) : log.details, { reason: "test" });
    assert.equal(new Date(log.at).getTime(), NOW, "the injected clock stamps the log row");
  });

  test("a drop delete only touches a drop at the expected version", async () => {
    const player = await create("char:1", "player", "1");
    await assert.rejects(repo.writeBatch({ deletes: [{ id: player.id, version: 0 }] }), { code: "VERSION_CONFLICT" });
    assert.ok(await repo.loadByKey("char:1"));
    const drop = await create("drop:x", "drop", null, { expiresAt: NOW + DAY });
    await assert.rejects(repo.writeBatch({ deletes: [{ id: drop.id, version: 5 }] }), { code: "VERSION_CONFLICT" });
    assert.ok(await repo.loadByKey("drop:x"));
  });

  test("a UNIQUE_VIOLATION on create is logged as an invariant break, rolls the batch back and is not retried", async () => {
    await create("char:1", "player", "1");
    spy.seen.transactions = 0;
    await assert.rejects(repo.writeBatch({ creates: [row("stash:first", "stash", null), row("char:1", "player", "1")] }), { kind: "UNIQUE_VIOLATION" });
    assert.equal(spy.seen.transactions, 1, "no retry");
    assert.equal(errors.length, 1); assert.match(errors[0], /invariant/i); assert.doesNotMatch(errors[0], /char:1/);
    assert.equal(await repo.loadByKey("stash:first"), null);
  });

  test("loadDrops returns only drops that expire after the injected clock, and nothing else", async () => {
    await create("drop:past", "drop", null, { expiresAt: NOW - 1000 });
    await create("drop:future", "drop", null, { expiresAt: NOW + 1000 });
    await create("char:1", "player", "1");
    await create("stash:s", "stash", null);
    assert.deepEqual((await repo.loadDrops()).map(item => item.key), ["drop:future"]);
    clock.now = NOW + 2000;
    assert.deepEqual(await repo.loadDrops(), []);
    clock.now = NOW - 5000;
    assert.deepEqual((await repo.loadDrops()).map(item => item.key), ["drop:past", "drop:future"]);
  });

  test("purgeLog deletes rows older than the retention in batches and keeps the rest", async () => {
    const logs = [];
    for (let i = 0; i < 25; i++) logs.push({ action: "give", inventoryKey: "char:1", at: NOW - 100 * DAY - i * 1000 });
    for (let i = 0; i < 5; i++) logs.push({ action: "give", inventoryKey: "char:1", at: NOW - 10 * DAY + i * 1000 });
    await repo.writeBatch({ logs });
    assert.equal(Number(await sql.scalar("SELECT count(*) FROM ms_inventory_log")), 30);
    spy.seen.statements.length = 0;
    assert.equal(await repo.purgeLog(90, { batchSize: 10 }), 25);
    assert.equal(spy.seen.statements.filter(text => /^DELETE/i.test(text)).length, 3, "25 rows in batches of 10 take three deletes");
    assert.equal(Number(await sql.scalar("SELECT count(*) FROM ms_inventory_log")), 5);
    assert.equal(await repo.purgeLog(90, { batchSize: 10 }), 0);
    assert.equal(Number(await sql.scalar("SELECT count(*) FROM ms_inventory_log")), 5);
  });

  test("purging a retention of 30 days removes the 10 day old rows only after the clock moves", async () => {
    await repo.writeBatch({ logs: [{ action: "give", inventoryKey: "char:1", at: NOW - 10 * DAY }] });
    assert.equal(await repo.purgeLog(30), 0);
    clock.now = NOW + 25 * DAY;
    assert.equal(await repo.purgeLog(30), 1);
  });

  test("a log row without an explicit time takes the injected clock and a character purge cascades to its player inventory", async () => {
    await create("char:1", "player", "1");
    await repo.writeBatch({ logs: [{ action: "admin_view", inventoryKey: "char:1" }] });
    assert.equal(new Date((await sql.single("SELECT at FROM ms_inventory_log")).at).getTime(), NOW);
    await sql.update("DELETE FROM ms_characters WHERE id=?", ["1"]);
    assert.equal(await repo.loadByKey("char:1"), null, "ON DELETE CASCADE");
    assert.equal(Number(await sql.scalar("SELECT count(*) FROM ms_inventory_log")), 1, "the audit log outlives the inventory");
  });

  test("a player inventory for an unknown character is rejected by the foreign key", async () => {
    await assert.rejects(repo.writeBatch({ creates: [row("char:99", "player", "99")] }));
    assert.equal(await repo.loadByKey("char:99"), null);
  });

  test("invalid input is rejected before the database is touched", async () => {
    spy.seen.transactions = 0; spy.seen.statements.length = 0;
    const bad = [
      { creates: [row("", "player", "1")] },
      { creates: [row("x".repeat(97), "stash", null)] },
      { creates: [row("char:1", "weird", "1")] },
      { creates: [row("char:1", "player", null)] },
      { creates: [row("char:1", "player", "abc")] },
      { creates: [row("drop:1", "drop", null)] },
      { creates: [row("stash:1", "stash", null, { slots: 0 })] },
      { creates: [row("stash:1", "stash", null, { maxWeight: 1.5 })] },
      { creates: [row("stash:1", "stash", null, { items: {} })] },
      { creates: [row("stash:1", "stash", null, { position: { x: 1, y: 2 } })] },
      { updates: [{ id: "x", version: 0, slots: 1, maxWeight: 1, items: [] }] },
      { updates: [{ id: "1", version: -1, slots: 1, maxWeight: 1, items: [] }] },
      { logs: [{ action: "Bad Action", inventoryKey: "k" }] },
      { logs: [{ action: "give", inventoryKey: "" }] },
      { logs: [{ action: "give", inventoryKey: "k", details: { big: "x".repeat(2100) } }] },
      { logs: [{ action: "give", inventoryKey: "k", itemCount: -1 }] },
      { creates: "no" },
    ];
    for (const batch of bad) await assert.rejects(repo.writeBatch(batch), error => /^INVALID_/.test(error.code), JSON.stringify(batch).slice(0, 60));
    await assert.rejects(repo.loadByKey(""), { code: "INVALID_KEY" });
    await assert.rejects(repo.purgeLog(0), { code: "INVALID_RETENTION" });
    await assert.rejects(repo.purgeLog(90, { batchSize: 0 }), { code: "INVALID_RETENTION" });
    assert.equal(spy.seen.transactions, 0); assert.equal(spy.seen.statements.length, 0);
  });

  test("an empty batch does nothing and every executed statement is portable", async () => {
    assert.deepEqual(await repo.writeBatch(), { created: [], updated: [], deleted: [] });
    assert.equal(spy.seen.transactions, 0);
    const created = await create("char:1", "player", "1");
    await repo.writeBatch({ updates: [{ id: created.id, version: 0, slots: 1, maxWeight: 1, items: [], equipment: null }], logs: [{ action: "give", inventoryKey: "char:1" }] });
    await repo.loadByKey("char:1"); await repo.loadDrops(); await repo.purgeLog(90);
    await repo.writeBatch({ deletes: [] });
    await db.dropInventoryTables(); await repo.createTables();
    assert.ok(spy.seen.statements.length > 8);
    for (const text of spy.seen.statements) assert.doesNotMatch(text, FORBIDDEN, text.slice(0, 80));
  });
});

test("a missing ms-sql export fails with a coded error", async () => {
  const repo = new Repository(() => null);
  await assert.rejects(repo.loadByKey("char:1"), { code: "SQL_UNAVAILABLE", kind: "NOT_READY" });
});

test("schemaFor picks the DDL per dialect and rejects unknown ones", () => {
  assert.equal(schemaFor("postgres"), require("../server/database/schema.postgres"));
  assert.equal(schemaFor("mysql"), require("../server/database/schema.mysql"));
  assert.equal(schemaFor("mariadb"), require("../server/database/schema.mysql"));
  assert.throws(() => schemaFor("sqlite"), /UNSUPPORTED_SQL_DIALECT/);
});

test("DDL is one statement per entry and covers both tables, the unique index and the foreign key on every engine", () => {
  for (const dialect of ["postgres", "mysql", "mariadb"]) {
    const statements = schemaFor(dialect);
    assert.ok(statements.length >= 2);
    for (const statement of statements) assert.doesNotMatch(statement.replace(/;\s*$/, ""), /;/, "one statement per entry");
    const text = statements.join("\n");
    assert.match(text, /ms_inventories_key_unique/); assert.match(text, /ms_inventory_log/);
    assert.match(text, /REFERENCES ms_characters\(id\) ON DELETE CASCADE/);
    assert.match(text, /\(kind, ?expires_at\)/); assert.match(text, /ms_inventories_character/);
    assert.doesNotMatch(text, /CREATE SCHEMA|CREATE DATABASE|\bSET search_path\b/i, "ms-sql owns the schema");
  }
});

test("repository and schema sources use portable SQL, no schema prefix and no driver imports (PR-1 to PR-3)", () => {
  const dir = path.join(__dirname, "..", "server", "database");
  for (const file of ["repository.js", "schema.js", "schema.postgres.js", "schema.mysql.js"]) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(source, FORBIDDEN, file);
    assert.doesNotMatch(source, /require\(["'](pg|mysql2)["']\)/, file);
    assert.doesNotMatch(source, /\b[a-z_]+\.ms_(inventories|inventory_log|characters)\b/, `${file}: no schema prefix`);
  }
});
