"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "clock.mjs")).href);
const server = require("../server/clock");

const snap = (h, m, s, scale) => ({ h, m, s, scale });

test("parseClock mirrors server snapshot validation", async () => {
  const { parseClock } = await load();
  assert.deepEqual(parseClock({ h: 21, m: 45, s: 10, scale: 1 }), snap(21, 45, 10, 1));
  assert.deepEqual(Object.keys(parseClock({ h: 1, m: 2, s: 3, scale: 0, day: 4, month: 5, season: 2 })), ["h", "m", "s", "scale"]);
  const world = (h, m, s, scale) => ({ hour: h, minute: m, second: s, timeScale: scale });
  const cases = [
    [0, 0, 0, 0], [23, 59, 59.5, 600], [24, 0, 0, 1], [-1, 0, 0, 1], [1, 60, 0, 1], [1, 1, 60, 1], [1, 1, 1, -1],
    [NaN, 0, 0, 1], [1, Infinity, 0, 1], [1, 1, 1, NaN],
  ];
  for (const [h, m, s, scale] of cases) {
    const page = parseClock({ h, m, s, scale });
    const reference = server.snapshot(world(h, m, s, scale));
    assert.deepEqual(page, reference, JSON.stringify([h, m, s, scale]));
  }
  for (const bad of [null, undefined, 5, "x", [], {}, { h: "1", m: 1, s: 1, scale: 1 }, { h: 1, m: 1, s: 1 }]) assert.equal(parseClock(bad), null);
});

test("predict is the same arithmetic as server/clock.js predict", async () => {
  const { predict } = await load();
  for (const s of [snap(0, 0, 0, 1), snap(21, 45, 10, 1), snap(23, 59, 30, 2), snap(10, 0, 0, 0.5), snap(12, 30, 0, 600), snap(5, 5, 5, 0)]) {
    for (const elapsed of [-100, 0, 1, 250, 999, 1000, 5000, 61000, 86400000, 3600000 * 7]) {
      const a = predict(s, elapsed);
      const b = server.predict(s, elapsed);
      assert.equal(a.h, b.h);
      assert.equal(a.m, b.m);
      assert.ok(Math.abs(a.s - b.s) < 1e-9);
      assert.equal(a.scale, b.scale);
    }
  }
  assert.deepEqual(predict(snap(21, 45, 10, 0), 99999), snap(21, 45, 10, 0), "scale 0 never advances");
  assert.deepEqual(predict(snap(21, 45, 10, 1), -5000), snap(21, 45, 10, 1), "never goes back");
  assert.deepEqual(predict(snap(21.5, 0, 0, 1), 0).m, 30, "fractional hour is split");
});

test("formatTime gives HH:MM and nothing else", async () => {
  const { formatTime } = await load();
  assert.equal(formatTime({ h: 21, m: 45 }), "21:45");
  assert.equal(formatTime({ h: 0, m: 0 }), "00:00");
  assert.equal(formatTime({ h: 7, m: 5 }), "07:05");
  assert.equal(formatTime({ h: 7.9, m: 5.9 }), "07:05");
});

test("scale 0 schedules no timer, ever", async () => {
  const { clockAt, delayToNextMinute } = await load();
  assert.equal(delayToNextMinute(snap(21, 45, 10, 0), 0), null);
  assert.equal(delayToNextMinute(snap(21, 45, 10, 0), 600000), null);
  const frozen = clockAt(snap(21, 45, 10, 0), 1000, 999000);
  assert.deepEqual([frozen.text, frozen.delayMs], ["21:45", null]);
});

test("positive scale: delay to the next minute, never below 250 ms", async () => {
  const { delayToNextMinute, MIN_DELAY_MS } = await load();
  assert.equal(MIN_DELAY_MS, 250);
  // scale 0.01: 0.6 game seconds per real second, 30 game seconds left = 50 000 ms
  const slow = delayToNextMinute(snap(10, 0, 30, 0.01), 0);
  assert.ok(slow >= 50000 && slow <= 50002, String(slow));
  // scale 0.1: 6 game seconds per real second, from s=0 a minute takes 10 s
  const mid = delayToNextMinute(snap(10, 0, 0, 0.1), 0);
  assert.ok(mid >= 10000 && mid <= 10002, String(mid));
  // elapsed time is taken into account
  const later = delayToNextMinute(snap(10, 0, 0, 0.1), 4000);
  assert.ok(later >= 6000 && later <= 6002, String(later));
  // fast clocks never go under the floor
  assert.equal(delayToNextMinute(snap(10, 0, 0, 1), 0), 1001, "scale 1: a minute lasts one real second, plus 1 ms");
  assert.equal(delayToNextMinute(snap(10, 0, 0, 600), 0), 250);
  assert.equal(delayToNextMinute(snap(10, 0, 59.9, 5), 0), 250);
  for (const scale of [0.001, 0.5, 1, 10, 600]) for (const s of [0, 12.5, 59.99]) assert.ok(delayToNextMinute(snap(1, 1, s, scale), 0) >= 250);
});

test("the timer fires after the minute boundary, never one tick before", async () => {
  const { clockAt } = await load();
  for (const [scale, s] of [[0.1, 0], [0.05, 17.3], [0.02, 59.5], [0.5, 33.333]]) {
    const start = snap(10, 20, s, scale);
    const first = clockAt(start, 0, 0);
    const second = clockAt(start, 0, first.delayMs);
    assert.ok(first.delayMs > 250);
    assert.equal(second.m, (first.m + 1) % 60, JSON.stringify(start));
  }
});

test("23:59 becomes 00:00 without a new snapshot", async () => {
  const { clockAt } = await load();
  const start = snap(23, 59, 30, 0.1); // 6 game seconds per real second: 30 game seconds = 5 s
  const before = clockAt(start, 0, 0);
  assert.equal(before.text, "23:59");
  assert.ok(before.delayMs >= 5000 && before.delayMs <= 5002, String(before.delayMs));
  const after = clockAt(start, 0, before.delayMs);
  assert.equal(after.text, "00:00");
  assert.deepEqual([after.h, after.m], [0, 0]);
  // and it keeps going from there
  assert.equal(clockAt(start, 0, before.delayMs + 11000).text, "00:01");
  // far past midnight, several days later
  assert.equal(clockAt(snap(23, 59, 0, 1), 0, 60000 * 3).text, "02:59");
});

test("clockAt uses the injected time only", async () => {
  const { clockAt } = await load();
  const start = snap(8, 0, 0, 0.1);
  assert.equal(clockAt(start, 5000, 5000).text, "08:00");
  assert.equal(clockAt(start, 5000, 15000).text, "08:01");
  assert.equal(clockAt(start, 5000, 1000).text, "08:00", "now before receivedAt counts as no time elapsed");
  assert.equal(clockAt(start, 5000, NaN).text, "08:00");
});

test("the module exports no function about dates or seasons (U21)", async () => {
  const module = await load();
  const names = Object.keys(module);
  assert.ok(names.length > 0);
  assert.deepEqual(names.filter(name => /date|month|season|day|year|week/i.test(name)), []);
  const source = require("node:fs").readFileSync(path.join(__dirname, "..", "ui-src", "src", "lib", "clock.mjs"), "utf8");
  assert.doesNotMatch(source, /\bnew\s+Date\b|Date\.now|Intl\.|toLocale|setTimeout|setInterval/);
});
