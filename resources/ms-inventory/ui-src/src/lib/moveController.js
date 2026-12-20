// State machine of the moves (STORY-07.04): what is held (mouse drag or keyboard carry, one path for both), what waits for the server
// and what was refused. No window, no React: the hook (useInventoryDnd.js) renders it, tools/check.mjs drives it with fake timers.
//
// Optimistic state is an overlay, not a copy of the inventory: the page keeps showing `applyChanges(serverSnapshot, pending changes)`.
// A refusal or a timeout only drops the overlay, so what comes back is exactly what the server last said, including updates that arrived
// while the request was in flight; a late answer after the timeout is ignored and the server's `update` corrects the grid by itself.
import { applyChanges, checkMove, keyOf, moveRequest, quickTarget, rowAt, successText } from "./moveRules.js";
import { localMessage, reasonMessage, TIMEOUT_MESSAGE } from "../reasons.js";
import { gearSlotOf } from "../slotModel.js";
import { PENDING_TIMEOUT_MS, REFUSED_HOLD_MS } from "../tokens.js";

const GLYPH_OF = Object.freeze({ move: "move", merge: "merge", swap: "swap", equip: "move", unequip: "move" });
const UNKNOWN_LABEL = "Item desconhecido";

// getContext()  -> { snapshot, catalog: Map name -> definition, offline, secondaryReady }
// send(name, payload), newReqId()          the bridge
// notify(notice | null)                    the footer; null removes a drag hint
// onSplit({ from, to, name, count, max, initial, confirm(n) })   opens the quantity dialog (STORY-07.06)
// onActivate({ inv, slot, key, row, def }) double click on something that is not gear (use / open)
// onMenu(intent) -> true when consumed     Enter / Menu key on a slot (STORY-07.05)
export function createMoveController({
  getContext, send, newReqId, notify, onSplit, onActivate, onMenu,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  let state = { pending: [], refused: new Set(), hold: null, over: null };
  const listeners = new Set();
  const refusedTimers = new Map(); // key -> timer
  let hinting = false;
  let secondaryKey = null;
  let noticeSeq = 0;

  const set = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };

  // ---- footer ---------------------------------------------------------------------------------------------------------------------
  const noticeId = () => { noticeSeq += 1; return Date.now() + noticeSeq / 1000; };
  const say = (kind, message) => { hinting = false; notify({ ...message, kind, id: noticeId() }); };
  // Why the target under the pointer would refuse: visual only, it is announced if the player drops there (handoff 5).
  const hint = why => { hinting = true; notify({ ...why, kind: "error", announce: false, id: noticeId() }); };
  const clearHint = () => { if (hinting) { hinting = false; notify(null); } };

  // ---- the shown inventory ----------------------------------------------------------------------------------------------------------
  const view = () => applyChanges(getContext().snapshot, state.pending.flatMap(move => move.changes));
  const pendingKeys = () => new Set(state.pending.flatMap(move => move.keys));
  const check = (from, to, extra) => {
    const { catalog, offline, secondaryReady } = getContext();
    return checkMove({ view: view(), catalog, from, to, offline, secondaryReady, pending: pendingKeys(), ...extra });
  };
  // The reason a slot cannot be picked up or acted on right now, or null.
  const locked = ref => {
    const { offline, secondaryReady } = getContext();
    if (offline) return reasonMessage("OFFLINE");
    if (pendingKeys().has(keyOf(ref))) return localMessage("pending");
    return ref.inv === "secondary" && secondaryReady === false ? localMessage("closed") : null;
  };

  // ---- refused ----------------------------------------------------------------------------------------------------------------------
  function unrefuse(keys) {
    if (!keys.some(key => state.refused.has(key))) return;
    const refused = new Set(state.refused);
    for (const key of keys) { refused.delete(key); clearTimer(refusedTimers.get(key)); refusedTimers.delete(key); }
    set({ refused });
  }
  function refuse(move, message) {
    const key = move.sourceKey;
    clearTimer(refusedTimers.get(key));
    refusedTimers.set(key, setTimer(() => unrefuse([key]), REFUSED_HOLD_MS));
    set({ refused: new Set(state.refused).add(key) });
    say("error", message);
  }

  // ---- requests -----------------------------------------------------------------------------------------------------------------------
  function take(reqId) {
    const move = state.pending.find(entry => entry.reqId === reqId);
    if (!move) return null;
    clearTimer(move.timer);
    set({ pending: state.pending.filter(entry => entry !== move) });
    return move;
  }

  function submit(from, to, plan) {
    const shown = view();
    const { catalog } = getContext();
    const src = rowAt(shown, from);
    const reqId = newReqId();
    const request = moveRequest(shown, from, to, plan.count);
    const keys = [keyOf(from), keyOf(to)];
    const touchesSecondary = from.inv === "secondary" || to.inv === "secondary";
    const move = {
      reqId, keys, sourceKey: keys[0], to, changes: plan.changes,
      secondaryKey: touchesSecondary ? shown.secondary.key : null,
      secondaryKind: shown.secondary?.kind,
      success: successText({ from, to, count: plan.count, label: catalog.get(src.name)?.label ?? UNKNOWN_LABEL, secondaryKind: shown.secondary?.kind }),
      timer: setTimer(() => { const late = take(reqId); if (late) refuse(late, TIMEOUT_MESSAGE); }, PENDING_TIMEOUT_MS),
    };
    unrefuse(keys);
    set({ pending: [...state.pending, move] });
    send("move", { reqId, ...request });
  }

  // The `result` of a request; an id this controller does not wait for (another feature, or a late answer) is ignored.
  function result(payload) {
    const move = take(payload?.reqId);
    if (!move) return false;
    if (payload.ok) say("ok", { text: move.success });
    else refuse(move, reasonMessage(payload.code, {
      slot: move.to.inv === "equipment" ? move.to.slot : undefined,
      side: move.to.inv === "secondary" ? "other" : undefined,
      kind: move.secondaryKind,
    }));
    return true;
  }

  // Every way of moving ends here. `name` is the item the player acted on: if the slot holds something else now, nothing is sent.
  function attempt(from, to, split, name) {
    const src = rowAt(view(), from);
    if (!src || src.name !== name) { say("error", reasonMessage("STALE")); return; }
    const plan = check(from, to, { split });
    if (plan.same) return;
    if (!plan.ok) { say("error", plan.why); return; }
    if (!split) { submit(from, to, plan); return; }
    onSplit?.({
      from, to, name, count: src.count, max: src.count - 1, initial: Math.max(1, Math.floor(src.count / 2)),
      confirm: amount => confirmSplit(from, to, name, amount),
    });
  }

  // The inventory may have changed while the dialog was open, so everything is checked again with the chosen quantity.
  function confirmSplit(from, to, name, amount) {
    const src = rowAt(view(), from);
    if (!src || src.name !== name || !Number.isInteger(amount) || amount < 1 || amount >= src.count) { say("error", reasonMessage("STALE")); return false; }
    const plan = check(from, to, { split: true, count: amount });
    if (!plan.ok) { if (plan.why) say("error", plan.why); return false; }
    submit(from, to, plan);
    return true;
  }

  // ---- holding (drag or carry) --------------------------------------------------------------------------------------------------------
  function grab(from, mode, split = false) {
    const src = rowAt(view(), from);
    if (!src) return false;
    const why = locked(from);
    if (why) { say("error", why); return false; }
    clearHint();
    set({ hold: { from: { inv: from.inv, slot: from.slot }, key: keyOf(from), name: src.name, count: src.count, mode, split }, over: null });
    if (mode === "carry") {
      const label = getContext().catalog.get(src.name)?.label ?? UNKNOWN_LABEL;
      say("info", localMessage(split ? "carrySplit" : "carry", { label }));
    }
    return true;
  }

  // The slot under the pointer, or focused while carrying (null: none).
  function over(to) {
    const hold = state.hold;
    if (!hold) return;
    const plan = to && keyOf(to) !== hold.key ? check(hold.from, to, { split: hold.split }) : null;
    if (!plan || plan.same) { clearHint(); if (state.over) set({ over: null }); return; }
    set({ over: { key: keyOf(to), to: { inv: to.inv, slot: to.slot }, ok: plan.ok, glyph: plan.ok ? GLYPH_OF[plan.op] : null } });
    if (plan.ok) clearHint(); else hint(plan.why);
  }

  // Shift pressed or released in the middle of a drag.
  function setSplit(split) {
    if (!state.hold || state.hold.mode !== "drag" || state.hold.split === split) return;
    set({ hold: { ...state.hold, split } });
    if (state.over) over(state.over.to);
  }

  function release() {
    const hold = state.hold;
    if (hold) { set({ hold: null, over: null }); clearHint(); }
    return hold;
  }

  // Ends the hold on `to` (null: outside every slot, which cancels, D25).
  function drop(to, split) {
    const hold = release();
    if (!hold) return;
    if (!to || keyOf(to) === hold.key) { if (hold.mode === "carry") say("info", localMessage("cancelled")); return; }
    attempt(hold.from, { inv: to.inv, slot: to.slot }, split ?? hold.split, hold.name);
  }

  function cancel(announce = false) {
    const hold = release();
    if (hold && announce && hold.mode === "carry") say("info", localMessage("cancelled"));
    return !!hold;
  }

  // ---- shortcuts ------------------------------------------------------------------------------------------------------------------------
  function quickMove(from) {
    const shown = view();
    const src = rowAt(shown, from);
    if (!src) return;
    const why = locked(from);
    if (why) { say("error", why); return; }
    const { catalog, secondaryReady } = getContext();
    const target = quickTarget({ view: shown, catalog, from, pending: pendingKeys(), secondaryReady });
    if (target.why) { say("error", target.why); return; }
    if (target.to) attempt(from, target.to, false, src.name);
  }

  // «Dividir…» of the menu has no destination: the new stack goes to the first free slot of the same inventory, then the quantity is
  // asked for as with a split drag.
  function splitFrom(from) {
    const shown = view();
    const src = rowAt(shown, from);
    if (!src) return;
    const why = locked(from);
    if (why) { say("error", why); return; }
    const inventory = shown[from.inv];
    const taken = new Set(inventory.items.map(row => row.slot));
    const waiting = pendingKeys();
    for (let slot = 1; slot <= inventory.slots; slot += 1) {
      if (!taken.has(slot) && !waiting.has(keyOf({ inv: from.inv, slot }))) { attempt(from, { inv: from.inv, slot }, true, src.name); return; }
    }
    say("error", reasonMessage("NO_SPACE"));
  }

  // «Largar…»: `amount` units of a player slot onto the Ground that is open on the right (the only drop the contract reaches).
  function dropToGround(from, amount) {
    const shown = view();
    const src = rowAt(shown, from);
    if (!src || from.inv !== "player" || !Number.isInteger(amount) || amount < 1 || amount > src.count) { say("error", reasonMessage("STALE")); return false; }
    const why = locked(from);
    if (why) { say("error", why); return false; }
    const { catalog, secondaryReady } = getContext();
    if (shown.secondary?.kind !== "ground" || secondaryReady === false) { say("error", localMessage("closed")); return false; }
    const target = quickTarget({ view: shown, catalog, from, pending: pendingKeys(), secondaryReady });
    if (!target.to) { say("error", target.why); return false; }
    const plan = check(from, target.to, { split: amount < src.count, count: amount });
    if (!plan.ok) { if (plan.why) say("error", plan.why); return false; }
    submit(from, target.to, plan);
    return true;
  }

  // Double click (handoff 5): wear, take off, or hand the slot to the owner (use / open).
  function activate(ref) {
    const src = rowAt(view(), ref);
    if (!src) return;
    const why = locked(ref);
    if (why) { say("error", why); return; }
    if (ref.inv === "equipment") { quickMove(ref); return; }
    const def = getContext().catalog.get(src.name) ?? null;
    const wearAt = def?.kind === "gear" ? gearSlotOf(def) : null;
    if (!wearAt) { onActivate?.({ inv: ref.inv, slot: ref.slot, key: keyOf(ref), row: src, def }); return; }
    if (ref.inv === "secondary") { say("error", localMessage("passFirst")); return; }
    attempt(ref, { inv: "equipment", slot: wearAt }, false, src.name);
  }

  // The keyboard intents of CellGrid (gridNav.js). Returns true when the key was consumed.
  function intent(event) {
    const ref = { inv: event.inv, slot: event.slot };
    switch (event.type) {
      case "pick": if (state.hold?.mode !== "drag") grab(ref, "carry", event.split); return true; // a mouse drag keeps what it holds
      case "drop": if (state.hold?.mode !== "carry") return false; drop(ref); return true;
      case "escape": return cancel(true);
      case "quick": quickMove(ref); return true;
      case "menu": return onMenu?.(event) === true;
      default: return false;
    }
  }

  // ---- life cycle ---------------------------------------------------------------------------------------------------------------------
  // Call when the snapshot, the connection or the secondary changed: what no longer matches the inventory on screen is dropped.
  function reconcile() {
    const { snapshot, offline } = getContext();
    const key = snapshot?.secondary?.key ?? null;
    if (key !== secondaryKey) {
      secondaryKey = key;
      // The first drop on the empty Ground turns it into a stored drop (a new key) before the `result` arrives: that move is still waited for.
      const kept = move => move.secondaryKey === "ground" && snapshot?.secondary?.kind === "ground";
      const gone = state.pending.filter(move => move.secondaryKey !== null && move.secondaryKey !== key && !kept(move));
      if (gone.length > 0) {
        for (const move of gone) clearTimer(move.timer);
        set({ pending: state.pending.filter(move => !gone.includes(move)) });
      }
      unrefuse([...state.refused].filter(entry => entry.startsWith("s:")));
    }
    const hold = state.hold;
    if (hold && (offline || rowAt(view(), hold.from)?.name !== hold.name)) cancel(false);
  }

  // The server closed the inventory, or the page is going away.
  function clear() {
    for (const move of state.pending) clearTimer(move.timer);
    for (const timer of refusedTimers.values()) clearTimer(timer);
    refusedTimers.clear();
    clearHint();
    set({ pending: [], refused: new Set(), hold: null, over: null });
  }

  return {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    grab, over, setSplit, drop, cancel, quickMove, splitFrom, dropToGround, activate, intent, result, reconcile, clear,
  };
}

