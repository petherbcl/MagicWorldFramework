"use strict";

// Strict validators of the static definition files of ms-inventory (STORY-02.03; plan 3.5, 4.9, 4.12 rulings 6 and 7, 4.13 rulings 1 to 3):
// item definitions (`data/items.js`), the native-loot allowlist (`data/native-map.js`) and the config stashes (`data/stashes.js`).
// Pure: no ArcaneMP globals and no file reads at load time. The game's `InventoryCatalog` is injected (`get`, `has`). Unknown keys are
// rejected everywhere. Every failure is an ItemDefinitionError with a stable code that names the field; the message never carries a
// definition value, only the field name and the (pattern-checked) item name, so a bad file fails the startup closed without leaking data.
// The same validators are meant to be reused by `registerItems` / `registerStash` (STORY-04.03, 04.12), which add their own prefix rule.

const ITEM_NAME_PATTERN = /^[a-z][a-z0-9_]{0,47}$/; // P11
const IMAGE_PATTERN = /^[a-z0-9_-]{1,64}\.(?:webp|png|svg)$/; // ruling 7: SVG is a static file under CSP 'self'
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/; // stash id; keeps `stash:<id>:char:<characterId>` far below VARCHAR(96)
const ROLE_PATTERN = /^[a-z0-9_-]{1,32}$/; // same shape as the roles of ms-spawn locations
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

// The six equipment slots `player.gear.slots()` reported in the TASK-01 spike (plan 4.13 ruling 1), case-exact. This is the one place
// that spells them out; container.js, the service, the mirror and the types read this constant.
const GEAR_SLOTS = Object.freeze(["Back", "Face", "Hand", "Head", "Neck", "Outfit"]);
// ms-character `House` values, exact spelling (ruling 6). The runtime check is in STORY-04.12.
const HOUSES = Object.freeze(["Unaffiliated", "Gryffindor", "Hufflepuff", "Ravenclaw", "Slytherin"]);
const KINDS = Object.freeze(["item", "currency", "gear", "tool", "mount", "container"]);
const NATIVE_KINDS = Object.freeze(["gear", "tool", "mount"]); // kinds that need `native` and are checked against the game catalog
const RARITIES = Object.freeze(["common", "uncommon", "rare", "legendary"]); // D28

const MAX_STACK_COUNT = 999999999; // P9: max count per slot, also the galleon stack
const MAX_WEIGHT = 1000000; // grams (plan 3.5)
const MAX_INT_COLUMN = 2147483647; // INT column ms_inventories.max_weight (ruling 14)
const COOLDOWN_MAX_MS = 3600000;
const USE_TIME_MAX_MS = 30000;
const DEGRADE_MAX = 100;
const DECAY_MAX_MINUTES = 525600;
const CONTAINER_SLOTS_MAX = 100;
const NATIVE_ID_MAX = 128;
// Bounds the plan does not give (a definition file is operator-controlled, but unbounded arrays and numbers are never accepted):
const LIST_MAX = 100; // container allow / deny entries
const ACTIONS_MAX = 8;
const ROLES_MAX = 32; // like the roles of a character snapshot in ms-spawn
const COORDINATE_BOUND = 1e7; // centimetres, same bound as ms-spawn
const STASH_RADIUS_DEFAULT = 200; // cm (plan 4.9)
const STASH_RADIUS_MAX = 5000; // cm, the same ceiling the ms-core player query uses

const ITEM_KEYS = Object.freeze(["name", "label", "description", "weight", "stack", "kind", "image", "usable", "consume", "cooldownMs", "useTimeMs",
  "durability", "keepOnDeath", "rarity", "native", "container", "actions", "hooded"]);
