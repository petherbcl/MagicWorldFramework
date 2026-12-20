// dev:ui only (never part of the game build; bridge.js loads it through a dynamic import behind import.meta.env.DEV).
// A mocked server + client script: it answers the page messages of contract.js the way the real chain will, so every component can be
// built and checked in a normal browser. It only speaks WIRE codes (STALE, never REVISION_CONFLICT): the page must never need a service
// code. The open key and the distances come from the mocked catalog (ruling 2), never from the page.
//
// The five behaviours the story asks for (dev controls call setBehaviour):
//   accept         answers fast (150 ms) and applies the change
//   slow           answers after 2.5 s (pending state, spinner)
//   refuse         answers `ok: false` with the chosen wire code (default STALE) and changes nothing
//   silent         never answers (the page must time out after 5 s and revert)
//   interruptUse   behaves like `accept`, except that a use starts and is then interrupted by death (use:ended failed DEAD)
// The change of state itself is applied by one small authoritative model (moves, stacks, swaps, splits, equip, unequip, drops, uses,
// gives, hood) so refused / accepted outcomes look real: WRONG_SLOT, NO_SPACE, WEIGHT, STALE (wrong rev), INSUFFICIENT_COUNT, BUSY, BROKEN...
import { GEAR_SLOTS, REQ_ID_MAX, PAGE_TO_SCRIPT } from "../contract.js";
import { GENERIC_CODES, HANDOFF_CODES } from "../reasons.js";
import { MOCK_CATALOG, MOCK_START, MOCK_USE_MS } from "./mockData.js";

export const BEHAVIOURS = Object.freeze(["accept", "slow", "refuse", "silent", "interruptUse"]);
export const GIVE_SCENARIOS = Object.freeze(["ok", "changes", "ambiguous", "none", "gone"]);
export const SECONDARY_KINDS_MOCK = Object.freeze(["ground", "stash", "container", "search"]);
// Every wire code the page has a text for; tools/check.mjs proves the same set equals the wire codes of server/codes.js.
export const REFUSE_CODES = Object.freeze([...HANDOFF_CODES, ...GENERIC_CODES]);

const FAST_MS = 150;
const SLOW_MS = 2500;
const HOOD_REPORT_MS = 1000; // the game reports the new hood state 0.5 to 1.2 s later (finding (b))

const clone = value => JSON.parse(JSON.stringify(value));
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const catalogOf = name => MOCK_CATALOG.items.find(item => item.name === name) ?? null;

let behaviour = "accept";
let refuseCode = "STALE";
let giveScenario = "ok";
let world = null;
let timers = new Set();
let use = null; // { reqId, slot, timer }
let tokenSeq = 0;
let giveToken = null;
const logListeners = new Set();

function log(direction, name, payload) {
  for (const listener of logListeners) listener({ direction, name, payload: clone(payload ?? null), at: Date.now() });
}
export function onLog(listener) { logListeners.add(listener); return () => logListeners.delete(listener); }

function later(fn, ms) {
  const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
  timers.add(timer);
  return timer;
}

