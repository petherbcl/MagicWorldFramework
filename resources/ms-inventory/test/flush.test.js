"use strict";

// STORY-04.04: the coalesced atomic flush, degraded mode and version conflicts. The first half uses a fake clock, fake timers, a scripted fake
// repository and the REAL service of inventory.js (so the persistence seam is exercised end to end); no real timer, no database. The second half
// runs the real Repository over the real ms-sql on every dialect the environment offers (PostgreSQL on PGlite; MySQL / MariaDB only when their
// MS_SQL_TEST_*_URL variables point at throwaway servers, otherwise skipped with a visible reason).
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createFlush, BACKOFF_MAX_MS, MAX_PASSES, MAX_PENDING_LOGS } = require("../server/flush");
const { createInventoryService } = require("../server/inventory");
const { Repository } = require("../server/database/repository");
const { DIALECTS, startDb } = require("./helpers/sql");

const DEFS = Object.freeze({
  galleon: { name: "galleon", kind: "currency", stack: true, weight: 0 },
  potion: { name: "potion", kind: "item", stack: true, weight: 300 },
});
const DROP = "drop:c0f8c0f8-1234-4abc-8def-0123456789ab";
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const connectionError = () => Object.assign(new Error("SQL error (CONNECTION)"), { kind: "CONNECTION", code: "SQL_ERROR" });

// A fake clock with timers: advance(ms) fires every due timer in order and lets the async work they start settle.
function makeScheduler() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    clock: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    pending: () => [...timers.values()].map(timer => timer.at),
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

const storedRow = (key, kind, id, items, extra = {}) => ({
  id: String(id), key, kind, characterId: kind === "player" ? key.slice(5) : null, slots: 10, maxWeight: 5000, items, equipment: null,
  areaId: null, virtualWorld: null, position: null, expiresAt: kind === "drop" ? 9e15 : null, version: 3, ...extra,
});

// `discardEmptied`: an emptied drop leaves memory and its row is queued for deletion in the same step, like drops.js inventoryChanged does.
function makeEnv({ ready = true, intervalMs, discardEmptied = false } = {}) {
  const sched = makeScheduler();
  const state = { ready, calls: [], rows: new Map(), script: [], errors: [], infos: [], gate: null, states: [], blocked: [], nextId: 1000 };
  const repository = {
    async loadByKey(key) { const row = state.rows.get(key); return row ? structuredClone(row) : null; },
    async writeBatch(batch) {
      state.calls.push({ at: sched.clock(), batch: structuredClone(batch) });
      if (state.gate) await state.gate.promise;
      const step = state.script.shift();
      if (step) step(batch); // a step throws to fail this call
      return {
        created: batch.creates.map(input => ({ key: input.key, id: String(++state.nextId), version: 0 })),
        updated: batch.updates.map(input => ({ id: String(input.id), version: input.version + 1 })),
        deleted: batch.deletes.map(input => ({ id: String(input.id) })),
      };
    },
  };
  const logger = { error: line => state.errors.push(line), info: line => state.infos.push(line) };
  const flush = createFlush({
    repository, isReady: () => state.ready, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger, intervalMs,
    onState: change => state.states.push(change.degraded), onBlocked: info => state.blocked.push(info),
  });
  const core = { Users: { get: () => null, isReady: () => false } };
  const characters = { isPlaying: () => false, getSelected: () => null };
  const onChange = !discardEmptied ? null : changes => {
    for (const change of changes) {
      if (change.kind !== "drop") continue;
      const state = service.inspect(change.key);
      if (state.ok && state.document.items.length === 0) service.discard(change.key);
    }
  };
  const service = createInventoryService({
    repository, core, characters, clock: sched.clock, send() {}, emit() {}, getDefinition: name => DEFS[name], logger, onChange,
    persistence: { markDirty: flush.markDirty, writable: flush.writable, log: flush.log, markDeleted: flush.markDeleted, isDeleting: flush.isDeleting, link: flush.link },
  });
  flush.bind(service);
  // Seeds a stored inventory (already persisted: not dirty) and loads it.
  async function seed(key, items = [{ slot: 1, name: "galleon", count: 1, metadata: {} }], kind = key.startsWith("drop:") ? "drop" : "player", id = ++state.nextId) {
    state.rows.set(key, storedRow(key, kind, id, items));
    const loaded = await service.loadInventory(key);
    assert.equal(loaded.ok, true);
    return id;
  }
  return { sched, state, repository, flush, service, seed, advance: ms => sched.advance(ms) };
}
const dirty = (env, key) => env.service.inspect(key).dirty;
const galleons = (env, key) => env.service.count(key, "galleon").count;

