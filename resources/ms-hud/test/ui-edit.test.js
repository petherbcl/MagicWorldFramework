"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Pure logic of the edit mode: ui-src/src/components/edit/draft.mjs (draft, geometry, keys) and saveflow.mjs (session
// and save state machine). The React components are covered by dev:ui scenarios (plan R9).
const EDIT = path.join(__dirname, "..", "ui-src", "src", "components", "edit");
const loadDraft = () => import(pathToFileURL(path.join(EDIT, "draft.mjs")).href);
const loadFlow = () => import(pathToFileURL(path.join(EDIT, "saveflow.mjs")).href);
const loadLayout = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "layout.mjs")).href);

const clone = value => JSON.parse(JSON.stringify(value));
const VIEWPORT = { width: 1920, height: 1080, rem: 16 };
// A typical measured box per widget (px at 16 px root), like offsetWidth/offsetHeight.
const SIZES = {
  identity: { width: 304, height: 72 }, health: { width: 304, height: 68 }, clock: { width: 144, height: 56 },
  money: { width: 208, height: 56 }, toasts: { width: 352, height: 80 },
};
// The panel as CSS lays it out at 1920x1080: right margin 28.8, 23 rem wide, vertically centred.
const PANEL = { left: 1920 - 28.8 - 368, top: 150, right: 1920 - 28.8, bottom: 930 };
const ctx = (extra = {}) => ({ viewport: VIEWPORT, sizes: SIZES, panel: PANEL, ...extra });

function rng(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// draft.mjs
// ---------------------------------------------------------------------------------------------------------------------

test("default layout boxes sit inside the safe area", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT, WIDGET_IDS, safeArea } = await loadLayout();
  const { safe } = safeArea(VIEWPORT);
  for (const id of WIDGET_IDS) {
    const box = draft.boxOf(DEFAULT_LAYOUT, id, ctx());
    assert.ok(box.x >= safe.left - 0.01 && box.y >= safe.top - 0.01 && box.x + box.width <= safe.right + 0.01 && box.y + box.height <= safe.bottom + 0.01, id);
  }
});

test("a widget without a measured size falls back to a typical one", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT } = await loadLayout();
  const none = { viewport: VIEWPORT, sizes: {}, panel: null };
  assert.deepEqual(draft.sizeOf(none, "clock"), { width: 144, height: 56 });
  assert.deepEqual(draft.sizeOf({ ...none, sizes: { clock: { width: 0, height: 0 } } }, "money"), { width: 208, height: 56 });
  assert.deepEqual(draft.sizeOf({ ...none, sizes: { clock: { width: 100, height: 40 } } }, "clock"), { width: 100, height: 40 });
  assert.ok(draft.boxOf(DEFAULT_LAYOUT, "toasts", none).width > 0);
});

test("drag converts the box to the nearest anchor plus an offset in rem", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT, safeArea } = await loadLayout();
  const free = ctx({ panel: null });
  const start = draft.boxOf(DEFAULT_LAYOUT, "identity", free); // bl, dy 5.25
  // Straight to the top-left corner of the safe area.
  const { safe } = safeArea(VIEWPORT);
  const corner = draft.dragTo(DEFAULT_LAYOUT, "identity", start, safe.left - start.x, safe.top - start.y, free, { snap: false });
  assert.deepEqual(corner.widgets.identity, { anchor: "tl", dx: 0, dy: 0, scale: "md", visible: true });
  // Far right and low: bottom-right with an offset.
  const br = draft.dragTo(DEFAULT_LAYOUT, "identity", start, 1300, 0, free, { snap: false });
  assert.equal(br.widgets.identity.anchor, "br");
  // Middle column: centre anchor, dx measured from the centre.
  const mid = draft.dragTo(DEFAULT_LAYOUT, "identity", start, 960 - 152 - start.x, 0, free, { snap: false });
  assert.equal(mid.widgets.identity.anchor, "bc");
  assert.ok(Math.abs(mid.widgets.identity.dx) < 0.01);
  // Row by the middle of the frame.
  const up = draft.dragTo(DEFAULT_LAYOUT, "identity", start, 0, -600, free, { snap: false });
  assert.equal(up.widgets.identity.anchor, "tl");
  assert.equal(DEFAULT_LAYOUT.widgets.identity.anchor, "bl", "the input layout is never mutated");
});

