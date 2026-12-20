import { useCallback, useImperativeHandle, useRef, useState } from "react";
import { Slot } from "./Slot.jsx";
import { GRID_ROW_VARIANT, rowClass } from "./gridMarkup.js";
import { keyIntent, navTarget } from "../gridNav.js";
import { useRenderCount } from "../renderCount.js";

// The grid shell shared by ItemGrid (player / secondary) and EquipmentGrid: ARIA grid / row / gridcell markup, the roving tabindex
// (one Tab stop per grid, the grid remembers the last slot) and the keyboard model of handoff section 6 (gridNav.js, `event.key` only).
//
// `cells`: [{ k, slot, position, row, def, caption?, ghost?, equipped? }] in reading order, `k` the stable key (`p:3`, `s:0`, `e:Head`).
// Focus stays on the same slot after a re-render because the cells keep their key (React reuses the DOM node); the tab stop is state
// (`activeKey`) and falls back to the first cell when its slot no longer exists.
//
// The grid never decides what Enter, Space or Escape do: it reports an intent to `onIntent({ type, split?, inv, key, slot, occupied,
// element })` (type: "menu" | "pick" | "drop" | "quick" | "escape"). The owner returns true when it consumed the key (then
// preventDefault + stopPropagation); otherwise the key bubbles, so Escape and the open key reach the stage.
// Pointer handling (drag, menu by mouse, tooltip) is added by the owner through the extra props, which land on the grid element.
export function CellGrid({
  ref, inv, cells, total, cols, label, className, disabled = false, loading = false, carrying = false, ui, onIntent,
  rowVariant = GRID_ROW_VARIANT, ...rest
}) {
  useRenderCount(`CellGrid:${inv}`);
  const rootRef = useRef(null);
  const [activeKey, setActiveKey] = useState(null);
  const tabKey = cells.some(cell => cell.k === activeKey) ? activeKey : cells[0]?.k ?? null;

  const focusCell = useCallback(key => {
    const el = rootRef.current?.querySelector(`[role="gridcell"][data-k="${key}"]`);
    if (!el) return false;
    setActiveKey(key);
    el.focus();
    return true;
  }, []);

  // `focus(key?)`: for the stage, to put the focus on the last active slot when the inventory opens or a menu / dialog returns it.
  useImperativeHandle(ref, () => ({ focus: key => focusCell(key ?? tabKey), get activeKey() { return tabKey; } }), [focusCell, tabKey]);

  const onFocus = event => {
    const key = event.target.getAttribute?.("role") === "gridcell" ? event.target.dataset.k : null;
    if (key) setActiveKey(key);
  };

  const onKeyDown = event => {
    const element = event.target.closest?.('[role="gridcell"]');
    if (!element || event.defaultPrevented) return;
    const index = cells.findIndex(cell => cell.k === element.dataset.k);
    if (index < 0) return;
    const key = event.key; // never the physical code: it arrives empty in this CEF (ruling 4.13-8)
    const mods = { ctrl: event.ctrlKey, shift: event.shiftKey, alt: event.altKey, meta: event.metaKey };

    const target = navTarget(key, mods, { index, cols, count: cells.length });
    if (target !== null) {
      event.preventDefault();
      if (target !== index) focusCell(cells[target].k);
      return;
    }

    const cell = cells[index];
    const occupied = !!cell.row;
    if (key === " " && !mods.ctrl && !mods.alt && !mods.meta) event.preventDefault(); // Space never scrolls the page
    const intent = keyIntent(key, mods, { carrying, occupied });
    if (!intent || !onIntent) return;
    const consumed = onIntent({ type: intent.type, split: intent.split === true, inv, key: cell.k, slot: cell.slot, occupied, element });
    if (consumed) { event.preventDefault(); event.stopPropagation(); }
  };

  const rows = [];
  for (let start = 0; start < cells.length; start += cols) rows.push(cells.slice(start, start + cols));

  const renderCell = cell => {
    const slot = (
      <Slot
        key={cell.k} k={cell.k} inv={inv} slot={cell.slot} position={cell.position} total={total}
        row={cell.row} def={cell.def} tabbable={cell.k === tabKey} ui={ui?.[cell.k]}
        caption={cell.caption} ghost={cell.ghost} equipped={cell.equipped}
      />
    );
    return cell.caption
      ? <div className="inv-eslot" key={cell.k}>{slot}<span className="inv-eslot__label" aria-hidden="true">{cell.caption}</span></div>
      : slot;
  };

  return (
    <div
      ref={rootRef}
      role="grid"
      className={`${className}${loading ? " is-loading" : ""}`}
      aria-label={label}
      aria-rowcount={rows.length}
      aria-colcount={cols}
      aria-disabled={disabled ? "true" : undefined}
      aria-busy={loading ? "true" : undefined}
      data-inv={inv}
      data-row-variant={rowVariant}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      {...rest}
    >
      {rows.map((row, index) => (
        <div key={index} role="row" className={rowClass(rowVariant)} aria-rowindex={index + 1}>{row.map(renderCell)}</div>
      ))}
    </div>
  );
}
