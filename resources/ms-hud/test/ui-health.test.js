"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "healthState.mjs")).href);
const reading = (hp, max = 100, downed = false, dead = false) => ({ hp, max, downed, dead });

test("state at the boundaries (story 06.02)", async () => {
  const { healthState } = await load();
  const table = [
    [reading(100), "ok"],
    [reading(26), "ok"],
    [reading(25), "low"],
    [reading(11), "low"],
    [reading(10), "critical"],
    [reading(1), "critical"],
    [reading(0, 100, true), "down"],
    [reading(0, 100, false), "dead"],
    [reading(50, 100, false, true), "dead"],
    [reading(0, 100, true, true), "dead"],
    [reading(30, 100, true), "down"],
    [reading(0, 0), "pending"], // max 0 is protected, never divides by zero
  ];
  for (const [input, expected] of table) assert.equal(healthState(input), expected, JSON.stringify(input));
});

test("thresholds use exact integer arithmetic for any max", async () => {
  const { healthState } = await load();
  assert.equal(healthState(reading(3, 30)), "critical");
  assert.equal(healthState(reading(4, 30)), "low");
  assert.equal(healthState(reading(25, 100)), "low");
  assert.equal(healthState(reading(75, 300)), "low");
  assert.equal(healthState(reading(76, 300)), "ok");
  assert.equal(healthState(reading(1, 10)), "critical");
  assert.equal(healthState(reading(2, 10)), "low");
});

test("out-of-range and unusable readings are handled", async () => {
  const { healthState, sanitizeHealth, describeHealth } = await load();
  assert.deepEqual(sanitizeHealth(reading(150, 100)), reading(100));
  assert.deepEqual(sanitizeHealth(reading(-5, 100)), reading(0));
  assert.deepEqual(sanitizeHealth(reading(72.6, 100.4)), reading(73));
  assert.deepEqual(sanitizeHealth({ hp: 5, max: 10 }), reading(5, 10)); // missing flags are false
  const bad = [
    null, undefined, 5, "100", [], {},
    { hp: NaN, max: 100 }, { hp: Infinity, max: 100 }, { hp: 5, max: -Infinity },
    { hp: "5", max: 100 }, { hp: 5, max: "100" }, { hp: 5, max: 0 }, { hp: 5, max: -10 }, { hp: 5, max: 0.4 },
    { hp: 5, max: 100, downed: "yes" }, { hp: 5, max: 100, dead: 1 },
    { hp: 10n, max: 100 },
  ];
  for (const value of bad) {
    assert.equal(sanitizeHealth(value), null, String(value));
    assert.equal(healthState(value), "pending");
    assert.equal(describeHealth(value).state, "pending");
  }
});

test("view data: labels, icons, display and pt-PT meter text", async () => {
  const { describeHealth } = await load();
  const ok = describeHealth(reading(100));
  assert.equal(ok.state, "ok");
  assert.equal(ok.label, "");
  assert.equal(ok.icon, "heart");
  assert.equal(ok.display, "100 / 100");
  assert.equal(ok.valueText, "100 de 100 pontos de vida");
  assert.equal(ok.ratio, 1);
  assert.equal(ok.meter, true);

  const low = describeHealth(reading(25));
  assert.deepEqual([low.label, low.icon, low.valueText], ["BAIXA", "heart-half", "25 de 100 pontos de vida, baixa"]);
  const critical = describeHealth(reading(7));
  assert.deepEqual([critical.label, critical.icon, critical.valueText], ["CRÍTICA", "heart-alert", "7 de 100 pontos de vida, crítica"]);
  const down = describeHealth(reading(0, 100, true));
  assert.deepEqual([down.label, down.icon, down.valueText], ["INCONSCIENTE", "heart-broken", "0 de 100 pontos de vida, inconsciente"]);
  const dead = describeHealth(reading(40, 100, false, true));
  assert.deepEqual([dead.label, dead.icon, dead.hp, dead.display, dead.ratio], ["MORTO", "skull", 0, "0 / 100", 0]);
  assert.equal(dead.valueText, "0 de 100 pontos de vida, morto");
  assert.equal(describeHealth(reading(73)).valueText, "73 de 100 pontos de vida");
  assert.equal(describeHealth(reading(73)).state, "ok");
  assert.equal(describeHealth(reading(73, 200)).ratio, 73 / 200);
});

test("pending placeholder: no meter, no value, fixed text", async () => {
  const { describeHealth, PENDING_VALUE_TEXT } = await load();
  const view = describeHealth(null);
  assert.equal(view.state, "pending");
  assert.equal(view.meter, false);
  assert.equal(view.display, "— / —");
  assert.equal(view.valueText, "Vida: sem leitura ainda.");
  assert.equal(PENDING_VALUE_TEXT, view.valueText);
  assert.equal(view.icon, "heart-outline");
  assert.equal(view.hp, null);
  assert.equal(view.ratio, 0);
  assert.ok(Object.isFrozen(view));
});