test("drag snaps to the 2 rem grid and Alt (snap false) does not", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT } = await loadLayout();
  const free = ctx({ panel: null });
  const start = draft.boxOf(DEFAULT_LAYOUT, "clock", free); // tr, 0, 0
  const snapped = draft.dragTo(DEFAULT_LAYOUT, "clock", start, -100, 100, free, { snap: true });
  assert.equal(snapped.widgets.clock.anchor, "tr");
  assert.equal(snapped.widgets.clock.dx, 6); // 100 px = 3.125 grid steps -> 3 steps = 96 px = 6 rem
  assert.equal(snapped.widgets.clock.dy, 6);
  const loose = draft.dragTo(DEFAULT_LAYOUT, "clock", start, -100, 100, free, { snap: false });
  assert.equal(loose.widgets.clock.dx, 6.25);
  assert.equal(loose.widgets.clock.dy, 6.25);
  // Snap follows the fluid root: at 20 px per rem the grid is 40 px.
  const wide = { viewport: { width: 2560, height: 1440, rem: 20 }, sizes: {}, panel: null };
  const start20 = draft.boxOf(DEFAULT_LAYOUT, "clock", wide);
  const s20 = draft.dragTo(DEFAULT_LAYOUT, "clock", start20, -100, 100, wide, { snap: true });
  assert.equal(s20.widgets.clock.dx, 6); // 100 px / 40 px = 2.5 -> 3 steps = 120 px = 6 rem
});

test("a drag never leaves the safe area, never overlaps the panel and always validates", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT, WIDGET_IDS, safeArea, validate } = await loadLayout();
  const { safe } = safeArea(VIEWPORT);
  const random = rng(7);
  for (const id of WIDGET_IDS) {
    let layout = clone(DEFAULT_LAYOUT);
    for (let step = 0; step < 150; step += 1) {
      const start = draft.boxOf(layout, id, ctx());
      const tx = random() * 2400 - 200;
      const ty = random() * 1400 - 150;
      layout = draft.dragTo(layout, id, start, tx - start.x, ty - start.y, ctx(), { snap: random() < 0.5 });
      const box = draft.boxOf(layout, id, ctx());
      assert.equal(validate(layout).ok, true, `${id} step ${step}: valid layout`);
      assert.ok(box.x >= safe.left - 0.3 && box.y >= safe.top - 0.3, `${id} step ${step}: inside (top-left)`);
      assert.ok(box.x + box.width <= safe.right + 0.3 && box.y + box.height <= safe.bottom + 0.3, `${id} step ${step}: inside (bottom-right)`);
      const overlaps = box.x + box.width > PANEL.left - 7 && box.x < PANEL.right && box.y < PANEL.bottom && box.y + box.height > PANEL.top;
      assert.equal(overlaps, false, `${id} step ${step}: overlaps the panel at ${JSON.stringify(layout.widgets[id])}`);
    }
  }
});

test("arrow keys move 8 px (Shift 32 px) and stop at the safe area", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT } = await loadLayout();
  const free = ctx({ panel: null });
  const base = draft.dragTo(DEFAULT_LAYOUT, "clock", draft.boxOf(DEFAULT_LAYOUT, "clock", free), -160, 160, free, { snap: false }); // tr, 10 rem, 10 rem
  assert.deepEqual([base.widgets.clock.anchor, base.widgets.clock.dx, base.widgets.clock.dy], ["tr", 10, 10]);
  const left = draft.nudge(base, "clock", -1, 0, free);
  assert.equal(left.widgets.clock.dx, 10.5); // tr: moving left grows dx by 8 px = 0.5 rem
  const down = draft.nudge(base, "clock", 0, 1, free, { shift: true });
  assert.equal(down.widgets.clock.dy, 12); // 32 px = 2 rem
  const right = draft.nudge(base, "clock", 1, 0, free);
  assert.equal(right.widgets.clock.dx, 9.5);
  // Against the edge: nothing changes and the same object comes back.
  const corner = draft.setAnchor(DEFAULT_LAYOUT, "clock", "tl", free);
  assert.equal(draft.nudge(corner, "clock", -1, 0, free), corner);
  assert.equal(draft.nudge(corner, "clock", 0, -1, free, { shift: true }), corner);
  assert.equal(draft.nudge(DEFAULT_LAYOUT, "nope", 1, 0, free), DEFAULT_LAYOUT);
});

