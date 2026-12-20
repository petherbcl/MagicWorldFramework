"use strict";

// Strict configuration of ms-inventory (STORY-02.02; plan 4.11 and rulings 9, 12 and 13 of 4.12).
// Precedence: process env > ms-inventory/.env > defaults. An invalid value throws an InventoryConfigError with a stable code and the
// resource does not start (server/main.js logs only the code; ms-character then falls back per D18). The message never carries a
// configuration value, only the variable name. There is no database setting here: persistence goes through ms-sql.

const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

class InventoryConfigError extends Error {
  constructor(code, detail = "") { super(detail ? `${code}: ${detail}` : code); this.name = "InventoryConfigError"; this.code = code; }
}
const fail = (code, detail) => { throw new InventoryConfigError(code, detail); };

// Bounds of ruling 9 (inclusive). Weight has no ruling: see PLAYER_WEIGHT below.
const BOUNDS = Object.freeze({
  PLAYER_SLOTS: Object.freeze({ min: 10, max: 100, fallback: 50 }),
  // Grams. The architect gave only the default (30000). The upper bound is the INT column `ms_inventories.max_weight` (plan 3.2), the
  // lower bound just refuses 0 (an inventory that can carry nothing). To be ratified by the Architect.
  PLAYER_WEIGHT: Object.freeze({ min: 1, max: 2147483647, fallback: 30000 }),
  DROP_TTL_MINUTES: Object.freeze({ min: 1, max: 10080, fallback: 60 }),
  DROP_MAX: Object.freeze({ min: 10, max: 2000, fallback: 300 }),
  DROP_PLAYER_MAX: Object.freeze({ min: 1, max: 100, fallback: 10 }), // SEC-05: live player drops per character
  INTERACT_DISTANCE: Object.freeze({ min: 100, max: 1000, fallback: 300 }), // cm
  LOG_RETENTION_DAYS: Object.freeze({ min: 7, max: 3650, fallback: 90 }),
});

const DROP_MODEL_MAX = 256;
// The drop mesh chosen in the in-game spike (ruling 4.13-7). The only place in the resource that spells the path.
const DEFAULT_DROP_MODEL = "/Game/Environment/Hogwarts/Meshes/Props/SM_HW_DAO_JewelryBox_A.SM_HW_DAO_JewelryBox_A";
const DEATH_MODES = Object.freeze(["none", "galleons", "all"]);
const DEFAULT_DEATH_MODE = "none";

const STARTER_KIT_MAX_ENTRIES = 16;
const STARTER_KIT_MAX_CHARS = 4096; // raw JSON length, far above 16 valid entries
const STARTER_KIT_COUNT_MAX = 999999999; // same ceiling as the galleon stack (P9) and MAX_MONEY of ms-hud
const ITEM_NAME_PATTERN = /^[a-z][a-z0-9_]{0,47}$/; // P11, the item name pattern of the definitions (STORY-02.03)
const STARTER_ENTRY_KEYS = Object.freeze(["name", "count"]);

// D21, like ms-hud: the open key comes from an allow-list. Letters: the TASK-01 spike (f) pressed these with the inventory and gear pages
// locked and the game ignored them while Key.bind fired: b c f g h i j k n o t u v x y z. The game reacted to m (map) and p, so those are
// reserved below. a d e l q r s w (movement, interaction) were not pressed in the spike and stay out until someone tests them.
const OPEN_KEY_LETTERS = "bcfghijknotuvxyz";
const KEY_PATTERN = new RegExp(`^(?:[${OPEN_KEY_LETTERS}]|f[5-8]|(?:numpad|num)[0-9])$`);
// m and p: the game reacted in the TASK-01 spike. 1..4 and f1..f4: spell sets. f9: ArcaneMP settings, f10: game settings, f11: fullscreen, f12: Steam screenshot (same as ms-hud).
const RESERVED_KEY_PATTERN = /^(?:[1-4]|[mp]|f(?:[1-4]|9|1[0-2]))$/;
const DEFAULT_OPEN_KEY = "i";

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u; // control and format characters (bidi overrides, zero width), line/paragraph separators
const DIGITS = /^[0-9]{1,10}$/; // no sign, no exponent, no hex, no decimals

// Hardcoded, not environment variables (ruling 13). Per-player token bucket of the client event guard (controller.js), the shape of ms-hud's.
const LIMITS = Object.freeze({ burst: 10, refillMs: 500 });

function readEnvFile(filename) {
  if (!filename) return {};
  try { return parseEnv(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    return fail("ENV_FILE_UNREADABLE");
  }
}

// Unset, empty or blank = fallback. Otherwise a plain decimal integer inside [min, max].
function parseInteger(env, name, code, { min, max, fallback }) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const text = raw.trim();
  if (!DIGITS.test(text)) fail(code, name);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(code, name);
  return value;
}

function parseDeathMode(env) {
  const raw = env.MS_INVENTORY_DEATH_MODE;
  if (raw === undefined || raw.trim() === "") return DEFAULT_DEATH_MODE;
  const mode = raw.trim().toLowerCase();
  if (!DEATH_MODES.includes(mode)) fail("DEATH_MODE_INVALID", "MS_INVENTORY_DEATH_MODE");
  return mode;
}

