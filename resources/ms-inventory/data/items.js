"use strict";

// Base item definitions of ms-inventory (STORY-02.03; plan 3.5). Validated at startup by server/items.js (`loadDefinitions`): one invalid entry
// stops the resource. Texts are pt-PT. Items registered by other resources are not listed here: they come through `Inventory.registerItems`
// and must be prefixed `<resource-slug>_`.
//
// Production icons are not versioned here. Only the three gear pieces below name a gear design in `image` (`ga_<slot>_<NNN>.webp`, the
// base name of STORY-07.11/07.13, lowercase, no rarity); `build:icons` expands it into the 8 gender and house files the page asks for.
// Every other item keeps the default `image` (`<name>.webp`) and the page falls back to its placeholder until the operator supplies
// the files (plan 4.12 ruling 7).
//
// Native ids (`native.itemId`) are checked against the game's InventoryCatalog at startup. The ones used here were seen in the TASK-01 spike
// (docs/ms-inventory-runtime-findings.md): Back_002_Rare (gear), BroomHouse (mount), Back_014_Basic and Outfit_002_Basic (starting gear).
// No definition claims `hooded: true`: which pieces have a hood was not isolated in the spike (08.01 checklist).

module.exports = [
  // Currency. Reserved kind, galleon only. Weighs nothing (P9); the max count per slot is 999 999 999.
  { name: "galleon", label: "Galeão", description: "Moeda de ouro do mundo mágico.", weight: 0, kind: "currency", stack: true },

  // Examples of the handoff (docs/design/handoff-ms-inventory.md).
  {
    name: "potion", label: "Poção de Wiggenweld", description: "Cura ferimentos ligeiros. Sabe a hortelã e a terra molhada.",
    weight: 300, stack: true, rarity: "common", usable: true, consume: 1, useTimeMs: 3000,
  },
  { name: "letter", label: "Carta selada", description: "Pergaminho dobrado, fechado com lacre vermelho.", weight: 20, stack: false },
  { name: "key", label: "Chave da Sala Comum", description: "Chave de ferro antiga com o arco em latão.", weight: 50, stack: false },
  {
    name: "backpack", label: "Mochila de couro", description: "Leva mais 20 slots e até 15,0 kg.", weight: 1200, kind: "container", stack: false,
    container: { slots: 20, maxWeight: 15000 },
  },
  {
    name: "cloak", label: "Capa de viagem", description: "Lã pesada, forro carmesim. Aguenta o vento das Terras Altas.", weight: 900, kind: "gear", rarity: "rare",
    image: "ga_back_002.webp", native: { itemId: "Back_002_Rare", slot: "Back" },
  },
  {
    name: "broom", label: "Vassoura", description: "Leve e rápida. Esta já viu melhores dias.", weight: 2500, kind: "mount",
    native: { itemId: "BroomHouse" },
  },

  // Base pieces for the starter kit (ruling 4.13-2): the robes and uniform the game dresses a new character in are not inventory rows, so a
  // character can only wear them again if the starter kit gives these. Whether the default kit names them is the operator's choice
  // (MS_INVENTORY_STARTER_KIT is empty by default). Not hooded. Whether these two ids are the same for every house was not observed.
  { name: "starting_robes", label: "Robes iniciais", weight: 900, kind: "gear", image: "ga_back_014.webp", native: { itemId: "Back_014_Basic", slot: "Back" } },
  { name: "starting_uniform", label: "Uniforme inicial", weight: 1000, kind: "gear", image: "ga_outfit_002.webp", native: { itemId: "Outfit_002_Basic", slot: "Outfit" } },
];
