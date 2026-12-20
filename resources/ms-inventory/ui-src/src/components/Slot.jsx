import { memo } from "react";
import "./grid.css";
import { ItemIcon } from "./ItemIcon.jsx";
import { Glyph } from "./SlotGlyphs.jsx";
import { fmtNum } from "../format.js";
import { useRenderCount } from "../renderCount.js";
import { durabilityOf, durLevel, hasSeal, slotLabel } from "../slotModel.js";

// One cell of a grid (handoff 4.5). Memoized: it re-renders only when its own row, definition, tab stop or `ui` change, never on a
// pointer move (hover, active and focus are CSS pseudo-classes). Stable keys: `p:3` / `s:0` / `e:Head` (set by the grid).
//
// `ui` is the transient state of this slot, owned by the stage / controllers and kept by identity (a new object only when it changes):
//   { pending, refused, shaking, using, carrying, dragging, target: "ok" | "bad", glyph: "move" | "merge" | "swap",
//     force: "hover" | "active" | "focus" }
// `force` exists only so dev:ui can show hover / active / focus side by side; the game never sets it (it uses the real pseudo-classes).
function SlotView({ k, inv, slot, position, total, row, def, tabbable, ui, caption, ghost, equipped = false }) {
  useRenderCount("Slot");
  const dur = row ? durabilityOf(row) : null;
  const level = durLevel(dur);
  const worn = equipped && !!row;
  const classes = ["inv-slot"];
  if (level === "broken") classes.push("is-broken");
  if (worn) classes.push("is-equipped");
  if (ui) {
    if (ui.dragging) classes.push("is-dragging");
    if (ui.target === "ok") classes.push("is-target-ok");
    else if (ui.target === "bad") classes.push("is-target-bad");
    if (ui.pending) classes.push("is-pending");
    if (ui.refused) classes.push("is-refused");
    if (ui.shaking) classes.push("is-shaking");
    if (ui.using) classes.push("is-using");
    if (ui.carrying) classes.push("is-carrying");
    if (ui.force) classes.push(`is-${ui.force}`);
  }
  const badge = ui?.pending ? "spinner" : ui?.refused ? "noentry" : ui?.using ? "hourglass" : worn ? "check" : null;
  const dropGlyph = ui?.target === "ok" ? (ui.glyph ?? "move") : ui?.target === "bad" ? "noentry" : null;
  return (
    <div
      className={classes.join(" ")}
      role="gridcell"
      tabIndex={tabbable ? 0 : -1}
      aria-label={slotLabel({ row, def, position, total, caption, equipped: worn, ui })}
      data-k={k}
      data-inv={inv}
      data-slot={slot}
      data-empty={row ? undefined : ""}
    >
      {row ? <ItemIcon image={def?.image} className="inv-slot__icon" /> : ghost ? <Glyph name={ghost} className="inv-slot__ghost" /> : null}
      {row && hasSeal(row) ? <span className="inv-slot__mark"><Glyph name="seal" /></span> : null}
      {level === "broken" ? <span className="inv-slot__crack"><Glyph name="crack" /></span> : null}
      {level ? <span className="inv-slot__dur" data-level={level} style={{ "--d": dur / 100 }}><i /></span> : null}
      {row && row.count > 1 ? <span className="inv-slot__qty">{fmtNum(row.count)}</span> : null}
      <span className="inv-slot__badge">{badge ? <Glyph name={badge} /> : null}</span>
      <span className="inv-slot__drop"><span>{dropGlyph ? <Glyph name={dropGlyph} /> : null}</span></span>
    </div>
  );
}

export const Slot = memo(SlotView);
