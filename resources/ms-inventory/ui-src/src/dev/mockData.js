// dev:ui only (never part of the game build). The mocked catalog and the starting inventories of the mocked server.
// The catalog follows contract.js: wire fields only, an `openKey` and `distances` like the real `ms-inventory:catalog` (ruling 2),
// `gearSlot` + `hooded` on gear rows (ruling 4.13-1, 4.13-3), the six native gear slots and no Extra slot.
// Texts are pt-PT. Icons: the example SVGs of docs/design/assets (served as /items/dev-*.svg by vite.config.js); items whose image is
// not a served file ("hat.svg", "nao-existe.png"...) show the placeholder, which demonstrates the single onError fallback. The cloak, the
// outfit and the starting robes name real gear designs (STORY-07.13): they show their icon once `build:icons` has written them to
// public/items, and the placeholder before that.

export const MOCK_CATALOG = Object.freeze({
  hash: "mock-1",
  openKey: "i",
  openKeyLabel: "I",
  distances: Object.freeze({ interact: 300, give: 300, search: 300 }),
  house: "Slytherin",
  items: Object.freeze([
    { name: "galleon", label: "Galeão", description: "Moeda de ouro do mundo mágico.", weight: 10, stack: true, kind: "currency", image: "dev-galleon.svg", usable: false, actions: [] },
    { name: "potion", label: "Poção de Wiggenweld", description: "Cura ferimentos ligeiros. Sabe a hortelã e a terra molhada.", weight: 300, stack: true, kind: "item", image: "dev-potion.svg", usable: true, actions: [], rarity: "common" },
    { name: "letter", label: "Carta selada", description: "Pergaminho dobrado, fechado com lacre vermelho.", weight: 20, stack: false, kind: "item", image: "dev-letter.svg", usable: false, actions: [{ id: "read", label: "Ler carta" }, { id: "copy", label: "Copiar para o diário" }] },
    { name: "key", label: "Chave da Sala Comum", description: "Chave de ferro antiga com o arco em latão.", weight: 50, stack: false, kind: "item", image: "dev-key.svg", usable: false, actions: [] },
    { name: "backpack", label: "Mochila de couro", description: "Leva mais 20 slots e até 15,0 kg.", weight: 1200, stack: false, kind: "container", image: "dev-backpack.svg", usable: false, actions: [] },
    { name: "broom", label: "Vassoura Wind Wisp", description: "Leve e rápida. Esta já viu melhores dias.", weight: 2500, stack: false, kind: "tool", image: "dev-broom.svg", usable: true, actions: [] },
    { name: "moonstone", label: "Pedra-da-lua", description: "Usada em poções e no tear de encantamentos.", weight: 150, stack: true, kind: "item", image: "moonstone.webp", usable: false, actions: [] },
    { name: "feather", label: "Pena de fwooper", description: "Colorida e leve. Os fwoopers não gostam de a dar.", weight: 10, stack: true, kind: "item", image: "feather.webp", usable: false, actions: [] },
    { name: "mystery", label: "Objeto sem ícone", description: "O ficheiro do ícone não existe: a página mostra o marcador genérico.", weight: 100, stack: false, kind: "item", image: "nao-existe.png", usable: false, actions: [] },
    { name: "cloak", label: "Capa de viagem", description: "Lã pesada, forro carmesim. Aguenta o vento das Terras Altas.", weight: 900, stack: false, kind: "gear", image: "ga_back_002.webp", usable: false, actions: [], gearSlot: "Back", hooded: true, rarity: "rare" },
    { name: "starting_robes", label: "Robes iniciais", weight: 900, stack: false, kind: "gear", image: "ga_back_014.webp", usable: false, actions: [], gearSlot: "Back", hooded: false },
    { name: "hat", label: "Chapéu de escamas", description: "Escamas de dragão sobre couro.", weight: 400, stack: false, kind: "gear", image: "hat.svg", usable: false, actions: [], gearSlot: "Head", hooded: false, rarity: "uncommon" },
    { name: "glasses", label: "Óculos de aro dourado", description: "Lentes finas, ligeiramente encantadas.", weight: 50, stack: false, kind: "gear", image: "glasses.svg", usable: false, actions: [], gearSlot: "Face", hooded: false, rarity: "common" },
    { name: "scarf", label: "Cachecol de Slytherin", description: "Verde e prata.", weight: 150, stack: false, kind: "gear", image: "scarf.svg", usable: false, actions: [], gearSlot: "Neck", hooded: false, rarity: "common" },
    { name: "outfit", label: "Fato de estudante", description: "Fato de uso diário.", weight: 800, stack: false, kind: "gear", image: "ga_outfit_002.webp", usable: false, actions: [], gearSlot: "Outfit", hooded: false, rarity: "common" },
    { name: "gloves", label: "Luvas de duelista", description: "Couro fino de dragão. Não escorregam.", weight: 120, stack: false, kind: "gear", image: "gloves.svg", usable: false, actions: [], gearSlot: "Hand", hooded: false, rarity: "rare" },
  ]),
});

// The server decides how long a use takes (`useTimeMs`, plan 3.5) and sends it as result.data.ms; the catalog carries no such field,
// so the mocked server keeps its own table. Items missing here are not usable.
export const MOCK_USE_MS = Object.freeze({ potion: 3000, broom: 1500 });

const it = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });

// Starting state. `secondary` kinds follow contract.js; the Ground has no weight limit (`maxWeight: null`).
export const MOCK_START = Object.freeze({
  player: {
    label: "Aurelia Thornwood",
    slots: 50,
    maxWeight: 30000,
    rev: 1,
    items: [
      it(1, "galleon", 1250), it(2, "potion", 3), it(3, "letter", 1, { signedBy: "Aurelia Thornwood" }), it(4, "key"),
      it(5, "backpack", 1, { container: "mock-container-1" }), it(6, "broom", 1, { durability: 0 }), it(7, "moonstone", 12),
      it(8, "feather", 48), it(9, "hat", 1, { durability: 18, gear: { hoodUp: false } }), it(10, "gloves", 1, { durability: 100 }),
      it(11, "scarf", 1, { durability: 90 }), it(12, "mystery"), it(13, "galleon", 34), it(14, "starting_robes"),
    ],
    equipment: {
      Back: { name: "cloak", metadata: { durability: 62, gear: { hoodUp: false } } },
      Outfit: { name: "outfit", metadata: { gear: { hoodUp: false } } },
    },
  },
  secondaries: {
    ground: { key: "ground", kind: "ground", label: "Chão", slots: 30, maxWeight: null, rev: 1, items: [it(1, "moonstone", 3), it(2, "feather", 5)] },
    stash: { key: "stash:common-room", kind: "stash", label: "Baú da Sala Comum", slots: 40, maxWeight: 80000, rev: 1, items: [it(1, "potion", 12), it(2, "galleon", 500), it(5, "letter")] },
    container: { key: "container:mock-container-1", kind: "container", label: "Mochila de couro", slots: 20, maxWeight: 15000, rev: 1, items: [it(1, "feather", 6)] },
    search: { key: "search", kind: "search", label: "Revistar", slots: 30, maxWeight: 30000, rev: 1, items: [it(1, "galleon", 210), it(2, "potion", 2), it(3, "key")] },
  },
});