test("announcement only on a state change, with the exact phrases", async () => {
  const { healthAnnouncement, STATE_ANNOUNCEMENTS } = await load();
  assert.deepEqual({ ...STATE_ANNOUNCEMENTS }, {
    ok: "Vida normal.", low: "Vida baixa.", critical: "Vida crítica.", down: "Estás inconsciente.", dead: "Morreste.",
  });
  assert.equal(healthAnnouncement("ok", "ok"), null);
  assert.equal(healthAnnouncement("low", "low"), null);
  assert.equal(healthAnnouncement("ok", "low"), "Vida baixa.");
  assert.equal(healthAnnouncement("low", "critical"), "Vida crítica.");
  assert.equal(healthAnnouncement("critical", "down"), "Estás inconsciente.");
  assert.equal(healthAnnouncement("down", "dead"), "Morreste.");
  assert.equal(healthAnnouncement("low", "ok"), "Vida normal.");
  // first reading: announced only when not "normal"; nothing for pending; nothing while hidden
  assert.equal(healthAnnouncement("pending", "ok"), null);
  assert.equal(healthAnnouncement("pending", "critical"), "Vida crítica.");
  assert.equal(healthAnnouncement("ok", "pending"), null);
  assert.equal(healthAnnouncement("ok", "low", { hidden: true }), null);
  assert.equal(healthAnnouncement("ok", "nonsense"), null);
});

test("tracker: announces changes only, never every value", async () => {
  const { createHealthTracker } = await load();
  const tracker = createHealthTracker();
  assert.equal(tracker.state, "pending");
  let r = tracker.update(reading(100));
  assert.equal(r.announce, null, "first normal reading is silent");
  assert.equal(r.state, "ok");
  assert.equal(r.falling, false);
  r = tracker.update(reading(90));
  assert.equal(r.announce, null);
  assert.equal(r.falling, true);
  assert.equal(r.changed, false);
  r = tracker.update(reading(80));
  assert.equal(r.announce, null);
  r = tracker.update(reading(25));
  assert.equal(r.announce, "Vida baixa.");
  assert.equal(r.changed, true);
  assert.equal(r.previousState, "ok");
  r = tracker.update(reading(24));
  assert.equal(r.announce, null);
  r = tracker.update(reading(60));
  assert.equal(r.announce, "Vida normal.");
  assert.equal(r.falling, false, "healing is never falling");
  r = tracker.update(reading(60));
  assert.equal(r.announce, null);
  assert.equal(r.falling, false);
});

test("tracker: first reading that is not normal is announced", async () => {
  const { createHealthTracker } = await load();
  const tracker = createHealthTracker();
  assert.equal(tracker.update(reading(5)).announce, "Vida crítica.");
});

test("tracker: hidden updates the state silently and nothing is announced on showing", async () => {
  const { createHealthTracker } = await load();
  const tracker = createHealthTracker();
  tracker.update(reading(100));
  let r = tracker.update(reading(8), { hidden: true });
  assert.equal(r.announce, null);
  assert.equal(r.state, "critical");
  assert.equal(r.view.display, "8 / 100");
  r = tracker.update(reading(8), { hidden: false });
  assert.equal(r.announce, null, "no catch-up announcement for a state reached while hidden");
  r = tracker.update(reading(0, 100, true), { hidden: true });
  assert.equal(r.announce, null);
  r = tracker.update(reading(0, 100, true));
  assert.equal(r.announce, null);
  r = tracker.update(reading(0, 100, false, true));
  assert.equal(r.announce, "Morreste.");
});

test("tracker: null goes back to pending silently, junk is ignored", async () => {
  const { createHealthTracker } = await load();
  const tracker = createHealthTracker();
  tracker.update(reading(50));
  const junk = tracker.update({ hp: "x", max: 100 });
  assert.equal(junk.ignored, true);
  assert.equal(junk.announce, null);
  assert.equal(junk.view.display, "50 / 100", "previous view kept");
  assert.equal(tracker.state, "ok");
  const none = tracker.update(null);
  assert.equal(none.state, "pending");
  assert.equal(none.announce, null);
  assert.equal(none.view.meter, false);
  assert.equal(none.changed, true);
  // after pending a normal reading is a first reading again: silent, and not "falling"
  const again = tracker.update(reading(100));
  assert.equal(again.announce, null);
  assert.equal(again.falling, false);
  assert.equal(tracker.update(undefined).state, "pending");
});

test("module exports no date or season", async () => {
  const module = await load();
  assert.deepEqual(Object.keys(module).filter(name => /date|month|season/i.test(name)), []);
});
