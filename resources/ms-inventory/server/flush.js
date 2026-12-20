"use strict";

// Coalesced atomic flush, degraded mode and version conflicts (STORY-04.04; plan 3.3, 4.7, P3 and 4.12 ruling 16). Pure and injected like
// inventory.js: the repository, the ms-sql readiness probe, the clock and the timers are parameters, so only main.js touches ArcaneMP globals.
//
// What it does
//   - The service marks an inventory dirty (`markDirty`, the `persistence` seam of inventory.js). The first mark after idle arms ONE timer
//     `intervalMs` (1000) ahead; every inventory dirtied meanwhile rides the same transaction, so at most one flush transaction starts per
//     window. A flush takes `service.snapshotDirty()` and writes every create / update / delete and every queued log row in ONE
//     `repository.writeBatch` (one SQL transaction): a crash loses at most the last window, never half of a move (the log row of a mutation
//     is queued in the same synchronous step as the mutation, so it travels in the same transaction as the state it describes).
//   - Nothing is ever written while `isReady()` is false (the source of truth is `Sql.isReady()`, resolved by the caller lazily).
//   - Failure (connection, timeout, deadlock, anything unexpected) rolls the transaction back, keeps EVERY involved inventory dirty and puts the
//     service in degraded mode: `writable()` answers DATABASE_UNAVAILABLE, so mutations are refused while reads and the open UI keep working
//     (nobody is kicked). Retries back off 1 s, 2 s, 4 s ... up to 30 s; `notifyReady()` (ms-sql:ready) retries at once. The first flush that
//     succeeds, or finds nothing left to persist while the database is ready, leaves degraded mode.
//   - A stale row version (VERSION_CONFLICT: an outside writer changed or deleted the row) rolls the whole transaction back like any failure,
//     but it is a NAMED inventory: it goes read-only (`writable()` answers REVISION_CONFLICT, wire STALE, ruling 16), an error is logged,
//     it is excluded from every later flush (it stays dirty in memory, nothing is overwritten) and the rest is written at once in a fresh
//     transaction. The same isolation applies to a create that hits an existing key (UNIQUE_VIOLATION: an invariant break, never retried),
//     a foreign key failure and a row the repository rejects as INVALID_ROW (answer INTERNAL_ERROR), and a bad log row is dropped and logged.
//     The read-only mark ends when the inventory is unloaded / reloaded (a new token) or `release(key)` is called; `onBlocked` tells the lifecycle.
//   - An emptied drop is DELETEd in the same transaction as the move that emptied it. A drop that is still new (never written) is created
//     empty and deleted by the next flush: the repository batch has no way to create-then-delete one row in a single transaction.
//   - `markDeleted` (STORY-04.11) queues the DELETE of a drop the service already discarded from memory (emptied or expired); it travels in
//     the next transaction with the dirty inventories and the log rows of the same instant, and is kept until a transaction commits it. A row
//     never written needs no statement; one being created by the running flush is deleted by the next. `beforeSnapshot` runs before every
//     snapshot (the drops refresh their settled positions there).
//   - `flushNow()` is the immediate flush of leave / close / stop: it skips the timer, never overlaps a running flush (it queues exactly one
//     follow-up that all concurrent callers share) and resolves a result object, it never rejects.
//   - Groups (STORY-04.17). `link(keys)` (the service calls it from every committed mutation that touched two or more inventories: a move
//     between two inventories, a transaction) records that those inventories changed together. Links not yet written form groups (connected
//     components, so a chain A -> B -> C is one group); the queued DELETE of a drop emptied by the operation belongs to the group through the
//     drop key. When one member is isolated (version conflict or any named failure above), the WHOLE group is isolated with the same code: every
//     member still in memory goes read-only and stays dirty in memory (never reloaded), and a queued DELETE of the group is HELD (not sent, kept
//     so `isDeleting` stays true and the stored drop cannot be loaded back). Isolating a group removes its links. The conflicting row itself
//     keeps today's treatment (ruling 16 / handoff question 11), including a conflicting DELETE, which is dropped. A transaction that commits
//     ends every link recorded before its snapshot; a link recorded during the await stays for the next pass. Unrelated inventories are
//     written as before. So the database never holds one half of an operation: it keeps the last state both halves agreed on.
// Hooks and the API (04.03) and the lifecycle (04.05) call `flushNow`, `log` and `release`; this file knows neither.

