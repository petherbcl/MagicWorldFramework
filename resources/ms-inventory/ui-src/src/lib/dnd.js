// Pointer gesture of the grids (STORY-07.04; handoff 5). Pointer Events only (HTML5 drag and drop creates system drag images in CEF).
// Framework free: `doc` and `win` are injected. It knows cells and gestures, never items.
//
// A press on an occupied cell becomes a drag after `threshold` px. While dragging, at most once per animation frame: one hit test
// (elementFromPoint, the ghost has pointer-events none) and then one write of the ghost's individual `translate` (CSSOM, ruling 4.13-9).
// No other layout read happens per frame: the ghost size is measured once, by `onStart`.
//
// onStart(cell, split) -> ghost size in px, or false to refuse the drag
// onOver(cell | null, split)     only when the cell under the pointer or Shift changed
// onDrop(cell | null, split)     null: released outside every slot
// onCancel()                     Escape, pointercancel, lost button or lost window focus during a drag
// onClick(cell, { ctrl })        released before the threshold
const CELL = '[role="gridcell"][data-inv][data-slot]';
const DRAGGING_CLASS = "inv-dragging";

export function cellOf(node) {
  const el = node?.closest?.(CELL);
  if (!el) return null;
  const { inv, slot, k } = el.dataset;
  return { el, key: k, inv, slot: inv === "equipment" ? slot : Number(slot) };
}

export function createDragGesture({ doc, win, threshold, ghost, onStart, onOver, onDrop, onCancel, onClick }) {
  let press = null; // { cell, id, x0, y0, x, y, split, size, started, seen }
  let frame = 0;

  function place() {
    const el = ghost();
    if (el && press?.started) el.style.translate = `${Math.round(press.x - press.size / 2)}px ${Math.round(press.y - press.size / 2)}px`;
  }

  function notify(cell) {
    const seen = `${cell?.key ?? ""}|${press.split}`;
    if (seen === press.seen) return;
    press.seen = seen;
    onOver(cell, press.split);
  }

  function tick() {
    frame = 0;
    if (!press?.started) return;
    const cell = cellOf(doc.elementFromPoint(press.x, press.y)); // read first, then write
    place();
    notify(cell);
  }
  const schedule = () => { if (!frame) frame = win.requestAnimationFrame(tick); };

  function end() {
    const ended = press;
    press = null;
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    for (const [target, type, listener, capture] of listeners) target.removeEventListener(type, listener, capture);
    doc.documentElement.classList.remove(DRAGGING_CLASS);
    return ended;
  }

  function cancel() {
    if (end()?.started) { onCancel(); return true; }
    return false;
  }

  function move(event) {
    if (!press || event.pointerId !== press.id) return;
    if ((event.buttons & 1) === 0) { cancel(); return; } // the release happened where the page could not see it
    press.x = event.clientX;
    press.y = event.clientY;
    press.split = event.shiftKey;
    if (!press.started) {
      if (Math.hypot(press.x - press.x0, press.y - press.y0) < threshold) return;
      const size = onStart(press.cell, press.split);
      if (size === false) { end(); return; }
      press.started = true;
      press.size = size;
      doc.documentElement.classList.add(DRAGGING_CLASS);
      try { press.cell.el.setPointerCapture?.(press.id); } catch { /* the pointer is already gone: the document still sees the events */ }
    }
    schedule();
  }

  function up(event) {
    if (!press || event.pointerId !== press.id || event.button !== 0) return;
    const { started, cell } = end();
    if (!started) onClick(cell, { ctrl: event.ctrlKey });
    else onDrop(cellOf(doc.elementFromPoint(event.clientX, event.clientY)), event.shiftKey);
  }

  const abort = event => { if (press && event.pointerId === press.id) cancel(); };
  const blur = () => cancel();

  // Shift pressed or released without moving, and Escape, which closes only the drag.
  function key(event) {
    if (!press?.started) return;
    if (event.key === "Shift") { press.split = event.type === "keydown"; schedule(); return; }
    if (event.key === "Escape" && event.type === "keydown") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  }

  const listeners = [
    [doc, "pointermove", move], [doc, "pointerup", up], [doc, "pointercancel", abort],
    [doc, "keydown", key, true], [doc, "keyup", key, true], [win, "blur", blur],
  ];

  // The grid's pointerdown. Only the primary button on an occupied cell starts anything.
  function down(event) {
    if (event.button !== 0) return;
    if (press) cancel();
    const cell = cellOf(event.target);
    if (!cell || cell.el.dataset.empty !== undefined) return;
    press = { cell, id: event.pointerId, x0: event.clientX, y0: event.clientY, x: event.clientX, y: event.clientY, split: event.shiftKey, size: 0, started: false, seen: "" };
    for (const [target, type, listener, capture] of listeners) target.addEventListener(type, listener, capture);
  }

  return { down, place, cancel };
}