describe("flush: coalescing and the one-transaction window", () => {
  test("three inventories dirtied within 400 ms are written by exactly one transaction, and no second one starts in that window", async () => {
    const env = makeEnv();
    for (const key of ["char:1", "char:2", "char:3"]) await env.seed(key);
    assert.equal(env.service.add("char:1", "galleon", 5).ok, true);
    await env.advance(150);
    assert.equal(env.service.add("char:2", "galleon", 5).ok, true);
    await env.advance(250); // t = 400
    assert.equal(env.service.add("char:3", "galleon", 5).ok, true);
    await env.advance(599); // t = 999
    assert.equal(env.state.calls.length, 0, "nothing before the window ends");
    await env.advance(1); // t = 1000
    assert.equal(env.state.calls.length, 1);
    const { batch } = env.state.calls[0];
    assert.deepEqual(batch.updates.map(update => update.key).sort(), ["char:1", "char:2", "char:3"]);
    assert.deepEqual([batch.creates.length, batch.deletes.length, batch.logs.length], [0, 0, 0]);
    for (const key of ["char:1", "char:2", "char:3"]) assert.equal(dirty(env, key), false);
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1, "idle: no empty transactions");
    // a change right after the flush waits for the next window
    assert.equal(env.service.add("char:1", "galleon", 1).ok, true);
    await env.advance(999);
    assert.equal(env.state.calls.length, 1);
    await env.advance(1);
    assert.equal(env.state.calls.length, 2);
  });

  test("the written row carries the document, the id and the optimistic version, and the next write uses the bumped version", async () => {
    const env = makeEnv();
    const id = await env.seed("char:1");
    env.service.add("char:1", "galleon", 4);
    await env.advance(1000);
    const first = env.state.calls[0].batch.updates[0];
    assert.equal(first.id, String(id));
    assert.equal(first.version, 3);
    assert.equal(first.slots, 10);
    assert.equal(first.maxWeight, 5000);
    assert.deepEqual(first.items, [{ slot: 1, name: "galleon", count: 5, metadata: {} }]);
    assert.deepEqual(Object.keys(first.equipment).sort(), ["Back", "Face", "Hand", "Head", "Neck", "Outfit"], "a player document carries the six gear slots");
    env.service.add("char:1", "galleon", 1);
    await env.advance(1000);
    assert.equal(env.state.calls[1].batch.updates[0].version, 4);
  });

  test("a change made while a write is in flight keeps the inventory dirty and goes out in the next window", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    env.state.gate = deferred();
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    env.service.add("char:1", "galleon", 1); // during the write
    env.state.gate.resolve();
    env.state.gate = null;
    await settle();
    assert.equal(dirty(env, "char:1"), true, "the rev moved on during the write");
    assert.equal(env.state.calls.length, 1, "no second transaction in the same window");
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2);
    assert.equal(env.state.calls[1].batch.updates[0].items[0].count, 3);
    assert.equal(env.state.calls[1].batch.updates[0].version, 4);
    assert.equal(dirty(env, "char:1"), false);
  });

  test("a new inventory is created, its row id and version 0 are remembered, and the next write is an update of that row", async () => {
    const env = makeEnv();
    const loaded = await env.service.loadInventory("stash:vault", { create: true, slots: 5, maxWeight: 1000 });
    assert.equal(loaded.created, true);
    env.service.add("stash:vault", "potion", 2);
    await env.advance(1000);
    const create = env.state.calls[0].batch.creates[0];
    assert.equal(create.key, "stash:vault");
    assert.equal(create.kind, "stash");
    assert.deepEqual(create.items, [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    assert.equal(env.state.calls[0].batch.updates.length, 0);
    env.service.add("stash:vault", "potion", 1);
    await env.advance(1000);
    const update = env.state.calls[1].batch.updates[0];
    assert.equal(update.id, "1001");
    assert.equal(update.version, 0);
    assert.equal(env.state.calls[1].batch.creates.length, 0);
  });

  test("the interval is injectable and validated", async () => {
    const env = makeEnv({ intervalMs: 250 });
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    await env.advance(249);
    assert.equal(env.state.calls.length, 0);
    await env.advance(1);
    assert.equal(env.state.calls.length, 1);
    const base = { repository: { writeBatch() {} }, isReady: () => true, clock: () => 0, setTimer() {}, clearTimer() {} };
    for (const intervalMs of [0, -1, 1.5, 60001, "1000"]) assert.throws(() => createFlush({ ...base, intervalMs }), TypeError);
    for (const drop of ["repository", "isReady", "clock", "setTimer", "clearTimer"]) assert.throws(() => createFlush({ ...base, [drop]: undefined }), TypeError, drop);
    assert.throws(() => createFlush({ ...base, onState: 3 }), TypeError);
    assert.throws(() => createFlush(base).bind({}), TypeError);
  });
});

describe("flush: emptied drops and log rows", () => {
  test("a move that empties a drop deletes it in the same transaction as the write of the other inventory", async () => {
    const env = makeEnv();
    const dropId = await env.seed(DROP, [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:1", []);
    const result = env.service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 1 }, 2);
    assert.equal(result.ok, true);
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    const { batch } = env.state.calls[0];
    assert.deepEqual(batch.deletes, [{ key: DROP, id: String(dropId), version: 3 }]);
    assert.deepEqual(batch.updates.map(update => update.key), ["char:1"]);
    assert.equal(batch.updates[0].items[0].name, "potion");
    assert.equal(dirty(env, DROP), false);
  });

  test("a drop that is still new is created empty and deleted by the next flush (the batch cannot create-then-delete one row)", async () => {
    const env = makeEnv();
    await env.service.loadInventory(DROP, { create: true, slots: 5, maxWeight: 1000, expiresAt: 9e15 });
    env.service.add(DROP, "potion", 1);
    env.service.remove(DROP, "potion", 1);
    await env.advance(1000);
    assert.equal(env.state.calls[0].batch.creates.length, 1);
    assert.deepEqual(env.state.calls[0].batch.creates[0].items, []);
    env.service.add(DROP, "potion", 1);
    env.service.remove(DROP, "potion", 1);
    await env.advance(1000);
    assert.deepEqual(env.state.calls[1].batch.deletes, [{ key: DROP, id: "1001", version: 0 }]);
  });

  test("log rows queued with a mutation travel in the same transaction, and stay queued when it fails", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    assert.equal(env.flush.log({ action: "give", inventoryKey: "char:1" }), true);
    env.state.script.push(() => { throw connectionError(); });
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    assert.equal(env.state.calls[0].batch.logs.length, 1);
    assert.equal(env.flush.stats().logs, 1, "restored after the failure");
    env.flush.log({ action: "remove", inventoryKey: "char:1" });
    await env.advance(1000);
    assert.deepEqual(env.state.calls[1].batch.logs.map(entry => entry.action), ["give", "remove"], "order is kept");
    assert.equal(env.flush.stats().logs, 0);
  });

  test("a log row alone arms the timer; an invalid row is dropped and logged without stopping the rest", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.flush.log({ action: "give", inventoryKey: "char:1" });
    env.flush.log({ action: "BAD ACTION", inventoryKey: "char:1" });
    env.flush.log({ action: "take", inventoryKey: "char:1" });
    env.state.script.push(() => { throw Object.assign(new Error("INVALID_LOG"), { code: "INVALID_LOG", logIndex: 1 }); });
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2, "the dropped row is the only change of the second attempt");
    assert.deepEqual(env.state.calls[1].batch.logs.map(entry => entry.action), ["give", "take"]);
    assert.ok(env.state.errors.some(line => /rejected as invalid and dropped/.test(line)));
    assert.equal(env.flush.stats().logs, 0);
  });

  test("the log queue is bounded", () => {
    const env = makeEnv();
    for (let i = 0; i < MAX_PENDING_LOGS; i++) assert.equal(env.flush.log({ action: "give", inventoryKey: "char:1" }), true);
    assert.equal(env.flush.log({ action: "give", inventoryKey: "char:1" }), false);
    assert.ok(env.state.errors.some(line => /queue is full/.test(line)));
  });
});