const DURABILITY_KEYS = Object.freeze(["degradePerUse", "decayMinutes", "removeWhenBroken"]);
const CONTAINER_KEYS = Object.freeze(["slots", "maxWeight", "allow", "deny"]);
const ACTION_KEYS = Object.freeze(["id", "label"]);
const NATIVE_MAP_KEYS = Object.freeze(["nativeId", "item", "ratio", "maxPerDelta", "maxPerSession"]);
// STORY-04.21 (SEC-02): the native `change` is a claim of the client, so every entry carries its own ceiling per delta (default 1) and an
// optional quota of native units per player session. The audit left the numbers to the operator; 1 is the safest value for a single pickup.
const MAX_PER_DELTA_DEFAULT = 1;
const STASH_KEYS = Object.freeze(["id", "label", "slots", "maxWeight", "personal", "coords", "radius", "roles", "houses"]);
const COORD_KEYS = Object.freeze(["x", "y", "z", "areaId", "virtualWorld"]);

class ItemDefinitionError extends Error {
  // code: stable name (ITEM_WEIGHT_INVALID); field: the definition field it names ("native.slot"); item: the pattern-checked name or id; index: position in a list.
  constructor(code, field = null, item = null, index = null) {
    super(`${code}${field ? `: ${field}` : ""}${item ? ` (${item})` : ""}${index !== null ? ` [${index}]` : ""}`);
    this.name = "ItemDefinitionError";
    this.code = code; this.field = field; this.item = item; this.index = index;
  }
}

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isFiniteWithin = (value, bound) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= bound;
const length = text => Array.from(text).length;
const stringIn = (value, min, max) => typeof value === "string" && length(value) >= min && length(value) <= max && !CONTROL_CHARACTERS.test(value);

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// Rejects any key outside `allowed`. The key is echoed only when it looks like an identifier.
function checkKeys(object, allowed, code, context) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new ItemDefinitionError(code, /^[A-Za-z0-9_]{1,48}$/.test(key) ? key : "?", context);
  }
}

// Wraps every call into the injected catalog: a throwing or missing catalog fails the load closed instead of leaking its error.
function catalogCall(catalog, method, id, item) {
  if (catalog === null || typeof catalog !== "object" || typeof catalog[method] !== "function") throw new ItemDefinitionError("CATALOG_UNAVAILABLE", method, item);
  try { return catalog[method](id); } catch { throw new ItemDefinitionError("CATALOG_UNAVAILABLE", method, item); }
}

function checkNameList(list, code, field, context, max) {
  if (!Array.isArray(list) || list.length > max) throw new ItemDefinitionError(code, field, context);
  return list.map(entry => {
    if (typeof entry !== "string" || !ITEM_NAME_PATTERN.test(entry)) throw new ItemDefinitionError(code, field, context);
    return entry;
  });
}

function checkDurability(value, name) {
  const bad = field => new ItemDefinitionError("ITEM_DURABILITY_INVALID", field, name);
  if (!isPlain(value)) throw bad("durability");
  checkKeys(value, DURABILITY_KEYS, "ITEM_UNKNOWN_KEY", name);
  const out = {};
  if (has(value, "degradePerUse")) { if (!isInt(value.degradePerUse, 1, DEGRADE_MAX)) throw bad("durability.degradePerUse"); out.degradePerUse = value.degradePerUse; }
  if (has(value, "decayMinutes")) { if (!isInt(value.decayMinutes, 1, DECAY_MAX_MINUTES)) throw bad("durability.decayMinutes"); out.decayMinutes = value.decayMinutes; }
  if (has(value, "removeWhenBroken")) { if (typeof value.removeWhenBroken !== "boolean") throw bad("durability.removeWhenBroken"); out.removeWhenBroken = value.removeWhenBroken; }
  return out;
}

// `native` of a gear / tool / mount: { itemId } and, for gear only, { slot }. Verified against the game catalog (kind must match).
// STORY-04.22 (SEC-03): the optional per-definition bounds of the gear stats the game's client reports. `native.maxStats` is a ceiling per stat
// ({ level?, offense?, defense?, cooldown?, upgrades? }, whole numbers 1..GEAR_STAT_MAX) and `native.maxStatStep` the largest rise of one stat in
// a single Loom upgrade step. What a definition leaves out falls back to GEAR_STAT_LIMITS, which the docs do not give: conservative values the
// operator is expected to set per definition (handoff item for the user).
const GEAR_STAT_FIELDS = Object.freeze(["level", "offense", "defense", "cooldown", "upgrades"]);
const GEAR_STAT_MAX = 1000000; // doc: "the numbers are whole, from 0 to 1000000"
const GEAR_STAT_LIMITS = deepFreeze({ ceilings: { level: 1000, offense: 10000, defense: 10000, cooldown: 1000, upgrades: 100 }, step: 100 });

