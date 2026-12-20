// Wire code -> pt-PT text (STORY-07.01, plan 4.12 ruling 1, handoff section 11). Pure module.
//
// The page owns the text of the wire codes of server/codes.js. It never shows the raw code and never shows free text that came from the
// client script or the server: a code this table does not know gets the one generic text, so the player never reads an English token.
// Texts are `{ title, lead, text, generic?, review? }`: `lead` is the bold opening of the handoff ("**O servidor recusou.** ..."), `title`
// the heading of a block that has its own title line («Ninguém por perto», «Baú fechado»), `text` the rest; `generic` marks the one
// developer-written text for codes the handoff has no text for, `review` marks every text that STORY-07.10
// (WebDesigner, in game) has to review because the handoff does not contain it.
//
// The page never receives the service codes that ruling 1 maps (TOO_HEAVY, REVISION_CONFLICT, SLOT_LOCKED, ACCESS_DENIED, TOO_FAR,
// ITEM_BROKEN, DATABASE_UNAVAILABLE, NOT_READY): they arrive as WEIGHT, STALE, CLOSED, BROKEN or OFFLINE. tools/check.mjs fails if the
// page sources spell one of them as a string literal.
import { fmtMetres } from "./format.js";

const GENERIC = Object.freeze({
  title: null,
  lead: "Não foi possível concluir.",
  text: "O servidor recusou o pedido. Tenta de novo.",
  generic: true,
  review: true,
});

// Written by the developer, reviewed in STORY-07.10 (the handoff has no text for them).
const NO_SLOT_GENERIC = Object.freeze({ text: "Essa peça não serve nessa ranhura.", review: true });
const CLOSED_GENERIC = Object.freeze({ lead: "Fechado pelo servidor.", text: "Volta a abrir o inventário.", review: true });

// Handoff 4.4: what each equipment slot accepts, for «A ranhura Cabeça só aceita peças de cabeça.».
const GEAR_SLOT_WHAT = Object.freeze({
  Head: ["Cabeça", "peças de cabeça"],
  Face: ["Rosto", "peças de rosto"],
  Neck: ["Pescoço", "peças de pescoço"],
  Outfit: ["Fato", "fatos"],
  Back: ["Costas", "capas e peças de costas"],
  Hand: ["Mãos", "luvas"],
});

// Handoff 4.3, "Fechado pelo servidor": the block that replaces a secondary grid, keyed by the secondary kind.
export const CLOSED_PANEL = Object.freeze({
  ground: Object.freeze({ title: "Chão indisponível", text: "Afastaste-te demasiado. Volta a abrir o inventário." }),
  stash: Object.freeze({ title: "Baú fechado", text: "O servidor fechou o baú: outro jogador está a usá-lo ou afastaste-te." }),
  container: Object.freeze({ title: "Mochila fechada", text: "A mochila já não está no teu inventário." }),
  search: Object.freeze({ title: "Revista terminada", text: "A revista terminou: o jogador afastou-se, morreu ou saiu do servidor." }),
});

// "até 3 m" from a catalog distance in cm, or "" when the catalog gave none (the text then simply omits the range).
const upTo = distanceCm => { const m = fmtMetres(distanceCm); return m ? `até ${m}` : ""; };

