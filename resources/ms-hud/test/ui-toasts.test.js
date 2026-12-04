"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "toasts.mjs")).href);

let counter = 0;
const toast = (type, extra = {}) => ({ id: ++counter, type, title: null, text: `texto ${counter}`, ms: 5000, ...extra });
const ids = list => list.map(item => item.id);
const visibleIds = queue => ids(queue.snapshot().visible);
const types = queue => queue.snapshot().visible.map(item => item.type);

// Fills a queue with `list` (all shown or waiting) at t = 0 and returns the pushed toasts.
function fill(queue, list) {
  return list.map(type => {
    const t = toast(type);
    assert.equal(queue.push(t, 0).accepted, true);
    return t;
  });
}

test("up to 4 visible, the rest wait with +N em espera (story 06.02)", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const pushed = fill(queue, ["info", "info", "info", "info", "info", "info"]);
  const snap = queue.snapshot();
  assert.deepEqual(ids(snap.visible), ids(pushed.slice(0, 4)));
  assert.equal(snap.queued, 2);
  assert.equal(snap.waitingText, "+2 em espera");
  const fifth = queue.push(toast("info"), 0);
  assert.deepEqual([fifth.accepted, fifth.queued, fifth.shown.length], [true, true, 0]);
  assert.equal(queue.snapshot().waitingText, "+3 em espera");
});

test("no waiting text when nothing waits", async () => {
  const { createToastQueue, waitingText } = await load();
  const queue = createToastQueue();
  fill(queue, ["info"]);
  assert.equal(queue.snapshot().waitingText, "");
  assert.equal(waitingText(0), "");
  assert.equal(waitingText(-1), "");
  assert.equal(waitingText(1), "+1 em espera");
});

test("FIFO: waiting toasts take the freed slots in order of arrival", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const pushed = fill(queue, ["info", "success", "warning", "info", "success", "warning", "info"]);
  assert.deepEqual(queue.startLeave(pushed[1].id), true);
  assert.deepEqual(visibleIds(queue), ids(pushed.slice(0, 4)), "a leaving toast still occupies its slot");
  let r = queue.finishLeave(pushed[1].id, 100);
  assert.deepEqual(ids(r.shown), [pushed[4].id]);
  queue.startLeave(pushed[0].id);
  r = queue.finishLeave(pushed[0].id, 200);
  assert.deepEqual(ids(r.shown), [pushed[5].id]);
  assert.deepEqual(visibleIds(queue), [pushed[2].id, pushed[3].id, pushed[4].id, pushed[5].id]);
  assert.equal(queue.snapshot().queued, 1);
});

test("a new error on a full stack replaces the lowest priority visible toast", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const [warning, success, info1, info2] = fill(queue, ["warning", "success", "info", "info"]);
  const error = toast("error");
  const r = queue.push(error, 10);
  assert.equal(r.accepted, true);
  assert.equal(r.evicting, info1.id, "the oldest of the lowest rank leaves");
  assert.equal(r.queued, true);
  assert.deepEqual(visibleIds(queue).sort(), ids([warning, success, info1, info2]).sort(), "nobody removed before the exit animation ends");
  const done = queue.finishLeave(info1.id, 160);
  assert.deepEqual(ids(done.shown), [error.id]);
  assert.deepEqual(types(queue), ["error", "warning", "success", "info"], "errors sit on top");
  assert.equal(queue.snapshot().queued, 0);
});

test("eviction picks info, then success, then warning", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const [w1, w2, s1, w3] = fill(queue, ["warning", "warning", "success", "warning"]);
  assert.equal(queue.push(toast("error"), 0).evicting, s1.id);
  queue.finishLeave(s1.id, 1);
  const second = queue.push(toast("error"), 2);
  assert.equal(second.evicting, w1.id, "all warnings left: the oldest one");
  queue.finishLeave(w1.id, 3);
  assert.equal(queue.push(toast("error"), 4).evicting, w2.id);
  assert.ok(w3);
});