function checkGearBounds(value, name) {
  const bad = field => new ItemDefinitionError("ITEM_NATIVE_INVALID", field, name);
  const out = {};
  if (has(value, "maxStats")) {
    if (!isPlain(value.maxStats)) throw bad("native.maxStats");
    checkKeys(value.maxStats, GEAR_STAT_FIELDS, "ITEM_NATIVE_INVALID", name);
    const ceilings = {};
    for (const field of GEAR_STAT_FIELDS) {
      if (!has(value.maxStats, field)) continue;
      if (!isInt(value.maxStats[field], 1, GEAR_STAT_MAX)) throw bad("native.maxStats." + field);
      ceilings[field] = value.maxStats[field];
    }
    out.maxStats = ceilings;
  }
  if (has(value, "maxStatStep")) {
    if (!isInt(value.maxStatStep, 1, GEAR_STAT_MAX)) throw bad("native.maxStatStep");
    out.maxStatStep = value.maxStatStep;
  }
  return out;
}

function checkNative(value, kind, name, catalog) {
  if (!isPlain(value)) throw new ItemDefinitionError("ITEM_NATIVE_INVALID", "native", name);
  checkKeys(value, kind === "gear" ? ["itemId", "slot", "maxStats", "maxStatStep"] : ["itemId"], "ITEM_NATIVE_INVALID", name);
  if (!stringIn(value.itemId, 1, NATIVE_ID_MAX)) throw new ItemDefinitionError("ITEM_NATIVE_INVALID", "native.itemId", name);
  if (kind === "gear" && !GEAR_SLOTS.includes(value.slot)) throw new ItemDefinitionError("ITEM_SLOT_INVALID", "native.slot", name);
  const found = catalogCall(catalog, "get", value.itemId, name);
  if (found === null || found === undefined) throw new ItemDefinitionError("ITEM_NATIVE_UNKNOWN", "native.itemId", name);
  if (found.kind !== kind) throw new ItemDefinitionError("ITEM_NATIVE_KIND_MISMATCH", "native.itemId", name);
  const itemId = canonicalId(found, value.itemId);
  return kind === "gear" ? { itemId, slot: value.slot, ...checkGearBounds(value, name) } : { itemId };
}

// The catalog finds an id exactly first and then case-insensitively, and answers the canonical, case-preserving `itemId`. The stored definition
// keeps that canonical spelling (so a later exact comparison with a native row cannot miss on case); a catalog that does not answer one
// that differs only by case leaves the written id untouched.
function canonicalId(found, written) {
  const canonical = found && found.itemId;
  return typeof canonical === "string" && canonical.length >= 1 && canonical.length <= NATIVE_ID_MAX && canonical.toLowerCase() === written.toLowerCase() && !CONTROL_CHARACTERS.test(canonical) ? canonical : written;
}

// Shape only. Nesting inside the container's own `allow` is enforced by the container logic (STORY-04.01).
function checkContainer(value, name) {
  const bad = field => new ItemDefinitionError("ITEM_CONTAINER_INVALID", field, name);
  if (!isPlain(value)) throw bad("container");
  checkKeys(value, CONTAINER_KEYS, "ITEM_UNKNOWN_KEY", name);
  if (!isInt(value.slots, 1, CONTAINER_SLOTS_MAX)) throw bad("container.slots");
  if (!isInt(value.maxWeight, 1, MAX_INT_COLUMN)) throw bad("container.maxWeight");
  const out = { slots: value.slots, maxWeight: value.maxWeight };
  for (const key of ["allow", "deny"]) {
    if (has(value, key)) out[key] = checkNameList(value[key], "ITEM_CONTAINER_INVALID", `container.${key}`, name, LIST_MAX);
  }
  return out;
}