// One builder per wire code that has a handoff text. ctx (all optional, built by the component that shows the text):
//   after, max     already formatted weights for WEIGHT ("31,2 kg", "30,0 kg")
//   slot           a GEAR_SLOTS name for WRONG_SLOT
//   kind           secondary kind for CLOSED
//   context        "give" (default) | "search" for NO_TARGET and AMBIGUOUS_TARGET
//   distanceCm     catalog.distances.give / .search, for NO_TARGET (never a constant of the page)
//   side           "other" for NO_SPACE when the receiving inventory is the other panel
const BUILDERS = Object.freeze({
  OFFLINE: () => ({ lead: "Sem ligação ao servidor.", text: "O inventário está só de leitura." }),
  WEIGHT: ({ after, max }) => ({ text: after && max ? `Peso máximo excedido: ficarias com ${after} / ${max}.` : "Peso máximo excedido." }),
  NO_SPACE: ({ side }) => (side === "other"
    ? { lead: "Sem espaço", text: "do outro lado: não há slots livres." }
    : { lead: "Inventário cheio:", text: "não há slots livres." }),
  WRONG_SLOT: ({ slot }) => {
    const known = Object.prototype.hasOwnProperty.call(GEAR_SLOT_WHAT, slot) ? GEAR_SLOT_WHAT[slot] : null;
    return known ? { text: `A ranhura ${known[0]} só aceita ${known[1]}.` } : { ...NO_SLOT_GENERIC };
  },
  STALE: () => ({ lead: "O servidor recusou.", text: "O inventário mudou entretanto; o item voltou ao lugar." }),
  CLOSED: ({ kind }) => {
    const panel = Object.prototype.hasOwnProperty.call(CLOSED_PANEL, kind) ? CLOSED_PANEL[kind] : null;
    return panel ? { title: panel.title, text: panel.text } : { ...CLOSED_GENERIC };
  },
  BROKEN: () => ({ lead: "Está partido.", text: "Repara-o primeiro." }),
  BUSY: () => ({ lead: "Já estás a usar outro item.", text: "Espera que acabe ou cancela-o." }),
  TARGET_GONE: () => ({
    lead: "Não foi possível dar.",
    text: "O jogador afastou-se ou tem o inventário cheio. Tenta de novo: o servidor volta a procurar o mais próximo.",
  }),
  TARGET_CHANGED: () => ({
    lead: "O jogador mais próximo mudou.",
    text: "Confirma de novo para dar a quem está agora mais perto.",
  }),
  NO_TARGET: ({ context, distanceCm }) => {
    const range = upTo(distanceCm);
    return context === "search"
      ? { text: `Ninguém por perto para revistar. Aproxima-te de alguém${range ? ` (${range})` : ""}.` }
      : { title: "Ninguém por perto", text: `Só podes dar ao jogador mais próximo${range ? `, ${range}` : ""}. Aproxima-te de alguém e procura de novo.` };
  },
  AMBIGUOUS_TARGET: ({ context }) => (context === "search"
    ? { text: "Há mais do que um jogador à mesma distância. Aproxima-te de quem queres." }
    : { title: "Não é claro a quem dar", text: "Há mais do que um jogador à mesma distância. Aproxima-te de quem queres." }),
  ALREADY_SEARCHED: () => ({ text: "Esse jogador já está a ser revistado." }),
  // User decision of 2026-12-09 (STORY-04.16), not in the handoff: a request of the searched player while the search is active.
  BEING_SEARCHED: () => ({ text: "Não podes mexer no inventário durante uma revista.", review: true }),
  // STORY-04.18: a request of a dead player (same text as the server's notice in messages.js).
  DEAD: () => ({ text: "Morreste: não podes mexer no inventário.", review: true }),
});

// Codes the handoff has no text for (ruling 1 and OP-4 leave them unchanged on the wire): all use the one generic text.
export const GENERIC_CODES = Object.freeze([
  "VETOED", "COOLDOWN", "RATE_LIMITED", "ITEM_NOT_USABLE", "UNKNOWN_ITEM", "UNKNOWN_INVENTORY",
  "CONTAINER_NESTING", "SESSION_MISMATCH", "INTERNAL_ERROR", "INVALID_INPUT", "INSUFFICIENT_COUNT",
]);
export const HANDOFF_CODES = Object.freeze(Object.keys(BUILDERS));

const hasOwn = (table, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key);

// The text for a wire code. Anything unknown (a typo, a service code that should never arrive, a string from the client) is the generic text.
export function reasonMessage(code, ctx = {}) {
  const message = hasOwn(BUILDERS, code) ? BUILDERS[code](ctx ?? {}) : null;
  return message ? { title: null, lead: null, ...message } : { ...GENERIC };
}

// "title. lead text" as one plain string (live regions, footer notice).
export const messageText = message => [message.title ? `${message.title}.` : "", message.lead ?? "", message.text].filter(Boolean).join(" ");

