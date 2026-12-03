"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBucket } = require("../server/bucket");

function fakeClock(start = 1000) {
  let at = start;
  return { now: () => at, advance(ms) { at += ms; }, set(value) { at = value; } };
}

test("starts full and empties after `burst` takes", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 6, refillMs: 500, now: clock.now });
  assert.equal(bucket.available(), 6);
  for (let i = 0; i < 6; i += 1) assert.equal(bucket.take(), true, `take ${i + 1}`);
  assert.equal(bucket.take(), false);
  assert.equal(bucket.available(), 0);
});

test("refills with the fake clock and never exceeds the burst", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 6, refillMs: 500, now: clock.now });
  for (let i = 0; i < 6; i += 1) bucket.take();
  clock.advance(499);
  assert.equal(bucket.take(), false);
  clock.advance(1);
  assert.equal(bucket.take(), true);
  clock.advance(10 * 60 * 1000);
  assert.equal(bucket.available(), 6);
  let taken = 0;
  while (bucket.take()) taken += 1;
  assert.equal(taken, 6);
});

test("retryAfterMs reports the wait for the next token", () => {
  const clock = fakeClock();
  const bucket = createBucket({ burst: 2, refillMs: 1000, now: clock.now });
  assert.equal(bucket.retryAfterMs(), 0);
  bucket.take(); bucket.take();
  assert.equal(bucket.retryAfterMs(), 1000);
  clock.advance(250);
  assert.equal(bucket.retryAfterMs(), 750);
});

test("a clock that goes backwards or is not finite grants nothing", () => {
  const clock = fakeClock(5000);
  const bucket = createBucket({ burst: 2, refillMs: 1000, now: clock.now });
  bucket.take(); bucket.take();
  clock.set(1000);
  assert.equal(bucket.take(), false);
  clock.advance(1000);
  assert.equal(bucket.take(), true);
  clock.set(NaN);
  assert.equal(bucket.take(), false);
});

test("invalid construction arguments throw TypeError and the bucket is frozen", () => {
  const now = () => 0;
  for (const burst of [0, -1, 1.5, NaN, "6", undefined]) assert.throws(() => createBucket({ burst, refillMs: 500, now }), TypeError);
  for (const refillMs of [0, -5, NaN, Infinity, "500", undefined]) assert.throws(() => createBucket({ burst: 1, refillMs, now }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 500 }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 500, now: () => NaN }), TypeError);
  assert.ok(Object.isFrozen(createBucket({ burst: 1, refillMs: 1, now })));
});
