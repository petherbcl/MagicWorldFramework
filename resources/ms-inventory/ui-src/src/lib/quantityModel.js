// Pure rules and texts of the quantity and give dialogs (STORY-07.06; handoff 4.8, 4.9). No window, no React.
//
// `mode` is "split" | "give" | "drop"; `count` is the size of the stack the dialog acts on.
import { fmtKg, fmtMetres, fmtNum } from "../format.js";

export const QUANTITY_MODES = Object.freeze({
  split: Object.freeze({ title: "Dividir", confirm: "Dividir", field: "Quantidade para o novo monte", all: "Máximo" }),
  give: Object.freeze({ title: "Dar ao jogador mais próximo", confirm: "Dar", field: "Quantidade a dar", all: "Tudo" }),
  drop: Object.freeze({ title: "Largar", confirm: "Largar", field: "Quantidade a largar", all: "Tudo" }),
});

const halfOf = count => Math.max(1, Math.floor(count / 2));

export const minimumCount = mode => (mode === "split" ? 2 : 1);
// A split leaves at least one unit in the original stack.
export const quantityMax = (mode, count) => (mode === "split" ? count - 1 : count);
export const initialQuantity = (mode, count) => (mode === "split" ? halfOf(count) : count);
export const halfQuantity = (count, max) => Math.min(halfOf(count), max);
// One unit to give or drop: no quantity controls, only a confirmation.
export const isSingle = (mode, count) => mode !== "split" && count === 1;

// What the player typed -> { ok: true, n } or { ok: false, message }.
export function validateQuantity(raw, max) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return { ok: false, message: `Escreve um número inteiro entre 1 e ${fmtNum(max)}.` };
  const n = Number(text);
  if (n < 1) return { ok: false, message: "O mínimo é 1." };
  if (n > max) return { ok: false, message: `O máximo é ${fmtNum(max)}.` };
  return { ok: true, n };
}

export const fieldLabel = (mode, max) => `${QUANTITY_MODES[mode].field} (1 a ${fmtNum(max)})`;
// «Dividir 24», «Dar 2», «Largar 12»; without a valid quantity only the verb (`n` null).
export const confirmLabel = (mode, n) => (n === null ? QUANTITY_MODES[mode].confirm : `${QUANTITY_MODES[mode].confirm} ${fmtNum(n)}`);

// The summary line as [text, strong] segments, so the page builds it with text nodes only. `weight` is grams per unit.
export function summaryParts(mode, { n, count, label, weight }) {
  const amount = `${fmtNum(n)} x ${label}`;
  const grams = `(${fmtKg(weight * n)})`;
  if (mode === "split") return [["Novo monte: "], [fmtNum(n), true], [" · ficam "], [fmtNum(count - n), true], [" no original"]];
  if (mode === "give") return [["Entregas "], [amount, true], [` ${grams} ao `], ["jogador mais próximo", true]];
  return [["Largas "], [amount, true], [` ${grams} no chão`]];
}

// The hint under the give title; `distanceM` is the value of `give:peek`. Null when the server sent none.
export function distanceNote(distanceM) {
  const metres = fmtMetres(Number(distanceM) * 100);
  return metres ? `a cerca de ${metres}` : null;
}

export const giveSuccessText = (n, label) => `Deste ${fmtNum(n)} x ${label} ao jogador mais próximo.`;

// Focus trap: the index of the next control among `length`; `index` -1 means the focus is on none of them (the title).
export function trapStep(index, length, backwards) {
  if (length === 0) return -1;
  if (index < 0) return backwards ? length - 1 : 0;
  return (index + (backwards ? -1 : 1) + length) % length;
}
