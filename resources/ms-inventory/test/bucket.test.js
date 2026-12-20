"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBucket } = require("../server/bucket");

test("a bucket starts full, refuses when empty and refills with the injected clock", () => {
  let now = 1000;
  const bucket = createBucket({ burst: 3, refillMs: 100, now: () => now });
  assert.deepEqual([bucket.take(), bucket.take(), bucket.take(), bucket.take()], [true, true, true, false]);
  assert.equal(bucket.retryAfterMs(), 100);
  now += 250;
  assert.equal(bucket.available(), 2);
  now += 10_000;
  assert.equal(bucket.available(), 3); // never above burst
});
test("a clock that goes backwards grants nothing", () => {
  let now = 1000;
  const bucket = createBucket({ burst: 1, refillMs: 100, now: () => now });
  assert.equal(bucket.take(), true);
  now = 0;
  assert.equal(bucket.take(), false);
  now = 50;
  assert.equal(bucket.take(), false);
  now = 100;
  assert.equal(bucket.take(), true);
});
test("invalid arguments throw", () => {
  const now = () => 0;
  assert.throws(() => createBucket({ burst: 0, refillMs: 1, now }), TypeError);
  assert.throws(() => createBucket({ burst: 1.5, refillMs: 1, now }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 0, now }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: Infinity, now }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 1, now: 5 }), TypeError);
  assert.throws(() => createBucket({ burst: 1, refillMs: 1, now: () => NaN }), TypeError);
});