test("arrow keys and anchor buttons keep clear of the panel", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT, safeArea } = await loadLayout();
  const { safe } = safeArea(VIEWPORT);
  // A full-height panel covers the right edge: the right anchors stop beside it.
  const tall = ctx({ panel: { ...PANEL, top: 0, bottom: 1080 } });
  const tr = draft.setAnchor(DEFAULT_LAYOUT, "clock", "tr", tall);
  const box = draft.boxOf(tr, "clock", tall);
  assert.equal(tr.widgets.clock.anchor, "tr");
  assert.ok(Math.abs(box.x + box.width - (PANEL.left - 8)) < 0.2, "right edge 8 px left of the panel");
  assert.equal(tr.widgets.clock.dx, 23.5); // (1891.2 - 1515.2) / 16
  // Pressing an arrow towards the panel does not enter it.
  const into = draft.nudge(tr, "clock", 1, 0, tall, { shift: true });
  assert.ok(draft.boxOf(into, "clock", tall).x + box.width <= PANEL.left - 7);
  // Left anchors are untouched by the panel.
  assert.deepEqual(draft.setAnchor(DEFAULT_LAYOUT, "clock", "tl", tall).widgets.clock, { anchor: "tl", dx: 0, dy: 0, scale: "md", visible: true });
  // Without a panel a right anchor reaches the corner.
  assert.equal(draft.setAnchor(DEFAULT_LAYOUT, "clock", "tr", ctx({ panel: null })).widgets.clock.dx, 0);
  assert.ok(safe.right > 0);
});

test("anchor buttons put the widget in the corner or centre with no offset", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT, ANCHORS } = await loadLayout();
  const free = ctx({ panel: null });
  for (const anchor of ANCHORS) {
    const next = draft.setAnchor(DEFAULT_LAYOUT, "identity", anchor, free);
    assert.deepEqual(next.widgets.identity, { anchor, dx: 0, dy: 0, scale: "md", visible: true });
  }
  assert.equal(draft.setAnchor(DEFAULT_LAYOUT, "identity", "xx", free), DEFAULT_LAYOUT);
  assert.equal(draft.setAnchor(DEFAULT_LAYOUT, "health", "bl", free), DEFAULT_LAYOUT, "already there: same object");
});

test("scale changes keep the box inside the safe area", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT, safeArea, validate } = await loadLayout();
  const { safe } = safeArea(VIEWPORT);
  const free = ctx({ panel: null });
  // A toast column parked at the bottom edge and scaled up still fits.
  let layout = draft.setAnchor(DEFAULT_LAYOUT, "toasts", "bc", free);
  layout = draft.setScale(layout, "toasts", "lg", free);
  assert.equal(layout.widgets.toasts.scale, "lg");
  const box = draft.boxOf(layout, "toasts", free);
  assert.ok(box.y + box.height <= safe.bottom + 0.3);
  assert.equal(validate(layout).ok, true);
  assert.equal(draft.setScale(layout, "toasts", "lg", free), layout, "same scale: same object");
  assert.equal(draft.setScale(layout, "toasts", "xl", free), layout);
});

test("health and toasts cannot be hidden; a widget without data cannot be toggled", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT } = await loadLayout();
  assert.equal(draft.setVisible(DEFAULT_LAYOUT, "health", false), DEFAULT_LAYOUT);
  assert.equal(draft.setVisible(DEFAULT_LAYOUT, "toasts", false), DEFAULT_LAYOUT);
  assert.equal(draft.canToggle("health"), false);
  assert.equal(draft.canToggle("toasts"), false);
  assert.equal(draft.canToggle("clock"), true);
  assert.equal(draft.canToggle("money", ["money"]), false);
  assert.equal(draft.setVisible(DEFAULT_LAYOUT, "money", false, ["money"]), DEFAULT_LAYOUT);
  const hidden = draft.setVisible(DEFAULT_LAYOUT, "clock", false);
  assert.equal(hidden.widgets.clock.visible, false);
  assert.equal(DEFAULT_LAYOUT.widgets.clock.visible, true);
  assert.equal(draft.setVisible(hidden, "clock", false), hidden);
  assert.equal(draft.setVisible(hidden, "clock", "yes"), hidden);
});

