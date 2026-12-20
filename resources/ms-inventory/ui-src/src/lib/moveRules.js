// Pure rules of a move (STORY-07.04; handoff 4.4 and 5). No window, no React.
//
// Everything here is UX only: it paints the target glyph, refuses what the server would certainly refuse and draws the optimistic state.
// The server stays the authority on every request that is sent (server/container.js moveItem is the model these rules mirror).
//
// A `ref` is { inv: "player" | "secondary" | "equipment", slot } (the wire shape of `move`). A `view` is the `opened` snapshot:
// { player: { items, equipment, slots, maxWeight, rev }, secondary: { key, kind, items, slots, maxWeight, rev } | null }.
// A `change` is { inv, slot, item } with `item` null for an emptied slot (the shape of one entry of an `update`).
import { localMessage, reasonMessage } from "../reasons.js";
import { fmtKg, fmtNum } from "../format.js";
import { canWearIn, carriedWeight, gearSlotOf } from "../slotModel.js";

const PREFIX = Object.freeze({ player: "p", secondary: "s", equipment: "e" });
const NONE = new Set();

export const keyOf = ref => `${PREFIX[ref.inv]}:${ref.slot}`;

export function rowAt(view, ref) {
  if (!view) return null;
  if (ref.inv === "equipment") {
    const equipment = view.player.equipment;
    const piece = equipment && Object.hasOwn(equipment, ref.slot) ? equipment[ref.slot] : null;
    return piece ? { slot: ref.slot, name: piece.name, count: 1, metadata: piece.metadata } : null;
  }
  return view[ref.inv]?.items.find(row => row.slot === ref.slot) ?? null;
}

export const stackable = def => !!def && def.stack === true && def.kind !== "gear" && def.kind !== "container";

export function sameMetadata(a, b) {
  if (a === b) return true;
  const left = a ?? {}, right = b ?? {};
  if (typeof left !== "object" || typeof right !== "object") return left === right;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameMetadata(left[key], right[key]));
}

// The snapshot with `changes` on top. Untouched inventories (and rows) keep their identity, so their memoized slots do not re-render.
export function applyChanges(snapshot, changes) {
  if (!snapshot || changes.length === 0) return snapshot;
  let { player, secondary } = snapshot;
  for (const inv of ["player", "secondary"]) {
    const base = inv === "player" ? player : secondary;
    const own = changes.filter(change => change.inv === inv);
    if (!base || own.length === 0) continue;
    const bySlot = new Map(base.items.map(row => [row.slot, row]));
    for (const { slot, item } of own) { if (item) bySlot.set(slot, { slot, ...item }); else bySlot.delete(slot); }
    const next = { ...base, items: [...bySlot.values()].sort((a, b) => a.slot - b.slot) };
    if (inv === "player") player = next; else secondary = next;
  }
  const worn = changes.filter(change => change.inv === "equipment");
  if (worn.length > 0) {
    const equipment = { ...player.equipment };
    for (const { slot, item } of worn) { if (item) equipment[slot] = item; else delete equipment[slot]; }
    player = { ...player, equipment };
  }
  return { ...snapshot, player, secondary };
}

// The two slot changes of an accepted move of `amount` units.
function planChanges(view, from, to, amount, op) {
  const src = rowAt(view, from);
  const dst = rowAt(view, to);
  const shaped = (inv, row, count) => (inv === "equipment" ? { name: row.name, metadata: row.metadata } : { name: row.name, count, metadata: row.metadata });
  const rest = src.count - amount;
  const kept = rest > 0 ? shaped(from.inv, src, rest) : null;
  let there, here;
  if (op === "merge") { there = shaped(to.inv, dst, dst.count + amount); here = kept; }
  else { there = shaped(to.inv, src, amount); here = dst ? shaped(from.inv, dst, dst.count) : kept; }
  return [{ inv: to.inv, slot: to.slot, item: there }, { inv: from.inv, slot: from.slot, item: here }];
}

// A container item can never go into the inventory it opens.
const isOpenContainer = (view, row) => view.secondary?.kind === "container" && typeof row?.metadata?.container === "string"
  && view.secondary.key === `container:${row.metadata.container}`;

// Both sides of a swap count: only an inventory with a limit that gains weight can refuse (worn gear weighs nothing).
function weightRefusal(view, catalog, to, changes) {
  const after = applyChanges(view, changes);
  for (const inv of ["player", "secondary"]) {
    const base = view[inv];
    if (!base || base.maxWeight == null || !changes.some(change => change.inv === inv)) continue;
    const before = carriedWeight(base.items, catalog);
    const total = carriedWeight(after[inv].items, catalog);
    if (total <= base.maxWeight || total <= before) continue;
    const ctx = { after: fmtKg(total), max: fmtKg(base.maxWeight) };
    if (inv === "player") return reasonMessage("WEIGHT", ctx);
    return localMessage(inv === to.inv ? "weightTarget" : "weightSource", ctx);
  }
  return null;
}

const refusal = why => ({ ok: false, why });
const SAME = Object.freeze({ ok: false, same: true });

