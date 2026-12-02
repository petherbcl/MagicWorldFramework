"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { snapshot, predict, needsBroadcast } = require("../server/clock");

const RESYNC = 30000;
// Fake world and fake clock: the world advances by elapsed real ms * scale * 60 in-game seconds, like the game.
function fakeWorld(initial = {}) {
  const world = { hour: 12, minute: 0, second: 0, timeScale: 1, day: 5, month: 3, season: 1, ...initial };
  let at = 0;
  return {
    world,
    now: () => at,
    advance(ms) {
      const total = (((world.hour * 3600 + world.minute * 60 + world.second) + (ms / 1000) * world.timeScale * 60) % 86400 + 86400) % 86400;
      world.hour = Math.floor(total / 3600); world.minute = Math.floor((total % 3600) / 60); world.second = total % 60;
      at += ms;
    },
  };
}
// Mimics main.js: a check every 1000 ms against the last broadcast.
function run(fake, seconds, onCheck) {
  let last = snapshot(fake.world), lastAt = fake.now(), sent = 0;
  for (let i = 0; i < seconds; i++) {
    fake.advance(1000);
    if (onCheck) onCheck(fake);
    const now = snapshot(fake.world);
    if (needsBroadcast(last, lastAt, now, fake.now(), RESYNC)) { sent++; last = now; lastAt = fake.now(); }
  }
  return sent;
}

test("snapshot has exactly h, m, s, scale and ignores day, month and season", () => {
  const fake = fakeWorld({ hour: 7, minute: 8, second: 9, timeScale: 2 });
  assert.deepEqual(snapshot(fake.world), { h: 7, m: 8, s: 9, scale: 2 });
  assert.deepEqual(Object.keys(snapshot(fake.world)), ["h", "m", "s", "scale"]);
});
test("a change of day, month or season never broadcasts", () => {
  const last = snapshot(fakeWorld().world);
  const changed = snapshot({ hour: 12, minute: 0, second: 0, timeScale: 1, day: 30, month: 11, season: 3 });
  assert.deepEqual(changed, last);
  assert.equal(needsBroadcast(last, 0, changed, 1000, RESYNC), false);
});
test("a non-finite or invalid field returns null and the tick is skipped", () => {
  for (const bad of [{ hour: NaN }, { minute: Infinity }, { second: undefined }, { timeScale: -Infinity }, { timeScale: NaN }, { hour: "12" }, { hour: 24 }, { minute: -1 }, { second: 60 }, { timeScale: -1 }]) {
    assert.equal(snapshot({ hour: 1, minute: 2, second: 3, timeScale: 1, ...bad }), null, JSON.stringify(bad));
  }
  for (const bad of [null, undefined, 5, "x"]) assert.equal(snapshot(bad), null);
  assert.equal(needsBroadcast(snapshot(fakeWorld().world), 0, null, 1000, RESYNC), false);
});
test("the first reading (nothing broadcast yet) is broadcast", () => {
  assert.equal(needsBroadcast(null, 0, snapshot(fakeWorld().world), 0, RESYNC), true);
});
test("steady state at scale 1 does not broadcast before 30 s and then resyncs once", () => {
  assert.equal(run(fakeWorld(), 29), 0);
  assert.equal(run(fakeWorld(), 30), 1);
  assert.equal(run(fakeWorld(), 90), 3);
});
test("a setTime jump of 2 minutes or more at scale 1 broadcasts at the next 1 s check", () => {
  for (const jump of [120, 3600, -3600, -120]) {
    const fake = fakeWorld();
    const sent = run(fake, 1, f => { const total = ((12 * 3600 + 60 + jump) % 86400 + 86400) % 86400; /* 60 s is the normal advance of this check */ f.world.hour = Math.floor(total / 3600); f.world.minute = Math.floor((total % 3600) / 60); f.world.second = total % 60; });
    assert.equal(sent, 1, `jump ${jump}`);
  }
  const small = fakeWorld();
  assert.equal(run(small, 1, f => { f.world.minute += 1; }), 0); // 1 minute off is inside the tolerance
});
test("a scale change broadcasts", () => {
  const fake = fakeWorld();
  assert.equal(run(fake, 1, f => { f.world.timeScale = 4; }), 1);
});
test("scale 0 never drifts, sends only on change and never resyncs", () => {
  const frozen = fakeWorld({ timeScale: 0 });
  assert.equal(run(frozen, 300), 0);
  assert.deepEqual(predict(snapshot(frozen.world), 10 * 60 * 1000), { h: 12, m: 0, s: 0, scale: 0 });
  assert.equal(run(fakeWorld({ timeScale: 0 }), 1, f => { f.world.second = 5; }), 1); // time changed while frozen
  assert.equal(run(fakeWorld({ timeScale: 0 }), 1, f => { f.world.timeScale = 1; }), 1); // unfrozen
});
test("prediction advances by elapsed * scale * 60 and wraps at midnight", () => {
  assert.deepEqual(predict({ h: 12, m: 0, s: 0, scale: 1 }, 1000), { h: 12, m: 1, s: 0, scale: 1 });
  assert.deepEqual(predict({ h: 23, m: 59, s: 30, scale: 1 }, 1000), { h: 0, m: 0, s: 30, scale: 1 });
  assert.deepEqual(predict({ h: 23, m: 0, s: 0, scale: 2 }, 31000), { h: 0, m: 2, s: 0, scale: 2 }); // 23:00 + 62 min
  const wrapped = predict({ h: 0, m: 0, s: 0, scale: 600 }, 5000); // 5 s * 600 * 60 = 180 000 s = 2 days + 7200 s
  assert.deepEqual({ h: wrapped.h, m: wrapped.m, s: wrapped.s }, { h: 2, m: 0, s: 0 });
  assert.deepEqual(predict({ h: 1, m: 2, s: 3, scale: 1 }, -500), { h: 1, m: 2, s: 3, scale: 1 }); // negative elapsed = none
});
test("a jump across midnight is measured on the shortest side", () => {
  const last = { h: 23, m: 59, s: 0, scale: 1 };
  assert.equal(needsBroadcast(last, 0, { h: 0, m: 0, s: 30, scale: 1 }, 1000, RESYNC), false); // prediction 00:00:00, real 00:00:30
  assert.equal(needsBroadcast(last, 0, { h: 0, m: 5, s: 0, scale: 1 }, 1000, RESYNC), true);
});
test("at scale 600 the tolerance widens so jitter does not broadcast every second", () => {
  const fake = fakeWorld({ timeScale: 600 });
  assert.equal(run(fake, 29), 0);
  const last = { h: 3, m: 0, s: 0, scale: 600 };
  assert.equal(needsBroadcast(last, 0, { h: 3, m: 0, s: 0, scale: 600 }, 0, RESYNC), false);
  // 1.5 s of hiccup between the prediction and the reading (54 000 game seconds) stays below max(60, 2*600*60) = 72 000.
  assert.equal(needsBroadcast(last, 0, predict(last, 1500), 0, RESYNC), false);
  // Where scale 1 would already have broadcast (tolerance 120 s), scale 600 stays quiet for the same 130 s offset.
  const offset = { h: 3, m: 2, s: 10, scale: 600 };
  assert.equal(needsBroadcast({ ...last, scale: 600 }, 0, offset, 0, RESYNC), false);
  assert.equal(needsBroadcast({ ...last, scale: 1 }, 0, { ...offset, scale: 1 }, 0, RESYNC), true);
});
test("the module reads no date field", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../server/clock.js"), "utf8");
  assert.equal(/\.(day|month|season)\b/.test(source), false);
});