test("toast duration accepts 1 and 2 only; reset gives the defaults", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT } = await loadLayout();
  const long = draft.setToastDuration(DEFAULT_LAYOUT, 2);
  assert.equal(long.toastDuration, 2);
  assert.equal(draft.setToastDuration(long, 3), long);
  assert.equal(draft.setToastDuration(long, 2), long);
  assert.deepEqual(draft.resetLayout(), clone(DEFAULT_LAYOUT));
  assert.notEqual(draft.resetLayout(), draft.resetLayout(), "a fresh copy each time");
});

test("layoutEqual compares field by field and cloneLayout is independent", async () => {
  const draft = await loadDraft();
  const { DEFAULT_LAYOUT } = await loadLayout();
  const copy = draft.cloneLayout(DEFAULT_LAYOUT);
  assert.notEqual(copy, DEFAULT_LAYOUT);
  assert.equal(draft.layoutEqual(copy, DEFAULT_LAYOUT), true);
  copy.widgets.clock.dx = 1;
  assert.equal(draft.layoutEqual(copy, DEFAULT_LAYOUT), false);
  assert.equal(DEFAULT_LAYOUT.widgets.clock.dx, 0);
  const other = draft.cloneLayout(DEFAULT_LAYOUT);
  other.toastDuration = 2;
  assert.equal(draft.layoutEqual(other, DEFAULT_LAYOUT), false);
  assert.equal(draft.layoutEqual(null, DEFAULT_LAYOUT), false);
});

test("move announcements name the widget and the anchor in pt-PT", async () => {
  const draft = await loadDraft();
  assert.equal(draft.describeMove("clock", { anchor: "tr" }), "Relógio movido para canto superior direito.");
  assert.equal(draft.describeMove("toasts", { anchor: "tc" }), "Notificações movido para centro superior.");
  assert.equal(draft.WIDGET_NAMES.health, "Vida");
  assert.match(draft.LOCKED_REASONS.health, /^Obrigatório:/);
  assert.match(draft.LOCKED_REASONS.toasts, /^Obrigatório:/);
});

test("the edit key is matched by event.key only (event.code is empty in the game)", async () => {
  const { isEditKey, arrowDirection } = await loadDraft();
  assert.equal(isEditKey({ key: "F6", code: "" }), true);
  assert.equal(isEditKey({ key: "F7", code: "" }), false);
  assert.equal(isEditKey({ key: "f6" }, "F6"), true);
  assert.equal(isEditKey({ key: "Insert" }, "INSERT"), true);
  assert.equal(isEditKey({ key: "PageUp" }, "PAGEUP"), true);
  assert.equal(isEditKey({ key: "PageUp" }, "Page Up"), true);
  assert.equal(isEditKey({ key: "0", location: 3 }, "NUMPAD0"), true);
  assert.equal(isEditKey({ key: "0", location: 0 }, "NUMPAD0"), false);
  assert.equal(isEditKey({ code: "F6" }, "F6"), false, "code is never read");
  assert.equal(isEditKey({ key: "" }, "F6"), false);
  assert.equal(isEditKey({ key: "F6" }, ""), false);
  assert.equal(isEditKey({ key: "F6" }, null), false);
  assert.equal(isEditKey(null), false);
  assert.deepEqual(arrowDirection("ArrowLeft"), [-1, 0]);
  assert.deepEqual(arrowDirection("ArrowDown"), [0, 1]);
  assert.equal(arrowDirection("a"), null);
});

// ---------------------------------------------------------------------------------------------------------------------
// saveflow.mjs
// ---------------------------------------------------------------------------------------------------------------------

async function opened(layout) {
  const flow = await loadFlow();
  const { DEFAULT_LAYOUT } = await loadLayout();
  return { flow, state: flow.reduce(flow.initialState(), { type: "open", layout: layout || DEFAULT_LAYOUT }) };
}
async function edited(state, mutate) {
  const flow = await loadFlow();
  const draft = clone(state.draft);
  mutate(draft);
  return flow.reduce(state, { type: "edit", draft });
}

test("opening starts clean: baseline equals the draft, Guardar disabled with its reason in text", async () => {
  const { flow, state } = await opened();
  assert.equal(state.open, true);
  assert.equal(flow.isDirty(state), false);
  const view = flow.view(state);
  assert.equal(view.key, "idle");
  assert.equal(view.saveDisabled, true);
  assert.equal(view.text.rest, "Sem alterações para guardar.");
  assert.equal(view.saveLabel, "Guardar");
  assert.equal(state.selected, "identity");
  // The saved layout is normalised on the way in (a hand-edited row never breaks the editor).
  const messy = flow.reduce(flow.initialState(), { type: "open", layout: { widgets: { clock: { anchor: "zz" } }, toastDuration: 9 } });
  assert.equal(messy.draft.widgets.clock.anchor, "tr");
  assert.equal(messy.draft.toastDuration, 1);
  // Opening twice does nothing.
  assert.equal(flow.reduce(state, { type: "open", layout: { widgets: {} } }), state);
});

