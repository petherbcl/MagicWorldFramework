import { memo, useMemo } from "react";
import { CellGrid } from "./CellGrid.jsx";
import { useRenderCount } from "../renderCount.js";

// Grid of the player or the secondary inventory (handoff 4.2, 4.3): `slots` fixed cells (6 columns, never a horizontal scroll), the
// rows of `items` placed by their 1-based `slot`. Stable keys `p:<slot>` / `s:<slot>`.
//   items    the `items` array of the inventory ({ slot, name, count, metadata }); worn gear is not in it (it lives in `equipment`)
//   catalog  Map name -> catalog definition (an unknown name shows "Item desconhecido" and the placeholder icon)
//   ui       { [key]: slot ui state } (see Slot.jsx), kept by identity by the owner
// The component is memoized and has no pointer handler: moving the pointer re-renders neither the grid nor any slot.
// Extra props (disabled, loading, carrying, onIntent, rowVariant, ref, and the pointer handlers of the drag story) go to CellGrid.
export const ItemGrid = memo(function ItemGrid({ inv = "player", title, slots, items, catalog, ui, label, cols = 6, loading = false, ...rest }) {
  useRenderCount(`ItemGrid:${inv}`);
  const prefix = inv === "secondary" ? "s" : "p";
  const bySlot = useMemo(() => new Map(items.map(row => [row.slot, row])), [items]);
  const cells = useMemo(() => Array.from({ length: slots }, (_, index) => {
    const slot = index + 1;
    const row = loading ? null : bySlot.get(slot) ?? null;
    return { k: `${prefix}:${slot}`, slot, position: slot, row, def: row ? catalog.get(row.name) ?? null : null };
  }), [slots, bySlot, catalog, loading, prefix]);
  const name = label ?? (inv === "player" || !title ? `O teu inventário, ${slots} slots` : `${title}, ${slots} slots`);
  return <CellGrid inv={inv} cells={cells} total={slots} cols={cols} label={name} className="inv-grid" ui={ui} loading={loading} {...rest} />;
});
