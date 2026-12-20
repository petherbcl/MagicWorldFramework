// Floating surfaces of STORY-07.05: where the tooltip and the context menu go, and when the tooltip shows. No window, no React:
// the components measure and write, tools/check.mjs drives these with plain numbers and fake timers.

export const FLOAT_GAP_PX = 8; // distance from the slot (mockup; --inv-float-gap at the 16px root)
export const FLOAT_MARGIN_PX = 8; // minimum distance from the viewport edge

// To the right of `anchor` ({ left, right, top, bottom }); to the left when it does not fit. Top aligned; when it would leave the
// viewport at the bottom it moves up until it fits (`alignBottom`: it opens upwards from the anchor's bottom instead).
// A point anchor (right click) has left === right and top === bottom, with gap 0. The result is always inside the viewport when the
// surface fits in it; `originX` / `originY` name the corner nearest to the anchor (transform-origin of the appear).
export function placeFloating({ anchor, size, viewport, gap = FLOAT_GAP_PX, margin = FLOAT_MARGIN_PX, alignBottom = false }) {
  const clamp = (value, max) => Math.round(Math.max(margin, Math.min(value, max)));
  const maxX = viewport.width - margin - size.width;
  const maxY = viewport.height - margin - size.height;
  let x = anchor.right + gap;
  let originX = "left";
  if (x > maxX) { x = anchor.left - gap - size.width; originX = "right"; }
  let y = anchor.top;
  let originY = "top";
  if (y > maxY) { y = alignBottom ? anchor.bottom - size.height : maxY; originY = "bottom"; }
  return { x: clamp(x, maxX), y: clamp(y, maxY), originX, originY };
}

// One tooltip for every slot (handoff 4.6): `delayMs` of intent before it appears; while it is visible, another slot replaces its
// content at once (`instant`). `target` is { key, ... }. `suppress(true)` hides it and ignores the pointer and the focus (drag,
// keyboard carry, menu or dialog open).
export function createTooltipController({
  delayMs, onShow, onHide,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  let visibleKey = null;
  let waiting = null; // { key, timer }
  let suppressed = false;

  function stopWaiting() {
    if (!waiting) return;
    clearTimer(waiting.timer);
    waiting = null;
  }

  function show(target, instant) {
    visibleKey = target.key;
    onShow(target, instant);
  }

  function point(target) {
    if (suppressed) return;
    if (visibleKey !== null) {
      if (visibleKey !== target.key) show(target, true);
      return;
    }
    if (waiting?.key === target.key) return;
    stopWaiting();
    waiting = { key: target.key, timer: setTimer(() => { waiting = null; show(target, false); }, delayMs) };
  }

  function leave() {
    stopWaiting();
    if (visibleKey === null) return;
    visibleKey = null;
    onHide();
  }

  function suppress(value) {
    suppressed = value;
    if (value) leave();
  }

  return { point, leave, suppress };
}