test("two errors never replace each other", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const [e1, e2, e3, e4] = fill(queue, ["error", "error", "error", "error"]);
  const e5 = toast("error");
  const r = queue.push(e5, 0);
  assert.equal(r.accepted, true);
  assert.equal(r.evicting, null, "no victim among errors");
  assert.equal(r.queued, true);
  assert.deepEqual(visibleIds(queue), ids([e1, e2, e3, e4]));
  assert.equal(queue.snapshot().waitingText, "+1 em espera");
  assert.deepEqual(ids(queue.finishLeave(e1.id, 5).shown), [e5.id]);
});

test("an error that already evicts a victim does not evict a second one while the first still leaves", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const [a, b] = fill(queue, ["info", "info", "success", "success"]);
  assert.equal(queue.push(toast("error"), 0).evicting, a.id);
  assert.equal(queue.push(toast("error"), 0).evicting, b.id, "the leaving one is skipped");
});

test("errors wait ahead of non-errors, first come first served among themselves", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const first = fill(queue, ["error", "error", "error", "error"]);
  const info = toast("info");
  const errorA = toast("error");
  const errorB = toast("error");
  queue.push(info, 0);
  queue.push(errorA, 0);
  queue.push(errorB, 0);
  queue.startLeave(first[0].id);
  assert.deepEqual(ids(queue.finishLeave(first[0].id, 1).shown), [errorA.id]);
  queue.startLeave(first[1].id);
  assert.deepEqual(ids(queue.finishLeave(first[1].id, 2).shown), [errorB.id]);
  queue.startLeave(first[2].id);
  assert.deepEqual(ids(queue.finishLeave(first[2].id, 3).shown), [info.id]);
});

test("a new error shows at once above existing non-errors when there is room", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  fill(queue, ["info", "warning"]);
  const error = toast("error");
  assert.deepEqual(ids(queue.push(error, 0).shown), [error.id]);
  assert.deepEqual(types(queue), ["error", "info", "warning"]);
  const second = toast("error");
  queue.push(second, 0);
  assert.deepEqual(visibleIds(queue).slice(0, 2), [error.id, second.id], "older error first");
});

test("waiting room caps: 20 non-errors (oldest dropped) and 8 errors", async () => {
  const { createToastQueue, MAX_QUEUED, MAX_QUEUED_ERRORS } = await load();
  assert.equal(MAX_QUEUED, 20);
  assert.equal(MAX_QUEUED_ERRORS, 8);
  const queue = createToastQueue();
  fill(queue, ["error", "error", "error", "error"]); // visible stack of errors: nothing can evict them
  const infos = [];
  for (let i = 0; i < 22; i += 1) {
    const t = toast("info");
    infos.push(t);
    const r = queue.push(t, 0);
    if (i < 20) assert.deepEqual(r.dropped, []);
    else assert.deepEqual(r.dropped, [infos[i - 20].id], "the oldest waiting non-error is dropped");
  }
  assert.equal(queue.snapshot().queued, 20);
  const errors = [];
  for (let i = 0; i < 9; i += 1) {
    const t = toast("error");
    errors.push(t);
    const r = queue.push(t, 0);
    if (i < 8) assert.deepEqual(r.dropped, []);
    else assert.deepEqual(r.dropped, [errors[0].id], "the oldest waiting error is dropped");
  }
  assert.equal(queue.snapshot().queued, 28, "20 + 8: each cap counts its own kind");
});

test("one flood of errors does not push non-errors out and vice versa", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  fill(queue, ["error", "error", "error", "error"]);
  for (let i = 0; i < 20; i += 1) queue.push(toast("info"), 0);
  for (let i = 0; i < 30; i += 1) assert.equal(queue.push(toast("error"), 0).accepted, true);
  assert.equal(queue.snapshot().queued, 28);
});

test("custom caps and maxVisible are honoured", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue({ maxVisible: 1, maxQueued: 2, maxQueuedErrors: 1 });
  fill(queue, ["error"]);
  queue.push(toast("info"), 0);
  queue.push(toast("info"), 0);
  const dropped = queue.push(toast("info"), 0).dropped;
  assert.equal(dropped.length, 1);
  assert.equal(queue.snapshot().queued, 2);
});