test("an edit makes the draft dirty and going back to the baseline makes it clean again", async () => {
  const { flow, state } = await opened();
  const dirty = await edited(state, d => { d.widgets.clock.scale = "lg"; });
  assert.equal(flow.isDirty(dirty), true);
  assert.equal(flow.statusKey(dirty), "dirty");
  assert.equal(flow.view(dirty).saveDisabled, false);
  assert.equal(flow.view(dirty).text.strong, "Alterações por guardar.");
  assert.equal(dirty.baseline.widgets.clock.scale, "md", "the baseline is untouched");
  const back = await edited(dirty, d => { d.widgets.clock.scale = "md"; });
  assert.equal(flow.isDirty(back), false);
  assert.equal(flow.view(back).saveDisabled, true);
  // An equal draft is not a change: same state object.
  assert.equal(flow.reduce(dirty, { type: "edit", draft: clone(dirty.draft) }), dirty);
});

test("reset is reversible: the baseline stays, so cancel returns to it", async () => {
  const { flow, state } = await opened({ version: 1, widgets: { clock: { anchor: "bl", dx: 3, dy: 3, scale: "lg", visible: false } }, toastDuration: 2 });
  const { resetLayout } = await loadDraft();
  const reset = flow.reduce(state, { type: "edit", draft: resetLayout() });
  assert.equal(flow.isDirty(reset), true, "defaults differ from the saved layout");
  assert.equal(reset.draft.widgets.clock.anchor, "tr");
  assert.equal(reset.baseline.widgets.clock.anchor, "bl");
  assert.equal(flow.closeRequest(reset), "ask");
  const closed = flow.reduce(reset, { type: "close" });
  assert.equal(closed.open, false);
  assert.equal(closed.baseline.widgets.clock.anchor, "bl");
});

test("saving locks the controls, sends one request id and ignores edits", async () => {
  const { flow, state } = await opened();
  const dirty = await edited(state, d => { d.widgets.clock.dx = 4; });
  const saving = flow.reduce(dirty, { type: "save" });
  assert.equal(saving.status, "saving");
  assert.equal(saving.requestId, 1);
  assert.equal(saving.nextRequestId, 2);
  const view = flow.view(saving);
  assert.equal(view.locked, true);
  assert.equal(view.saving, true);
  assert.equal(view.saveDisabled, false, "Guardar is 'loading', not disabled, so focus is kept");
  assert.equal(view.text.rest, "A guardar…");
  assert.equal(flow.reduce(saving, { type: "save" }), saving, "no second request while one is in flight");
  assert.equal(flow.reduce(saving, { type: "edit", draft: { ...clone(saving.draft), toastDuration: 2 } }), saving);
  assert.equal(flow.closeRequest(saving), "none");
  assert.equal(flow.escapeAction(saving), "none");
  assert.equal(flow.reduce(saving, { type: "askDiscard" }), saving);
  assert.deepEqual(flow.reduce(saving, { type: "save" }).draft, saving.draft);
});

test("Guardar does nothing without changes", async () => {
  const { flow, state } = await opened();
  assert.equal(flow.reduce(state, { type: "save" }), state);
});

test("a saved reply with another requestId is ignored; the right one closes the save", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.money.dy = 8; }), { type: "save" });
  const reply = { requestId: saving.requestId, ok: true, layout: saving.draft };
  assert.equal(flow.reduce(saving, { type: "saved", reply: { ...reply, requestId: saving.requestId + 1 } }), saving);
  assert.equal(flow.reduce(saving, { type: "saved", reply: { ...reply, requestId: "1" } }), saving, "the id must match exactly");
  assert.equal(flow.reduce(saving, { type: "saved", reply: null }), saving);
  assert.equal(flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: "yes" } }), saving);
  const done = flow.reduce(saving, { type: "saved", reply });
  assert.equal(done.status, "saved");
  assert.equal(done.requestId, null);
  assert.equal(flow.isDirty(done), false);
  assert.equal(flow.view(done).text.strong, "Guardado.");
  assert.equal(flow.view(done).saveDisabled, true);
  // A second (duplicate or late) reply after it finished is ignored.
  assert.equal(flow.reduce(done, { type: "saved", reply }), done);
  assert.equal(flow.reduce(done, { type: "saved", reply: { requestId: saving.requestId, ok: false, code: "INTERNAL" } }), done);
});

