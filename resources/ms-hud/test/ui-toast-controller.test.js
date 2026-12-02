"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const CONTROLLER = pathToFileURL(path.resolve(__dirname, "../ui-src/src/components/toasts/toastController.mjs")).href;

// Fake clock and timers drive the controller without a DOM (TASK-14).
test("toast controller: queue, eviction, hidden discard, long duration, literal text", async () => {
  const { createToastController } = await import(CONTROLLER);
  let t = 0, seq = 0; const timers = new Map();
  const setTimer = (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; };
  const clearTimer = id => timers.delete(id);
  const advance = ms => { const end = t + ms; for (;;) { const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; t = due[1].at; timers.delete(due[0]); due[1].fn(); } t = end; };
  const c = createToastController({ now: () => t, setTimer, clearTimer });
  let n = 0; const T = (type, ms = 5000, extra = {}) => ({ id: ++n, type, title: null, text: `m${n}`, ms, ...extra });
  const snap = () => c.getSnapshot();
  // 6 info: 4 visible, 2 waiting
  for (let i = 0; i < 6; i++) c.push(T("info"));
  assert.equal(snap().visible.length, 4); assert.equal(snap().waiting, "+2 em espera");
  assert.equal(snap().live.status.length, 4); assert.equal(snap().live.alert.length, 0);
  advance(5000); assert.ok(snap().visible.every(v => v.leaving));
  advance(150); assert.equal(snap().visible.length, 2); assert.equal(snap().waiting, ""); assert.equal(snap().live.status.length, 6);
  advance(5000); advance(150); assert.equal(snap().visible.length, 0);
  // error with a full stack evicts the lowest, announced in alert
  for (const ty of ["info", "success", "info", "warning"]) c.push(T(ty, 20000));
  const sigBefore = snap().visible;
  c.push(T("error", 10000));
  assert.equal(snap().visible.filter(v => v.leaving).length, 1);
  advance(150); assert.equal(snap().visible[0].type, "error"); assert.equal(snap().live.alert.length, 1); assert.match(snap().live.alert[0].text, /^Erro: /);
  // hide discards, mutes
  c.setHidden(true); assert.equal(snap().visible.length, 0); assert.equal(snap().live.status.length + snap().live.alert.length, 0);
  assert.equal(c.push(T("error")).reason, "HIDDEN"); assert.equal(snap().live.alert.length, 0); assert.equal(timers.size, 0);
  c.setHidden(false); assert.equal(snap().visible.length, 0);
  // long duration
  c.setToastDuration(2); c.push(T("success", 4000)); assert.equal(snap().visible[0].durationMs, 8000);
  // identity stable when unrelated emit
  const v1 = snap().visible; advance(7000); assert.equal(snap().visible, v1); advance(5001); assert.equal(snap().live.status.length, 0);
  // xss text is just data
  c.push(T("info", 5000, { text: "<img src=x onerror=alert(1)>" })); assert.match(snap().live.status.at(-1).text, /<img/);

});