describe("flush: degraded mode and recovery", () => {
  test("a failing transaction keeps every inventory dirty, degrades the service (DATABASE_UNAVAILABLE), kicks nobody and backs off", async () => {
    const env = makeEnv();
    for (const key of ["char:1", "char:2"]) await env.seed(key, [{ slot: 1, name: "potion", count: 3, metadata: {} }]);
    env.service.add("char:1", "galleon", 1);
    env.service.add("char:2", "galleon", 1);
    for (let i = 0; i < 4; i++) env.state.script.push(() => { throw connectionError(); });
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    assert.equal(dirty(env, "char:1") && dirty(env, "char:2"), true);
    assert.equal(env.flush.isDegraded(), true);
    assert.deepEqual(env.state.states, [true]);
    const refused = env.service.move({ key: "char:1", slot: 2 }, { key: "char:2", slot: 3 }, 1);
    assert.deepEqual([refused.ok, refused.code], [false, "DATABASE_UNAVAILABLE"]);
    assert.equal(env.service.add("char:1", "potion", 1).code, "DATABASE_UNAVAILABLE");
    assert.equal(env.service.inspect("char:1").ok, true, "reads keep working");
    assert.equal(galleons(env, "char:1"), 1);
    // backoff 1 s, 2 s, 4 s between the attempts
    await env.advance(999); assert.equal(env.state.calls.length, 1);
    await env.advance(1); assert.equal(env.state.calls.length, 2);
    await env.advance(1999); assert.equal(env.state.calls.length, 2);
    await env.advance(1); assert.equal(env.state.calls.length, 3);
    await env.advance(3999); assert.equal(env.state.calls.length, 3);
    await env.advance(1); assert.equal(env.state.calls.length, 4);
    assert.equal(env.state.errors.filter(line => /flush failed/.test(line)).length, 1, "the failure line is throttled");
  });

  test("the backoff is capped", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    for (let i = 0; i < 20; i++) env.state.script.push(() => { throw connectionError(); });
    await env.advance(900000);
    const times = env.state.calls.map(call => call.at);
    const gaps = times.slice(1).map((at, i) => at - times[i]);
    assert.deepEqual(gaps.slice(0, 7), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    assert.equal(Math.max(...gaps), BACKOFF_MAX_MS);
  });

  test("the next successful flush leaves degraded mode and mutations are accepted again", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    env.state.script.push(() => { throw connectionError(); });
    await env.advance(1000);
    assert.equal(env.flush.isDegraded(), true);
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2);
    assert.equal(dirty(env, "char:1"), false);
    assert.equal(env.flush.isDegraded(), false);
    assert.deepEqual(env.state.states, [true, false]);
    assert.equal(env.service.add("char:1", "galleon", 1).ok, true);
  });

  test("ms-sql:ready retries at once with a fresh backoff", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    for (let i = 0; i < 3; i++) env.state.script.push(() => { throw connectionError(); });
    await env.advance(1000); await env.advance(1000); await env.advance(2000);
    assert.equal(env.state.calls.length, 3, "backoff is now 4 s");
    const result = await env.flush.notifyReady();
    assert.deepEqual([result.ok, env.state.calls.length], [true, 4]);
    assert.equal(env.flush.isDegraded(), false);
    assert.equal(dirty(env, "char:1"), false);
  });

  test("Sql.isReady() false never triggers a write attempt, refuses mutations as DATABASE_UNAVAILABLE and resumes by itself", async () => {
    const env = makeEnv({ ready: false });
    await env.seed("char:1");
    assert.equal(env.service.add("char:1", "galleon", 1).code, "DATABASE_UNAVAILABLE");
    env.flush.markDirty("char:1");
    await env.advance(5000);
    const now = await env.flush.flushNow();
    assert.deepEqual([now.ok, now.reason], [false, "NOT_READY"]);
    assert.equal(env.state.calls.length, 0);
    assert.equal(env.flush.isDegraded(), true);
    env.state.ready = true;
    env.flush.notifyDown();
    assert.equal(env.flush.isDegraded(), false);
    assert.equal(env.service.add("char:1", "galleon", 1).ok, true);
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
  });

  test("degraded with nothing left to write ends when the database is ready (nothing could otherwise ever flush)", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    env.state.script.push(() => { throw connectionError(); });
    await env.advance(1000);
    assert.equal(env.flush.isDegraded(), true);
    await env.service.unloadInventory("char:1", { force: true }); // the dirty inventory is gone (a lifecycle decision)
    const result = await env.flush.notifyReady();
    assert.equal(result.ok, true);
    assert.equal(env.flush.isDegraded(), false);
  });

  test("an unexpected error (no key to blame) degrades like an outage and blocks nothing", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    env.state.script.push(() => { throw new Error("boom"); });
    await env.advance(1000);
    assert.equal(env.flush.isDegraded(), true);
    assert.deepEqual(env.flush.stats().blocked, []);
    assert.ok(env.state.errors.some(line => line.includes("flush failed") && !line.includes("boom")), "the line has a code, never driver text");
    await env.advance(1000);
    assert.equal(env.flush.isDegraded(), false);
  });
});