function checkActions(value, name) {
  const bad = field => new ItemDefinitionError("ITEM_ACTIONS_INVALID", field, name);
  if (!Array.isArray(value) || value.length > ACTIONS_MAX) throw bad("actions");
  const seen = new Set();
  return value.map(action => {
    if (!isPlain(action)) throw bad("actions");
    checkKeys(action, ACTION_KEYS, "ITEM_UNKNOWN_KEY", name);
    if (typeof action.id !== "string" || !ITEM_NAME_PATTERN.test(action.id) || seen.has(action.id)) throw bad("actions.id");
    if (!stringIn(action.label, 1, 48)) throw bad("actions.label");
    seen.add(action.id);
    return { id: action.id, label: action.label };
  });
}

// One item definition (plan 3.5). Returns a frozen normalized copy with the defaults applied: `stack` (true; false for gear), `kind` ("item"),
// `image` ("<name>.webp"), `usable` (false), `consume` (0), `keepOnDeath` (false) and, on gear only, `hooded` (false). Other optional fields
// are present only when given. `consume` is bounded by the stack: 0..999 999 999 for a stackable item, 0..1 for one that is not.
function validateItemDefinition(raw, { catalog } = {}) {
  if (!isPlain(raw)) throw new ItemDefinitionError("ITEM_NOT_OBJECT");
  checkKeys(raw, ITEM_KEYS, "ITEM_UNKNOWN_KEY", null);
  if (typeof raw.name !== "string" || !ITEM_NAME_PATTERN.test(raw.name)) throw new ItemDefinitionError("ITEM_NAME_INVALID", "name");
  const name = raw.name;
  const bad = (code, field) => new ItemDefinitionError(code, field, name);

  if (!stringIn(raw.label, 1, 48) || raw.label.trim() === "") throw bad("ITEM_LABEL_INVALID", "label");
  if (has(raw, "description") && (typeof raw.description !== "string" || length(raw.description) > 400 || CONTROL_CHARACTERS.test(raw.description.replace(/\n/g, "")))) {
    throw bad("ITEM_DESCRIPTION_INVALID", "description");
  }
  if (!isInt(raw.weight, 0, MAX_WEIGHT)) throw bad("ITEM_WEIGHT_INVALID", "weight");

  const kind = has(raw, "kind") ? raw.kind : "item";
  if (!KINDS.includes(kind) || (kind === "currency" && name !== "galleon")) throw bad("ITEM_KIND_INVALID", "kind");

  // Gear is unique (ruling 4.13-2): every give creates its own row, so an explicit stack:true is a contradiction, not a default.
  let stack = true;
  if (kind === "gear") { if (has(raw, "stack") && raw.stack !== false) throw bad("ITEM_STACK_INVALID", "stack"); stack = false; }
  else if (has(raw, "stack")) { if (typeof raw.stack !== "boolean") throw bad("ITEM_STACK_INVALID", "stack"); stack = raw.stack; }

  const image = has(raw, "image") ? raw.image : `${name}.webp`;
  if (typeof image !== "string" || !IMAGE_PATTERN.test(image)) throw bad("ITEM_IMAGE_INVALID", "image");

  if (has(raw, "usable") && typeof raw.usable !== "boolean") throw bad("ITEM_USABLE_INVALID", "usable");
  const consume = has(raw, "consume") ? raw.consume : 0;
  if (!isInt(consume, 0, stack ? MAX_STACK_COUNT : 1)) throw bad("ITEM_CONSUME_INVALID", "consume");
  if (has(raw, "cooldownMs") && !isInt(raw.cooldownMs, 0, COOLDOWN_MAX_MS)) throw bad("ITEM_COOLDOWN_INVALID", "cooldownMs");
  if (has(raw, "useTimeMs") && !isInt(raw.useTimeMs, 0, USE_TIME_MAX_MS)) throw bad("ITEM_USE_TIME_INVALID", "useTimeMs");
  if (has(raw, "keepOnDeath") && typeof raw.keepOnDeath !== "boolean") throw bad("ITEM_KEEP_ON_DEATH_INVALID", "keepOnDeath");
  if (has(raw, "rarity") && !RARITIES.includes(raw.rarity)) throw bad("ITEM_RARITY_INVALID", "rarity");

  // hooded (ruling 4.13-3): the catalog has no hood flag, so the definition declares it. Gear only.
  if (has(raw, "hooded") && (kind !== "gear" || typeof raw.hooded !== "boolean")) throw bad("ITEM_HOODED_INVALID", "hooded");

  // native / container: required for their kinds, rejected for every other kind (they would be dead, unverified data).
  if (NATIVE_KINDS.includes(kind)) { if (!has(raw, "native")) throw bad("ITEM_NATIVE_INVALID", "native"); }
  else if (has(raw, "native")) throw bad("ITEM_NATIVE_INVALID", "native");
  if (kind === "container") { if (!has(raw, "container")) throw bad("ITEM_CONTAINER_INVALID", "container"); }
  else if (has(raw, "container")) throw bad("ITEM_CONTAINER_INVALID", "container");

  const out = { name, label: raw.label };
  if (has(raw, "description")) out.description = raw.description;
  out.weight = raw.weight;
  out.stack = stack;
  out.kind = kind;
  out.image = image;
  out.usable = has(raw, "usable") ? raw.usable : false;
  out.consume = consume;
  if (has(raw, "cooldownMs")) out.cooldownMs = raw.cooldownMs;
  if (has(raw, "useTimeMs")) out.useTimeMs = raw.useTimeMs;
  if (has(raw, "durability")) out.durability = checkDurability(raw.durability, name);
  out.keepOnDeath = has(raw, "keepOnDeath") ? raw.keepOnDeath : false;
  if (has(raw, "rarity")) out.rarity = raw.rarity;
  if (NATIVE_KINDS.includes(kind)) out.native = checkNative(raw.native, kind, name, catalog);
  if (kind === "container") out.container = checkContainer(raw.container, name);
  if (has(raw, "actions")) out.actions = checkActions(raw.actions, name);
  if (kind === "gear") out.hooded = has(raw, "hooded") ? raw.hooded : false;
  return deepFreeze(out);
}

