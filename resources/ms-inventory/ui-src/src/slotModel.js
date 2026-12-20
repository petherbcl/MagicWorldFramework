// Pure rules behind the slot, the counters and the weight meter (handoff 4.2, 4.4, 4.5). No window, no React.
import { GEAR_SLOTS } from "./contract.js";
import { fmtKg, fmtNum } from "./format.js";

// ---- Durability (handoff 4.5): > 50 % plain, <= 50 % wide hatch, <= 20 % fine hatch, 0 broken --------------------------------------
export function durabilityOf(row) {
  const value = row?.metadata?.durability;
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}
export const durLevel = value => value == null ? null : value <= 0 ? "broken" : value <= 20 ? "low" : value <= 50 ? "worn" : "ok";

// The wax seal marks a unit that carries data of its own ("único / tem metadata"). Durability and the worn-state block are bookkeeping
// of every gear piece, not identity, so they do not count.
export function hasSeal(row) {
  const metadata = row?.metadata;
  if (!metadata || typeof metadata !== "object") return false;
  return Object.keys(metadata).some(key => key !== "durability" && key !== "gear");
}

// ---- Accessible label of a slot (handoff 4.5 table) ------------------------------------------------------------------------------------
// `caption` is the pt-PT name of an equipment slot ("Cabeça"); without it the position is "slot 9 de 50".
// Colour is never the only cue: every state that changes the look also changes the label.
export function slotLabel({ row, def, position, total, caption, equipped = false, ui }) {
  const where = caption ? `ranhura ${caption}` : `slot ${position} de ${total}`;
  const states = [];
  if (ui?.pending) states.push("a aguardar o servidor");
  if (ui?.refused) states.push("recusado");
  if (ui?.using) states.push("em uso");
  if (ui?.carrying) states.push("a ser transportado");
  if (!row) return [where, "vazio", ...states].join(", ");
  const parts = [def?.label ?? "Item desconhecido"];
  if (row.count > 1) parts.push(`${fmtNum(row.count)} unidades`);
  const dur = durabilityOf(row);
  const level = durLevel(dur);
  if (level === "broken") parts.push("partido");
  else if (level) parts.push(`durabilidade ${Math.round(dur)} %`);
  if (hasSeal(row)) parts.push("único");
  if (equipped) parts.push("equipado");
  parts.push(...states, where);
  return parts.join(", ");
}

// ---- Counters: worn gear is outside the slots and the weight (handoff 4.4, decision 3) -----------------------------------------------
// `items` is the `items` array of one inventory (rows with `slot`); the worn pieces live in `equipment`, a different object, so they
// cannot be counted here by construction.
export const occupiedSlots = items => items.length;
export const slotsText = (items, total) => `${fmtNum(occupiedSlots(items))} de ${fmtNum(total)} slots ocupados`;
// Grams. `catalog` is a Map name -> definition; an unknown item weighs 0 (the server does the real arithmetic).
export function carriedWeight(items, catalog) {
  let total = 0;
  for (const row of items) total += (Number(catalog.get(row.name)?.weight) || 0) * (Number(row.count) || 0);
  return total;
}

// A piece can only go in the slot its catalog row names (`gearSlot`); both the slot names and this check come from the contract constant.
export const gearSlotOf = def => GEAR_SLOTS.includes(def?.gearSlot) ? def.gearSlot : null;
export const canWearIn = (def, slot) => gearSlotOf(def) === slot;

// ---- Weight meter (handoff 4.2): normal, >= 90 % "Perto do limite", full "Cheio" ------------------------------------------------------
export const NEAR_LIMIT_PERCENT = 90;
export const WEIGHT_WORDS = Object.freeze({ near: "Perto do limite", full: "Cheio" });

// `max` null means no limit (the Ground): always "ok". Integer arithmetic, so 27 000 of 30 000 g is exactly 90 %.
export function weightState(weight, max) {
  if (max == null) return "ok";
  if (weight >= max) return "full";
  return weight * 100 >= max * NEAR_LIMIT_PERCENT ? "near" : "ok";
}
export const weightRatio = (weight, max) => max > 0 ? Math.min(1, Math.max(0, weight / max)) : 1;

export function weightValueText(weight, max) {
  if (max == null) return `${fmtKg(weight)} (sem limite)`;
  const state = weightState(weight, max);
  return `${fmtKg(Math.min(weight, max))} de ${fmtKg(max)}${state === "ok" ? "" : `, ${WEIGHT_WORDS[state].toLowerCase()}`}`;
}

// The line under the bar. Null when there is nothing to say.
export function limitMessage(weight, max) {
  const state = weightState(weight, max);
  if (state === "full") return { state, lead: "Peso máximo atingido.", text: "Larga ou guarda algo para conseguires apanhar mais." };
  if (state === "near") return { state, lead: "Perto do limite.", text: `Restam ${fmtKg(max - weight)}.` };
  return null;
}