describe("flush: version conflicts and other named failures", () => {
  const conflict = key => () => { throw Object.assign(new Error("VERSION_CONFLICT"), { code: "VERSION_CONFLICT", inventoryKey: key }); };

  test("a version conflict rolls the transaction back, the named inventory goes read-only (REVISION_CONFLICT) and the rest is written at once", async () => {
    const env = makeEnv();
    for (const key of ["char:1", "char:2", "char:3"]) await env.seed(key, [{ slot: 1, name: "potion", count: 3, metadata: {} }]);
    for (const key of ["char:1", "char:2", "char:3"]) env.service.add(key, "galleon", 1);
    env.state.script.push(conflict("char:2"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2);
    assert.deepEqual(env.state.calls[0].batch.updates.map(update => update.key).sort(), ["char:1", "char:2", "char:3"]);
    assert.deepEqual(env.state.calls[1].batch.updates.map(update => update.key).sort(), ["char:1", "char:3"]);
    assert.equal(env.state.calls[1].at, 1000);
    assert.equal(dirty(env, "char:1") || dirty(env, "char:3"), false);
    assert.equal(dirty(env, "char:2"), true, "its change is kept in memory, nothing is overwritten");
    assert.deepEqual(env.flush.stats().blocked, ["char:2"]);
    assert.deepEqual(env.state.blocked, [{ key: "char:2", code: "REVISION_CONFLICT" }]);
    assert.ok(env.state.errors.some(line => line.includes("char:2") && /version conflict/.test(line)));
    assert.equal(env.flush.isDegraded(), false, "the database itself is fine");
    // read-only: any mutation touching it is refused, one that does not touch it still works
    assert.equal(env.service.add("char:2", "galleon", 1).code, "REVISION_CONFLICT");
    assert.equal(env.service.move({ key: "char:1", slot: 2 }, { key: "char:2", slot: 3 }, 1).code, "REVISION_CONFLICT");
    assert.equal(env.service.add("char:1", "galleon", 1).ok, true);
    await env.advance(1000);
    assert.equal(env.state.calls.length, 3);
    assert.deepEqual(env.state.calls[2].batch.updates.map(update => update.key), ["char:1"], "the blocked inventory stays out of every later flush");
  });

  test("unloading and reloading the inventory clears the read-only mark, and release() does too", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    await env.seed("char:2");
    env.service.add("char:1", "galleon", 1);
    env.state.script.push(conflict("char:1"));
    await env.advance(1000);
    assert.equal(env.service.add("char:1", "galleon", 1).code, "REVISION_CONFLICT");
    assert.equal(env.service.unloadInventory("char:1", { force: true }).unloaded, true);
    await env.seed("char:1", [{ slot: 1, name: "galleon", count: 9, metadata: {} }]); // reloaded from the (outside) truth
    assert.equal(env.service.add("char:1", "galleon", 1).ok, true);
    assert.deepEqual(env.flush.stats().blocked, [], "the mark of the unloaded inventory is forgotten when it is asked about");
    env.service.add("char:2", "galleon", 1);
    env.state.script.push(conflict("char:2"));
    await env.advance(1000);
    assert.equal(env.flush.release("char:2"), true);
    assert.equal(env.flush.release("char:2"), false);
    assert.equal(env.service.add("char:2", "galleon", 1).ok, true);
  });

  // STORY-04.17 changed the second half: the inventory the same move changed is no longer written alone (it would keep the item the outside
  // writer may have given to someone else). The drop itself is treated as before.
  test("a delete conflict (the drop was changed outside) isolates the drop like an update conflict, together with the inventory of the same move", async () => {
    const env = makeEnv();
    await env.seed(DROP, [{ slot: 1, name: "potion", count: 1, metadata: {} }]);
    await env.seed("char:1", []);
    env.service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 1 }, 1);
    env.state.script.push(conflict(DROP));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1, "nothing of that move is left to write");
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", DROP].sort());
    assert.deepEqual(env.state.blocked.map(info => info.code), ["REVISION_CONFLICT", "REVISION_CONFLICT"]);
    // The emptied drop already left memory: its queued DELETE is dropped as before, the player row of the same move is not written.
    const gone = makeEnv({ discardEmptied: true });
    await gone.seed(DROP, [{ slot: 1, name: "potion", count: 1, metadata: {} }]);
    await gone.seed("char:1", []);
    gone.service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 1 }, 1);
    gone.state.script.push(conflict(DROP));
    await gone.advance(1000);
    assert.equal(gone.state.calls.length, 1);
    assert.deepEqual(gone.flush.stats().blocked, ["char:1"]);
    assert.equal(gone.flush.stats().deletions, 0, "the conflicting DELETE itself is dropped, as before");
    assert.ok(gone.state.errors.some(line => line.includes(DROP) && /could not be deleted/.test(line)));
  });

  test("a create that hits an existing key (invariant break) and a row the repository rejects are isolated with INTERNAL_ERROR", async () => {
    const env = makeEnv();
    await env.service.loadInventory("stash:a", { create: true, slots: 5, maxWeight: 1000 });
    await env.service.loadInventory("stash:b", { create: true, slots: 5, maxWeight: 1000 });
    env.service.add("stash:a", "potion", 1);
    env.service.add("stash:b", "potion", 1);
    env.state.script.push(() => { throw Object.assign(new Error("dup"), { kind: "UNIQUE_VIOLATION", inventoryKey: "stash:a" }); });
    env.state.script.push(() => { throw Object.assign(new Error("INVALID_ROW"), { code: "INVALID_ROW", inventoryKey: "stash:b" }); });
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2, "one pass per isolated inventory, then nothing is left to write");
    assert.deepEqual(env.state.calls[1].batch.creates.map(create => create.key), ["stash:b"]);
    assert.deepEqual(env.flush.stats().blocked.sort(), ["stash:a", "stash:b"]);
    assert.equal(env.service.add("stash:a", "potion", 1).code, "INTERNAL_ERROR");
    assert.equal(env.flush.isDegraded(), false);
  });

  test("an error that names no known inventory cannot be isolated: it is a plain failure, never an endless loop", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    env.state.script.push(conflict("char:99")); // not part of this batch
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    assert.equal(env.flush.isDegraded(), true);
    assert.deepEqual(env.flush.stats().blocked, []);
  });

  test("the passes of one flush are bounded", async () => {
    const env = makeEnv();
    const keys = [];
    for (let i = 1; i <= MAX_PASSES + 2; i++) { const key = "char:" + i; keys.push(key); await env.seed(key); env.service.add(key, "galleon", 1); }
    for (const key of keys) env.state.script.push(conflict(key));
    const result = await env.flush.flushNow();
    assert.equal(env.state.calls.length, MAX_PASSES);
    assert.deepEqual([result.ok, result.reason], [false, "PASSES_EXHAUSTED"]);
    await env.advance(1000); // the remaining two are isolated in the next window
    assert.equal(env.state.calls.length, MAX_PASSES + 2);
    assert.equal(env.flush.stats().blocked.length, MAX_PASSES + 2);
  });
});