// ---- slot `ui` maps --------------------------------------------------------------------------------------------------------------------
// The `ui` props of the three grids. An entry (and a whole map) that did not change keeps its identity, so only the slots that changed
// re-render and a grid with nothing new does not re-render at all.
const GRID_OF = Object.freeze({ p: "player", s: "secondary", e: "equipment" });
const sameEntry = (a, b) => !!a && Object.keys(a).length === Object.keys(b).length && Object.keys(b).every(key => a[key] === b[key]);

export function slotUi({ pending, refused, hold, over }, previous) {
  const next = { player: {}, secondary: {}, equipment: {} };
  const add = (key, patch) => { const map = next[GRID_OF[key[0]]]; map[key] = { ...map[key], ...patch }; };
  for (const move of pending) for (const key of move.keys) add(key, { pending: true });
  for (const key of refused) add(key, { refused: true, shaking: true });
  if (hold) add(hold.key, hold.mode === "drag" ? { dragging: true } : { carrying: true });
  if (over) add(over.key, over.ok ? { target: "ok", glyph: over.glyph } : { target: "bad" });
  for (const [name, map] of Object.entries(next)) {
    const before = previous?.[name];
    for (const key of Object.keys(map)) if (sameEntry(before?.[key], map[key])) map[key] = before[key];
    const keys = Object.keys(map);
    if (before && keys.length === Object.keys(before).length && keys.every(key => map[key] === before[key])) next[name] = before;
  }
  return next;
}
