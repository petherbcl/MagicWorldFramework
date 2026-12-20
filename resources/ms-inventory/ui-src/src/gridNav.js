// Keyboard model of the grids (handoff section 6, ruling 4.13-8). Pure module: no window, no DOM.
// Every comparison is on `event.key` ("ArrowUp", "Home", "Enter", " " for Space, "Escape", "ContextMenu", "F10"). `event.code` arrives
// empty in this CEF and is never read; the callers pass only `key` and the four modifier booleans.

// Index of the slot that gets the focus after `key`, or null when `key` is not a navigation key (the caller then lets it bubble).
// A move that would leave the grid returns the same index ("no wrap, at the edge it stays"); a partial last row clamps to its last slot.
//   Arrows: one slot. Home / End: start / end of the row. Ctrl+Home / Ctrl+End: first / last slot.
export function navTarget(key, mods, { index, cols, count }) {
  if (!(count > 0) || !(cols > 0) || mods?.alt || mods?.meta) return null;
  const row = Math.floor(index / cols);
  const rowStart = row * cols;
  const rowEnd = Math.min(count - 1, rowStart + cols - 1);
  switch (key) {
    case "ArrowLeft": case "ArrowRight": case "ArrowUp": case "ArrowDown": {
      if (mods?.ctrl || mods?.shift) return null;
      if (key === "ArrowLeft") return index > rowStart ? index - 1 : index;
      if (key === "ArrowRight") return index < rowEnd ? index + 1 : index;
      if (key === "ArrowUp") return row > 0 ? index - cols : index;
      if (index + cols < count) return index + cols;
      return row < Math.floor((count - 1) / cols) ? count - 1 : index;
    }
    case "Home": return mods?.shift ? null : mods?.ctrl ? 0 : rowStart;
    case "End": return mods?.shift ? null : mods?.ctrl ? count - 1 : rowEnd;
    default: return null;
  }
}

// What a key means on a slot, or null. The grid reports it to its owner as an intent; the owner (the stage and the controllers of
// STORY-07.04 / 07.05) decides what happens. `carrying`: a keyboard carry is active; `occupied`: the slot holds an item.
//   Enter / Menu / Shift+F10  menu (empty slot: nothing)        Space        pick up (empty slot: nothing)
//   Shift+Space               pick up to split                  Ctrl+Enter   quick move to the other side
//   while carrying: Space or Enter drop here                    Escape       reported always; the owner consumes it only when it has
//                                                               a layer to close (dialog, menu, carry), otherwise it bubbles to the stage.
export function keyIntent(key, mods, { carrying = false, occupied = false } = {}) {
  const ctrl = !!mods?.ctrl, shift = !!mods?.shift, other = !!mods?.alt || !!mods?.meta;
  if (other) return null;
  if (key === "Escape") return { type: "escape" };
  if (key === " ") {
    if (ctrl) return null;
    if (carrying) return { type: "drop" };
    return occupied ? { type: "pick", split: shift } : null;
  }
  if (key === "Enter") {
    if (shift) return null;
    if (carrying) return { type: "drop" };
    if (ctrl) return occupied ? { type: "quick" } : null;
    return occupied ? { type: "menu" } : null;
  }
  if (key === "ContextMenu" || (key === "F10" && shift && !ctrl)) return occupied ? { type: "menu" } : null;
  return null;
}