test("the layout the server answers replaces baseline and draft", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4.126; }), { type: "save" });
  const normalised = clone(saving.draft);
  normalised.widgets.clock.dx = 4.13;
  normalised.widgets.health.visible = true;
  const done = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: normalised } });
  assert.equal(done.baseline.widgets.clock.dx, 4.13);
  assert.equal(done.draft.widgets.clock.dx, 4.13);
  assert.equal(flow.isDirty(done), false);
  // Garbage from the server is normalised, never trusted.
  const garbage = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: "nope" } });
  assert.equal(garbage.draft.widgets.clock.dx, 0);
});

test("a reply after the editor closed, or when no save is pending, is ignored", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4; }), { type: "save" });
  const closed = flow.reduce(saving, { type: "close" });
  assert.equal(flow.reduce(closed, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: saving.draft } }), closed);
  assert.equal(flow.reduce(state, { type: "saved", reply: { requestId: 1, ok: true, layout: state.draft } }), state);
});

test("a failed save keeps the draft and offers 'Tentar de novo' with a new request id", async () => {
  const { flow, state } = await opened();
  const dirty = await edited(state, d => { d.widgets.identity.scale = "sm"; });
  const saving = flow.reduce(dirty, { type: "save" });
  const failed = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: false, code: "UNAVAILABLE" } });
  assert.equal(failed.status, "error");
  assert.equal(failed.errorCode, "UNAVAILABLE");
  assert.deepEqual(failed.draft, saving.draft, "the draft is kept");
  assert.equal(flow.isDirty(failed), true);
  const view = flow.view(failed);
  assert.equal(view.key, "error");
  assert.equal(view.saveLabel, "Tentar de novo");
  assert.equal(view.saveDisabled, false);
  assert.equal(view.locked, false);
  assert.match(view.text.strong, /^Sem ligação\./);
  assert.match(view.alert, /^Sem ligação\./);
  const retry = flow.reduce(failed, { type: "save" });
  assert.equal(retry.status, "saving");
  assert.equal(retry.requestId, 2, "a retry is a new request");
  // A late reply to the first request does not touch the retry.
  assert.equal(flow.reduce(retry, { type: "saved", reply: { requestId: 1, ok: true, layout: retry.draft } }), retry);
  // Any edit after a failure goes back to "Alterações por guardar".
  const edit = await edited(failed, d => { d.widgets.identity.scale = "lg"; });
  assert.equal(edit.status, "idle");
  assert.equal(flow.statusKey(edit), "dirty");
  assert.equal(edit.errorCode, null);
});

test("each failure code has its own text; only UNAVAILABLE talks about the connection", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 2; }), { type: "save" });
  const texts = {};
  for (const code of ["UNAVAILABLE", "INVALID_LAYOUT", "RATE_LIMITED", "INTERNAL", "SOMETHING_ELSE", undefined, 42]) {
    const failed = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: false, code } });
    const view = flow.view(failed);
    texts[String(code)] = view;
    assert.equal(failed.status, "error", String(code));
    assert.equal(view.alert.length > 0, true);
  }
  const full = view => `${view.text.strong}${view.text.rest}`;
  assert.match(full(texts.UNAVAILABLE), /ligação/);
  for (const code of ["INVALID_LAYOUT", "RATE_LIMITED", "INTERNAL"]) assert.doesNotMatch(full(texts[code]), /ligação/i, code);
  assert.equal(new Set(["UNAVAILABLE", "INVALID_LAYOUT", "RATE_LIMITED", "INTERNAL"].map(code => texts[code].text.strong)).size, 4);
  assert.match(texts.INVALID_LAYOUT.text.strong, /^Layout inválido\./);
  assert.match(texts.RATE_LIMITED.text.strong, /^Demasiado depressa\./);
  assert.match(texts.INTERNAL.text.strong, /^Erro inesperado\./);
  assert.deepEqual(texts.SOMETHING_ELSE.text, texts.INTERNAL.text, "unknown codes use the INTERNAL text");
  assert.deepEqual(texts.undefined.text, texts.INTERNAL.text);
  assert.deepEqual(texts["42"].text, texts.INTERNAL.text);
  assert.deepEqual(new Set(Object.values(flow.ERROR_TEXT).map(entry => entry.icon)), new Set(["cloudOff", "warn", "error"]));
});

