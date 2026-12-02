"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "money.mjs")).href);
const NBSP = "\u00A0";

test("fmtNum groups with U+00A0, also from 4 digits (story 06.02)", async () => {
  const { fmtNum } = await load();
  assert.equal(fmtNum(0), "0");
  assert.equal(fmtNum(7), "7");
  assert.equal(fmtNum(999), "999");
  assert.equal(fmtNum(1000), `1${NBSP}000`);
  assert.equal(fmtNum(1234), `1${NBSP}234`);
  assert.equal(fmtNum(1250), `1${NBSP}250`);
  assert.equal(fmtNum(12345), `12${NBSP}345`);
  assert.equal(fmtNum(123456), `123${NBSP}456`);
  assert.equal(fmtNum(1234567), `1${NBSP}234${NBSP}567`);
  assert.equal(fmtNum(999999999), `999${NBSP}999${NBSP}999`);
  assert.equal(fmtNum(999999999).replace(/\u00A0/g, " "), "999 999 999");
  assert.ok(!fmtNum(1234).includes(" "), "never a plain space");
});

test("fmtNum is total: sign dropped, fraction truncated, non-numbers give 0", async () => {
  const { fmtNum } = await load();
  assert.equal(fmtNum(-1234), `1${NBSP}234`);
  assert.equal(fmtNum(1234.9), `1${NBSP}234`);
  for (const value of [NaN, Infinity, -Infinity, "12", null, undefined, {}, 5n]) assert.equal(fmtNum(value), "0");
  assert.equal(fmtNum(1e21).length > 20, true);
});

test("MAX_MONEY is 999 999 999 and parseAmount enforces it (U29)", async () => {
  const { MAX_MONEY, parseAmount } = await load();
  assert.equal(MAX_MONEY, 999999999);
  assert.deepEqual(parseAmount(0), { ok: true, amount: 0 });
  assert.deepEqual(parseAmount(MAX_MONEY), { ok: true, amount: MAX_MONEY });
  assert.deepEqual(parseAmount(null), { ok: true, amount: null });
  for (const value of [-1, MAX_MONEY + 1, 1.5, NaN, Infinity, "5", 10n, undefined, {}, [], true]) {
    assert.deepEqual(parseAmount(value), { ok: false }, String(value));
  }
});

test("readMoneyEvent reads { amount }", async () => {
  const { readMoneyEvent } = await load();
  assert.deepEqual(readMoneyEvent({ amount: 5 }), { ok: true, amount: 5 });
  assert.deepEqual(readMoneyEvent({ amount: null }), { ok: true, amount: null });
  assert.deepEqual(readMoneyEvent({}), { ok: false });
  assert.deepEqual(readMoneyEvent(5), { ok: false });
  assert.deepEqual(readMoneyEvent(null), { ok: false });
  assert.deepEqual(readMoneyEvent({ amount: "5" }), { ok: false });
});

test("moneyDelta: label with sign, arrow and the pt-PT sentence", async () => {
  const { moneyDelta } = await load();
  const gain = moneyDelta(1000, 1250);
  assert.equal(gain.direction, "gain");
  assert.equal(gain.amount, 250);
  assert.equal(gain.label, "+250");
  assert.equal(gain.arrow, "▲");
  assert.equal(gain.text, "+250 ▲");
  assert.equal(gain.announcement, "Ganhaste 250 galeões.");
  const loss = moneyDelta(1250, 1130);
  assert.equal(loss.direction, "loss");
  assert.equal(loss.label, "−120");
  assert.equal(loss.text, "−120 ▼");
  assert.equal(loss.announcement, "Perdeste 120 galeões.");
  assert.equal(moneyDelta(0, 1234).label, `+1${NBSP}234`);
  assert.equal(moneyDelta(1234, 0).label, `−1${NBSP}234`);
  assert.equal(moneyDelta(5, 6).announcement, "Ganhaste 1 galeão.");
  assert.equal(moneyDelta(6, 5).announcement, "Perdeste 1 galeão.");
  assert.ok(Object.isFrozen(gain));
});

test("moneyDelta: nothing for equal, null or invalid sides", async () => {
  const { moneyDelta } = await load();
  assert.equal(moneyDelta(5, 5), null);
  assert.equal(moneyDelta(null, 5), null);
  assert.equal(moneyDelta(5, null), null);
  assert.equal(moneyDelta(null, null), null);
  assert.equal(moneyDelta(5, 1.5), null);
  assert.equal(moneyDelta(-5, 3), null);
  assert.equal(moneyDelta("5", 6), null);
});

test("tracker: first value is silent, then one announcement per change (U27)", async () => {
  const { createMoneyTracker } = await load();
  const tracker = createMoneyTracker();
  assert.equal(tracker.snapshot().visible, false);
  let r = tracker.update(1250);
  assert.deepEqual([r.visible, r.amount, r.delta, r.announce, r.changed], [true, 1250, null, null, true]);
  assert.equal(r.text, `1${NBSP}250`);
  r = tracker.update(1500);
  assert.equal(r.announce, "Ganhaste 250 galeões.");
  assert.equal(r.delta.text, "+250 ▲");
  r = tracker.update(1500);
  assert.equal(r.announce, null);
  assert.equal(r.changed, false);
  assert.equal(r.delta, null);
  r = tracker.update(1380);
  assert.equal(r.announce, "Perdeste 120 galeões.");
  // two changes, two announcements
  const sentences = [tracker.update(1400).announce, tracker.update(1300).announce];
  assert.deepEqual(sentences, ["Ganhaste 20 galeões.", "Perdeste 100 galeões."]);
});

test("tracker: null hides the widget; the next number is a first value again", async () => {
  const { createMoneyTracker } = await load();
  const tracker = createMoneyTracker();
  tracker.update(100);
  const hidden = tracker.update(null);
  assert.deepEqual([hidden.visible, hidden.amount, hidden.text, hidden.delta, hidden.announce], [false, null, "", null, null]);
  const back = tracker.update(500);
  assert.equal(back.visible, true);
  assert.equal(back.delta, null);
  assert.equal(back.announce, null);
});

test("tracker: hidden HUD and silent updates change the value without pill or announcement", async () => {
  const { createMoneyTracker } = await load();
  const tracker = createMoneyTracker();
  tracker.update(100);
  let r = tracker.update(400, { hidden: true });
  assert.deepEqual([r.amount, r.delta, r.announce, r.changed], [400, null, null, true]);
  r = tracker.update(450);
  assert.equal(r.announce, "Ganhaste 50 galeões.", "the baseline is the value reached while hidden");
  r = tracker.update(500, { silent: true });
  assert.equal(r.announce, null);
  assert.equal(r.amount, 500);
});

test("tracker: invalid values are ignored and keep the state", async () => {
  const { createMoneyTracker } = await load();
  const tracker = createMoneyTracker();
  tracker.update(100);
  for (const bad of [-1, 1.5, NaN, "7", undefined, 1000000000]) {
    const r = tracker.update(bad);
    assert.equal(r.ignored, true);
    assert.equal(r.amount, 100);
    assert.equal(r.announce, null);
  }
  assert.equal(tracker.snapshot().amount, 100);
});

test("module exports no date or season", async () => {
  const module = await load();
  assert.deepEqual(Object.keys(module).filter(name => /date|month|season/i.test(name)), []);
});
