"use strict";

// The use handlers and the extra context-menu actions other resources register (STORY-04.03; plan 4.1 registerUse / registerAction). This file
// only stores them, per resource, and drops them on that resource's stop. Calling them (the slot lock, the 10 s timeout, consume, cooldown, the
// `use` event) is STORY-04.07: it reads `getUse(name)` and `getAction(name, actionId)`.
//
// One handler per item and one per (item, action id): a second registration is refused (INVALID_INPUT) instead of silently replacing the first,
// because two resources answering for the same item would be a bug nobody could see. The item does not have to exist yet: its resource may
// register it later, and `usable` is checked at use time.

const { ITEM_NAME_PATTERN } = require("./items");
const { isResourceName } = require("./resources");

const MAX_HANDLERS_PER_RESOURCE = 256; // no bound in the plan; keeps a registry finite

const refuse = reason => ({ ok: false, code: "INVALID_INPUT", reason });
const validName = name => typeof name === "string" && ITEM_NAME_PATTERN.test(name);

function createHandlers() {
  const uses = new Map(); // item name -> { resource, handler }
  const actions = new Map(); // "<item>\u0000<actionId>" -> { resource, handler }
  const count = resource => [...uses.values(), ...actions.values()].filter(entry => entry.resource === resource).length;

  function registerUse(resource, name, handler) {
    if (!isResourceName(resource) || !validName(name) || typeof handler !== "function") return refuse("ARGUMENTS");
    if (uses.has(name)) return refuse("DUPLICATE");
    if (count(resource) >= MAX_HANDLERS_PER_RESOURCE) return refuse("LIMIT");
    uses.set(name, { resource, handler });
    return { ok: true };
  }
  function registerAction(resource, name, actionId, handler) {
    if (!isResourceName(resource) || !validName(name) || !validName(actionId) || typeof handler !== "function") return refuse("ARGUMENTS");
    const key = name + "\u0000" + actionId;
    if (actions.has(key)) return refuse("DUPLICATE");
    if (count(resource) >= MAX_HANDLERS_PER_RESOURCE) return refuse("LIMIT");
    actions.set(key, { resource, handler });
    return { ok: true };
  }

  const getUse = name => (validName(name) ? uses.get(name) || null : null);
  const getAction = (name, actionId) => (validName(name) && validName(actionId) ? actions.get(name + "\u0000" + actionId) || null : null);

  function removeResource(resource) {
    let removed = 0;
    for (const table of [uses, actions]) for (const [key, entry] of [...table]) if (entry.resource === resource) { table.delete(key); removed += 1; }
    return removed;
  }

  return Object.freeze({ registerUse, registerAction, getUse, getAction, removeResource });
}

module.exports = { createHandlers, MAX_HANDLERS_PER_RESOURCE };
