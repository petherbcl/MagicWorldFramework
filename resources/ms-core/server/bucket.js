"use strict";

// Token bucket with an injected clock (copied from ms-hud: resources share no memory). Pure: it never reads Date.now() itself.
// The bucket starts full with `burst` tokens and refills `1 / refillMs` tokens per millisecond, never above `burst`.
//   createBucket({ burst: 6, refillMs: 500, now: () => clock.now() })
function createBucket({ burst, refillMs, now }) {
  if (!Number.isInteger(burst) || burst < 1) throw new TypeError("burst must be a positive integer");
  if (typeof refillMs !== "number" || !Number.isFinite(refillMs) || refillMs <= 0) throw new TypeError("refillMs must be a positive finite number");
  if (typeof now !== "function") throw new TypeError("now must be a function returning milliseconds");

  let tokens = burst;
  let last = Number(now());
  if (!Number.isFinite(last)) throw new TypeError("now() must return a finite number");

  function refill() {
    const at = Number(now());
    if (!Number.isFinite(at)) return;
    // A clock that went backwards grants nothing and re-bases the reference point.
    if (at > last) tokens = Math.min(burst, tokens + (at - last) / refillMs);
    last = at;
  }

  return Object.freeze({
    // Consumes one token and returns true, or returns false (nothing consumed) when the bucket is empty.
    take() {
      refill();
      if (tokens >= 1) { tokens -= 1; return true; }
      return false;
    },
    // Whole tokens available right now (after refilling).
    available() { refill(); return Math.floor(tokens); },
    // Milliseconds until one token is available (0 when one already is).
    retryAfterMs() {
      refill();
      return tokens >= 1 ? 0 : Math.ceil((1 - tokens) * refillMs);
    },
  });
}

module.exports = { createBucket };
