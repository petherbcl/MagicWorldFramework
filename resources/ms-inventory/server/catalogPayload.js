"use strict";

// The `ms-inventory:catalog` payload (STORY-04.05; plan 4.3 as refined by 4.12 rulings 2 and 12 and 4.13 rulings 3 and 11). Pure: definitions and
// config values go in, a plain object comes out. Nothing here touches ArcaneMP globals.
//
//   { hash, items: [{ name, label, description?, weight, stack, kind, image, usable, actions, gearSlot?, hooded?, rarity? }],
//     openKey, distances: { interact, give, search }, house? }
//
// - `openKey` and `distances` (cm) are read from the config, never hardcoded (P19). `interact` and `give` equal MS_INVENTORY_INTERACT_DISTANCE and
//   `search` is the search start range, the same value (tickets OP-1); the fixed 500 cm auto-end of a search stays server-only.
// - NO `openKeyLabel`: the client script derives it from Key.getLabel(openKey) and adds it for the page (OP-2). The client's parseCatalog rejects
//   every unknown key, so sending one would make it ignore the whole catalog.
// - `gearSlot` and `hooded` are on gear rows only (`hooded` from the definition, ruling 4.13-3). `house` (an ms-character House) is the optional
//   icon-variant hint of ruling 4.13-11 and is per character, so it is NOT part of the hash (the catalog hash identifies the shared part).
// - `hash` covers items, openKey and distances: a config or definition change is a new hash and is re-sent.
// - No identity data: no name, id, account or character field of any player.

const crypto = require("node:crypto");
const { HOUSES } = require("./items");

const MAX_ROWS = 2048; // the limit of the client's parseCatalog (client/main.js MAX_CATALOG_ROWS); a bigger list would be ignored whole

function rowOf(definition) {
  const row = { name: definition.name, label: definition.label };
  if (definition.description !== undefined) row.description = definition.description;
  row.weight = definition.weight;
  row.stack = definition.stack;
  row.kind = definition.kind;
  row.image = definition.image;
  row.usable = definition.usable;
  row.actions = (definition.actions || []).map(action => ({ id: action.id, label: action.label }));
  if (definition.kind === "gear") {
    row.gearSlot = definition.native.slot;
    row.hooded = definition.hooded === true;
  }
  if (definition.rarity !== undefined) row.rarity = definition.rarity;
  return row;
}

// `definitions`: the frozen definitions of the catalog (catalog.all()). `config`: { openKey, interactDistance }.
// Returns { payload, truncated }: the payload without `house` and whether the list exceeded what the client accepts (the rest was left out).
function buildCatalog(definitions, config) {
  if (!Array.isArray(definitions) && !(definitions && typeof definitions[Symbol.iterator] === "function")) throw new TypeError("definitions must be a list");
  if (!config || typeof config.openKey !== "string" || !Number.isSafeInteger(config.interactDistance)) throw new TypeError("config.openKey and config.interactDistance are required");
  const all = [...definitions];
  const truncated = all.length > MAX_ROWS;
  const items = all.slice(0, MAX_ROWS).map(rowOf);
  const distances = { interact: config.interactDistance, give: config.interactDistance, search: config.interactDistance };
  const body = { items, openKey: config.openKey, distances };
  const hash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return { payload: { hash, items, openKey: config.openKey, distances }, truncated };
}

// The payload for one player: the shared part plus the character's house when it is a known ms-character House. Anything else is left out.
function withHouse(payload, house) {
  return typeof house === "string" && HOUSES.includes(house) ? { ...payload, house } : payload;
}

module.exports = { buildCatalog, withHouse, rowOf, MAX_ROWS };