// Server -> page, as the client script's Web.emit does (a CustomEvent on window).
function emit(name, detail) {
  log("script->page", name, detail);
  window.dispatchEvent(new CustomEvent(name, { detail: clone(detail) }));
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Authoritative model
// ---------------------------------------------------------------------------------------------------------------------------------
function freshWorld(kind = "ground") {
  return {
    player: clone(MOCK_START.player),
    secondaries: clone(MOCK_START.secondaries),
    secondary: kind,
  };
}
const secondary = () => world.secondaries[world.secondary];
const weightOf = items => items.reduce((total, row) => total + (catalogOf(row.name)?.weight ?? 0) * row.count, 0);
const rowAt = (inventory, slot) => inventory.items.find(row => row.slot === slot) ?? null;
const sameMetadata = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

function snapshot() {
  const s = secondary();
  return {
    player: { label: world.player.label, slots: world.player.slots, maxWeight: world.player.maxWeight, items: world.player.items, equipment: world.player.equipment, rev: world.player.rev },
    secondary: s ? { key: s.key, kind: s.kind, label: s.label, slots: s.slots, maxWeight: s.maxWeight, items: s.items, rev: s.rev } : null,
  };
}

// A move over rows of two inventories (or the equipment). Returns { code } on refusal or { changes } where `changes` maps
// "<inv>:<slot>" to the new item (null = emptied). Nothing is mutated before the whole move is known to be valid.
function planMove({ from, to, count, rev, toRev }) {
  const invOf = name => (name === "player" || name === "equipment" ? world.player : secondary());
  const srcInv = invOf(from.inv);
  const dstInv = invOf(to.inv);
  if (!srcInv || !dstInv) return { code: "UNKNOWN_INVENTORY" };
  if (toRev !== undefined && !Number.isInteger(toRev)) return { code: "INVALID_INPUT" };
  if (rev !== srcInv.rev) return { code: "STALE" };
  if (srcInv !== dstInv && toRev !== undefined && toRev !== dstInv.rev) return { code: "STALE" };

  const readRow = (invName, slot) => {
    if (invName === "equipment") {
      const worn = world.player.equipment[slot];
      return worn ? { slot, name: worn.name, count: 1, metadata: worn.metadata ?? {} } : null;
    }
    return rowAt(invOf(invName), slot);
  };
  const validSlot = (invName, slot) => (invName === "equipment" ? GEAR_SLOTS.includes(slot) : Number.isInteger(slot) && slot >= 1 && slot <= invOf(invName).slots);
  if (!validSlot(from.inv, from.slot) || !validSlot(to.inv, to.slot)) return { code: "INVALID_INPUT" };

  const src = readRow(from.inv, from.slot);
  if (!src) return { code: "STALE" };
  if (!Number.isInteger(count) || count < 1) return { code: "INVALID_INPUT" };
  if (count > src.count) return { code: "INSUFFICIENT_COUNT" };
  if (from.inv === to.inv && from.slot === to.slot) return { changes: {} };

  const def = catalogOf(src.name);
  const dst = readRow(to.inv, to.slot);
  const key = (inv, slot) => `${inv}:${slot}`;
  const changes = {};
  const moved = { name: src.name, count, metadata: src.metadata };

  if (to.inv === "equipment") {
    if (from.inv !== "player") return { code: "WRONG_SLOT" }; // «Passa primeiro a peça para o teu inventário.»
    if (!def || def.kind !== "gear" || def.gearSlot !== to.slot) return { code: "WRONG_SLOT" };
    if (count !== 1) return { code: "INVALID_INPUT" };
    changes[key("equipment", to.slot)] = moved;
    changes[key("player", from.slot)] = dst ? { name: dst.name, count: 1, metadata: dst.metadata } : null; // wearing swaps the old piece into the slot
  } else if (from.inv === "equipment") {
    if (count !== 1) return { code: "INVALID_INPUT" };
    if (dst && !(catalogOf(dst.name)?.gearSlot === from.slot)) return { code: "NO_SPACE" };
    changes[key(to.inv, to.slot)] = moved;
    changes[key("equipment", from.slot)] = dst ? { name: dst.name, count: 1, metadata: dst.metadata } : null;
  } else if (!dst) {
    changes[key(to.inv, to.slot)] = moved;
    changes[key(from.inv, from.slot)] = count === src.count ? null : { name: src.name, count: src.count - count, metadata: src.metadata };
  } else if (dst.name === src.name && def?.stack && sameMetadata(dst.metadata, src.metadata)) {
    changes[key(to.inv, to.slot)] = { name: dst.name, count: dst.count + count, metadata: dst.metadata };
    changes[key(from.inv, from.slot)] = count === src.count ? null : { name: src.name, count: src.count - count, metadata: src.metadata };
  } else if (count === src.count) {
    changes[key(to.inv, to.slot)] = moved;
    changes[key(from.inv, from.slot)] = { name: dst.name, count: dst.count, metadata: dst.metadata }; // swap
  } else {
    return { code: "NO_SPACE" };
  }

  // Weight: only an inventory with a limit can refuse (worn gear takes no weight, the Ground has no limit).
  for (const [invName, inv] of [["player", world.player], ["secondary", secondary()]]) {
    if (inv.maxWeight == null) continue;
    const touched = Object.keys(changes).some(k => k.startsWith(`${invName}:`));
    if (!touched) continue;
    const next = inv.items.filter(row => !(`${invName}:${row.slot}` in changes)).concat(
      Object.entries(changes).filter(([k, v]) => k.startsWith(`${invName}:`) && v).map(([k, v]) => ({ slot: Number(k.split(":")[1]), ...v })),
    );
    if (weightOf(next) > inv.maxWeight && weightOf(next) > weightOf(inv.items)) return { code: "WEIGHT" };
  }
  return { changes };
}

// Applies `changes`, bumps each touched inventory's rev once and emits one `update` per inventory.
function applyChanges(changes) {
  const touched = new Map(); // inv -> [{ slot, item }]
  for (const [composite, item] of Object.entries(changes)) {
    const [invName, slotText] = composite.split(":");
    const slot = invName === "equipment" ? slotText : Number(slotText);
    if (invName === "equipment") {
      if (item) world.player.equipment[slot] = { name: item.name, metadata: item.metadata ?? {} };
      else delete world.player.equipment[slot];
    } else {
      const inv = invName === "player" ? world.player : secondary();
      inv.items = inv.items.filter(row => row.slot !== slot);
      if (item) inv.items.push({ slot, ...item });
    }
    if (!touched.has(invName)) touched.set(invName, []);
    touched.get(invName).push({ slot, item: item ? { name: item.name, count: item.count, metadata: item.metadata ?? {} } : null });
  }
  // Worn gear lives in the player inventory document: an equipment change bumps the player rev, which equipment shares.
  if (touched.has("player") || touched.has("equipment")) world.player.rev += 1;
  if (touched.has("secondary")) secondary().rev += 1;
  for (const [invName, slots] of touched) emit("update", { inv: invName, rev: invName === "secondary" ? secondary().rev : world.player.rev, slots });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Behaviour wrapper and handlers
// ---------------------------------------------------------------------------------------------------------------------------------
const refuse = (reqId, code, data) => emit("result", data ? { reqId, ok: false, code, data } : { reqId, ok: false, code });

// Runs `work` as the active behaviour dictates. `work` returns nothing; it emits its own result.
function answer(reqId, work) {
  if (behaviour === "silent") return; // never answers: the page must time out
  if (behaviour === "refuse") { later(() => refuse(reqId, refuseCode), FAST_MS); return; }
  later(work, behaviour === "slow" ? SLOW_MS : FAST_MS);
}

function endUse(state, code) {
  if (!use) return;
  clearTimeout(use.timer); timers.delete(use.timer);
  const { reqId } = use;
  use = null;
  emit("use:ended", { reqId, state, code });
}

// Moving, giving or dropping the slot in use cancels the use even if the request is later refused (handoff 4.10, OP-8).
const cancelUseIfSlot = slot => { if (use && use.slot === slot) endUse("cancelled", "MOVED"); };

function onMove(payload) {
  if (payload.from?.inv === "player") cancelUseIfSlot(payload.from.slot);
  answer(payload.reqId, () => {
    const plan = planMove(payload);
    if (plan.code) return refuse(payload.reqId, plan.code);
    applyChanges(plan.changes);
    emit("result", { reqId: payload.reqId, ok: true });
  });
}

function onUse({ reqId, slot, rev }) {
  answer(reqId, () => {
    if (use) return refuse(reqId, "BUSY");
    if (rev !== world.player.rev) return refuse(reqId, "STALE");
    const row = rowAt(world.player, slot);
    if (!row) return refuse(reqId, "STALE");
    if (!catalogOf(row.name)?.usable) return refuse(reqId, "ITEM_NOT_USABLE");
    if (row.metadata?.durability === 0) return refuse(reqId, "BROKEN");
    const ms = MOCK_USE_MS[row.name] ?? 2000;
    emit("result", { reqId, ok: true, data: { ms } });
    // interruptUse: the player dies a bit into the use (use:ended failed DEAD, nothing is consumed); otherwise the use completes.
    const complete = () => {
      if (!use || use.reqId !== reqId) return;
      use = null;
      const current = rowAt(world.player, slot);
      if (current && catalogOf(row.name)?.stack) {
        applyChanges({ [`player:${slot}`]: current.count > 1 ? { name: current.name, count: current.count - 1, metadata: current.metadata } : null });
      }
      emit("use:ended", { reqId, state: "done", code: "OK" });
    };
    const timer = behaviour === "interruptUse" ? later(() => endUse("failed", "DEAD"), Math.min(Math.round(ms * 0.4), 1200)) : later(complete, ms);
    use = { reqId, slot, timer };
  });
}

function onUseCancel({ reqId }) {
  if (use && use.reqId === reqId) endUse("cancelled", "user");
}

const nextToken = () => { tokenSeq += 1; giveToken = `tk-${tokenSeq}`; return giveToken; };

function onGivePeek({ reqId }) {
  answer(reqId, () => {
    if (giveScenario === "none") return refuse(reqId, "NO_TARGET");
    if (giveScenario === "ambiguous") return refuse(reqId, "AMBIGUOUS_TARGET");
    emit("result", { reqId, ok: true, data: { token: nextToken(), distanceM: 2 } });
  });
}

function onGive({ reqId, slot, count, token, rev }) {
  cancelUseIfSlot(slot);
  answer(reqId, () => {
    if (giveScenario === "none") return refuse(reqId, "NO_TARGET");
    if (giveScenario === "ambiguous") return refuse(reqId, "AMBIGUOUS_TARGET");
    if (giveScenario === "gone") return refuse(reqId, "TARGET_GONE");
    if (giveScenario === "changes" || token !== giveToken) {
      giveScenario = giveScenario === "changes" ? "ok" : giveScenario; // the nearest player changed once; confirming again works
      return refuse(reqId, "TARGET_CHANGED", { token: nextToken(), distanceM: 3 });
    }
    if (rev !== world.player.rev) return refuse(reqId, "STALE");
    const row = rowAt(world.player, slot);
    if (!row) return refuse(reqId, "STALE");
    if (!Number.isInteger(count) || count < 1 || count > row.count) return refuse(reqId, "INSUFFICIENT_COUNT");
    giveToken = null; // single use
    applyChanges({ [`player:${slot}`]: count === row.count ? null : { name: row.name, count: row.count - count, metadata: row.metadata } });
    emit("result", { reqId, ok: true });
  });
}

function onAction({ reqId, slot, actionId, rev }) {
  answer(reqId, () => {
    const row = rowAt(world.player, slot);
    if (rev !== world.player.rev || !row) return refuse(reqId, "STALE");
    if (!catalogOf(row.name)?.actions.some(action => action.id === actionId)) return refuse(reqId, "INVALID_INPUT");
    emit("result", { reqId, ok: true });
  });
}

// STORY-04.12: «Abrir» a backpack makes the mocked backpack the secondary (a fresh `opened`, like the real server); «Largar» while a stash,
// a backpack or a search is open takes the units out of the player's slot (the new drop is not shown) and the panel stays as it is.
function onContainerOpen({ reqId, slot, rev }) {
  answer(reqId, () => {
    const row = rowAt(world.player, slot);
    if (rev !== world.player.rev || !row) return refuse(reqId, "STALE");
    if (catalogOf(row.name)?.kind !== "container") return refuse(reqId, "ITEM_NOT_USABLE");
    world.secondary = "container";
    emit("opened", snapshot());
    emit("result", { reqId, ok: true });
  });
}
function onDrop({ reqId, slot, count, rev }) {
  cancelUseIfSlot(slot);
  answer(reqId, () => {
    const row = rowAt(world.player, slot);
    if (rev !== world.player.rev || !row) return refuse(reqId, "STALE");
    if (!Number.isInteger(count) || count < 1 || count > row.count) return refuse(reqId, "INSUFFICIENT_COUNT");
    applyChanges({ [`player:${slot}`]: count === row.count ? null : { name: row.name, count: row.count - count, metadata: row.metadata } });
    emit("result", { reqId, ok: true });
  });
}

// The hood: the local script answers at once with setHood's boolean, the new state arrives later in a server `update`.
//   accept, interruptUse  true, report after 1 s          slow    true, report after 2.5 s
//   refuse                false (no pawn, no hood worn)   silent  true, no report ever (the page restores after 5 s)
function onHood({ up }) {
  later(() => {
    const worn = Object.entries(world.player.equipment).filter(([, piece]) => catalogOf(piece.name)?.hooded);
    if (behaviour === "refuse" || !worn.length) return emit("hoodResult", { ok: false, up: !up });
    emit("hoodResult", { ok: true, up });
    if (behaviour === "silent") return;
    // The game reports the new hood state later; the server then writes it back to the worn rows and sends an update.
    later(() => {
      const changes = {};
      for (const [slot, piece] of worn) changes[`equipment:${slot}`] = { name: piece.name, count: 1, metadata: { ...piece.metadata, gear: { ...piece.metadata?.gear, hoodUp: up } } };
      applyChanges(changes);
    }, behaviour === "slow" ? SLOW_MS : HOOD_REPORT_MS);
  }, FAST_MS);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Being searched (target side, as server/search.js): a consent prompt that the server withdraws when it expires, and the banner.
// ---------------------------------------------------------------------------------------------------------------------------------
const PROMPT_MS = 15000;
let consent = null; // { requestId, timer }
let consentSeq = 0;

function dropConsent() {
  if (!consent) return null;
  const { requestId, timer } = consent;
  clearTimeout(timer);
  consent = null;
  return requestId;
}
export function cancelSearch() {
  const requestId = dropConsent();
  if (requestId !== null) emit("search:cancel", { requestId });
}
export function promptSearch() {
  dropConsent();
  consentSeq += 1;
  const requestId = `rq-${consentSeq}`;
  consent = { requestId, timer: setTimeout(cancelSearch, PROMPT_MS) };
  emit("search:prompt", { requestId, ms: PROMPT_MS });
}
// The banner: no reason = the search starts, otherwise it ends with that reason.
export function searchedBanner(reason) { emit("searched", reason === undefined ? { active: true } : { active: false, reason }); }

// The server never acknowledges an answer: an accept shows up as `searched { active: true }`. "silent" and "refuse" lose the answer.
function onSearchAnswer({ requestId, accept }) {
  if (behaviour === "silent" || behaviour === "refuse") return;
  if (!consent || consent.requestId !== requestId) return;
  dropConsent();
  if (accept) later(() => searchedBanner(), behaviour === "slow" ? SLOW_MS : FAST_MS);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------------------------------------------
function clearAll() {
  for (const timer of timers) clearTimeout(timer);
  timers = new Set();
  use = null;
  giveToken = null;
}

// What the real chain does when the I key opens the inventory: the catalog (once) and then the full snapshot.
export function open(kind = world?.secondary ?? "ground") {
  if (!world || kind !== world.secondary) { const prev = world; world = prev ? { ...prev, secondary: kind } : freshWorld(kind); }
  emit("catalog", MOCK_CATALOG);
  emit("opened", snapshot());
}
export function reset() { clearAll(); world = freshWorld("ground"); open("ground"); }
export function serverClose(reason = "CLOSED") { clearAll(); emit("closed", { reason }); }
export function setBehaviour(name) { if (BEHAVIOURS.includes(name)) behaviour = name; }
export function setRefuseCode(code) { if (REFUSE_CODES.includes(code)) refuseCode = code; }
export function setGiveScenario(name) { if (GIVE_SCENARIOS.includes(name)) giveScenario = name; }
export const state = () => ({ behaviour, refuseCode, giveScenario, secondary: world?.secondary ?? "ground" });

function validReqId(value) { return typeof value === "string" && value.length >= 1 && value.length <= REQ_ID_MAX; }

// Page -> server, as client/main.js would forward it. Unknown names and shapes are dropped, like the real script does.
export function handle(name, payload) {
  if (!PAGE_TO_SCRIPT.includes(name)) return;
  log("page->script", name, payload);
  if (!world) world = freshWorld("ground");
  if (name === "ready") return later(() => open(), 120);
  if (name === "close") return clearAll(); // the real server answers with the HUD / state restore; nothing for the page
  if (name === "open") return emit("opened", snapshot()); // «Tentar de novo»: the real server refreshes an open inventory
  if (name === "secondary:close" || name === "search:end") { world.secondary = "ground"; return emit("opened", snapshot()); }
  if (!isObject(payload)) return;
  if (name === "search:answer") return onSearchAnswer(payload);
  if (name === "hood") return onHood(payload);
  if (!validReqId(payload.reqId)) return; // the real server answers nothing without a valid reqId either
  if (name === "move") return onMove(payload);
  if (name === "use") return onUse(payload);
  if (name === "use:cancel") return onUseCancel(payload);
  if (name === "give:peek") return onGivePeek(payload);
  if (name === "give") return onGive(payload);
  if (name === "action") return onAction(payload);
  if (name === "container:open") return onContainerOpen(payload);
  if (name === "drop") return onDrop(payload);
}