// { ok: false, same: true }                     nothing to do (same slot, or nothing at the source)
// { ok: false, why }                            refused locally: `why` is a message of reasons.js, nothing is sent
// { ok: true, op, count, changes }              op: "move" | "merge" | "swap" | "equip" | "unequip"
// `split` asks for fewer units than the row holds; without `count` the weight is checked for one unit (the dialog checks again with
// the chosen quantity).
export function checkMove({ view, catalog, from, to, count, split = false, offline = false, secondaryReady = true, pending = NONE }) {
  const fromKey = keyOf(from), toKey = keyOf(to);
  const src = rowAt(view, from);
  if (fromKey === toKey || !src) return SAME;
  if (offline) return refusal(reasonMessage("OFFLINE"));
  if ((from.inv === "secondary" || to.inv === "secondary") && (!view.secondary || !secondaryReady)) return refusal(localMessage("closed"));
  if (pending.has(fromKey) || pending.has(toKey)) return refusal(localMessage("pending"));
  const def = catalog.get(src.name) ?? null;
  const dst = rowAt(view, to);
  if (to.inv === "equipment") {
    if (!canWearIn(def, to.slot)) return refusal(reasonMessage("WRONG_SLOT", { slot: to.slot }));
    if (from.inv === "secondary") return refusal(localMessage("passFirst"));
  }
  const worn = from.inv === "equipment" || to.inv === "equipment";
  if (from.inv === "equipment") {
    if (to.inv === "secondary") return refusal(localMessage("passFirst"));
    if (dst && gearSlotOf(catalog.get(dst.name)) !== from.slot) return refusal(localMessage("unequipOccupied"));
  }
  if (split && worn) return refusal(localMessage("noSplitGear"));
  if (split && (!stackable(def) || src.count < 2)) return refusal(localMessage("splitTooFew"));
  if (to.inv === "secondary" && isOpenContainer(view, src)) return refusal(localMessage("selfContainer"));

  let op = "move";
  if (to.inv === "equipment") op = "equip";
  else if (from.inv === "equipment") op = "unequip";
  else if (dst) op = dst.name === src.name && stackable(def) && sameMetadata(src.metadata, dst.metadata) ? "merge" : "swap";
  if (split && op === "swap") return refusal(localMessage("splitOccupied"));
  if (op === "swap" && from.inv === "secondary" && isOpenContainer(view, dst)) return refusal(localMessage("selfContainer"));

  const amount = count ?? (split ? 1 : src.count);
  const changes = planChanges(view, from, to, amount, op);
  const heavy = weightRefusal(view, catalog, to, changes);
  return heavy ? refusal(heavy) : { ok: true, op, count: amount, changes };
}

// Ctrl+click / Ctrl+Enter (handoff 5): player -> secondary, secondary and equipment -> player; the first equal stack, else the first
// free slot. Returns { to } or { why }.
export function quickTarget({ view, catalog, from, pending = NONE, secondaryReady = true }) {
  const src = rowAt(view, from);
  if (!src) return SAME;
  const inv = from.inv === "player" ? "secondary" : "player";
  if (inv === "secondary" && (!view.secondary || !secondaryReady)) return refusal(localMessage("closed"));
  const target = view[inv];
  const def = catalog.get(src.name) ?? null;
  const free = slot => !pending.has(keyOf({ inv, slot }));
  if (stackable(def)) {
    const match = target.items.filter(row => row.name === src.name && sameMetadata(row.metadata, src.metadata) && free(row.slot))
      .sort((a, b) => a.slot - b.slot)[0];
    if (match) return { to: { inv, slot: match.slot } };
  }
  const taken = new Set(target.items.map(row => row.slot));
  for (let slot = 1; slot <= target.slots; slot += 1) if (!taken.has(slot) && free(slot)) return { to: { inv, slot } };
  if (from.inv === "equipment") return refusal(localMessage("noRoomForPiece"));
  return refusal(reasonMessage("NO_SPACE", { side: inv === "secondary" ? "other" : undefined }));
}

// The fields of the `move` message without `reqId`. `rev` is the source inventory's; `toRev` (the destination `rev` shown to the player)
// is sent only between two different inventories: player and equipment share one `rev`.
export function moveRequest(view, from, to, count) {
  const revOf = ref => (ref.inv === "secondary" ? view.secondary.rev : view.player.rev);
  const request = { from: { inv: from.inv, slot: from.slot }, to: { inv: to.inv, slot: to.slot }, count, rev: revOf(from) };
  if ((from.inv === "secondary") !== (to.inv === "secondary")) request.toRev = revOf(to);
  return request;
}

// The footer text of an accepted move (handoff 5). The handoff has no text for a move inside one inventory (reviewed in STORY-07.10).
export function successText({ from, to, count, label, secondaryKind }) {
  if (to.inv === "equipment") return `Equipaste ${label}.`;
  if (from.inv === "equipment") return `Desequipaste ${label}.`;
  const amount = `${fmtNum(count)} x ${label}`;
  if (from.inv === to.inv) return `Moveste ${amount}.`;
  const ground = secondaryKind === "ground";
  if (to.inv === "secondary") return ground ? `Largaste ${amount} no chão.` : `Guardaste ${amount}.`;
  return ground ? `Apanhaste ${amount}.` : `Tiraste ${amount}.`;
}
