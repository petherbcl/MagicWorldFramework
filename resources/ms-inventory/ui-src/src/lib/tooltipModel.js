// The content of the slot tooltip, in the order of handoff 4.6 (STORY-07.05). Pure module.
// Only what has a pt-PT text is shown: metadata keys without a caption and trait ids are never printed raw.
import { GEAR_SLOT_LABELS } from "../contract.js";
import { fmtKg, fmtNum } from "../format.js";
import { durabilityOf, durLevel, gearSlotOf, hasSeal } from "../slotModel.js";

// D28: written out, and only when the item has a rarity.
export const RARITY_WORDS = Object.freeze({ common: "Comum", uncommon: "Invulgar", rare: "Raro", legendary: "Lendário" });
// Developer-written (the handoff has no words for the wire kinds), to be reviewed in STORY-07.10.
const KIND_WORDS = Object.freeze({ item: "Item", currency: "Moeda", gear: "Equipamento", tool: "Ferramenta", mount: "Montada", container: "Contentor" });
const DURABILITY_WORDS = Object.freeze({ worn: "gasta", low: "muito gasta", broken: "partido" });
const METADATA_CAPTIONS = Object.freeze([
  { key: "signedBy", label: "Assinada por" },
  { key: "serial", label: "Nº de série" },
  { key: "text", label: "Texto", long: true },
]);

const own = (table, key) => (typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : null);
const textOr = (value, fallback) => (typeof value === "string" && value !== "" ? value : fallback);

function itemPairs(row, def) {
  const pairs = [];
  if (def) {
    const several = row.count > 1;
    pairs.push({ label: "Peso", value: `${fmtKg(def.weight)}${several ? " cada" : ""}` });
    if (several) pairs.push({ label: "Peso total", value: fmtKg(def.weight * row.count) }, { label: "Quantidade", value: fmtNum(row.count) });
  }
  for (const { key, label, long } of METADATA_CAPTIONS) {
    const value = row.metadata?.[key];
    if (typeof value === "string" || typeof value === "number") pairs.push({ label, value: String(value), long: long === true });
  }
  return pairs;
}

function gearSection(row, def) {
  const slot = def?.kind === "gear" ? gearSlotOf(def) : null;
  const stats = row.metadata?.gear?.stats;
  if (!slot || !stats || typeof stats !== "object") return null;
  const num = field => Number(stats[field]) || 0;
  const rows = [
    { label: "Nível", value: fmtNum(num("level")) },
    { label: "Ataque", value: fmtNum(num("offense")) },
    { label: "Defesa", value: fmtNum(num("defense")) },
  ];
  if (num("cooldown") > 0) rows.push({ label: "Recarga", value: `−${fmtNum(num("cooldown"))} %`, up: true });
  return { title: `Equipamento · ${GEAR_SLOT_LABELS[slot]}`, rows };
}

// Only what a double click does from where the item is (moveController.activate): nothing extra in the secondary inventory.
function doubleClickVerb(inv, def) {
  if (inv === "equipment") return "desequipar";
  if (inv !== "player") return null;
  if (def?.kind === "gear") return "equipar";
  if (def?.kind === "container") return "abrir";
  return def?.usable ? "usar" : null;
}

// row: { name, count, metadata }; def: the catalog definition or null. No footer hints while offline.
export function tooltipModel({ row, def, inv, offline = false }) {
  const level = durLevel(durabilityOf(row));
  const percent = level ? Math.round(durabilityOf(row)) : null;
  const rarityWord = own(RARITY_WORDS, def?.rarity);
  const tags = [];
  if (inv === "equipment") tags.push({ id: "equipped", glyph: "check", text: "Equipado" });
  if (hasSeal(row)) tags.push({ id: "unique", glyph: "seal", text: "Único" });
  if (level === "broken") tags.push({ id: "broken", glyph: "crack", text: "Partido" });
  const verb = doubleClickVerb(inv, def);
  return {
    kind: own(KIND_WORDS, def?.kind),
    rarity: rarityWord ? { id: def.rarity, word: rarityWord } : null,
    name: textOr(row.metadata?.label, def?.label ?? "Item desconhecido"),
    tags,
    description: textOr(row.metadata?.description, def?.description ?? null),
    pairs: itemPairs(row, def),
    durability: level
      ? { level, ratio: durabilityOf(row) / 100, text: `${percent} %${DURABILITY_WORDS[level] ? ` · ${DURABILITY_WORDS[level]}` : ""}` }
      : null,
    gear: gearSection(row, def),
    footer: offline ? null : `${verb ? `Duplo clique: ${verb} · ` : ""}Botão direito: ações`,
  };
}
