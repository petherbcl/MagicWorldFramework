"use strict";

// The item catalog of ms-inventory (STORY-04.03; plan 3.5, P10, P11): the definitions the service looks up (`get`), made of a base layer
// (data/items.js, loaded by STORY-04.05 through `setBase`) and the items other resources register with `register`. Pure: the game's
// InventoryCatalog is injected lazily (`nativeCatalog`), nothing touches ArcaneMP globals.
//
// A registered item must be named `<resource-slug>_<something>` (resources.js), passes the same validator as the data file (so the image rule of
// 3.5 including `.svg` applies), may not reuse a name that exists, and is removed when its resource stops. Its stored rows then become orphans,
// kept in place (P10); nothing here touches an inventory. A call is all or nothing: one bad definition registers none of them.

const { validateItemDefinition, ItemDefinitionError, ITEM_NAME_PATTERN } = require("./items");
const { isResourceName, resourceSlug } = require("./resources");

const MAX_ITEMS_PER_CALL = 256; // the plan gives no bound; the numbers keep a registry from growing without limit
const MAX_ITEMS_PER_RESOURCE = 512;

const refuse = (code, reason) => ({ ok: false, code, reason });

function createCatalog({ nativeCatalog = () => null, onChange = null } = {}) {
  if (typeof nativeCatalog !== "function") throw new TypeError("nativeCatalog must be a function");
  if (onChange !== null && typeof onChange !== "function") throw new TypeError("onChange must be a function");
  let base = new Map(); // name -> frozen definition
  const registered = new Map(); // name -> { definition, resource }
  const owned = new Map(); // resource -> Set of names

  const notify = () => { if (onChange) { try { onChange(); } catch { /* a listener must not break the registry */ } } };

  const get = name => {
    if (typeof name !== "string") return undefined;
    const entry = registered.get(name);
    return entry ? entry.definition : base.get(name);
  };
  const has = name => get(name) !== undefined;
  // Every definition, the base ones first, each layer in insertion order. A fresh frozen array of frozen definitions.
  const all = () => Object.freeze([...base.values(), ...[...registered.values()].map(entry => entry.definition)]);

  // Replaces the base layer with already validated definitions (the result of items.js `validateItems`). A registered item keeps its place, but a
  // base definition may not reuse its name: the caller (04.05) loads the base once, before anything registers.
  function setBase(definitions) {
    if (!Array.isArray(definitions)) throw new TypeError("definitions must be an array");
    const next = new Map();
    for (const definition of definitions) {
      if (!definition || typeof definition.name !== "string" || !Object.isFrozen(definition) || next.has(definition.name) || registered.has(definition.name)) throw new TypeError("invalid base definition");
      next.set(definition.name, definition);
    }
    base = next;
    notify();
  }

  // { ok: true, names } or { ok: false, code, reason }: INVALID_INPUT (shape, prefix, duplicate, limit) or NOT_READY when a gear / tool / mount
  // definition needs the game catalog and it is unavailable.
  function register(resource, definitions) {
    if (!isResourceName(resource)) return refuse("INVALID_INPUT", "RESOURCE");
    if (!Array.isArray(definitions) || definitions.length < 1 || definitions.length > MAX_ITEMS_PER_CALL) return refuse("INVALID_INPUT", "DEFINITIONS");
    const already = owned.get(resource);
    if ((already ? already.size : 0) + definitions.length > MAX_ITEMS_PER_RESOURCE) return refuse("INVALID_INPUT", "LIMIT");
    const prefix = resourceSlug(resource) + "_";
    const staged = new Map();
    for (const raw of definitions) {
      let definition;
      try { definition = validateItemDefinition(raw, { catalog: nativeCatalog() }); }
      catch (error) {
        if (error instanceof ItemDefinitionError && error.code === "CATALOG_UNAVAILABLE") return refuse("NOT_READY", "NATIVE_CATALOG");
        return refuse("INVALID_INPUT", error instanceof ItemDefinitionError ? error.code : "DEFINITION_UNREADABLE");
      }
      if (!definition.name.startsWith(prefix) || definition.name.length === prefix.length || !ITEM_NAME_PATTERN.test(definition.name)) return refuse("INVALID_INPUT", "PREFIX");
      if (has(definition.name) || staged.has(definition.name)) return refuse("INVALID_INPUT", "DUPLICATE");
      staged.set(definition.name, definition);
    }
    const names = new Set(already || []);
    for (const [name, definition] of staged) { registered.set(name, { definition, resource }); names.add(name); }
    owned.set(resource, names);
    notify();
    return { ok: true, names: [...staged.keys()] };
  }

  // The resourceStop of `resource`: its items leave the catalog. Returns how many.
  function removeResource(resource) {
    const names = owned.get(resource);
    if (!names) return 0;
    for (const name of names) registered.delete(name);
    owned.delete(resource);
    if (names.size > 0) notify();
    return names.size;
  }

  return Object.freeze({ get, has, all, setBase, register, removeResource, ownerOf: name => (registered.get(name) || {}).resource ?? null });
}

module.exports = { createCatalog, MAX_ITEMS_PER_CALL, MAX_ITEMS_PER_RESOURCE };
