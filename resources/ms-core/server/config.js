"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");
const { UNIQUE_IDENTIFIERS } = require("./validation");

function readEnvFile(filename) {
  if (!filename) return {};
  try { return parseEnv(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error("MS_CORE_ENV_FILE_UNREADABLE");
  }
}

function integer(env, key, fallback, min, max) {
  if (env[key] === undefined || env[key] === "") return fallback;
  const value = Number(env[key]);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
  return value;
}
function parseRequired(value) {
  const groups = new Map();
  for (const part of String(value || "").split(",")) {
    if (!part.trim()) continue;
    const kinds = [...new Set(part.split("|").map(kind => kind.trim()))];
    for (const kind of kinds) if (!UNIQUE_IDENTIFIERS.includes(kind)) throw new Error("Invalid MS_REQUIRED_IDENTIFIERS: " + (kind || part.trim()));
    const key = [...kinds].sort().join("|");
    if (!groups.has(key)) groups.set(key, Object.freeze(kinds));
  }
  return [...groups.values()];
}
const MENU_PAGES = Object.freeze(["inventory", "gear", "talents", "quests", "map", "mail", "collections", "challenges", "settings"]);
const DEFAULT_LOCKED_MENU_PAGES = "";
// Comma-separated pause menu pages kept shut before the session is ready (empty = none).
function parseMenuPages(value) {
  const pages = [];
  for (const part of String(value).split(",")) {
    const page = part.trim();
    if (!page) continue;
    if (!MENU_PAGES.includes(page)) throw new Error("Invalid MS_LOCKED_MENU_PAGES: " + page);
    if (!pages.includes(page)) pages.push(page);
  }
  return Object.freeze(pages);
}
// Comma-separated game menus (and the keys that open them) kept shut for the whole session: tool wheel (Tab), action screen (T)
// and the pause menu itself. Empty = none.
const GAME_MENUS = Object.freeze(["pauseMenu", "actionScreen", "toolWheel"]);
function parseGameMenus(value) {
  const menus = [];
  for (const part of String(value).split(",")) {
    const menu = part.trim();
    if (!menu) continue;
    if (!GAME_MENUS.includes(menu)) throw new Error("Invalid MS_DISABLED_GAME_MENUS: " + menu);
    if (!menus.includes(menu)) menus.push(menu);
  }
  return Object.freeze(menus);
}
function boolean(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Invalid ${key}`);
}
function density(env, key, fallback) {
  if (env[key] === undefined || env[key] === "") return fallback;
  const value = Number(env[key]);
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`Invalid ${key}`);
  return value;
}
const MENU = Object.freeze({ openMinIntervalMs: 300, ingressBurst: 6, ingressRefillMs: 500, closedBurst: 4, closedRefillMs: 500, refreshMs: 1000, maxOpenMs: 600000, hintDelayMs: 700, hintDurationMs: 6000 });
function loadConfig(env = process.env, options = {}) {
  const usesProcessEnv = env === process.env;
  // Explicit test environments stay isolated unless a file is requested.
  const envFile = options.envFile !== undefined ? options.envFile :
    env === process.env ? path.resolve(__dirname, "../.env") : null;
  // Never mutate process.env or replace values explicitly supplied by the host.
  env = { ...readEnvFile(envFile), ...env };
  const serverKey = env.MS_SERVER_KEY || "MagicSchoolRP";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(serverKey)) throw new Error("Invalid MS_SERVER_KEY");
  let formUrl = env.MS_ALLOWLIST_FORM_URL || "";
  if (formUrl) {
    const url = new URL(formUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid MS_ALLOWLIST_FORM_URL");
    formUrl = url.href;
  }
  // Comma-separated account identifiers that every connection must announce (e.g. "discordId,steamId").
  // "," means AND, "|" means OR within a group: "discordId,steamId|epicId" = Discord AND (Steam OR Epic).
  // Parsed into groups; each group needs at least one of its identifiers.
  const requiredIdentifiers = Object.freeze(parseRequired(env.MS_REQUIRED_IDENTIFIERS));
  const customMenu = boolean(env, "MS_CUSTOM_MENU", true);
  const disabledGameMenus = parseGameMenus(env.MS_DISABLED_GAME_MENUS === undefined ? "" : env.MS_DISABLED_GAME_MENUS);
  // The custom menu wins over a disabled native pause menu (plan P1, Q1): warn by code, never block startup.
  // Explicit test environments stay silent unless a logger is supplied.
  const logger = options.logger !== undefined ? options.logger : usesProcessEnv ? console : null;
  if (customMenu && disabledGameMenus.includes("pauseMenu") && logger && typeof logger.warn === "function") {
    logger.warn("[ms-core] MENU_PAUSE_MENU_CONFLICT: MS_CUSTOM_MENU=true with pauseMenu in MS_DISABLED_GAME_MENUS; the custom menu stays enabled and Map/Settings are disabled");
  }
  return Object.freeze({
    // No database settings here: the connection belongs to ms-sql (resources/ms-sql/.env).
    serverKey, formUrl, requiredIdentifiers,
    disabledGameMenus,
    // Custom ESC menu (ms-core 0.9.0). false behaves like 0.8.1.
    customMenu,
    menu: MENU,
    // Death and respawn (0.10.0, moved from ms-character). true: a dead player respawns by the game's own rules (full
    // health). false: nobody respawns on their own and Core.Players.revive(playerId, health) decides the health they get up with.
    respawn: boolean(env, "MS_RESPAWN_ENABLED", true),
    // A character saved dead whose entry is still being presented (enterGame with deferDeath, e.g. the ms-spawn cover with the
    // body hidden and no collision) goes down on Players.finishEntry, or after this long at the latest (ms-core 0.11.0).
    // Above ms-spawn's longest finish (area timeout up to 60 s plus the fade), so an honest client always finishes first.
    deferredDeathMs: 90000,
    // Ambient NPC crowd (students, townsfolk, seat fillers), applied by each client once the session starts.
    population: Object.freeze({ ambient: boolean(env, "MS_AMBIENT_POPULATION", true), density: density(env, "MS_POPULATION_DENSITY", 1) }),
    // Hide every native map/minimap icon (shops, Floo Flames, collectibles, quests...), applied by each client (ms-core 0.11.0).
    hideNativeMapIcons: boolean(env, "MS_HIDE_NATIVE_MAP_ICONS", false),
    lockedMenuPages: parseMenuPages(env.MS_LOCKED_MENU_PAGES === undefined ? DEFAULT_LOCKED_MENU_PAGES : env.MS_LOCKED_MENU_PAGES),
    approvalTimeoutMs: integer(env, "MS_APPROVAL_TIMEOUT_SECONDS", 1800, 60, 86400) * 1000,
    accessPollMs: integer(env, "MS_ACCESS_POLL_SECONDS", 5, 1, 60) * 1000,
    maxSessions: 128,
    // How long a leaving player's state save (persistence providers, e.g. ms-character) may take before the session is
    // closed anyway; a save that takes longer is logged as SAVE_TIMEOUT and keeps running.
    leaveSaveTimeoutMs: 15000,
    // SEC-03: how long a database outage is tolerated before sessions that are not ready are kicked.
    outageGraceMs: 5 * 60 * 1000,
    // R-02: native handshake semaphore (concurrent jobs, waiting queue, per-job timeout).
    admission: Object.freeze({ concurrency: 3, maxQueue: 256, taskTimeoutMs: 15000 }),
    // Client Utils player queries (0.11.0): per-player bucket, radius cap and how far from the requester the coords may be (cm).
    playerQuery: Object.freeze({ burst: 10, refillMs: 200, maxDistance: 5000, maxOffset: 5000, maxResults: 32 }),
    // Callback export (0.11.0): per-player bucket for requests and replies, JSON size cap (characters) for arguments and results,
    // server -> client timeout and how many of those may wait per player.
    callbacks: Object.freeze({ burst: 20, refillMs: 100, maxPayload: 16384, timeoutMs: 10000, maxPendingPerPlayer: 32 }),
    // Commands export (0.11.0): per-player bucket over every registered chat command.
    commands: Object.freeze({ burst: 5, refillMs: 1000 }),
    quarantineWorldBase: 3000000000,
    spawn: { position: { x: 385396, y: -480395.75, z: -77138.5 }, yaw: -126.9 },
    rolePermissions: { player: ["users.metadata.self"],
      moderator: ["users.read", "allowlist.manage", "bans.manage", "inventory.search"], admin: ["*"],
      // Roles ms-character gives every character for its house; no permissions of their own, but known to Roles.set and the admin tool.
      gryffindor: [], hufflepuff: [], ravenclaw: [], slytherin: [], unaffiliated: [] },
  });
}
module.exports = { loadConfig };
