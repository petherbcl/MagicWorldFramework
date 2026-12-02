"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBucket } = require("../server/bucket");
const { LIMITS } = require("../server/config");

function fakeClock(start = 1000) {
  let at = start;
  return { now: () => at, advance(ms) { at += ms; }, set(value) { at = value; } };
}

test("starts full and empties after `burst` takes", () => {
  const clock = fakeClock();
  const bucket = createBucket({ ...LIMITS.NOTIFY_BUCKET, now: clock.now });
  assert.equal(bucket.available(), 6);
  for (let i = 0; i < 6; i += 1) assert.equal(bucket.take(), true, `take ${i + 1}`);
  assert.equal(bucket.take(), false);
  assert.equal(bucket.available(), 0);
});

test("refills one token per refillMs with the fake clock", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 6, refillMs: 500, now: clock.now });
  for (let i = 0; i < 6; i += 1) bucket.take();
  clock.advance(499);
  assert.equal(bucket.take(), false);
  clock.advance(1);
  assert.equal(bucket.take(), true);
  assert.equal(bucket.take(), false);
  clock.advance(1500);
  assert.equal(bucket.available(), 3);
});

test("never exceeds its burst however long it idles", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 3, refillMs: 1000, now: clock.now });
  bucket.take();
  clock.advance(10 * 60 * 1000);
  assert.equal(bucket.available(), 3);
  let taken = 0;
  while (bucket.take()) taken += 1;
  assert.equal(taken, 3);
});

test("a failed take consumes nothing and partial refill accumulates", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 1, refillMs: 1000, now: clock.now });
  assert.equal(bucket.take(), true);
  clock.advance(600);
  assert.equal(bucket.take(), false);
  clock.advance(400);
  assert.equal(bucket.take(), true);
});

test("retryAfterMs reports the wait for the next token", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 2, refillMs: 1000, now: clock.now });
  assert.equal(bucket.retryAfterMs(), 0);
  bucket.take(); bucket.take();
  assert.equal(bucket.retryAfterMs(), 1000);
  clock.advance(250);
  assert.equal(bucket.retryAfterMs(), 750);
  clock.advance(750);
  assert.equal(bucket.retryAfterMs(), 0);
});

test("a clock that goes backwards grants nothing and re-bases", () => {
  const clock = fakeClock(5000);
  const bucket = createBucket({ burst: 2, refillMs: 1000, now: clock.now });
  bucket.take(); bucket.take();
  clock.set(1000);
  assert.equal(bucket.take(), false);
  clock.advance(1000);
  assert.equal(bucket.take(), true);
});

test("a non-finite clock reading grants nothing", () => {
  let value = 0;
  const bucket = createBucket({ burst: 1, refillMs: 1000, now: () => value });
  bucket.take();
  value = NaN;
  assert.equal(bucket.take(), false);
  value = 5000;
  assert.equal(bucket.take(), true);
});

test("buckets are independent: an info flood does not starve errors", () => {
  const clock = fakeClock();
  const info = createBucket({ ...LIMITS.NOTIFY_BUCKET, now: clock.now });
  const error = createBucket({ ...LIMITS.ERROR_BUCKET, now: clock.now });
  while (info.take());
  assert.equal(info.take(), false);
  for (let i = 0; i < 3; i += 1) assert.equal(error.take(), true);
  assert.equal(error.take(), false);
  clock.advance(1000);
  assert.equal(error.take(), true);
});

test("the configured limits are the ones of plan section 4.1", () => {
  assert.deepEqual({ ...LIMITS.NOTIFY_BUCKET }, { burst: 6, refillMs: 500 });
  assert.deepEqual({ ...LIMITS.ERROR_BUCKET }, { burst: 3, refillMs: 1000 });
});

test("invalid construction arguments throw TypeError", () => {
  const now = () => 0;
  for (const burst of [0, -1, 1.5, NaN, "6", undefined]) assert.throws(() => createBucket({ burst, refillMs: 500, now }), TypeError);
  for (const refillMs of [0, -5, NaN, Infinity, "500", undefined]) assert.throws(() => createBucket({ burst: 1, refillMs, now }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 500 }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 500, now: () => NaN }), TypeError);
});

test("the bucket object is frozen", () => {
  assert.ok(Object.isFrozen(createBucket({ burst: 1, refillMs: 1, now: () => 0 })));
});