test("INVALID_LAYOUT blocks Guardar until something changes", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 2; }), { type: "save" });
  const failed = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: false, code: "INVALID_LAYOUT" } });
  assert.equal(failed.blocked, true);
  const view = flow.view(failed);
  assert.equal(view.saveDisabled, true);
  assert.equal(view.saveLabel, "Guardar");
  assert.equal(flow.reduce(failed, { type: "save" }), failed, "the same layout would fail again");
  const changed = await edited(failed, d => { d.widgets.clock.dx = 3; });
  assert.equal(changed.blocked, false);
  assert.equal(flow.view(changed).saveDisabled, false);
  // RATE_LIMITED and INTERNAL are not blocked.
  for (const code of ["RATE_LIMITED", "INTERNAL", "UNAVAILABLE"]) {
    const other = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: false, code } });
    assert.equal(other.blocked, false, code);
    assert.equal(flow.view(other).saveDisabled, false, code);
  }
});

test("a draft the validator rejects is never sent", async () => {
  const { flow, state } = await opened();
  const bad = flow.reduce(state, { type: "edit", draft: (() => { const d = clone(state.draft); d.widgets.clock.dx = 500; return d; })() });
  const result = flow.reduce(bad, { type: "save" });
  assert.equal(result.status, "error");
  assert.equal(result.errorCode, "INVALID_LAYOUT");
  assert.equal(result.blocked, true);
  assert.equal(result.requestId, null);
  assert.equal(result.nextRequestId, 1, "no request id was used");
});

test("an edit after 'Guardado' goes back to dirty and cancels the auto close", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4; }), { type: "save" });
  const done = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: saving.draft } });
  assert.equal(flow.closeRequest(done), "close", "Escape or Cancelar right after saving closes at once");
  const more = await edited(done, d => { d.widgets.clock.dx = 6; });
  assert.equal(more.status, "idle", "the component's 0.9 s timer is tied to status 'saved' and stops here");
  assert.equal(flow.statusKey(more), "dirty");
  assert.equal(flow.reduce(done, { type: "save" }), done, "nothing to save in 'saved'");
});

test("request ids are integers in 1..2147483647 and wrap", async () => {
  const { flow, state } = await opened();
  const { MAX_REQUEST_ID } = flow;
  assert.equal(MAX_REQUEST_ID, 2147483647);
  let current = { ...await edited(state, d => { d.widgets.clock.dx = 4; }), nextRequestId: MAX_REQUEST_ID };
  const last = flow.reduce(current, { type: "save" });
  assert.equal(last.requestId, 2147483647);
  assert.equal(last.nextRequestId, 1);
  assert.equal(Number.isInteger(last.requestId), true);
  const failed = flow.reduce(last, { type: "saved", reply: { requestId: last.requestId, ok: false, code: "INTERNAL" } });
  assert.equal(flow.reduce(failed, { type: "save" }).requestId, 1);
});

test("the page-side save timeout ends a lost wait and only for the matching request", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4; }), { type: "save" });
  assert.equal(flow.reduce(saving, { type: "saveTimeout", requestId: saving.requestId + 1 }), saving);
  const timedOut = flow.reduce(saving, { type: "saveTimeout", requestId: saving.requestId });
  assert.equal(timedOut.status, "error");
  assert.equal(timedOut.errorCode, "INTERNAL");
  assert.deepEqual(timedOut.draft, saving.draft);
  assert.ok(flow.SAVE_TIMEOUT_MS > 10000);
  assert.equal(flow.SAVED_CLOSE_MS, 900);
  // The late real reply is then ignored.
  assert.equal(flow.reduce(timedOut, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: saving.draft } }), timedOut);
});

