import "./grid.css";
import { ItemIcon } from "./ItemIcon.jsx";
import { fmtNum } from "../format.js";

// The copy of a slot that follows the pointer (handoff 5). Decorative: the source slot keeps its place and its label, and the footer says
// what a drop would do. Its position is written by lib/dnd.js on `ref` with the individual `translate` property, never through React, so
// moving the pointer re-renders nothing. Render it outside the stage columns: it is `position: fixed`.
//   ghost  { image, count, size (px of the source slot), split } | null
export function DragGhost({ ref, ghost }) {
  if (!ghost) return null;
  return (
    <div ref={ref} className="inv-ghost" aria-hidden="true" style={{ "--ghost": `${ghost.size}px` }}>
      <ItemIcon image={ghost.image} className="inv-slot__icon" />
      {ghost.count > 1 ? <span className="inv-slot__qty">{fmtNum(ghost.count)}</span> : null}
      {ghost.split ? <span className="inv-ghost__tag">Dividir</span> : null}
    </div>
  );
}
