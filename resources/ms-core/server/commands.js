"use strict";
// Chat command registry (ox_lib style lib.addCommand, ms-core 0.11.0), the server's `Commands` export.
//   Commands.add(["givemoney", "gm"], { resource: "ms-hud", help: "...", permission: "money.give",
//     params: [{ name: "target", type: "playerId" }, { name: "amount", type: "integer" }] }, (playerId, args, raw) => { ... });
// Pure: sessions, permissions, players, the chat reply and the clock are injected; main.js only forwards `chatCommand`.
// Unknown commands are ignored (other resources may listen to chatCommand themselves). Player-facing replies are pt-PT.
const { createBucket } = require("./bucket");

const COMMAND = /^[a-z0-9_-]{1,32}$/;
const PARAM = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PERMISSION = /^[a-z0-9_.*-]{1,64}$/;
const RESOURCE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TYPES = Object.freeze(["string", "number", "integer", "playerId", "userId", "longString"]);
const ACCESS = Object.freeze(["inGame", "ready", "any"]);
// ms-core's own chatCommand listener answers these; a registered copy would run twice.
const RESERVED = Object.freeze(["id", "registo"]);

const TEXT = Object.freeze({
  usage: "Uso: ",
  notInGame: "Tens de estar em jogo com uma personagem para usar este comando.",
  notReady: "Aguarda a identificação da tua conta.",
  rateLimited: "Aguarda antes de repetir.",
  failed: "Não foi possível executar o comando.",
});

// Plain object: `{}` or Object.create(null), also when made in another V8 context (another resource's realm has its own
// Object.prototype, whose own prototype is null). Arrays, Map, Date and class instances are refused.
const isPlainObject = value => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || (Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(value) === "[object Object]");
};

function checkParams(params) {
  if (params === undefined) return Object.freeze([]);
  if (!Array.isArray(params) || params.length > 16) throw new TypeError("Commands.add: params must be an array of at most 16");
  const out = [], seen = new Set();
  let optionalSeen = false;
  params.forEach((param, index) => {
    if (!isPlainObject(param) || typeof param.name !== "string" || !PARAM.test(param.name) || seen.has(param.name)) throw new TypeError("Commands.add: invalid param name");
    const type = param.type === undefined ? "string" : param.type;
    if (!TYPES.includes(type)) throw new TypeError("Commands.add: param type must be one of " + TYPES.join(", "));
    if (type === "longString" && index !== params.length - 1) throw new TypeError("Commands.add: longString must be the last param");
    if (param.optional !== undefined && typeof param.optional !== "boolean") throw new TypeError("Commands.add: optional must be a boolean");
    if (param.help !== undefined && (typeof param.help !== "string" || param.help.length > 128)) throw new TypeError("Commands.add: param help must be a string of at most 128");
    if (param.optional) optionalSeen = true;
    else if (optionalSeen) throw new TypeError("Commands.add: a required param cannot follow an optional one");
    seen.add(param.name);
    out.push(Object.freeze({ name: param.name, type, optional: param.optional === true, help: param.help || "" }));
  });
  return Object.freeze(out);
}

function usage(name, params) {
  return TEXT.usage + "/" + name + params.map(p => " " + (p.optional ? "[" + p.name + "]" : "<" + p.name + ">")).join("");
}

/**
 * config: { burst, refillMs } (config.commands). session(playerId) -> { key, ready, inGame } | null.
 * hasPermission(playerId, permission) -> Promise<boolean>. isConnectedPlayer(id) -> boolean (playerId params).
 * reply(player, text) sends a chat line to that player. logger.error(text).
 */
