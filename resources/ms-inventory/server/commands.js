"use strict";

// Admin commands and `/revistar` (STORY-04.13; plan 4.10, 4.12 ruling 3, D13, D14, D19, D27). Pure and injected like search.js: the ms-core
// `Commands` export (a getter, resolved on every registration), the service, the search flow and the stash flow (getters, because main.js builds
// them after this object), the ms-core / ms-character views, the lazy Hud and the chat reply are parameters.
//
//   /giveitem <playerId> <item> [count]    creates the item in the target's inventory         -> ms_inventory_log `admin_give`
//   /removeitem <playerId> <item> [count]  removes it (an orphan item name can be removed)     -> `admin_remove`
//   /clearinv <playerId>                   empties the grid of the target in ONE atomic step    -> `admin_clear`
//   /viewinv <playerId>                    shows the target's inventory as the admin's secondary -> `admin_view`
//   /revistar                              the search of the nearest player (search.js `start`); no `permission`: every player may ask
//
// Authority stays on the server. Each admin command carries `permission: inventory.admin` (ms-core answers nothing at all to anyone without
// it) and asks ms-core for it again before it acts. Arguments are validated again here (item name, count) on top of ms-core's typed params.
// Every mutation is synchronous after the last await (the target is re-resolved from the live sessions in that same step), and the audit row
// is queued in the same step through the service's `log` seam (the flush writes it in the transaction of the state it describes). A refusal
// changes nothing and writes no row. Chat lines to the admin are pt-PT; the searcher-side HUD toasts are the handoff 4.12 texts.
// Nothing sent to a searcher names the searched player (D27): an outcome maps to a fixed text and nothing else.

const rules = require("./rules");
const { messages } = require("./messages");

const RESOURCE = "ms-inventory";
const ADMIN_PERMISSION = "inventory.admin";
const DECIMAL = /^[1-9][0-9]{0,18}$/;
const TOAST_TITLE = "Revista";
const DETAILS_BYTES = 1800; // the log keeps 2 KB; stay well under it
const INT_MAX = 2147483647; // ms_inventory_log.item_count is an INT

const TEXT = Object.freeze({
  noPlayer: "Esse jogador não está em jogo com uma personagem.",
  noInventory: "O inventário desse jogador ainda não está disponível.",
  self: "Não podes ver o teu próprio inventário com este comando.",
  auditFailed: "Aviso: o registo de auditoria não pôde ser guardado.",
});
// The searcher's toasts (handoff 4.12). ACCEPTED and BY_PERMISSION have none: the inventory opening is the feedback. BEING_SEARCHED and DEAD
// (a searched or dead player's own /revistar) reuse the text of messages.js.
const OUTCOME_TYPE = Object.freeze({ SENT: "info" });
const distanceText = cm => `${String(Math.round(cm / 10) / 10).replace(".", ",")} m`;
function outcomeText(reason, distanceCm) {
  switch (reason) {
    case "SENT": return "Pedido enviado ao jogador mais próximo. À espera da resposta…";
    case "REFUSED": return "O jogador recusou a revista.";
    case "EXPIRED": return "O jogador não respondeu a tempo. O pedido expirou.";
    case "NO_TARGET": return `Ninguém por perto para revistar. Aproxima-te de alguém (até ${distanceText(distanceCm)}).`;
    case "AMBIGUOUS_TARGET": return messages.AMBIGUOUS_TARGET;
    case "ALREADY_SEARCHED": return messages.ALREADY_SEARCHED;
    case "OFFLINE": return "Não foi possível revistar: sem ligação ao servidor.";
    case "BEING_SEARCHED": return messages.BEING_SEARCHED;
    case "DEAD": return messages.DEAD;
    default: return null;
  }
}
// Reasons that also travel to the searcher's page as `ms-inventory:search:outcome` (client SEARCH_OUTCOMES): no toast while the page is open.
const ON_PAGE = Object.freeze(["SENT", "REFUSED", "EXPIRED", "NO_TARGET", "AMBIGUOUS_TARGET", "ALREADY_SEARCHED", "OFFLINE"]);

const isFn = value => typeof value === "function";
const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const usage = (name, params) => "Uso: /" + name + params.map(param => " " + (param.optional ? `[${param.name}]` : `<${param.name}>`)).join("");

