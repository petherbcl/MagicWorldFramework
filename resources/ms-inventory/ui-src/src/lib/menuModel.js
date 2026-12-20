// What the context menu of a slot offers and how its keyboard behaves (STORY-07.05; handoff 4.7). Pure module.
//
// Everything here is UX only: a disabled entry spares a request the server would refuse; the server stays the authority.
// `use`, `give` and `action` act on the player inventory (contract.js), so they are disabled for the other two inventories.
import { stackable } from "./moveRules.js";
import { durabilityOf, durLevel } from "../slotModel.js";
import { MENU_MAX_EXTRA } from "../tokens.js";

// Handoff 4.7, "Motivos usados".
export const MENU_REASONS = Object.freeze({
  offline: "Sem ligação ao servidor.",
  notMine: "Passa-o primeiro para o teu inventário.",
  giveNotMine: "Só podes dar itens do teu inventário.",
  dropNotMine: "Só podes largar itens do teu inventário.",
  onGround: "Já está no chão.",
  broken: "Está partido. Repara-o primeiro.",
  tooFew: "Precisas de pelo menos 2 unidades.",
  alreadyOpen: "Já está aberta à direita.",
  usingThis: "Já o estás a usar. Cancela na barra em baixo.",
  usingOther: "Já estás a usar outro item.",
});

const DOUBLE_CLICK = "Duplo clique";
const isOpen = (secondary, row) => typeof row.metadata?.container === "string" && secondary?.key === `container:${row.metadata.container}`;

// ref: { inv, slot }; row / def: the item and its catalog definition (null when unknown); secondary: { key, kind } | null;
// using: the key ("p:3") of the slot whose use is running, or null.
// Returns entries { key, id, label, icon, shortcut?, actionId?, reason: string | null } and one { separator: true } before the extras.
export function menuEntries({ ref, row, def, secondary = null, offline = false, using = null }) {
  const mine = ref.inv === "player";
  const worn = ref.inv === "equipment";
  const off = offline ? MENU_REASONS.offline : null;
  const entries = [];
  const add = (id, label, icon, reason, extra) => entries.push({ key: id, id, label, icon, reason, ...extra });

  // The catalog carries no per-item verb ("Beber", "Montar"), so the label is the generic «Usar» (open point for the Architect).
  if (def?.usable && !worn) {
    const busy = using === null ? null : using === `p:${ref.slot}` ? MENU_REASONS.usingThis : MENU_REASONS.usingOther;
    const broken = durLevel(durabilityOf(row)) === "broken" ? MENU_REASONS.broken : null;
    add("use", "Usar", "use", off || (mine ? null : MENU_REASONS.notMine) || broken || busy, { shortcut: DOUBLE_CLICK });
  }
  if (worn) add("unequip", "Desequipar", "unequip", off, { shortcut: DOUBLE_CLICK });
  else if (def?.kind === "gear") add("equip", "Equipar", "equip", off || (mine ? null : MENU_REASONS.notMine), { shortcut: DOUBLE_CLICK });
  if (def?.kind === "container" && !worn) {
    const open = isOpen(secondary, row) ? MENU_REASONS.alreadyOpen : null;
    add("open", "Abrir", "open", off || (mine ? null : MENU_REASONS.notMine) || open, { shortcut: DOUBLE_CLICK });
  }
  if (stackable(def) && !worn) add("split", "Dividir…", "split", off || (row.count < 2 ? MENU_REASONS.tooFew : null), { shortcut: "Shift + arrastar" });
  if (!worn) add("give", "Dar…", "give", off || (mine ? null : MENU_REASONS.giveNotMine));
  const dropRefusal = mine ? null : worn ? MENU_REASONS.notMine : secondary?.kind === "ground" ? MENU_REASONS.onGround : MENU_REASONS.dropNotMine;
  add("drop", "Largar…", "drop", off || dropRefusal);

  const extras = (def?.actions ?? []).slice(0, MENU_MAX_EXTRA);
  if (extras.length > 0) entries.push({ key: "separator", separator: true });
  for (const action of extras) {
    entries.push({
      key: `action:${action.id}`, id: "action", actionId: action.id, label: action.label, icon: "extra",
      reason: off || (mine ? null : MENU_REASONS.notMine),
    });
  }
  return entries;
}

const fold = text => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

// First entry starting with `letter` after `index`, wrapping; -1 when none does.
function typeahead(letter, index, labels) {
  const wanted = fold(letter);
  for (let step = 1; step <= labels.length; step += 1) {
    const next = (index + step + labels.length) % labels.length;
    if (fold(labels[next]).startsWith(wanted)) return next;
  }
  return -1;
}

// The keyboard model, on `event.key` only. `index`: the focused entry; `labels`: the entries without the separator, disabled ones
// included (they are focusable). `openKey` closes the whole inventory (handoff 6), so it is never taken by the typeahead.
// Returns { type: "focus", index } | { type: "close" } | { type: "tab" } | null. Enter and Space are the buttons' own activation.
export function menuKey(key, mods, { index, labels, openKey }) {
  if (mods?.ctrl || mods?.alt || mods?.meta || labels.length === 0) return null;
  const focus = next => ({ type: "focus", index: (next + labels.length) % labels.length });
  switch (key) {
    case "ArrowDown": return focus(index + 1);
    case "ArrowUp": return focus(index < 0 ? labels.length - 1 : index - 1);
    case "Home": return focus(0);
    case "End": return focus(labels.length - 1);
    case "Escape": return { type: "close" };
    case "Tab": return { type: "tab" };
    default: {
      if (key.length !== 1 || !/\S/.test(key) || key.toLowerCase() === openKey?.toLowerCase()) return null;
      const found = typeahead(key, index, labels);
      return found < 0 ? null : { type: "focus", index: found };
    }
  }
}
