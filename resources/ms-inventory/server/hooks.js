"use strict";

// The veto hooks of ms-inventory (STORY-04.03; plan 4.1 and P5). Pure: the clock and the logger are injected, nothing touches ArcaneMP globals.
// `check(event, ctx)` is the seam the service of inventory.js already calls (`hooks.check`): it answers `false` when the action is vetoed, `true`
// otherwise. Rules:
//   - Hooks are SYNCHRONOUS. Only an explicit `false` vetoes. A throw is a veto (throttled log, no message or value in the line). A handler that
//     returns a Promise (an async function) is a veto too: its answer would arrive after the mutation, so it could never have vetoed, and failing
//     closed makes the mistake visible at once instead of silently ignoring a veto the author wanted. Its rejection is swallowed.
//   - Hooks run in registration order and the first veto stops the chain.
//   - A hook receives a frozen deep copy of the context, so it can neither change the request nor reach a service object.
//   - While a hook runs, `running()` is true; the export refuses mutations called from inside a hook (BUSY), so a hook can never change the state
//     under the mutation that is checking it.
//   - A filter `{ items?, inventories? }` limits when the hook is called; both given = both must match. `items` is compared with the context's
//     `name`, `inventories` with its `key`, `from.key` and `to.key`. An event whose context has no item name never calls a hook that filters items.

const { ITEM_NAME_PATTERN } = require("./items");
const { kindOfKey } = require("./inventory");
const { isResourceName } = require("./resources");

const HOOK_EVENTS = Object.freeze(["move", "create", "remove", "use", "give", "drop", "open", "equip"]);
const MAX_HOOKS_PER_RESOURCE = 64; // the plan gives no bound; an unbounded registry is never accepted
const FILTER_MAX = 64;
const LOG_THROTTLE_MS = 60 * 1000;
const FILTER_KEYS = Object.freeze(["items", "inventories"]);

const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const fail = () => ({ ok: false, code: "INVALID_INPUT" });

// A short identifier of a thrown value for the log: never its message, which may carry data.
function codeOf(error) {
  const candidate = error && (typeof error.code === "string" ? error.code : typeof error.name === "string" ? error.name : null);
  return candidate !== null && /^[A-Za-z0-9_]{1,48}$/.test(candidate) ? candidate : "UNKNOWN";
}

function deepFreezeCopy(value) {
  const copy = structuredClone(value);
  const freeze = node => {
    if (node !== null && typeof node === "object" && !Object.isFrozen(node)) { Object.freeze(node); for (const key of Object.keys(node)) freeze(node[key]); }
    return node;
  };
  return freeze(copy);
}

// null = malformed. The names of a list are checked with `valid`; the list must hold 1..FILTER_MAX distinct entries (an empty list would be
// ambiguous: "never called" or "no restriction", so it is refused).
function parseList(value, valid) {
  if (!Array.isArray(value) || value.length < 1 || value.length > FILTER_MAX) return null;
  const set = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || !valid(entry)) return null;
    set.add(entry);
  }
  return set;
}
const validName = name => ITEM_NAME_PATTERN.test(name);
const validKey = key => kindOfKey(key) !== null;

function parseFilter(filter) {
  if (filter === undefined) return { items: null, inventories: null };
  if (!isPlain(filter)) return null;
  for (const key of Object.keys(filter)) if (!FILTER_KEYS.includes(key)) return null;
  const out = { items: null, inventories: null };
  if (Object.prototype.hasOwnProperty.call(filter, "items")) { out.items = parseList(filter.items, validName); if (out.items === null) return null; }
  if (Object.prototype.hasOwnProperty.call(filter, "inventories")) { out.inventories = parseList(filter.inventories, validKey); if (out.inventories === null) return null; }
  return out;
}

function matches(hook, ctx) {
  if (hook.items !== null && !(typeof ctx.name === "string" && hook.items.has(ctx.name))) return false;
  if (hook.inventories !== null) {
    const keys = [ctx.key, ctx.from && ctx.from.key, ctx.to && ctx.to.key];
    if (!keys.some(key => typeof key === "string" && hook.inventories.has(key))) return false;
  }
  return true;
}

function createHooks({ clock, logger = console } = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const list = []; // registration order
  const lastLog = new Map();
  let nextId = 1;
  let depth = 0;

  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a mutation */ }
  }

  // { ok: true, id } or { ok: false, code: "INVALID_INPUT" }. `id` is a positive integer, unique for the life of the process.
  function register(resource, event, handler, filter) {
    if (!isResourceName(resource) || !HOOK_EVENTS.includes(event) || typeof handler !== "function") return fail();
    const parsed = parseFilter(filter);
    if (parsed === null) return fail();
    if (list.filter(hook => hook.resource === resource).length >= MAX_HOOKS_PER_RESOURCE) return fail();
    const hook = { id: nextId++, resource, event, handler, items: parsed.items, inventories: parsed.inventories, live: true };
    list.push(hook);
    return { ok: true, id: hook.id };
  }

  function drop(hook) {
    hook.live = false;
    const index = list.indexOf(hook);
    if (index !== -1) list.splice(index, 1);
  }
  // Removes one hook by id; with `resource`, only when that resource owns it. Returns whether something was removed.
  function remove(id, resource) {
    const hook = list.find(candidate => candidate.id === id);
    if (!hook || (resource !== undefined && hook.resource !== resource)) return false;
    drop(hook);
    return true;
  }
  // Removes every hook of a resource (its resourceStop). Returns how many.
  function removeResource(resource) {
    const owned = list.filter(hook => hook.resource === resource);
    for (const hook of owned) drop(hook);
    return owned.length;
  }

  // false = vetoed. Never throws.
  function check(event, ctx) {
    const candidates = list.filter(hook => hook.event === event);
    if (candidates.length === 0) return true;
    let frozen;
    try { frozen = deepFreezeCopy(ctx === undefined ? {} : ctx); }
    catch { logThrottled("context " + event, `[ms-inventory] the context of a ${event} check could not be copied; the action was vetoed`); return false; }
    depth += 1;
    try {
      for (const hook of candidates) {
        if (!hook.live || !matches(hook, frozen)) continue; // a hook removed by an earlier one of this chain is skipped
        let result;
        try { result = hook.handler(frozen); }
        catch (error) {
          logThrottled(`${hook.resource} ${event} threw`, `[ms-inventory] a ${event} hook of ${hook.resource} threw: ${codeOf(error)}; the action was vetoed`);
          return false;
        }
        let thenable;
        try { thenable = result !== null && (typeof result === "object" || typeof result === "function") && typeof result.then === "function"; } catch { thenable = true; }
        if (thenable) {
          try { result.then(undefined, () => {}); } catch { /* a hostile thenable */ }
          logThrottled(`${hook.resource} ${event} promise`, `[ms-inventory] a ${event} hook of ${hook.resource} returned a Promise: hooks are synchronous; the action was vetoed`);
          return false;
        }
        if (result === false) return false;
      }
      return true;
    } finally { depth -= 1; }
  }

  return Object.freeze({
    register, remove, removeResource, check,
    running: () => depth > 0,
    size: () => list.length,
  });
}

module.exports = { createHooks, HOOK_EVENTS, MAX_HOOKS_PER_RESOURCE, FILTER_MAX, LOG_THROTTLE_MS };
