"use strict";

// pt-PT notices the SERVER itself sends (chat line or HUD toast), keyed by service code (plan 4.1 and ruling 1 of 4.12).
// The page owns the text of wire codes (STORY-07.01), so this table is only for notices that never go through the page.
// Texts that the handoff gives are reused; the others are generic texts written by the developer and reviewed in STORY-07.10.
// Every service code has an entry (the test checks it), and nothing here is ever built from client input.

const messages = Object.freeze({
  NOT_READY: "O inventário ainda não está disponível. Tenta de novo daqui a pouco.",
  INVALID_INPUT: "Pedido de inventário inválido.",
  UNKNOWN_ITEM: "Esse item não existe.",
  UNKNOWN_INVENTORY: "Esse inventário não existe.",
  NO_SPACE: "Inventário cheio: não há slots livres.",
  TOO_HEAVY: "Peso máximo excedido.",
  INSUFFICIENT_COUNT: "Não tens quantidade suficiente desse item.",
  SLOT_LOCKED: "O inventário mudou entretanto. Tenta de novo.",
  REVISION_CONFLICT: "O inventário mudou entretanto. Tenta de novo.",
  VETOED: "Não podes fazer isso agora.",
  ACCESS_DENIED: "Não tens acesso a esse inventário.",
  TOO_FAR: "Estás demasiado longe.",
  ITEM_NOT_USABLE: "Esse item não pode ser usado.",
  ITEM_BROKEN: "Está partido. Repara-o primeiro.",
  COOLDOWN: "Ainda não podes usar esse item outra vez.",
  CONTAINER_NESTING: "Um recipiente não pode ser guardado dentro de outro.",
  DATABASE_UNAVAILABLE: "Sem ligação ao servidor. O inventário está só de leitura.",
  RATE_LIMITED: "Estás a fazer pedidos depressa demais. Abranda um pouco.",
  SESSION_MISMATCH: "A tua sessão mudou. Volta a abrir o inventário.",
  INTERNAL_ERROR: "Ocorreu um erro inesperado no inventário. Tenta de novo.",
  WRONG_SLOT: "Esse item não cabe nessa ranhura.",
  BUSY: "Já estás a usar outro item. Espera que acabe ou cancela-o.",
  TARGET_GONE: "Não foi possível dar. O jogador afastou-se ou tem o inventário cheio.",
  NO_TARGET: "Ninguém por perto.",
  AMBIGUOUS_TARGET: "Há mais do que um jogador à mesma distância. Aproxima-te de quem queres.",
  TARGET_CHANGED: "O jogador mais próximo mudou. Confirma de novo.",
  ALREADY_SEARCHED: "Esse jogador já está a ser revistado.",
  BEING_SEARCHED: "Não podes mexer no inventário durante uma revista.", // user decision of 2026-12-09 (STORY-04.16)
  DEAD: "Morreste: não podes mexer no inventário.", // STORY-04.18
});

module.exports = { messages };