// Runs `fn` for every entry and tags a failure with the entry's position, so the log tells which one of the list is wrong.
function eachEntry(list, code, fn) {
  if (!Array.isArray(list)) throw new ItemDefinitionError(code, "entries");
  return list.map((entry, index) => {
    try { return fn(entry, index); }
    catch (error) { if (error instanceof ItemDefinitionError && error.index === null) throw new ItemDefinitionError(error.code, error.field, error.item, index); throw error; }
  });
}

// A whole item list: every definition valid and every name unique. Returns a frozen array of frozen definitions.
function validateItems(list, { catalog } = {}) {
  const seen = new Set();
  const items = eachEntry(list, "ITEMS_INVALID", entry => {
    const item = validateItemDefinition(entry, { catalog });
    if (seen.has(item.name)) throw new ItemDefinitionError("ITEM_NAME_DUPLICATE", "name", item.name);
    seen.add(item.name);
    return item;
  });
  return Object.freeze(items);
}

// `data/native-map.js`: [{ nativeId, item, ratio?: 1, maxPerDelta?: 1, maxPerSession }]. `nativeId` must be in the game catalog (`has`), `item` must be a defined item
// (`hasItem` is injected, like the starter kit check in config.js). `ratio` is the literal 1 in v1 and defaults to it. `maxPerDelta` (whole number
// 1..MAX_STACK_COUNT, default 1) is the largest `change` one native acquisition may carry; `maxPerSession` (mandatory, no default, whole number
// maxPerDelta..MAX_STACK_COUNT) caps the native units adopted per player session (SEC-02/SEC-16, enforced by loot.js). A native id appears
// once (the catalog lookup is case-insensitive, so the comparison is too). An empty map adopts nothing, which is the safe default.
function validateNativeMap(list, { catalog, hasItem } = {}) {
  if (typeof hasItem !== "function") throw new TypeError("hasItem must be a function");
  const seen = new Set();
  const entries = eachEntry(list, "NATIVE_MAP_INVALID", entry => {
    if (!isPlain(entry)) throw new ItemDefinitionError("NATIVE_MAP_INVALID", "entry");
    checkKeys(entry, NATIVE_MAP_KEYS, "NATIVE_MAP_UNKNOWN_KEY", null);
    if (!stringIn(entry.nativeId, 1, NATIVE_ID_MAX)) throw new ItemDefinitionError("NATIVE_MAP_NATIVE_ID_INVALID", "nativeId");
    if (catalogCall(catalog, "has", entry.nativeId, null) !== true) throw new ItemDefinitionError("NATIVE_MAP_NATIVE_ID_UNKNOWN", "nativeId");
    if (typeof entry.item !== "string" || !ITEM_NAME_PATTERN.test(entry.item) || hasItem(entry.item) !== true) throw new ItemDefinitionError("NATIVE_MAP_ITEM_UNKNOWN", "item");
    if (has(entry, "ratio") && entry.ratio !== 1) throw new ItemDefinitionError("NATIVE_MAP_RATIO_INVALID", "ratio");
    const maxPerDelta = has(entry, "maxPerDelta") ? entry.maxPerDelta : MAX_PER_DELTA_DEFAULT;
    if (!isInt(maxPerDelta, 1, MAX_STACK_COUNT)) throw new ItemDefinitionError("NATIVE_MAP_MAX_PER_DELTA_INVALID", "maxPerDelta");
    // SEC-16: the session quota is mandatory (no default; a missing value is invalid) and must allow at least one full delta, or the entry could never be adopted.
    if (!has(entry, "maxPerSession") || !isInt(entry.maxPerSession, maxPerDelta, MAX_STACK_COUNT)) throw new ItemDefinitionError("NATIVE_MAP_MAX_PER_SESSION_INVALID", "maxPerSession");
    const key = entry.nativeId.toLowerCase();
    if (seen.has(key)) throw new ItemDefinitionError("NATIVE_MAP_DUPLICATE", "nativeId");
    seen.add(key);
    // The canonical spelling of the game catalog, when it answers one (a catalog with only `has` keeps the written id).
    let found = null;
    if (typeof catalog.get === "function") found = catalogCall(catalog, "get", entry.nativeId, null);
    return Object.freeze({ nativeId: canonicalId(found, entry.nativeId), item: entry.item, ratio: 1, maxPerDelta, maxPerSession: entry.maxPerSession });
  });
  return Object.freeze(entries);
}