// STORY-04.17: inventories changed by one atomic operation (a move between two inventories, a transaction, and any chain of them not yet
// flushed) are written together or not at all; the DELETE of a drop emptied by that operation belongs to the same group.
describe("flush: one operation over several inventories is written whole or not at all", () => {
  const conflict = key => () => { throw Object.assign(new Error("VERSION_CONFLICT"), { code: "VERSION_CONFLICT", inventoryKey: key }); };
  const OTHER_DROP = "drop:d1f8c0f8-1234-4abc-8def-0123456789ab";
  const written = call => ({ creates: call.batch.creates.map(x => x.key), updates: call.batch.updates.map(x => x.key).sort(), deletes: call.batch.deletes.map(x => x.key) });

  test("pickup with a conflicted player row: the queued DELETE of the emptied drop is not written and stays queued; an unrelated inventory is", async () => {
    const env = makeEnv({ discardEmptied: true });
    await env.seed(DROP, [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:1", []);
    await env.seed("char:2");
    assert.equal(env.service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 1 }, 2).ok, true);
    assert.equal(env.service.inspect(DROP).ok, false, "the emptied drop left memory");
    assert.equal(env.service.add("char:2", "galleon", 1).ok, true); // took no part
    env.state.script.push(conflict("char:1"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2);
    assert.deepEqual(written(env.state.calls[0]), { creates: [], updates: ["char:1", "char:2"], deletes: [DROP] });
    assert.deepEqual(written(env.state.calls[1]), { creates: [], updates: ["char:2"], deletes: [] }, "the drop row is neither updated nor deleted");
    assert.deepEqual(env.flush.stats().blocked, ["char:1"]);
    assert.equal(env.flush.stats().held, 1);
    assert.equal(env.flush.isDeleting(DROP), true, "the stored drop cannot be loaded back while the item sits in the read-only player inventory");
    assert.equal((await env.service.loadInventory(DROP)).code, "UNKNOWN_INVENTORY");
    assert.equal(env.service.count("char:1", "potion").count, 2, "kept in memory");
    assert.equal(env.flush.isDegraded(), false);
    await env.advance(10000);
    assert.equal(env.state.calls.length, 2, "a held DELETE arms no timer and is never retried");
    const stopped = await env.flush.stop(); // the final flush of a resource stop does not write it either
    assert.equal(stopped.ok, true);
    assert.equal(env.state.calls.length, 2);
  });

  test("pickup with a conflicted player row: an emptied drop still in memory is neither deleted nor written and goes read-only too", async () => {
    const env = makeEnv();
    await env.seed(DROP, [{ slot: 1, name: "potion", count: 1, metadata: {} }]);
    await env.seed("char:1", []);
    assert.equal(env.service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 1 }, 1).ok, true);
    env.state.script.push(conflict("char:1"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1, "nothing of that move is written");
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", DROP].sort());
    assert.deepEqual(env.state.blocked, [{ key: "char:1", code: "REVISION_CONFLICT" }, { key: DROP, code: "REVISION_CONFLICT" }]);
    assert.equal(env.service.add(DROP, "potion", 1).code, "REVISION_CONFLICT", "the same treatment as the conflicting row");
    assert.equal(dirty(env, DROP), true);
    assert.ok(env.state.errors.some(line => line.includes(DROP) && line.includes("char:1")), "the log names the conflict the drop follows");
  });

  test("drop with a conflicted player row: no drop row is written, neither a new one nor an update of a stored one", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 3, metadata: {} }]);
    await env.service.loadInventory(DROP, { create: true, slots: 5, maxWeight: 1000, expiresAt: 9e15 });
    const moved = env.service.transaction([{ op: "move", from: { key: "char:1", slot: 1 }, to: { key: DROP, slot: 1 }, count: 3 }]);
    assert.equal(moved.ok, true);
    env.state.script.push(conflict("char:1"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    assert.deepEqual(written(env.state.calls[0]), { creates: [DROP], updates: ["char:1"], deletes: [] });
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", DROP].sort());
    assert.equal(env.service.count(DROP, "potion").count, 3, "the items stay in memory");
    await env.advance(10000);
    assert.equal(env.state.calls.length, 1, "the new drop is never created alone");

    const stored = makeEnv();
    await stored.seed("char:1", [{ slot: 1, name: "potion", count: 3, metadata: {} }]);
    await stored.seed(OTHER_DROP, [{ slot: 1, name: "galleon", count: 1, metadata: {} }]);
    assert.equal(stored.service.move({ key: "char:1", slot: 1 }, { key: OTHER_DROP, slot: 2 }, 3).ok, true);
    stored.state.script.push(conflict("char:1"));
    await stored.advance(1000);
    assert.equal(stored.state.calls.length, 1, "the stored drop row is not updated");
    assert.deepEqual(stored.flush.stats().blocked.sort(), ["char:1", OTHER_DROP].sort());
  });

  test("a chain A -> B -> C before any flush is one group: a conflict on C writes none of them, an unrelated inventory is written normally", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:2", []);
    await env.seed("char:3", []);
    await env.seed("char:4");
    assert.equal(env.service.move({ key: "char:1", slot: 1 }, { key: "char:2", slot: 1 }, 2).ok, true);
    assert.equal(env.service.move({ key: "char:2", slot: 1 }, { key: "char:3", slot: 1 }, 2).ok, true);
    assert.equal(env.service.add("char:4", "galleon", 1).ok, true);
    env.state.script.push(conflict("char:3"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 2);
    assert.deepEqual(written(env.state.calls[1]), { creates: [], updates: ["char:4"], deletes: [] });
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", "char:2", "char:3"]);
    assert.deepEqual(env.state.blocked.map(info => info.code), ["REVISION_CONFLICT", "REVISION_CONFLICT", "REVISION_CONFLICT"]);
    assert.equal(dirty(env, "char:4"), false);
    for (const key of ["char:1", "char:2", "char:3"]) assert.equal(env.service.add(key, "galleon", 1).code, "REVISION_CONFLICT");
    assert.equal(env.flush.stats().links, 0, "an isolated group leaves no link behind");
  });

  test("a transaction is one group too", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:2", []);
    await env.seed("stash:vault", [], "stash");
    const done = env.service.transaction([
      { op: "move", from: { key: "char:1", slot: 1 }, to: { key: "char:2", slot: 1 }, count: 1 },
      { op: "add", key: "stash:vault", name: "galleon", count: 5 },
    ]);
    assert.equal(done.ok, true);
    env.state.script.push(conflict("stash:vault"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", "char:2", "stash:vault"]);
  });

  test("a successful write ends the link: later only A changes, B conflicts elsewhere, and A is written", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:2", []);
    assert.equal(env.service.move({ key: "char:1", slot: 1 }, { key: "char:2", slot: 1 }, 1).ok, true);
    assert.equal(env.flush.stats().links, 1);
    await env.advance(1000);
    assert.deepEqual(written(env.state.calls[0]), { creates: [], updates: ["char:1", "char:2"], deletes: [] });
    assert.equal(env.flush.stats().links, 0);
    env.service.add("char:1", "galleon", 1);
    env.service.add("char:2", "galleon", 1);
    env.state.script.push(conflict("char:2"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 3);
    assert.deepEqual(written(env.state.calls[2]), { creates: [], updates: ["char:1"], deletes: [] });
    assert.deepEqual(env.flush.stats().blocked, ["char:2"]);
  });

  test("the link never grows from reads or from refused operations", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:2", [{ slot: 1, name: "potion", count: 1, metadata: {} }]);
    assert.equal(env.service.move({ key: "char:1", slot: 1 }, { key: "char:2", slot: 2 }, 1, { expectedRev: 99 }).code, "REVISION_CONFLICT");
    const refused = env.service.transaction([
      { op: "move", from: { key: "char:1", slot: 1 }, to: { key: "char:2", slot: 2 }, count: 1 },
      { op: "remove", key: "char:2", name: "potion", count: 50 },
    ]);
    assert.equal(refused.ok, false);
    env.service.inspect("char:1"); env.service.count("char:2", "potion"); env.service.canCarry("char:2", "potion", 1);
    assert.equal(env.flush.stats().links, 0);
    env.service.add("char:1", "galleon", 1);
    env.service.add("char:2", "galleon", 1);
    env.state.script.push(conflict("char:2"));
    await env.advance(1000);
    assert.deepEqual(written(env.state.calls[1]), { creates: [], updates: ["char:1"], deletes: [] });
    assert.deepEqual(env.flush.stats().blocked, ["char:2"]);
  });

  test("an operation made while the write is in flight joins the group of the conflict, and a link made during a successful write survives it", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:3", []);
    env.service.add("char:1", "galleon", 1);
    env.state.gate = deferred();
    env.state.script.push(conflict("char:1"));
    await env.advance(1000);
    assert.equal(env.state.calls.length, 1);
    assert.equal(env.service.move({ key: "char:1", slot: 1 }, { key: "char:3", slot: 1 }, 2).ok, true, "during the write");
    env.state.gate.resolve();
    env.state.gate = null;
    await settle();
    assert.equal(env.state.calls.length, 1, "char:3 holds what came from the conflicting char:1: it is not written alone");
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", "char:3"]);

    const later = makeEnv();
    await later.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await later.seed("char:3", []);
    later.service.add("char:1", "galleon", 1);
    later.state.gate = deferred();
    await later.advance(1000);
    assert.equal(later.service.move({ key: "char:1", slot: 1 }, { key: "char:3", slot: 1 }, 2).ok, true, "during the write");
    later.state.gate.resolve();
    later.state.gate = null;
    await settle();
    assert.equal(later.flush.stats().links, 1, "the write that succeeded took its snapshot before the move");
    later.state.script.push(conflict("char:3"));
    await later.advance(1000);
    assert.equal(later.state.calls.length, 2);
    assert.deepEqual(written(later.state.calls[1]), { creates: [], updates: ["char:1", "char:3"], deletes: [] });
    assert.deepEqual(later.flush.stats().blocked.sort(), ["char:1", "char:3"]);
  });

  test("an inventory with no row id (invariant break) takes its group with it", async () => {
    const env = makeEnv();
    await env.seed("char:1", [{ slot: 1, name: "potion", count: 2, metadata: {} }]);
    await env.seed("char:2", []);
    env.service.move({ key: "char:1", slot: 1 }, { key: "char:2", slot: 1 }, 1);
    const original = env.service.snapshotDirty;
    env.flush.bind({ ...env.service, snapshotDirty: () => original().map(snap => (snap.key === "char:2" ? { ...snap, id: null } : snap)) });
    const result = await env.flush.flushNow();
    assert.equal(result.ok, true);
    assert.equal(env.state.calls.length, 0, "char:1 is not written without char:2");
    assert.deepEqual(env.flush.stats().blocked.sort(), ["char:1", "char:2"]);
    assert.deepEqual(env.state.blocked.map(info => info.code), ["INTERNAL_ERROR", "INTERNAL_ERROR"]);
  });
});