function createCommands({ config, session, hasPermission, isConnectedPlayer, reply, logger = console, now }) {
  const commands = new Map(); // name (and alias) -> entry
  const buckets = new Map();

  function add(names, options, handler) {
    const list = typeof names === "string" ? [names] : names;
    if (!Array.isArray(list) || list.length < 1 || list.length > 8) throw new TypeError("Commands.add: names must be a name or an array of 1 to 8 names");
    const lower = list.map(name => (typeof name === "string" ? name.toLowerCase() : name));
    if (!lower.every(name => typeof name === "string" && COMMAND.test(name)) || new Set(lower).size !== lower.length) throw new TypeError("Commands.add: names are 1-32 chars of a-z 0-9 _ -");
    if (!isPlainObject(options) || typeof options.resource !== "string" || !RESOURCE.test(options.resource)) throw new TypeError("Commands.add: options.resource (the calling resource's name) is required");
    if (typeof handler !== "function") throw new TypeError("Commands.add: handler must be a function");
    const access = options.access === undefined ? "inGame" : options.access;
    if (!ACCESS.includes(access)) throw new TypeError("Commands.add: access must be inGame, ready or any");
    if (options.permission !== undefined && (typeof options.permission !== "string" || !PERMISSION.test(options.permission))) throw new TypeError("Commands.add: invalid permission");
    if (options.help !== undefined && (typeof options.help !== "string" || options.help.length > 256)) throw new TypeError("Commands.add: help must be a string of at most 256");
    for (const name of lower) {
      if (RESERVED.includes(name)) throw Object.assign(new Error("ms-core Commands: RESERVED " + name), { code: "RESERVED" });
      if (commands.has(name)) throw Object.assign(new Error("ms-core Commands: ALREADY_REGISTERED " + name), { code: "ALREADY_REGISTERED" });
    }
    const entry = Object.freeze({ names: Object.freeze(lower), resource: options.resource, access, permission: options.permission ?? null,
      help: options.help ?? "", params: checkParams(options.params), handler });
    for (const name of lower) commands.set(name, entry);
    return () => { for (const name of entry.names) if (commands.get(name) === entry) commands.delete(name); };
  }

  function remove(name) {
    const entry = typeof name === "string" ? commands.get(name.toLowerCase()) : null;
    if (!entry) return false;
    for (const alias of entry.names) commands.delete(alias);
    return true;
  }

  /** The parsed arguments by name, or null when they do not fit. */
  function parse(entry, playerId, args) {
    const out = {};
    const { params } = entry;
    const last = params[params.length - 1];
    if (!(last && last.type === "longString") && args.length > params.length) return null;
    for (let i = 0; i < params.length; i++) {
      const param = params[i];
      if (i >= args.length) { if (!param.optional) return null; out[param.name] = null; continue; }
      const text = param.type === "longString" ? args.slice(i).join(" ") : args[i];
      let value = null;
      switch (param.type) {
        case "string": case "longString": value = text.length <= 512 ? text : null; break;
        case "number": value = /^-?\d{1,15}(\.\d{1,15})?$/.test(text) ? Number(text) : null; break;
        case "integer": value = /^-?\d{1,15}$/.test(text) ? Number(text) : null; break;
        case "userId": value = /^[1-9][0-9]{0,18}$/.test(text) ? text : null; break;
        case "playerId": {
          const id = text.toLowerCase() === "me" ? playerId : /^\d{1,16}$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
          value = id !== null && isConnectedPlayer(id) ? id : null;
          break;
        }
      }
      if (value === null) return null;
      out[param.name] = value;
    }
    return Object.freeze(out);
  }

  function take(playerId) {
    let bucket = buckets.get(playerId);
    if (!bucket) { bucket = createBucket({ burst: config.burst, refillMs: config.refillMs, now }); buckets.set(playerId, bucket); }
    return bucket.take();
  }

  /** chatCommand: resolves true when the command is registered here (whatever the outcome), false otherwise. Never rejects. */
  async function handle(player, message, command, args) {
    if (!player || !Number.isFinite(player.id) || typeof command !== "string") return false;
    const entry = commands.get(command.toLowerCase());
    if (!entry) return false;
    const say = text => { try { reply(player, text); } catch { /* disconnected */ } };
    try {
      if (!take(player.id)) { if (!entry.permission) say(TEXT.rateLimited); return true; }
      const before = session(player.id);
      if (entry.access === "inGame" && before?.inGame !== true) {
        // A staff command stays hidden from anyone without its permission, here too.
        if (!entry.permission) say(TEXT.notInGame);
        return true;
      }
      if (entry.access === "ready" && before?.ready !== true) { if (!entry.permission) say(TEXT.notReady); return true; }
      const key = before ? before.key : null;
      if (entry.permission) {
        // A failed check (database down) is a denial, silent like any other: it must not reveal the command either.
        let granted = false;
        try { granted = (await hasPermission(player.id, entry.permission)) === true; } catch { granted = false; }
        if (!granted) return true;
      }
      // Staleness: the permission check awaited the database; the same connection and session must still be there.
      if (player.connected === false || (session(player.id)?.key ?? null) !== key) return true;
      const words = Array.isArray(args) ? args.filter(word => typeof word === "string" && word.length > 0) : [];
      const parsed = parse(entry, player.id, words);
      if (!parsed) { say(usage(command.toLowerCase(), entry.params)); return true; }
      await entry.handler(player.id, parsed, typeof message === "string" ? message : "");
    } catch (error) {
      logger.error("[ms-core] command /" + command.toLowerCase() + " failed: " + (error?.code || error?.name || "Error"));
      say(TEXT.failed);
    }
    return true;
  }

  function resourceStopped(resourceName) {
    for (const [name, entry] of [...commands]) if (entry.resource === resourceName) commands.delete(name);
  }

  const api = Object.freeze({
    add, remove,
    has: name => typeof name === "string" && commands.has(name.toLowerCase()),
    /** Every registered command once (aliases included), without handlers. */
    list: () => [...new Set(commands.values())].map(e => ({ names: [...e.names], resource: e.resource, help: e.help, access: e.access,
      permission: e.permission, params: e.params.map(p => ({ ...p })), usage: usage(e.names[0], e.params) })),
  });

  return Object.freeze({ api, handle, resourceStopped, playerLeft: playerId => buckets.delete(playerId), stop: () => { commands.clear(); buckets.clear(); } });
}

module.exports = { createCommands, TEXT, RESERVED };