// Asset path of the drop mesh. Unset or empty = the default. Only the shape is checked here: the server cannot tell whether the game can load
// a path (only a client reports a failed spawn).
function parseDropModel(env) {
  const raw = env.MS_INVENTORY_DROP_MODEL;
  if (raw === undefined || raw.trim() === "") return DEFAULT_DROP_MODEL;
  const model = raw.trim();
  if (model.length > DROP_MODEL_MAX || CONTROL_CHARACTERS.test(model)) fail("DROP_MODEL_INVALID", "MS_INVENTORY_DROP_MODEL");
  return model;
}

function parseKey(env) {
  const raw = env.MS_INVENTORY_OPEN_KEY;
  if (raw === undefined || raw.trim() === "") return DEFAULT_OPEN_KEY;
  const key = raw.trim().toLowerCase();
  if (RESERVED_KEY_PATTERN.test(key)) fail("KEY_RESERVED", "MS_INVENTORY_OPEN_KEY");
  if (!KEY_PATTERN.test(key)) fail("KEY_INVALID", "MS_INVENTORY_OPEN_KEY");
  return key;
}

// Shape of an already parsed kit: array of at most 16 exact { name, count } entries. Returns a frozen copy.
function checkStarterKitShape(list) {
  if (!Array.isArray(list) || list.length > STARTER_KIT_MAX_ENTRIES) fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT");
  return Object.freeze(list.map(entry => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT");
    if (Object.keys(entry).length !== STARTER_ENTRY_KEYS.length || !STARTER_ENTRY_KEYS.every(key => Object.prototype.hasOwnProperty.call(entry, key))) {
      fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT");
    }
    if (typeof entry.name !== "string" || !ITEM_NAME_PATTERN.test(entry.name)) fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT");
    if (!Number.isInteger(entry.count) || entry.count < 1 || entry.count > STARTER_KIT_COUNT_MAX) fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT");
    return Object.freeze({ name: entry.name, count: entry.count });
  }));
}

// JSON array of { name, count }. Unset, empty or blank = [].
function parseStarterKit(env) {
  const raw = env.MS_INVENTORY_STARTER_KIT;
  if (raw === undefined || raw.trim() === "") return Object.freeze([]);
  if (raw.length > STARTER_KIT_MAX_CHARS) fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT");
  let list;
  try { list = JSON.parse(raw); } catch { return fail("STARTER_KIT_INVALID", "MS_INVENTORY_STARTER_KIT"); }
  return checkStarterKitShape(list);
}

// Existence check of the kit against the loaded item definitions (ruling 9). Pure: the predicate is injected, this file never imports the
// item catalog. The startup call is made in STORY-04.05; an unknown name fails closed. Returns the frozen kit.
function validateStarterKit(kit, hasItem) {
  if (typeof hasItem !== "function") throw new TypeError("hasItem must be a function");
  const checked = checkStarterKitShape(kit);
  for (const entry of checked) if (hasItem(entry.name) !== true) fail("STARTER_KIT_ITEM_UNKNOWN", "MS_INVENTORY_STARTER_KIT");
  return checked;
}

function loadConfig(env = process.env, options = {}) {
  const own = options.envFile !== undefined ? options.envFile : env === process.env ? path.resolve(__dirname, "../.env") : null;
  env = { ...readEnvFile(own), ...env };
  return Object.freeze({
    playerSlots: parseInteger(env, "MS_INVENTORY_PLAYER_SLOTS", "PLAYER_SLOTS_INVALID", BOUNDS.PLAYER_SLOTS),
    playerWeight: parseInteger(env, "MS_INVENTORY_PLAYER_WEIGHT", "PLAYER_WEIGHT_INVALID", BOUNDS.PLAYER_WEIGHT),
    dropTtlMinutes: parseInteger(env, "MS_INVENTORY_DROP_TTL_MINUTES", "DROP_TTL_INVALID", BOUNDS.DROP_TTL_MINUTES),
    dropMax: parseInteger(env, "MS_INVENTORY_DROP_MAX", "DROP_MAX_INVALID", BOUNDS.DROP_MAX),
    dropPlayerMax: parseInteger(env, "MS_INVENTORY_DROP_PLAYER_MAX", "DROP_PLAYER_MAX_INVALID", BOUNDS.DROP_PLAYER_MAX),
    dropModel: parseDropModel(env),
    deathMode: parseDeathMode(env),
    starterKit: parseStarterKit(env),
    interactDistance: parseInteger(env, "MS_INVENTORY_INTERACT_DISTANCE", "INTERACT_DISTANCE_INVALID", BOUNDS.INTERACT_DISTANCE),
    logRetentionDays: parseInteger(env, "MS_INVENTORY_LOG_RETENTION_DAYS", "LOG_RETENTION_INVALID", BOUNDS.LOG_RETENTION_DAYS),
    openKey: parseKey(env),
    limits: LIMITS,
  });
}

module.exports = { loadConfig, validateStarterKit, InventoryConfigError, BOUNDS, LIMITS, DEATH_MODES, KEY_PATTERN, ITEM_NAME_PATTERN };