describe("flush: immediate flush, shutdown and wiring", () => {
  test("flushNow writes at once (leave / close), cancels the armed timer and shares one follow-up between concurrent callers", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    assert.equal(env.sched.pending().length, 1);
    const result = await env.flush.flushNow("LEAVE");
    assert.deepEqual([result.ok, result.written], [true, 1]);
    assert.equal(env.state.calls.length, 1);
    assert.equal(env.state.calls[0].at, 0, "no waiting for the timer");
    assert.equal(env.sched.pending().length, 0);
    await env.advance(5000);
    assert.equal(env.state.calls.length, 1);
    // concurrent callers while one is running
    env.service.add("char:1", "galleon", 1);
    env.state.gate = deferred();
    const first = env.flush.flushNow();
    env.service.add("char:1", "galleon", 1);
    const second = env.flush.flushNow(), third = env.flush.flushNow();
    assert.equal(second, third, "one shared follow-up");
    env.state.gate.resolve();
    env.state.gate = null;
    await Promise.all([first, second, third]);
    assert.equal(env.state.calls.length, 3, "the running flush plus exactly one follow-up");
    assert.equal(env.state.calls[2].batch.updates[0].items[0].count, 4);
    assert.equal(dirty(env, "char:1"), false);
  });

  test("stop() runs the final flush, then no timer is armed any more; a database that is not ready is reported, not written", async () => {
    const env = makeEnv();
    await env.seed("char:1");
    env.service.add("char:1", "galleon", 1);
    env.service.shutdown("STOPPED"); // the registry stays: the final flush still reads the dirty inventories
    const result = await env.flush.stop();
    assert.deepEqual([result.ok, env.state.calls.length], [true, 1]);
    assert.equal(env.flush.stop(), env.flush.stop(), "idempotent");
    env.flush.markDirty("char:1");
    assert.equal(env.sched.pending().length, 0);
    const down = makeEnv({ ready: false });
    await down.seed("char:1");
    await down.service.loadInventory("stash:x", { create: true, slots: 5, maxWeight: 1000 }); // a new inventory is dirty
    const result2 = await down.flush.stop();
    assert.equal(result2.ok, false);
    assert.equal(down.state.calls.length, 0, "no write attempt while ms-sql is not ready");
    assert.ok(down.state.errors.some(line => /final flush incomplete/.test(line)));
  });

  test("a crash inside the service snapshot is a failure of that flush, never an unhandled rejection", async () => {
    const env = makeEnv();
    env.flush.bind({ snapshotDirty() { throw new Error("boom"); }, markFlushed() {}, inspect() { return { ok: false }; } });
    const result = await env.flush.flushNow();
    assert.deepEqual([result.ok, result.reason], [false, "INTERNAL_ERROR"]);
    assert.equal(env.flush.isDegraded(), true);
  });

  test("the service is operational only with persistence, and an unbound flush writes nothing", async () => {
    const env = makeEnv();
    assert.equal(env.service.isOperational(), true);
    const bare = createFlush({ repository: env.repository, isReady: () => true, clock: () => 0, setTimer: env.sched.setTimer, clearTimer: env.sched.clearTimer });
    assert.deepEqual((await bare.flushNow()).reason, "UNBOUND");
  });
});