test("expiry: time is injected, each toast has its own time", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const a = toast("info", { ms: 5000 });
  const b = toast("warning", { ms: 7000 });
  queue.push(a, 1000);
  queue.push(b, 2000);
  assert.equal(queue.nextExpiry(), 6000);
  assert.deepEqual(queue.expire(5999), []);
  assert.deepEqual(queue.expire(6000), [a.id]);
  assert.equal(queue.nextExpiry(), 9000, "a toast that is leaving no longer counts");
  assert.deepEqual(queue.expire(6001), [], "not reported twice");
  assert.deepEqual(queue.expire(9000), [b.id]);
  assert.equal(queue.nextExpiry(), null);
});

test("a toast shown from the queue starts its time when it appears", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const first = fill(queue, ["info", "info", "info", "info"]);
  const waiting = toast("info", { ms: 4000 });
  queue.push(waiting, 0);
  queue.startLeave(first[0].id);
  const { shown } = queue.finishLeave(first[0].id, 3000);
  assert.equal(shown[0].expiresAt, 7000);
});

test("toastDuration 2 doubles the time, only for toasts shown afterwards", async () => {
  const { createToastQueue, effectiveMs, durationFactor } = await load();
  assert.equal(durationFactor(1), 1);
  assert.equal(durationFactor(2), 2);
  assert.equal(durationFactor(3), 1);
  assert.equal(effectiveMs(5000, 2), 10000);
  assert.equal(effectiveMs(5000, 1), 5000);
  const queue = createToastQueue({ toastDuration: 2 });
  const long = queue.push(toast("info", { ms: 5000 }), 0).shown[0];
  assert.equal(long.durationMs, 10000);
  assert.equal(long.expiresAt, 10000);
  queue.setToastDuration(1);
  assert.equal(queue.push(toast("info", { ms: 5000 }), 0).shown[0].durationMs, 5000);
  assert.equal(queue.snapshot().visible[0].durationMs, 10000, "the visible one keeps its time");
});

test("hidden HUD discards visible and waiting toasts, errors included (U22, U23)", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  fill(queue, ["info", "error", "warning", "success", "info", "error"]);
  assert.equal(queue.snapshot().visible.length, 4);
  assert.equal(queue.snapshot().queued, 2);
  assert.deepEqual(queue.setHidden(true), { discarded: 6 });
  let snap = queue.snapshot();
  assert.deepEqual([snap.hidden, snap.visible.length, snap.queued, snap.waitingText], [true, 0, 0, ""]);
  assert.equal(queue.nextExpiry(), null);
  // every type that arrives while hidden is discarded, nothing is queued
  for (const type of ["info", "success", "warning", "error"]) {
    const r = queue.push(toast(type), 0);
    assert.deepEqual([r.accepted, r.reason, r.shown.length, r.queued], [false, "HIDDEN", 0, false], type);
  }
  snap = queue.snapshot();
  assert.deepEqual([snap.visible.length, snap.queued], [0, 0]);
  // showing again: empty stack, nothing resurfaces
  assert.deepEqual(queue.setHidden(false), { discarded: 0 });
  snap = queue.snapshot();
  assert.deepEqual([snap.hidden, snap.visible.length, snap.queued], [false, 0, 0]);
  const fresh = toast("info");
  assert.deepEqual(ids(queue.push(fresh, 5).shown), [fresh.id]);
});

test("hiding twice, and a late exit of a discarded toast, change nothing", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const [a] = fill(queue, ["info"]);
  queue.setHidden(true);
  assert.deepEqual(queue.setHidden(true), { discarded: 0 });
  assert.deepEqual(queue.finishLeave(a.id, 1), { shown: [] });
  assert.equal(queue.startLeave(a.id), false);
});

test("duplicate ids and invalid payloads are rejected", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const t = toast("info");
  assert.equal(queue.push(t, 0).accepted, true);
  assert.deepEqual([queue.push(t, 0).accepted, queue.push(t, 0).reason], [false, "DUPLICATE"]);
  assert.equal(queue.push({ ...t, id: String(t.id) }, 0).reason, "DUPLICATE", "same id as a string");
  for (const bad of [null, undefined, 5, "x", [], {}, { ...toast("info"), type: "fatal" }, { ...toast("info"), text: "" }, { ...toast("info"), ms: "5" }]) {
    assert.equal(queue.push(bad, 0).reason, "INVALID_TOAST", JSON.stringify(bad));
  }
  assert.equal(queue.snapshot().visible.length, 1);
});