// Local timeout of a pending request (handoff 11, "timeout local"): decided by the page, never a server code.
export const TIMEOUT_MESSAGE = Object.freeze({
  lead: "Sem resposta do servidor.",
  text: "O item voltou ao lugar. Tenta de novo.",
});

// Texts the page shows without asking the server (handoff 4.4 and 5: local validations are UX only) and the announcements of the
// keyboard carry (handoff 6). `review` marks the texts the handoff does not contain (they come from the mockup or the developer).
const LOCAL = Object.freeze({
  pending: () => ({ text: "Esse slot está à espera do servidor." }),
  closed: () => ({ text: "Esse inventário está fechado.", review: true }),
  passFirst: () => ({ text: "Passa primeiro a peça para o teu inventário." }),
  noSplitGear: () => ({ text: "O equipamento não se divide." }),
  unequipOccupied: () => ({ text: "Larga a peça num slot vazio (ou troca-a por outra da mesma ranhura)." }),
  noRoomForPiece: () => ({ lead: "Inventário cheio:", text: "não há onde pôr a peça." }),
  selfContainer: () => ({ text: "Não podes guardar a mochila dentro dela própria." }),
  splitTooFew: () => ({ text: "Precisas de pelo menos 2 unidades para dividir.", review: true }),
  splitOccupied: () => ({ text: "Para dividir, larga num slot vazio ou num monte do mesmo item.", review: true }),
  weightTarget: ({ after, max }) => ({ text: `Peso máximo excedido: o destino ficaria com ${after} / ${max}.`, review: true }),
  weightSource: ({ after, max }) => ({ text: `Peso máximo excedido: a origem ficaria com ${after} / ${max}.`, review: true }),
  carry: ({ label }) => ({ text: `A transportar ${label}. Escolhe o destino com as setas ou Tab e prime Espaço. Escape cancela.` }),
  carrySplit: ({ label }) => ({ text: `A dividir ${label}. Escolhe o destino com as setas ou Tab e prime Espaço. Escape cancela.`, review: true }),
  cancelled: () => ({ text: "Cancelado." }),
});

export const localMessage = (key, ctx = {}) => ({ title: null, lead: null, ...LOCAL[key](ctx) });

// The words of a use with a duration (handoff 4.10). The catalog payload has no field that says whether an item is drunk or eaten
// (open point of STORY-07.07), so the page only knows the shipped potion; every other item gets the neutral words. No shipped item is
// food, so nothing maps to `eat` yet. Items of other resources are prefixed `<slug>_`, so they cannot collide with a base name.
const USE_VERBS = Object.freeze({
  drink: Object.freeze({ progress: "A beber poção…", done: "Bebeste" }),
  eat: Object.freeze({ progress: "A comer…", done: "Comeste" }),
  other: Object.freeze({ progress: "A usar…", done: "Usaste", review: true }),
});
const VERB_OF_ITEM = Object.freeze({ potion: "drink" });
export const verbOf = name => USE_VERBS[hasOwn(VERB_OF_ITEM, name) ? VERB_OF_ITEM[name] : "other"];

// Why a use with a duration ended (`use:ended.code`): DEAD, MOVED, CHANGED, CLOSED (ruling 1), `user` for the player's own cancel
// and OK for done. ctx (all optional): name and label of the item (OK), gave (MOVED: the item left the slot through «Dar»).
const USE_END = Object.freeze({
  OK: ({ name, label }) => {
    const verb = verbOf(name);
    return { text: `${verb.done} ${label ?? "o item"}.`, ...(verb.review ? { review: true } : {}) };
  },
  DEAD: () => ({ text: "Interrompido: morreste." }),
  MOVED: ({ gave }) => ({ text: gave ? "Cancelado: deste o item." : "Cancelado: moveste o item." }),
  CHANGED: () => ({ text: "Cancelado: o item mudou.", review: true }),
  CLOSED: () => ({ text: "Cancelado: fechaste o inventário.", review: true }),
  user: () => ({ text: "Cancelaste." }),
});
export const USE_END_CODES = Object.freeze(Object.keys(USE_END));

export function useEndMessage(code, ctx = {}) {
  return hasOwn(USE_END, code) ? { title: null, lead: null, ...USE_END[code](ctx) } : { ...GENERIC };
}