// ---- main.js wiring (source level; the vm harness of main.test.js runs the behaviour) ----

test("main.js injects the flush as the service persistence, resolves Sql.isReady() lazily and flushes on ms-sql events and on stop", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server", "main.js"), "utf8");
  assert.match(source, /persistence: \{ markDirty: createdFlush\.markDirty, writable: createdFlush\.writable, log: createdFlush\.log, markDeleted: createdFlush\.markDeleted, isDeleting: createdFlush\.isDeleting, link: createdFlush\.link \}/);
  assert.match(source, /function sqlReady\(\) \{[^}]*sqlApi\(\)\?\.isReady\(\)/);
  assert.match(source, /Events\.on\("ms-sql:ready"/);
  assert.match(source, /Events\.on\("ms-sql:down"/);
  assert.match(source, /flush\.stop\(\)/);
});

// ---- the real Repository and ms-sql, per dialect ----

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

function spySql(sql) {
  const seen = { transactions: 0, rolledBack: 0 };
  return {
    seen,
    get dialect() { return sql.dialect; },
    query: (...args) => sql.query(...args), single: (...args) => sql.single(...args), scalar: (...args) => sql.scalar(...args),
    insert: (...args) => sql.insert(...args), update: (...args) => sql.update(...args),
    withLock: (...args) => sql.withLock(...args),
    transaction: async fn => { seen.transactions++; try { return await sql.transaction(fn); } catch (error) { seen.rolledBack++; throw error; } },
  };
}

for (const target of DIALECTS) describe(`flush against the real repository (${target.name})`, { skip: target.skip }, () => {
  let db, sql, spy, repo;
  const errors = [];
  before(async () => {
    db = await startDb(target); sql = db.sql; spy = spySql(sql);
    repo = new Repository(spy, { clock: () => NOW, logger: { error: line => errors.push(line) } });
    await repo.createTables();
  });
  after(async () => { await db?.stop(); });
  beforeEach(async () => { await db.resetTables(); await db.seedCharacters(3); errors.length = 0; spy.seen.transactions = 0; spy.seen.rolledBack = 0; });

  function make() {
    const sched = makeScheduler();
    const log = [];
    const logger = { error: line => log.push(line), info() {} };
    const flush = createFlush({ repository: repo, isReady: () => true, clock: sched.clock, setTimer: sched.setTimer, clearTimer: sched.clearTimer, logger });
    const service = createInventoryService({
      repository: repo, core: { Users: { get: () => null, isReady: () => false } }, characters: { isPlaying: () => false, getSelected: () => null },
      clock: () => NOW, send() {}, emit() {}, getDefinition: name => DEFS[name], logger,
      persistence: { markDirty: flush.markDirty, writable: flush.writable, link: flush.link },
    });
    flush.bind(service);
    return { flush, service, log };
  }
  const row = key => sql.single("SELECT id, version, items FROM ms_inventories WHERE inventory_key=?", [key]);
  const countOf = async key => { const stored = await row(key); const items = typeof stored.items === "string" ? JSON.parse(stored.items) : stored.items; return items.reduce((sum, item) => sum + item.count, 0); };
  const spec = { create: true, slots: 10, maxWeight: 5000 };

  test("creates, updates and the delete of an emptied drop are one transaction; an outside writer isolates one inventory and the rest is written", async () => {
    const { flush, service, log } = make();
    for (const key of ["char:1", "char:2"]) await service.loadInventory(key, spec);
    await service.loadInventory(DROP, { ...spec, expiresAt: NOW + 3600000 });
    service.add("char:1", "potion", 2);
    service.add("char:2", "potion", 2);
    service.add(DROP, "potion", 2);
    spy.seen.transactions = 0;
    const created = await flush.flushNow();
    assert.deepEqual([created.ok, created.written], [true, 3]);
    assert.equal(spy.seen.transactions, 1, "three creates, one transaction");
    for (const key of ["char:1", "char:2", DROP]) assert.equal(await countOf(key), 2);
    assert.equal((await row("char:1")).version, 0);

    // The drop is emptied by a move: its DELETE and the write of char:1 happen in ONE transaction.
    assert.equal(service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 2 }, 2).ok, true);
    spy.seen.transactions = 0;
    const moved = await flush.flushNow();
    assert.deepEqual([moved.ok, moved.written], [true, 2]);
    assert.equal(spy.seen.transactions, 1);
    assert.equal(await row(DROP), null, "the emptied drop is gone");
    assert.equal(await countOf("char:1"), 4);
    assert.equal((await row("char:1")).version, 1);

    // An outside writer bumps char:2's version: that inventory alone goes read-only, char:1 is still written, nothing half-applied.
    await sql.update("UPDATE ms_inventories SET version=version+1 WHERE inventory_key=?", ["char:2"]);
    service.add("char:1", "potion", 1);
    service.add("char:2", "potion", 1);
    spy.seen.transactions = 0; spy.seen.rolledBack = 0; errors.length = 0;
    const result = await flush.flushNow();
    assert.deepEqual([result.ok, result.written], [true, 1]);
    assert.equal(spy.seen.transactions, 2, "the conflicting transaction, then the clean one");
    assert.equal(spy.seen.rolledBack, 1);
    assert.equal(await countOf("char:1"), 5);
    assert.equal(await countOf("char:2"), 2, "the outside writer's row is untouched");
    assert.deepEqual(flush.stats().blocked, ["char:2"]);
    assert.equal(service.add("char:2", "potion", 1).code, "REVISION_CONFLICT");
    assert.ok(log.some(line => line.includes("char:2") && /version conflict/.test(line)));
    assert.deepEqual(errors, [], "the repository logs nothing for a conflict, the flush does");
  });

  test("a failing foreign key (character purged) is pinned on its inventory and the others are still written; the log row shares the transaction", async () => {
    const { flush, service, log } = make();
    await service.loadInventory("char:1", spec);
    await service.loadInventory("char:99", spec); // no such character: the foreign key rejects the create
    service.add("char:1", "potion", 1);
    service.add("char:99", "potion", 1);
    flush.log({ action: "admin_give", inventoryKey: "char:1", itemName: "potion", itemCount: 1 });
    const result = await flush.flushNow();
    assert.deepEqual([result.ok, result.written], [true, 1]);
    assert.deepEqual(flush.stats().blocked, ["char:99"]);
    assert.equal(await countOf("char:1"), 1);
    assert.equal(await row("char:99"), null);
    assert.equal(Number(await sql.scalar("SELECT COUNT(*) FROM ms_inventory_log")), 1, "written once, in the successful transaction");
    assert.ok(log.some(line => line.includes("char:99")));
  });

  test("a pickup or a drop whose player row conflicts leaves the drop rows as they were (STORY-04.17)", async () => {
    const { flush, service } = make();
    const NEW_DROP = "drop:d1f8c0f8-1234-4abc-8def-0123456789ab";
    for (const key of ["char:1", "char:2", "char:3"]) await service.loadInventory(key, spec);
    await service.loadInventory(DROP, { ...spec, expiresAt: NOW + 3600000 });
    service.add(DROP, "potion", 2);
    service.add("char:2", "potion", 3);
    assert.equal((await flush.flushNow()).ok, true);
    // Outside writers bump both player rows; char:3 took no part.
    await sql.update("UPDATE ms_inventories SET version=version+1 WHERE inventory_key IN (?,?)", ["char:1", "char:2"]);
    assert.equal(service.move({ key: DROP, slot: 1 }, { key: "char:1", slot: 1 }, 2).ok, true); // pickup of the only item
    await service.loadInventory(NEW_DROP, { ...spec, expiresAt: NOW + 3600000 });
    assert.equal(service.transaction([{ op: "move", from: { key: "char:2", slot: 1 }, to: { key: NEW_DROP, slot: 1 }, count: 3 }]).ok, true); // drop
    service.add("char:3", "potion", 1);
    spy.seen.transactions = 0; spy.seen.rolledBack = 0;
    const result = await flush.flushNow();
    assert.deepEqual([result.ok, result.written], [true, 1]);
    assert.equal(await countOf(DROP), 2, "the drop row is neither updated nor deleted");
    assert.equal(await row(NEW_DROP), null, "no drop row is written");
    assert.equal(await countOf("char:1"), 0);
    assert.equal(await countOf("char:2"), 3);
    assert.equal(await countOf("char:3"), 1, "the unrelated inventory is written");
    assert.deepEqual(flush.stats().blocked.sort(), ["char:1", "char:2", DROP, NEW_DROP].sort());
    assert.equal(spy.seen.rolledBack, spy.seen.transactions - 1, "every attempt but the last rolled back");
  });

  test("a stale row version is reported by the repository with the inventory key and nothing else", async () => {
    const created = (await repo.writeBatch({ creates: [{ key: "char:1", kind: "player", characterId: "1", slots: 5, maxWeight: 100, items: [] }] })).created[0];
    await assert.rejects(
      repo.writeBatch({ updates: [{ key: "char:1", id: created.id, version: 7, slots: 5, maxWeight: 100, items: [] }] }),
      error => error.code === "VERSION_CONFLICT" && error.inventoryKey === "char:1" && Object.keys(error).every(name => !/items|document/.test(name)));
    await assert.rejects(repo.writeBatch({ creates: [{ key: "char:1", kind: "player", characterId: "1", slots: 5, maxWeight: 100, items: [] }] }), { kind: "UNIQUE_VIOLATION", inventoryKey: "char:1" });
    await assert.rejects(repo.writeBatch({ creates: [{ key: "stash:a", kind: "stash", slots: 0, maxWeight: 1, items: [] }] }), { code: "INVALID_ROW", inventoryKey: "stash:a" });
    await assert.rejects(repo.writeBatch({ logs: [{ action: "ok", inventoryKey: "char:1" }, { action: "BAD", inventoryKey: "char:1" }] }), { code: "INVALID_LOG", logIndex: 1 });
    // an input without a key is still rejected, just not attributed
    await assert.rejects(repo.writeBatch({ deletes: [{ id: created.id, version: 99 }] }), error => error.code === "VERSION_CONFLICT" && error.inventoryKey === undefined);
  });
});