function checkCoords(value, id) {
  const bad = field => new ItemDefinitionError("STASH_COORDS_INVALID", field, id);
  if (!isPlain(value)) throw bad("coords");
  checkKeys(value, COORD_KEYS, "STASH_UNKNOWN_KEY", id);
  for (const axis of ["x", "y", "z"]) if (!isFiniteWithin(value[axis], COORDINATE_BOUND)) throw bad(`coords.${axis}`);
  if (!stringIn(value.areaId, 1, 128)) throw bad("coords.areaId");
  const out = { x: value.x, y: value.y, z: value.z, areaId: value.areaId };
  if (has(value, "virtualWorld")) { if (!isInt(value.virtualWorld, 0, MAX_INT_COLUMN)) throw bad("coords.virtualWorld"); out.virtualWorld = value.virtualWorld; }
  return out;
}

// One config stash (plan 4.9): { id, label, slots, maxWeight, personal, coords?, radius?, roles?, houses? }. `radius` (cm) defaults to 200 and only
// makes sense with `coords`. `roles` and `houses` are non-empty arrays when present (an empty list would be ambiguous: open to all or to none).
// `houses` holds ms-character `House` values with their exact spelling (ruling 6); the runtime check against the selected character is STORY-04.12.
function validateStashDefinition(raw) {
  if (!isPlain(raw)) throw new ItemDefinitionError("STASH_NOT_OBJECT");
  checkKeys(raw, STASH_KEYS, "STASH_UNKNOWN_KEY", null);
  if (typeof raw.id !== "string" || !SLUG_PATTERN.test(raw.id)) throw new ItemDefinitionError("STASH_ID_INVALID", "id");
  const id = raw.id;
  const bad = (code, field) => new ItemDefinitionError(code, field, id);
  if (!stringIn(raw.label, 1, 48) || raw.label.trim() === "") throw bad("STASH_LABEL_INVALID", "label");
  if (!isInt(raw.slots, 1, CONTAINER_SLOTS_MAX)) throw bad("STASH_SLOTS_INVALID", "slots");
  if (!isInt(raw.maxWeight, 1, MAX_INT_COLUMN)) throw bad("STASH_MAX_WEIGHT_INVALID", "maxWeight");
  if (typeof raw.personal !== "boolean") throw bad("STASH_PERSONAL_INVALID", "personal");
  const out = { id, label: raw.label, slots: raw.slots, maxWeight: raw.maxWeight, personal: raw.personal };
  if (has(raw, "coords")) out.coords = checkCoords(raw.coords, id);
  if (has(raw, "radius")) {
    if (!has(raw, "coords") || !isInt(raw.radius, 1, STASH_RADIUS_MAX)) throw bad("STASH_RADIUS_INVALID", "radius");
    out.radius = raw.radius;
  } else if (has(raw, "coords")) out.radius = STASH_RADIUS_DEFAULT;
  if (has(raw, "roles")) {
    if (!Array.isArray(raw.roles) || raw.roles.length < 1 || raw.roles.length > ROLES_MAX || !raw.roles.every(role => typeof role === "string" && ROLE_PATTERN.test(role))) throw bad("STASH_ROLES_INVALID", "roles");
    out.roles = [...raw.roles];
  }
  if (has(raw, "houses")) {
    if (!Array.isArray(raw.houses) || raw.houses.length < 1 || raw.houses.length > HOUSES.length || !raw.houses.every(house => typeof house === "string" && HOUSES.includes(house))) throw bad("STASH_HOUSES_INVALID", "houses");
    out.houses = [...raw.houses];
  }
  return deepFreeze(out);
}