test("Escape and the edit key: close when clean, ask when dirty, keep on a second Escape", async () => {
  const { flow, state } = await opened();
  assert.equal(flow.closeRequest(state), "close");
  assert.equal(flow.escapeAction(state), "close");
  assert.equal(flow.editKeyAction(state), "close");
  const dirty = await edited(state, d => { d.widgets.clock.dx = 4; });
  assert.equal(flow.escapeAction(dirty), "ask");
  assert.equal(flow.editKeyAction(dirty), "ask");
  const asking = flow.reduce(dirty, { type: "askDiscard" });
  assert.equal(asking.confirming, true);
  assert.equal(flow.escapeAction(asking), "keep", "the second Escape dismisses the question");
  assert.equal(flow.editKeyAction(asking), "none", "F6 does not answer the question");
  const kept = flow.reduce(asking, { type: "keepEditing" });
  assert.equal(kept.confirming, false);
  assert.deepEqual(kept.draft, dirty.draft, "continuing keeps the draft");
  // Nothing to discard: no question.
  assert.equal(flow.reduce(state, { type: "askDiscard" }), state);
  // Closed: nothing.
  assert.equal(flow.closeRequest(flow.initialState()), "none");
});

test("Guardar is ignored while the discard question is showing", async () => {
  const { flow, state } = await opened();
  const asking = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4; }), { type: "askDiscard" });
  assert.equal(flow.reduce(asking, { type: "save" }), asking);
});

test("an editor close from the script discards the draft without a question, whatever the reason", async () => {
  const { flow, state } = await opened();
  let session = await edited(state, d => { d.widgets.clock.dx = 4; });
  session = flow.reduce(session, { type: "askDiscard" });
  const closed = flow.reduce(session, { type: "close" });
  assert.equal(closed.open, false);
  assert.equal(closed.confirming, false);
  assert.equal(closed.status, "idle");
  // Closing while a save is in flight also ends it; its late reply is ignored.
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4; }), { type: "save" });
  const killed = flow.reduce(saving, { type: "close" });
  assert.equal(killed.requestId, null);
  assert.equal(flow.reduce(killed, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: saving.draft } }), killed);
  assert.equal(flow.reduce(flow.initialState(), { type: "close" }).open, false);
});

test("reopening starts from the layout of that moment (a late layout is picked up) and keeps the request counter", async () => {
  const { flow, state } = await opened();
  const saving = flow.reduce(await edited(state, d => { d.widgets.clock.dx = 4; }), { type: "save" });
  const closed = flow.reduce(saving, { type: "close" });
  const reopened = flow.reduce(closed, { type: "open", layout: { version: 1, widgets: { clock: { anchor: "br", dx: 2, dy: 2, scale: "lg", visible: true } }, toastDuration: 2 } });
  assert.equal(reopened.draft.widgets.clock.anchor, "br");
  assert.equal(reopened.baseline.toastDuration, 2);
  assert.equal(flow.isDirty(reopened), false);
  assert.equal(reopened.nextRequestId, 2);
  assert.equal(reopened.selected, "identity");
  assert.equal(reopened.status, "idle");
});

test("selection accepts only known widgets", async () => {
  const { flow, state } = await opened();
  assert.equal(flow.reduce(state, { type: "select", id: "money" }).selected, "money");
  assert.equal(flow.reduce(state, { type: "select", id: "nope" }), state);
  assert.equal(flow.reduce(state, { type: "select", id: "identity" }), state);
  assert.equal(flow.reduce(flow.initialState(), { type: "select", id: "money" }).selected, "identity", "closed: ignored");
  assert.equal(flow.reduce(state, { type: "whatever" }), state);
});

test("edits are ignored while the editor is closed", async () => {
  const flow = await loadFlow();
  const { DEFAULT_LAYOUT } = await loadLayout();
  const closed = flow.initialState();
  assert.equal(flow.reduce(closed, { type: "edit", draft: clone(DEFAULT_LAYOUT) }), closed);
  assert.equal(flow.reduce(closed, { type: "save" }), closed);
});

test("end to end: edit with geometry, save, confirm", async () => {
  const { flow, state } = await opened();
  const draft = await loadDraft();
  const context = ctx();
  const start = draft.boxOf(state.draft, "clock", context);
  const moved = flow.reduce(state, { type: "edit", draft: draft.dragTo(state.draft, "clock", start, -320, 200, context, { snap: true }) });
  assert.equal(flow.isDirty(moved), true);
  const saving = flow.reduce(moved, { type: "save" });
  const { validate } = await loadLayout();
  assert.equal(validate(saving.draft).ok, true, "what is sent validates");
  const done = flow.reduce(saving, { type: "saved", reply: { requestId: saving.requestId, ok: true, layout: validate(saving.draft).layout } });
  assert.equal(done.status, "saved");
  assert.equal(flow.isDirty(done), false);
});