test("parseToast validates and normalises", async () => {
  const { parseToast, MIN_MS, MAX_MS } = await load();
  assert.deepEqual(parseToast({ id: 1, type: "info", title: null, text: " Olá ", ms: 5000 }), { id: 1, type: "info", title: null, text: "Olá", ms: 5000 });
  assert.deepEqual(parseToast({ id: "a1", type: "error", title: " T ", text: "x", ms: 100 }), { id: "a1", type: "error", title: "T", text: "x", ms: MIN_MS });
  assert.equal(parseToast({ id: 1, type: "info", text: "x", ms: 99999 }).ms, MAX_MS);
  assert.equal(parseToast({ id: 1, type: "info", title: "  ", text: "x", ms: 5000 }).title, null);
  assert.equal(parseToast({ id: 1, type: "info", title: undefined, text: "x", ms: 5000 }).title, null);
  assert.equal(parseToast({ id: 1, type: "info", text: "x".repeat(240), ms: 5000 }).text.length, 240);
  assert.equal(parseToast({ id: 1, type: "info", text: "x".repeat(241), ms: 5000 }), null);
  assert.equal(parseToast({ id: 1, type: "info", title: "t".repeat(49), text: "x", ms: 5000 }), null);
  assert.equal(parseToast({ id: 1, type: "info", title: 5, text: "x", ms: 5000 }), null);
  for (const id of [undefined, null, -1, 1.5, NaN, "", "x".repeat(33), {}]) assert.equal(parseToast({ id, type: "info", text: "x", ms: 5000 }), null, String(id));
  assert.equal(parseToast({ id: 1, type: "info", text: "x", ms: NaN }), null);
  assert.equal(parseToast({ id: 1, type: "info", text: "   ", ms: 5000 }), null);
  assert.equal(parseToast([1]), null);
});

test("announcement text and live region by type", async () => {
  const { toastAnnouncement, liveRegionFor, TOAST_WORDS } = await load();
  assert.deepEqual({ ...TOAST_WORDS }, { info: "Informação", success: "Sucesso", warning: "Aviso", error: "Erro" });
  assert.equal(toastAnnouncement({ type: "error", title: "Falha", text: "Sem ligação" }), "Erro: Falha. Sem ligação");
  assert.equal(toastAnnouncement({ type: "info", title: null, text: "Diário atualizado" }), "Informação: Diário atualizado");
  assert.equal(liveRegionFor("error"), "alert");
  for (const type of ["info", "success", "warning"]) assert.equal(liveRegionFor(type), "status");
});

test("ordering of the visible stack: errors on top, then order of arrival", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  fill(queue, ["info", "error", "success", "error"]);
  assert.deepEqual(types(queue), ["error", "error", "info", "success"]);
});

test("a flood of seven mixed toasts is drained completely, in order (hud-toasts flood)", async () => {
  const { createToastQueue } = await load();
  const queue = createToastQueue();
  const pushed = fill(queue, ["info", "success", "warning", "info", "success", "warning", "info"]);
  const seen = new Set(visibleIds(queue));
  let now = 0;
  for (let guard = 0; guard < 20 && queue.nextExpiry() !== null; guard += 1) {
    now = queue.nextExpiry();
    for (const id of queue.expire(now)) for (const item of queue.finishLeave(id, now + 150).shown) seen.add(item.id);
    now += 150;
  }
  assert.equal(seen.size, 7);
  assert.deepEqual([...seen].sort((a, b) => a - b), ids(pushed));
  assert.equal(queue.snapshot().visible.length, 0);
  assert.equal(queue.snapshot().queued, 0);
});

test("parseEmphasis marks **bold** pairs, leaves unpaired markers and strips them from the announcement", async () => {
  const { parseEmphasis, toastAnnouncement } = await load();
  assert.deepEqual(parseEmphasis("a **b** c"), [{ text: "a ", bold: false }, { text: "b", bold: true }, { text: " c", bold: false }]);
  assert.deepEqual(parseEmphasis("sem ** par"), [{ text: "sem ** par", bold: false }]);
  assert.deepEqual(parseEmphasis("<b>x</b>"), [{ text: "<b>x</b>", bold: false }]);
  assert.match(toastAnnouncement({ type: "info", title: null, text: "ganhaste **5** galeões" }), /ganhaste 5 galeões$/);
});