const DEFAULT_INTERVAL_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const MAX_PASSES = 8; // transactions of ONE flush call: the first plus at most seven isolations of named failing inventories / log rows
const MAX_PENDING_LOGS = 10000;
const LOG_THROTTLE_MS = 60 * 1000;

const isFn = value => typeof value === "function";
const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";
const idOrder = (a, b) => { const x = BigInt(a.id), y = BigInt(b.id); return x < y ? -1 : x > y ? 1 : 0; };
const isEmptyDrop = snap => snap.kind === "drop" && Array.isArray(snap.document && snap.document.items) && snap.document.items.length === 0;

// Which failures belong to ONE named inventory and must not stall the others, and the service code its writes are then refused with.
function isolationCode(error) {
  if (!error || typeof error !== "object") return null;
  if (error.code === "VERSION_CONFLICT") return "REVISION_CONFLICT";
  if (error.kind === "UNIQUE_VIOLATION" || error.kind === "FOREIGN_KEY_VIOLATION" || error.code === "INVALID_ROW") return "INTERNAL_ERROR";
  return null;
}

function createFlush(deps = {}) {
  const { repository, isReady, clock, setTimer, clearTimer, logger = console, onState = null, onBlocked = null, beforeSnapshot = null } = deps;
  const intervalMs = deps.intervalMs === undefined ? DEFAULT_INTERVAL_MS : deps.intervalMs;
  if (!repository || !isFn(repository.writeBatch)) throw new TypeError("repository.writeBatch must be a function");
  for (const [name, fn] of [["isReady", isReady], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 60000) throw new TypeError("intervalMs must be an integer 1..60000");
  for (const [name, fn] of [["onState", onState], ["onBlocked", onBlocked], ["beforeSnapshot", beforeSnapshot]]) if (fn !== null && !isFn(fn)) throw new TypeError(`${name} must be a function`);

  let service = null; // bound once by main.js after the service exists (the service needs `persistence`, this needs the service)
  let timer = null;
  let running = null; // promise of the flush in flight
  let queuedNow = null; // the ONE follow-up shared by every flushNow() caller that arrives while one runs
  let failed = false; // the last flush failed and nothing succeeded since
  let failures = 0; // consecutive failed flushes (backoff exponent)
  let closing = null;
  let stopping = false; // final flush requested: no new timers
  let reported = false; // last degraded state handed to onState
  const pending = new Set(); // keys marked dirty (or left unwritten) since the last snapshot: what the next timer has to write
  const blocked = new Map(); // key -> { code, token }: read-only inventories
  const deletions = new Map(); // key -> { key, id (null while the row does not exist), version, held? }: discarded drops to DELETE
  const logs = []; // queued audit rows (plan 3.1 `ms_inventory_log`), written in the next transaction
  const lastLog = new Map();
  const links = new Map(); // seq -> Set of inventory keys changed by ONE committed operation, until a transaction writes them (STORY-04.17)
  let linkSeq = 0;

  const ready = () => { try { return Boolean(isReady()); } catch { return false; } };
  function logThrottled(label, line) {
    const at = clock();
    const last = lastLog.get(label);
    if (last !== undefined && at - last < LOG_THROTTLE_MS) return;
    lastLog.set(label, at);
    try { logger.error(line); } catch { /* a broken logger must not break the flush */ }
  }
  const degraded = () => failed || !ready();
  function reportState() {
    const now = degraded();
    if (now === reported) return;
    reported = now;
    try { logger[now ? "error" : "info"]?.(now ? "[ms-inventory] database unavailable: inventory changes are refused until it is back (reads keep working)" : "[ms-inventory] database available again: changes are accepted"); } catch { /* ignore */ }
    if (onState) { try { onState({ degraded: now }); } catch { /* a broken listener must not break the flush */ } }
  }

  // ---- timers ----

  const delay = () => (failed ? Math.min(BACKOFF_MAX_MS, intervalMs * 2 ** Math.min(failures - 1, 6)) : intervalMs);
  function schedule(ms = delay()) {
    if (timer !== null || stopping || running !== null) return;
    timer = setTimer(() => { timer = null; void start("TIMER"); }, ms);
  }
  function cancelTimer() { if (timer !== null) { const handle = timer; timer = null; try { clearTimer(handle); } catch { /* ignore */ } } }

  // ---- the seam the service calls ----

  // `persistence.markDirty(key)`: synchronous and cheap, called from every mutation.
  function markDirty(key) {
    if (typeof key !== "string") return;
    pending.add(key);
    schedule();
  }
  // `persistence.writable(keys)`: null, or the service code a mutation touching any of `keys` is refused with.
  function writable(keys) {
    if (!ready() || failed) return "DATABASE_UNAVAILABLE";
    if (blocked.size === 0 || !Array.isArray(keys)) return null;
    for (const key of keys) {
      const mark = blocked.get(key);
      if (!mark) continue;
      const current = service ? service.inspect(key) : { ok: false };
      if (current.ok && current.token === mark.token) return mark.code;
      blocked.delete(key); // the inventory was unloaded (and possibly reloaded): the new one starts clean
    }
    return null;
  }
  // Queues an audit row for the next transaction (call it in the same synchronous step as the mutation). false when the queue is full.
  function log(entry) {
    if (logs.length >= MAX_PENDING_LOGS) { logThrottled("logs full", "[ms-inventory] the audit log queue is full; a log row was dropped"); return false; }
    logs.push(entry);
    schedule();
    return true;
  }
  function release(key) { return blocked.delete(key); }
  // `persistence.markDeleted`: call it in the same synchronous step as the mutation that emptied (or expired) the drop.
  function markDeleted({ key, id = null, version = 0 } = {}) {
    if (typeof key !== "string") return;
    deletions.set(key, { key, id: id === null ? null : String(id), version });
    pending.delete(key);
    blocked.delete(key);
    schedule();
  }
  // true while the stored row of `key` still waits for its DELETE (sent or held): it must not be loaded again (its items already moved on).
  const isDeleting = key => deletions.has(key);
  const sendableDeletions = () => { let count = 0; for (const removal of deletions.values()) if (!removal.held) count += 1; return count; };
  // `persistence.link(keys)`: the inventories `keys` changed in ONE committed operation. Call it in the same synchronous step as the mutation,
  // and only for a mutation that was applied (a refused one, or a read, never links anything).
  function link(keys) {
    if (!Array.isArray(keys)) return;
    const members = new Set(keys.filter(key => typeof key === "string"));
    if (members.size < 2) return;
    linkSeq += 1;
    links.set(linkSeq, members);
  }
  // The group of `start`: every key reachable through the links not yet written, and the links that make it.
  function component(start) {
    const byKey = new Map();
    for (const [seq, keys] of links) for (const key of keys) { if (!byKey.has(key)) byKey.set(key, []); byKey.get(key).push(seq); }
    const members = new Set([start]);
    const seqs = new Set();
    const queue = [start];
    while (queue.length > 0) {
      for (const seq of byKey.get(queue.pop()) || []) {
        if (seqs.has(seq)) continue;
        seqs.add(seq);
        for (const key of links.get(seq)) if (!members.has(key)) { members.add(key); queue.push(key); }
      }
    }
    return { members, seqs };
  }
  // A transaction that committed wrote every link recorded up to `cut` (each member was dirty at the snapshot or is a sent / never written
  // DELETE; isolated groups already lost their links). Links are recorded in increasing order, so the scan stops at the first newer one.
  function endLinks(cut) {
    for (const seq of links.keys()) { if (seq > cut) break; links.delete(seq); }
  }

  // ---- the flush ----

  function bind(svc) {
    if (!svc || !isFn(svc.snapshotDirty) || !isFn(svc.markFlushed) || !isFn(svc.inspect)) throw new TypeError("service must expose snapshotDirty, markFlushed and inspect");
    service = svc;
  }

  function block(key, code, why) {
    const info = service.inspect(key);
    blocked.set(key, { code, token: info.ok ? info.token : null });
    pending.delete(key);
    logger.error(`[ms-inventory] ${key} ${why}; it is read-only and excluded from the flush until it is reloaded`);
    if (onBlocked) { try { onBlocked({ key, code }); } catch { /* ignore */ } }
  }

  // Isolates `key` and its whole group (STORY-04.17): the same code for every member still in memory, the group's queued DELETEs held, its
  // links removed. A member that is neither in memory nor queued for deletion left nothing to write.
  function isolate(key, code, why) {
    const { members, seqs } = component(key);
    for (const seq of seqs) links.delete(seq);
    for (const member of members) {
      const removal = deletions.get(member);
      if (removal) {
        if (!removal.held) { removal.held = true; logger.error(`[ms-inventory] the deletion of ${member} is held: it was emptied in the same operation as ${key}, which ${why}`); }
        continue;
      }
      if (blocked.has(member) || !service.inspect(member).ok) continue;
      block(member, code, member === key ? why : `was changed in the same operation as ${key}, which ${why}`);
    }
  }

  // Snapshot -> repository batch. Every entry can be written (the caller isolated the ones without a row id).
  function build(snaps) {
    const creates = [], updates = [], deletes = [];
    for (const snap of snaps) {
      const doc = snap.document;
      if (snap.isNew) {
        creates.push({ snap, input: { key: snap.key, kind: snap.kind, characterId: snap.characterId, slots: doc.slots, maxWeight: doc.maxWeight, items: doc.items,
          equipment: doc.equipment === undefined ? null : doc.equipment, areaId: snap.areaId, virtualWorld: snap.virtualWorld, position: snap.position, expiresAt: snap.expiresAt } });
      } else if (isEmptyDrop(snap)) {
        deletes.push({ snap, input: { key: snap.key, id: snap.id, version: snap.version } });
      } else {
        updates.push({ snap, input: { key: snap.key, id: snap.id, version: snap.version, slots: doc.slots, maxWeight: doc.maxWeight, items: doc.items,
          equipment: doc.equipment === undefined ? null : doc.equipment } });
      }
    }
    // A stable lock order (and so no self-inflicted deadlock) whatever the registry order is.
    creates.sort((a, b) => (a.input.key < b.input.key ? -1 : 1));
    updates.sort((a, b) => idOrder(a.input, b.input));
    deletes.sort((a, b) => idOrder(a.input, b.input));
    return { creates, updates, deletes };
  }

  // A drop discarded while this transaction was writing it: its queued DELETE learns the row id / version the write produced.
  function track(key, id, version) {
    const queued = deletions.get(key);
    if (queued && id !== undefined && id !== null) deletions.set(key, { ...queued, id: String(id), version });
  }

  function applyResult(batch, result, removals) {
    let written = 0;
    for (const removal of removals) if (deletions.get(removal.key) === removal) { deletions.delete(removal.key); written += 1; }
    batch.creates.forEach(({ snap }, i) => { const row = result && result.created && result.created[i]; track(snap.key, row ? row.id : null, 0); written += service.markFlushed(snap.key, { id: row ? row.id : undefined, version: 0 }, snap.rev) ? 1 : 0; });
    batch.updates.forEach(({ snap }, i) => {
      const row = result && result.updated && result.updated[i];
      const version = row && Number.isSafeInteger(row.version) ? row.version : snap.version + 1;
      track(snap.key, snap.id, version);
      written += service.markFlushed(snap.key, { id: snap.id, version }, snap.rev) ? 1 : 0;
    });
    batch.deletes.forEach(({ snap }) => { written += service.markFlushed(snap.key, {}, snap.rev) ? 1 : 0; });
    return written;
  }

  // One failed transaction. Returns "retry" when the failure was pinned on one inventory / log row that is now isolated, else "failed".
  function classify(error, batch, drained, snaps, removals) {
    const known = key => typeof key === "string" && snaps.some(snap => snap.key === key && !blocked.has(key));
    const code = isolationCode(error);
    // A queued DELETE of a row an outside writer changed or removed: nothing left to do for it (today's treatment, unchanged), and the
    // inventories the emptying operation changed are isolated with it (STORY-04.17); the rest is written at once.
    if (code !== null && removals.some(removal => removal.key === error.inventoryKey)) {
      deletions.delete(error.inventoryKey);
      logger.error(`[ms-inventory] ${error.inventoryKey} could not be deleted (${codeOf(error)}); the stored row is left as it is`);
      isolate(error.inventoryKey, code, `could not be deleted (${codeOf(error)})`);
      return "retry";
    }
    if (code !== null && known(error.inventoryKey)) {
      const why = error.code === "VERSION_CONFLICT" ? "was changed or removed outside the service (version conflict: another writer exists)"
        : error.kind === "UNIQUE_VIOLATION" ? "could not be created: the key already exists (invariant break)"
          : `could not be written (${codeOf(error)})`;
      isolate(error.inventoryKey, code, why);
      return "retry";
    }
    if (error && error.code === "INVALID_LOG" && Number.isInteger(error.logIndex) && error.logIndex >= 0 && error.logIndex < drained.length) {
      logs.splice(error.logIndex, 1); // `drained` is back at the front of `logs`, so the index still points at the bad row
      logger.error("[ms-inventory] an audit log row was rejected as invalid and dropped");
      return "retry";
    }
    failed = true;
    failures += 1;
    logThrottled("flush failed", `[ms-inventory] flush failed (${codeOf(error)}); ${snaps.length} inventories stay dirty, retrying with backoff`);
    return "failed";
  }

  async function execute() {
    const svc = service;
    if (!svc) return { ok: false, written: 0, reason: "UNBOUND" };
    let written = 0;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      if (!ready()) { reportState(); return { ok: false, written, reason: "NOT_READY" }; } // never a write attempt while ms-sql is not ready
      if (beforeSnapshot) { try { beforeSnapshot(); } catch { /* a broken listener must not break the flush */ } }
      // Passes never overlap, so a queued deletion still without a row id was never written: no statement for it.
      for (const [key, removal] of deletions) if (removal.id === null) deletions.delete(key);
      // Everything below up to the await is one synchronous step: the snapshot, the links it covers (up to `cut`) and the log queue describe
      // the same instant.
      const cut = linkSeq;
      const snaps = svc.snapshotDirty().filter(snap => !blocked.has(snap.key));
      if (snaps.length === 0 && logs.length === 0 && sendableDeletions() === 0) {
        pending.clear();
        endLinks(cut); // nothing of them is left to write
        if (failed) { failed = false; failures = 0; }
        reportState();
        return { ok: true, written };
      }
      pending.clear();
      // An update without a row id cannot be written: it is isolated here with its group, never sent.
      for (const snap of snaps) if (!snap.isNew && (snap.id === null || snap.id === undefined) && !blocked.has(snap.key)) isolate(snap.key, "INTERNAL_ERROR", "has no database row id (invariant break)");
      const sendable = snaps.filter(snap => !blocked.has(snap.key));
      const batch = build(sendable);
      const drained = logs.splice(0, logs.length);
      const removals = [...deletions.values()].filter(removal => !removal.held);
      if (batch.creates.length + batch.updates.length + batch.deletes.length + removals.length + drained.length === 0) { endLinks(cut); reportState(); return { ok: true, written }; }
      const deletes = [...batch.deletes.map(x => x.input), ...removals.map(({ key, id, version }) => ({ key, id, version }))].sort(idOrder);
      let result;
      try {
        result = await repository.writeBatch({ creates: batch.creates.map(x => x.input), updates: batch.updates.map(x => x.input), deletes, logs: drained });
      } catch (error) {
        logs.unshift(...drained);
        for (const snap of sendable) pending.add(snap.key);
        if (classify(error, batch, drained, sendable, removals) === "retry") continue; // the isolated key left `pending`; the rest is written by the next pass
        reportState();
        return { ok: false, written, reason: "FAILED", code: codeOf(error) };
      }
      written += applyResult(batch, result, removals);
      endLinks(cut);
      failed = false; failures = 0;
      reportState();
      return { ok: true, written };
    }
    // Too many isolations in one call (a pathological outside writer): the rest waits for the next window.
    reportState();
    return { ok: false, written, reason: "PASSES_EXHAUSTED" };
  }

  function start(reason) {
    cancelTimer();
    const promise = execute(reason)
      .catch(error => { logThrottled("flush crashed", `[ms-inventory] flush crashed: ${codeOf(error)}`); failed = true; failures += 1; reportState(); return { ok: false, written: 0, reason: "INTERNAL_ERROR" }; })
      .then(result => { running = null; if (pending.size > 0 || logs.length > 0 || sendableDeletions() > 0) schedule(); return result; });
    running = promise;
    return promise;
  }

  // The immediate flush (leave, close, stop). Resolves { ok, written, reason?, code? }. Callers that arrive while one runs share ONE follow-up.
  function flushNow(reason = "NOW") {
    if (running === null) return start(reason);
    if (queuedNow === null) queuedNow = running.then(() => { queuedNow = null; return start(reason); });
    return queuedNow;
  }

  // ms-sql:ready: retry at once, with a fresh backoff (the outage that grew it is over). ms-sql:down only re-evaluates the degraded state.
  function notifyReady() { failures = 0; return flushNow("SQL_READY"); }
  function notifyDown() { reportState(); }

  // Resource stop: no more timers, one final flush (a second one when something was marked during it). Resolves the last result.
  function stop() {
    if (closing !== null) return closing;
    stopping = true;
    cancelTimer();
    closing = (async () => {
      let result = await flushNow("STOP");
      if (result.ok && (pending.size > 0 || logs.length > 0 || sendableDeletions() > 0)) result = await flushNow("STOP");
      // Blocked inventories and held deletions were reported when they were isolated; they are not written by design.
      if (!result.ok || pending.size > 0) {
        const dirty = service ? service.snapshotDirty().filter(snap => !blocked.has(snap.key)).length : 0;
        const unsent = sendableDeletions();
        if (dirty > 0 || logs.length > 0 || unsent > 0) logger.error(`[ms-inventory] final flush incomplete (${result.reason || "UNKNOWN"}): ${dirty} inventories, ${unsent} row deletions and ${logs.length} log rows were not persisted`);
      }
      cancelTimer();
      return result;
    })();
    return closing;
  }

  const stats = () => ({ degraded: degraded(), failed, failures, pending: pending.size, blocked: [...blocked.keys()], logs: logs.length, deletions: deletions.size,
    held: deletions.size - sendableDeletions(), links: links.size, running: running !== null, timer: timer !== null });

  return Object.freeze({ bind, markDirty, markDeleted, isDeleting, link, writable, log, release, flushNow, notifyReady, notifyDown, stop, stats, isDegraded: degraded });
}

module.exports = { createFlush, DEFAULT_INTERVAL_MS, BACKOFF_MAX_MS, MAX_PASSES, MAX_PENDING_LOGS };