const TARGET = Object.freeze({ name: "playerId", type: "playerId", help: "ID do jogador (o número em jogo)" });
const DEFINITIONS = Object.freeze({
  giveitem: { help: "Dá um item a um jogador", params: [TARGET, { name: "item", type: "string" }, { name: "count", type: "integer", optional: true }] },
  removeitem: { help: "Retira um item a um jogador", params: [TARGET, { name: "item", type: "string" }, { name: "count", type: "integer", optional: true }] },
  clearinv: { help: "Esvazia o inventário de um jogador", params: [TARGET] },
  viewinv: { help: "Abre o inventário de um jogador", params: [TARGET] },
  revistar: { help: "Revista o jogador mais próximo", params: [] },
});

function createCommands(deps = {}) {
  const { getCommands, getService, getSearch, getStashes, core, characters, getDefinition, reply, logger = console } = deps;
  const getHud = isFn(deps.getHud) ? deps.getHud : () => null;
  const clock = isFn(deps.clock) ? deps.clock : Date.now;
  for (const [name, fn] of [["getCommands", getCommands], ["getService", getService], ["getSearch", getSearch], ["getStashes", getStashes], ["getDefinition", getDefinition], ["reply", reply]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }
  if (!core?.Users || !isFn(core.Users.get) || !isFn(core.Users.isReady) || !isFn(core.Users.hasPermission)) throw new TypeError("core.Users.get, isReady and hasPermission must be functions");
  if (!characters || !isFn(characters.isPlaying) || !isFn(characters.getSelected)) throw new TypeError("characters.isPlaying and getSelected must be functions");
  if (!Number.isSafeInteger(deps.interactDistance) || deps.interactDistance < 1) throw new TypeError("interactDistance must be a positive integer (cm)");

  const removers = [];
  const lastLog = new Map();
  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < 60000) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break a command */ }
  }
  const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";
  function safely(label, fn) {
    try { return fn(); } catch (error) { logThrottled(label, `[ms-inventory] ${label} failed: ${codeOf(error)}`); return undefined; }
  }
  const tell = (playerId, text) => { safely("command reply", () => reply(playerId, text)); };

  // ---- who is who ----

  // The live party of `playerId` (a player in game with a character and a ready ms-core session), or null. Player ids are reused, so every
  // later step compares the whole party again (`stillThere`).
  function partyOf(playerId) {
    try {
      const session = core.Users.get(playerId);
      if (!session || typeof session.sessionId !== "string" || !core.Users.isReady(playerId) || !characters.isPlaying(playerId)) return null;
      const selected = characters.getSelected(playerId);
      if (!selected || typeof selected.characterId !== "string" || !DECIMAL.test(selected.characterId)) return null;
      return { playerId, sessionId: session.sessionId, characterId: selected.characterId, userId: typeof session.userId === "string" && DECIMAL.test(session.userId) ? session.userId : null };
    } catch { return null; }
  }
  const same = (a, b) => a !== null && b !== null && a.playerId === b.playerId && a.sessionId === b.sessionId && a.characterId === b.characterId;
  const stillThere = party => same(partyOf(party.playerId), party);
  const dead = playerId => { try { return core.Players?.isDead?.(playerId) === true; } catch { return false; } };

  // The admin behind a command, or null (silence): in game, `inventory.admin` granted, and still the same session after the await.
  async function adminOf(playerId) {
    const before = partyOf(playerId);
    if (before === null) return null;
    let granted = false;
    try { granted = (await core.Users.hasPermission(playerId, ADMIN_PERMISSION)) === true; } catch { granted = false; }
    return granted && stillThere(before) ? before : null;
  }
  // The target of an admin command, read from the live sessions NOW (call it in the synchronous step that acts): { party, key } or { text }.
  function targetOf(service, targetId) {
    const party = partyOf(targetId);
    if (party === null) return { text: TEXT.noPlayer };
    const view = service.viewOf(party.playerId, party.sessionId);
    if (!view || view.characterId !== party.characterId) return { text: TEXT.noInventory };
    return { party, key: view.key };
  }
  const refusalText = code => `${Object.hasOwn(messages, code) ? messages[code] : messages.INTERNAL_ERROR} (${Object.hasOwn(messages, code) ? code : "INTERNAL_ERROR"})`;

  // ---- the audit row ----

  // { items: { <name>: units }, omitted? } bounded to the log's 2 KB: names that would not fit are only counted.
  function totalsOf(rows) {
    const totals = new Map();
    for (const { name, count } of rows) totals.set(name, (totals.get(name) || 0) + count);
    const out = { items: {} };
    let omitted = 0;
    for (const [name, count] of totals) {
      out.items[name] = count;
      if (Buffer.byteLength(JSON.stringify(out)) > DETAILS_BYTES) { delete out.items[name]; omitted += 1; }
    }
    if (omitted > 0) out.omitted = omitted;
    return out;
  }
  // Queues the row through the service's `log` seam. Returns false when it could not be queued (the change already happened).
  function audit(service, action, admin, target, fields) {
    const entry = {
      action, inventoryKey: target.key, actorUserId: admin.userId, actorCharacterId: admin.characterId,
      details: { targetUserId: target.party.userId, ...(fields.details || {}) },
    };
    if (fields.itemName !== undefined) entry.itemName = fields.itemName;
    if (fields.itemCount !== undefined) entry.itemCount = fields.itemCount;
    const queued = safely("audit", () => service.log(entry)) === true;
    if (!queued) logThrottled("audit " + action, `[ms-inventory] the ${action} audit row could not be queued`);
    return queued;
  }
  const done = (admin, text, queued) => { tell(admin.playerId, text); if (!queued) tell(admin.playerId, TEXT.auditFailed); };
  const labelOf = name => { const definition = safely("definition", () => getDefinition(name)); return definition && typeof definition.label === "string" ? definition.label : name; };

  // ---- the admin commands ----

  // `name` must be a valid item name and `count` 1..999 999 999 (default 1), else the usage line like ms-core's.
  function itemArguments(args) {
    const count = args.count === null || args.count === undefined ? 1 : args.count;
    return rules.isValidItemName(args.item) && rules.isValidCount(count) ? { item: args.item, count } : null;
  }

  async function giveitem(playerId, args) {
    const admin = await adminOf(playerId);
    if (admin === null) return;
    const given = itemArguments(args);
    if (given === null) { tell(playerId, usage("giveitem", DEFINITIONS.giveitem.params)); return; }
    const service = getService();
    if (!service) { tell(playerId, messages.NOT_READY); return; }
    // Synchronous from here: the target is read, the inventory changes and the audit row is queued in one step.
    const target = targetOf(service, args.playerId);
    if (target.text) { tell(playerId, target.text); return; }
    const result = service.add(target.key, given.item, given.count);
    if (!result.ok) { tell(playerId, refusalText(result.code)); return; }
    const queued = audit(service, "admin_give", admin, target, { itemName: given.item, itemCount: given.count });
    done(admin, `Deste ${given.count}x ${labelOf(given.item)} ao jogador ${args.playerId}.`, queued);
  }

  async function removeitem(playerId, args) {
    const admin = await adminOf(playerId);
    if (admin === null) return;
    const taken = itemArguments(args);
    if (taken === null) { tell(playerId, usage("removeitem", DEFINITIONS.removeitem.params)); return; }
    const service = getService();
    if (!service) { tell(playerId, messages.NOT_READY); return; }
    const target = targetOf(service, args.playerId);
    if (target.text) { tell(playerId, target.text); return; }
    const result = service.remove(target.key, taken.item, taken.count);
    if (!result.ok) { tell(playerId, refusalText(result.code)); return; }
    const queued = audit(service, "admin_remove", admin, target, { itemName: taken.item, itemCount: taken.count });
    done(admin, `Retiraste ${taken.count}x ${labelOf(taken.item)} ao jogador ${args.playerId}.`, queued);
  }

  // The grid only: worn gear lives in the equipment and is not touched. One transaction, so a refusal (a slot in use, a veto) clears nothing.
  async function clearinv(playerId, args) {
    const admin = await adminOf(playerId);
    if (admin === null) return;
    const service = getService();
    if (!service) { tell(playerId, messages.NOT_READY); return; }
    const target = targetOf(service, args.playerId);
    if (target.text) { tell(playerId, target.text); return; }
    const state = service.inspect(target.key);
    if (!state.ok) { tell(playerId, refusalText(state.code)); return; }
    const rows = state.document.items;
    if (rows.length > 0) {
      const result = service.transaction(rows.map(row => ({ op: "remove", key: target.key, name: row.name, count: row.count, slot: row.slot })));
      if (!result.ok) { tell(playerId, refusalText(result.code)); return; }
    }
    const units = rows.reduce((sum, row) => sum + row.count, 0);
    const queued = audit(service, "admin_clear", admin, target, {
      itemCount: units <= INT_MAX ? units : null, details: { stacks: rows.length, units, ...totalsOf(rows) },
    });
    done(admin, rows.length === 0 ? `O inventário do jogador ${args.playerId} já estava vazio.` : `Esvaziaste o inventário do jogador ${args.playerId} (${rows.length} ${rows.length === 1 ? "slot" : "slots"}).`, queued);
  }

  async function viewinv(playerId, args) {
    const admin = await adminOf(playerId);
    if (admin === null) return;
    const service = getService();
    const stashes = getStashes();
    const search = getSearch();
    if (!service || !stashes || !search) { tell(playerId, messages.NOT_READY); return; }
    // Like every route: a dead admin and an admin who is being searched cannot start it.
    if (dead(playerId)) { tell(playerId, messages.DEAD); return; }
    if (search.isLocked(admin.playerId, admin.sessionId)) { tell(playerId, messages.BEING_SEARCHED); return; }
    const target = targetOf(service, args.playerId);
    if (target.text) { tell(playerId, target.text); return; }
    if (target.party.characterId === admin.characterId) { tell(playerId, TEXT.self); return; }
    const result = await stashes.viewPlayer(admin.playerId, { playerId: target.party.playerId, sessionId: target.party.sessionId, characterId: target.party.characterId });
    if (!result || result.ok !== true) { if (stillThere(admin)) tell(playerId, refusalText(result ? result.code : "INTERNAL_ERROR")); return; }
    // The view is open: it is audited whatever happened to the admin's session meanwhile (the key names the inventory that was shown).
    const queued = audit(service, "admin_view", admin, target, {});
    if (stillThere(admin)) done(admin, `A abrir o inventário do jogador ${args.playerId}.`, queued);
  }

  // The player's own request; the feedback arrives through `outcome` (search.js calls it for every result, also the ones that come later).
  async function revistar(playerId) {
    const party = partyOf(playerId);
    if (party === null) return;
    const search = getSearch();
    if (!search) { tell(playerId, messages.NOT_READY); return; }
    await search.start(party.playerId, party.sessionId);
  }

  const HANDLERS = Object.freeze({ giveitem, removeitem, clearinv, viewinv, revistar });

  // ---- registration ----

  function unregister() {
    while (removers.length > 0) { const remove = removers.pop(); try { remove(); } catch { /* ms-core already dropped it */ } }
  }
  // Registers the five commands through ms-core's Commands export (a restarted ms-core has an empty registry, so main.js calls this again).
  // All or none. Returns true when they are registered.
  function register() {
    unregister();
    const commands = getCommands();
    if (!commands || !isFn(commands.add)) { logThrottled("commands export", "[ms-inventory] the ms-core Commands export is unavailable: the inventory commands are disabled"); return false; }
    try {
      for (const [name, definition] of Object.entries(DEFINITIONS)) {
        const options = { resource: RESOURCE, help: definition.help, params: definition.params.map(param => ({ ...param })) };
        if (name !== "revistar") options.permission = ADMIN_PERMISSION; // /revistar has none: every player may use it (04.09 asks for consent)
        removers.push(commands.add(name, options, HANDLERS[name]));
      }
      return true;
    } catch (error) {
      unregister();
      logThrottled("register", `[ms-inventory] registering the commands failed: ${codeOf(error)}`);
      return false;
    }
  }

  // ---- the searcher's HUD toasts ----

  // search.js `onOutcome`: { playerId, sessionId, reason }. A fixed text per reason (never an identity), titled «Revista»; no Hud means one chat line.
  function outcome(entry) {
    if (!isPlain(entry) || !Number.isSafeInteger(entry.playerId) || typeof entry.sessionId !== "string" || typeof entry.reason !== "string") return;
    const text = outcomeText(entry.reason, deps.interactDistance);
    if (text === null) return;
    const party = partyOf(entry.playerId);
    if (party === null || party.sessionId !== entry.sessionId) return;
    // The page of an open inventory receives the same outcome (ms-inventory:search:outcome): do not show it twice.
    if (ON_PAGE.includes(entry.reason)) {
      const service = getService();
      if (service && safely("viewOf", () => service.viewOf(party.playerId, party.sessionId))?.open === true) return;
    }
    const hud = safely("Hud lookup", getHud);
    if (hud && isFn(hud.notify)) {
      const result = safely("Hud.notify", () => hud.notify(party.playerId, { type: OUTCOME_TYPE[entry.reason] || "warning", title: TOAST_TITLE, text }, { sessionId: party.sessionId }));
      if (result && result.ok === true) return;
    }
    tell(party.playerId, text);
  }

  return Object.freeze({ register, unregister, outcome, isRegistered: () => removers.length > 0 });
}

module.exports = { createCommands, ADMIN_PERMISSION, TEXT, DEFINITIONS, outcomeText, usage };
