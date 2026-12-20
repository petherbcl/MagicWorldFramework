// The ARIA switch of the grids (ruling 4.13-9, handoff open point 10). One constant picks how the `row` elements are laid out:
//   "contents"     the rows are `display: contents` (no box); layout and focus were verified in game, the real accessibility tree was not.
//   "row-element"  the fallback of handoff point 10: the `row` role sits on a real grid row element (a subgrid spanning every column),
//                  never `display: contents`. Same geometry, same focus order.
// Flip GRID_ROW_VARIANT only if an accessibility check says so (STORY-07.10, 08.01 checklist). Every grid also takes a `rowVariant`
// prop (dev:ui renders both side by side).
export const ROW_VARIANTS = Object.freeze(["contents", "row-element"]);
export const GRID_ROW_VARIANT = "contents";
export const rowClass = variant => (variant === "row-element" ? "inv-row inv-row--element" : "inv-row");
