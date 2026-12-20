"use strict";

// STORY-04.19: the periodic purge of the audit log (server/retention.js), over a fake repository, a fake clock with timers and a scripted
// "writable" gate. The real repository.purgeLog (its SQL) is covered by repository.test.js.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createLogRetention, PURGE_INTERVAL_MS, LOG_THROTTLE_MS } = require("../server/retention");

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function setup(options = {}) {
  const { writable = true, purge = async () => 7 } = options;
  const retentionDays = "retentionDays" in options ? options.retentionDays : 90; // an explicit undefined stays undefined
  let now = 1000;
  const timers = new Map();
  let seq = 0;
  const state = { calls: [], logs: [], errors: [], writable, purge };
  const repository = { purgeLog: async days => { state.calls.push(days); return state.purge(days); } };
  const logger = { log: line => state.logs.push(line), error: line => state.errors.push(line) };
  const retention = createLogRetention({
    repository, retentionDays, isWritable: () => (typeof state.writable === "function" ? state.writable() : state.writable), clock: () => now, logger,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms, ms }); return id; }, clearTimer: id => timers.delete(id),
  });
  const advance = async ms => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
      await settle();
    }
    now = Math.max(now, target);
    await settle();
  };
  return { retention, state, timers, advance };
}

test("old rows are purged with the configured retention and the count is logged", async () => {
  const env = setup({ retentionDays: 30 });
  env.retention.notifyReady();
  await settle();
  assert.deepEqual(env.state.calls, [30]);
  assert.deepEqual(env.state.logs, ["[ms-inventory] audit log purge removed 7 row(s) older than 30 days"]);
  assert.deepEqual(env.state.errors, []);
});

test("the purge repeats every 6 hours, hours and not seconds, and a repeated ready signal does not add a run", async () => {
  assert.equal(PURGE_INTERVAL_MS, 6 * 60 * 60 * 1000);
  const env = setup();
  env.retention.notifyReady();
  await settle();
  env.retention.notifyReady();
  await settle();
  assert.equal(env.state.calls.length, 1);
  assert.equal(env.timers.size, 1);
  await env.advance(PURGE_INTERVAL_MS - 1);
  assert.equal(env.state.calls.length, 1);
  await env.advance(1);
  assert.equal(env.state.calls.length, 2);
  await env.advance(PURGE_INTERVAL_MS);
  assert.equal(env.state.calls.length, 3);
  assert.equal(env.timers.size, 1, "exactly one pending timer");
});

test("retention disabled (a value that is not a positive integer): purgeLog is never called and no timer is armed", async () => {
  for (const days of [0, undefined, null, -5, 1.5, "90", NaN, 36501]) {
    const env = setup({ retentionDays: days });
    assert.equal(env.retention.isEnabled(), false, String(days));
    env.retention.notifyReady();
    assert.deepEqual(await env.retention.run(), { ok: false, reason: "DISABLED" });
    await env.advance(PURGE_INTERVAL_MS * 3);
    assert.deepEqual([env.state.calls, env.timers.size, env.state.logs], [[], 0, []], String(days));
  }
});

test("database down or degraded: no purge runs and nothing throws; the next tick tries again", async () => {
  const env = setup({ writable: false });
  env.retention.notifyReady();
  await settle();
  assert.deepEqual(env.state.calls, []);
  assert.deepEqual(await env.retention.run(), { ok: false, reason: "NOT_WRITABLE" });
  await env.advance(PURGE_INTERVAL_MS);
  assert.deepEqual(env.state.calls, []);
  env.state.writable = true;
  await env.advance(PURGE_INTERVAL_MS);
  assert.equal(env.state.calls.length, 1);
  // a gate that throws counts as not writable
  const broken = setup({ writable: () => { throw new Error("boom"); } });
  broken.retention.notifyReady();
  await settle();
  assert.deepEqual(broken.state.calls, []);
});

test("a first purge that was skipped runs on the next ready signal; once one finished the signal no longer purges", async () => {
  const env = setup({ writable: false });
  env.retention.notifyReady();
  await settle();
  env.state.writable = true;
  env.retention.notifyReady();
  await settle();
  assert.equal(env.state.calls.length, 1);
  env.retention.notifyReady();
  await settle();
  assert.equal(env.state.calls.length, 1);
});

test("a failed purge is logged throttled by its code only, retried at the next tick, and never rejects", async () => {
  const env = setup({ purge: async () => { throw Object.assign(new Error("password=hunter2 detail"), { code: "TIMEOUT" }); } });
  env.retention.notifyReady();
  await settle();
  assert.deepEqual(env.state.errors, ["[ms-inventory] purging the audit log failed (TIMEOUT); it is retried at the next tick"]);
  assert.equal(JSON.stringify(env.state.errors).includes("hunter2"), false);
  assert.deepEqual(await env.retention.run(), { ok: false, reason: "FAILED" });
  assert.equal(env.state.errors.length, 1, "throttled");
  await env.advance(PURGE_INTERVAL_MS);
  assert.equal(env.state.calls.length, 3, "retried at the tick");
  assert.equal(PURGE_INTERVAL_MS > LOG_THROTTLE_MS, true);
  assert.equal(env.state.errors.length, 2, "the throttle window passed");
  // the schedule survives the failures, and a later success logs the count
  env.state.purge = async () => 4;
  await env.advance(PURGE_INTERVAL_MS);
  assert.equal(env.state.logs.at(-1), "[ms-inventory] audit log purge removed 4 row(s) older than 90 days");
});

test("a purge in progress is never overlapped, and the failure of a broken logger changes nothing", async () => {
  let release;
  const env = setup({ purge: () => new Promise(resolve => { release = () => resolve(2); }) });
  const first = env.retention.run();
  const second = env.retention.run();
  assert.equal(first, second);
  await settle();
  assert.equal(env.state.calls.length, 1);
  release();
  assert.deepEqual(await first, { ok: true, deleted: 2 });
  const noisy = createLogRetention({ repository: { purgeLog: async () => 1 }, retentionDays: 7, isWritable: () => true, clock: () => 0, setTimer: () => 1, clearTimer() {}, logger: { log() { throw new Error("logger"); } } });
  assert.deepEqual(await noisy.run(), { ok: true, deleted: 1 });
});

test("stop clears the timer, runs nothing afterwards and is idempotent", async () => {
  const env = setup();
  env.retention.notifyReady();
  await settle();
  assert.equal(env.timers.size, 1);
  env.retention.stop();
  env.retention.stop();
  assert.equal(env.timers.size, 0);
  env.retention.notifyReady();
  assert.deepEqual(await env.retention.run(), { ok: false, reason: "STOPPED" });
  await env.advance(PURGE_INTERVAL_MS * 2);
  assert.equal(env.state.calls.length, 1);
  assert.equal(env.timers.size, 0);
});

test("the dependencies are validated at construction", () => {
  const good = { repository: { purgeLog: async () => 0 }, retentionDays: 90, isWritable: () => true, clock: () => 0, setTimer() {}, clearTimer() {} };
  assert.doesNotThrow(() => createLogRetention(good));
  for (const key of Object.keys(good).filter(name => name !== "retentionDays")) assert.throws(() => createLogRetention({ ...good, [key]: undefined }), TypeError, key);
});
