"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "visibility.mjs")).href);

test("the two toggle phrases are defined by the module (U25)", async () => {
  const { TOGGLE_ANNOUNCEMENTS, HINT_MS } = await load();
  assert.deepEqual({ ...TOGGLE_ANNOUNCEMENTS }, { hidden: "HUD oculto.", shown: "HUD visível." });
  assert.equal(HINT_MS, 3000);
});

test("visible -> hidden with a valid label: hint, announcement, toasts discarded, regions cleared (story 06.02)", async () => {
  const { applyVisibility, initialVisibility } = await load();
  const start = initialVisibility();
  assert.equal(start.hidden, false);
  const r = applyVisibility(start, { hidden: true, keyLabel: "F7" });
  assert.deepEqual(r.state, { hidden: true });
  assert.equal(r.changed, true);
  assert.equal(r.announce, "HUD oculto.");
  assert.equal(r.hint, "HUD oculto. Prime F7 para o mostrar.");
  assert.equal(r.hintMs, 3000);
  assert.equal(r.discardToasts, true);
  assert.equal(r.clearLiveRegions, true);
  assert.equal(r.clearHint, false);
});

test("hiding without a valid label announces but shows no hint", async () => {
  const { applyVisibility, initialVisibility } = await load();
  for (const payload of [{ hidden: true }, { hidden: true, keyLabel: "" }, { hidden: true, keyLabel: "A".repeat(17) }, { hidden: true, keyLabel: "\u202E" }, { hidden: true, keyLabel: null }, { hidden: true, keyLabel: 7 }]) {
    const r = applyVisibility(initialVisibility(), payload);
    assert.equal(r.changed, true);
    assert.equal(r.announce, "HUD oculto.");
    assert.equal(r.hint, null, JSON.stringify(payload));
    assert.equal(r.hintMs, 0);
    assert.equal(r.discardToasts, true);
  }
});

test("hidden -> visible: announcement, hint removed at once, no hint, nothing replayed", async () => {
  const { applyVisibility } = await load();
  const r = applyVisibility({ hidden: true }, { hidden: false, keyLabel: "F7" });
  assert.deepEqual(r.state, { hidden: false });
  assert.equal(r.changed, true);
  assert.equal(r.announce, "HUD visível.");
  assert.equal(r.hint, null, "the hint only exists when hiding");
  assert.equal(r.clearHint, true);
  assert.equal(r.discardToasts, false);
  assert.equal(r.clearLiveRegions, false);
});

test("a repeated value has no effect: no second announcement, no second hint", async () => {
  const { applyVisibility, initialVisibility } = await load();
  const hidden = applyVisibility(initialVisibility(), { hidden: true, keyLabel: "F7" }).state;
  const again = applyVisibility(hidden, { hidden: true, keyLabel: "F7" });
  assert.deepEqual([again.changed, again.announce, again.hint, again.discardToasts, again.clearHint], [false, null, null, false, false]);
  assert.equal(again.state, hidden);
  const shown = applyVisibility(initialVisibility(), { hidden: false });
  assert.deepEqual([shown.changed, shown.announce, shown.clearHint], [false, null, false], "no announcement at start-up");
});

test("invalid payloads are ignored", async () => {
  const { applyVisibility, initialVisibility } = await load();
  for (const payload of [null, undefined, 5, "hidden", [], {}, { hidden: "true" }, { hidden: 1 }, { keyLabel: "F7" }]) {
    const r = applyVisibility(initialVisibility(), payload);
    assert.deepEqual([r.changed, r.announce, r.hint], [false, null, null], JSON.stringify(payload));
    assert.deepEqual(r.state, { hidden: false });
  }
});

test("a full cycle: hide, hide, show, hide again gives one hint per hiding", async () => {
  const { applyVisibility, initialVisibility } = await load();
  let state = initialVisibility();
  const hints = [];
  const said = [];
  for (const payload of [{ hidden: true, keyLabel: "INSERT" }, { hidden: true, keyLabel: "INSERT" }, { hidden: false }, { hidden: false }, { hidden: true, keyLabel: "INSERT" }]) {
    const r = applyVisibility(state, payload);
    state = r.state;
    if (r.hint) hints.push(r.hint);
    if (r.announce) said.push(r.announce);
  }
  assert.deepEqual(hints, ["HUD oculto. Prime INSERT para o mostrar.", "HUD oculto. Prime INSERT para o mostrar."]);
  assert.deepEqual(said, ["HUD oculto.", "HUD visível.", "HUD oculto."]);
});

test("HUD announcements are only allowed while visible", async () => {
  const { allowsAnnouncements } = await load();
  assert.equal(allowsAnnouncements({ hidden: false }), true);
  assert.equal(allowsAnnouncements({ hidden: true }), false);
});

test("hiding and the toast queue agree: discardToasts empties the stack and it starts empty on showing", async () => {
  const { applyVisibility, initialVisibility } = await load();
  const { createToastQueue } = await import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "toasts.mjs")).href);
  const queue = createToastQueue();
  for (let i = 1; i <= 6; i += 1) queue.push({ id: i, type: i === 6 ? "error" : "info", title: null, text: "x", ms: 5000 }, 0);
  let state = initialVisibility();
  let r = applyVisibility(state, { hidden: true, keyLabel: "F7" });
  if (r.discardToasts) queue.setHidden(true);
  state = r.state;
  assert.equal(queue.push({ id: 7, type: "error", title: null, text: "x", ms: 5000 }, 1).reason, "HIDDEN");
  r = applyVisibility(state, { hidden: false });
  queue.setHidden(r.state.hidden);
  const snap = queue.snapshot();
  assert.deepEqual([snap.visible.length, snap.queued], [0, 0]);
});