function validateStashes(list) {
  const seen = new Set();
  const stashes = eachEntry(list, "STASHES_INVALID", entry => {
    const stash = validateStashDefinition(entry);
    if (seen.has(stash.id)) throw new ItemDefinitionError("STASH_ID_DUPLICATE", "id", stash.id);
    seen.add(stash.id);
    return stash;
  });
  return Object.freeze(stashes);
}

// Startup load (fail closed): validates the three data files against the injected catalog and returns the frozen result. Any invalid entry throws
// an ItemDefinitionError with a named code, so the caller (STORY-04.05) never becomes ready on bad definitions. The data files are required lazily
// and can be replaced for tests.
function loadDefinitions({ catalog, items, nativeMap, stashes } = {}) {
  const rawItems = items !== undefined ? items : require("../data/items");
  const rawMap = nativeMap !== undefined ? nativeMap : require("../data/native-map");
  const rawStashes = stashes !== undefined ? stashes : require("../data/stashes");
  const checkedItems = validateItems(rawItems, { catalog });
  const names = new Set(checkedItems.map(item => item.name));
  return Object.freeze({
    items: checkedItems,
    nativeMap: validateNativeMap(rawMap, { catalog, hasItem: name => names.has(name) }),
    stashes: validateStashes(rawStashes),
  });
}

module.exports = {
  ItemDefinitionError, validateItemDefinition, validateItems, validateNativeMap, validateStashDefinition, validateStashes, loadDefinitions,
  GEAR_SLOTS, HOUSES, KINDS, NATIVE_KINDS, RARITIES, ITEM_NAME_PATTERN, IMAGE_PATTERN, MAX_STACK_COUNT, MAX_WEIGHT,
  GEAR_STAT_FIELDS, GEAR_STAT_LIMITS,
};
