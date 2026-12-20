"use strict";

// Retention of the audit log (STORY-04.19). `MS_INVENTORY_LOG_RETENTION_DAYS` is validated by config.js (7..3650, default 90, so in a valid
// configuration the purge is always on); here a value that is not a positive integer means "keep forever" and nothing is ever purged.
// Pure and injected like the flush: the repository, the writable gate, the timers and the logger are parameters, so only main.js touches globals.
//   - one purge when the service is first ready (`notifyReady`), then one every PURGE_INTERVAL_MS (hours, never seconds);
//   - nothing runs while the database is not writable (degraded mode, tables not ready): the tick is skipped and the next one tries again;
//   - a failed purge is logged throttled by its code, never thrown, never kicks anyone and never touches the flush (own statements, batched
//     by repository.purgeLog); a run that is already in progress is never overlapped;
//   - the timer is the caller's (main.js hands an unref'd one) and is cleared by `stop()`.

const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOG_THROTTLE_MS = 60 * 60 * 1000;
const MAX_RETENTION_DAYS = 36500; // repository.purgeLog's own ceiling

const isFn = value => typeof value === "function";
const codeOf = error => (error && (error.code || error.kind || error.name)) || "UNKNOWN";

function createLogRetention(deps = {}) {
  const { repository, retentionDays, isWritable, clock, setTimer, clearTimer, logger = console, intervalMs = PURGE_INTERVAL_MS } = deps;
  if (!repository || !isFn(repository.purgeLog)) throw new TypeError("repository.purgeLog must be a function");
  for (const [name, fn] of [["isWritable", isWritable], ["clock", clock], ["setTimer", setTimer], ["clearTimer", clearTimer]]) {
    if (!isFn(fn)) throw new TypeError(`${name} must be a function`);
  }
  const enabled = Number.isSafeInteger(retentionDays) && retentionDays >= 1 && retentionDays <= MAX_RETENTION_DAYS;

  let timer = null;
  let running = null;
  let stopped = false;
  let purgedOnce = false; // a purge finished (any count): the ready signal no longer triggers one
  let lastErrorLog;

  function emit(level, line) {
    try { if (isFn(logger[level])) logger[level](line); } catch { /* a broken logger must not break the purge */ }
  }
  function logFailure(error) {
    const at = clock();
    if (lastErrorLog !== undefined && at - lastErrorLog < LOG_THROTTLE_MS) return;
    lastErrorLog = at;
    emit("error", `[ms-inventory] purging the audit log failed (${codeOf(error)}); it is retried at the next tick`);
  }

  // One purge, if it is allowed now. Resolves { ok: true, deleted } or { ok: false, reason }; it never rejects.
  function run() {
    if (!enabled) return Promise.resolve({ ok: false, reason: "DISABLED" });
    if (stopped) return Promise.resolve({ ok: false, reason: "STOPPED" });
    if (running) return running;
    let writable = false;
    try { writable = isWritable() === true; } catch { writable = false; }
    if (!writable) return Promise.resolve({ ok: false, reason: "NOT_WRITABLE" });
    running = (async () => {
      try {
        const deleted = Number(await repository.purgeLog(retentionDays));
        purgedOnce = true;
        if (!stopped) emit("log", `[ms-inventory] audit log purge removed ${deleted} row(s) older than ${retentionDays} days`);
        return { ok: true, deleted };
      } catch (error) {
        logFailure(error);
        return { ok: false, reason: "FAILED" };
      } finally { running = null; }
    })();
    return running;
  }

  function arm() {
    if (stopped || !enabled || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      run().finally(arm);
    }, intervalMs);
  }

  // The first purge: the service became ready (tables present, database up). Only the first ready signal runs one; later ones leave the
  // schedule alone, and a first purge that was refused or failed is tried again by the next ready signal or tick.
  function notifyReady() {
    if (stopped || !enabled) return;
    arm();
    if (!purgedOnce) run().catch(() => {});
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      const handle = timer;
      timer = null;
      try { clearTimer(handle); } catch { /* already gone */ }
    }
  }

  return Object.freeze({ notifyReady, run, stop, isEnabled: () => enabled });
}

module.exports = { createLogRetention, PURGE_INTERVAL_MS, LOG_THROTTLE_MS };
