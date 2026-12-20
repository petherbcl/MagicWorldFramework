import { memo, useMemo } from "react";
import { CellGrid } from "./CellGrid.jsx";
import { HoodToggle } from "./HoodToggle.jsx";
import { GEAR_SLOT_LABELS, GEAR_SLOT_ORDER } from "../bridge.js";
import { useRenderCount } from "../renderCount.js";

// Equipment grid of handoff 4.4: exactly six slots in a 2 x 3 grid, in the order and with the pt-PT names of the contract constant
// (Cabeça, Rosto, Pescoço, Fato, Costas, Mãos). There is no Extra slot, hidden or not (ruling 4.13-1): the cells are built from
// GEAR_SLOT_ORDER, never from the keys of the payload, so a key outside the six ("Extra1", "__proto__") is ignored and never throws.
// Any slot may be empty (a body without clothes is valid); an empty slot is an ordinary state with the silhouette of its piece.
// Worn gear is outside the slots and the weight (decision 3), so nothing here feeds those counters.
//   equipment  { <GearSlot>: { name, metadata } }   catalog  Map name -> definition   ui  { [`e:<slot>`]: slot ui state }
export const GEAR_GHOST = Object.freeze({ Head: "s-head", Face: "s-face", Neck: "s-neck", Outfit: "s-outfit", Back: "s-back", Hand: "s-hands" });

const wornPiece = (equipment, slot) => {
  const piece = equipment && Object.hasOwn(equipment, slot) ? equipment[slot] : null;
  return piece && typeof piece === "object" && typeof piece.name === "string" ? piece : null;
};

// The hood toggle (STORY-07.12) sits under the grid; `onNotice` feeds the footer with its result.
export const EquipmentGrid = memo(function EquipmentGrid({ equipment, catalog, ui, label = "Equipamento", loading = false, disabled = false, onNotice, ...rest }) {
  useRenderCount("EquipmentGrid");
  const cells = useMemo(() => GEAR_SLOT_ORDER.map((slot, index) => {
    const row = loading ? null : wornPiece(equipment, slot);
    return {
      k: `e:${slot}`, slot, position: index + 1, row, def: row ? catalog.get(row.name) ?? null : null,
      caption: GEAR_SLOT_LABELS[slot], ghost: GEAR_GHOST[slot], equipped: !!row,
    };
  }), [equipment, catalog, loading]);
  return (
    <>
      <CellGrid inv="equipment" cells={cells} total={GEAR_SLOT_ORDER.length} cols={2} label={label} className="inv-equip__grid" ui={ui} loading={loading} disabled={disabled} {...rest} />
      <HoodToggle equipment={equipment} catalog={catalog} loading={loading} disabled={disabled} onNotice={onNotice} />
    </>
  );
});
