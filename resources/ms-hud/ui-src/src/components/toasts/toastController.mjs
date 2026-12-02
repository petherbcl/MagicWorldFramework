// Timing glue between the pure toast queue (lib/toasts.mjs) and the React view (TASK-14). No DOM, no React, no runtime
// globals: clock and timers are injected, so it can be driven by a fake clock. The view subscribes with `subscribe` and
// reads `getSnapshot` (useSyncExternalStore).
//
//   - one expiry timer for the whole stack (`queue.nextExpiry`); an expired toast starts to leave (`leaving: true`, the view
//     plays the exit) and `finishLeave` frees its slot after `leaveMs` (0 with reduced motion);
//   - an error that pushes a toast out (`evicting`) follows the same two phases;
//   - every toast that appears is announced ONCE: it is appended to one of two persistent live regions
//     (`alert` for errors, `status` for the rest, `liveRegionFor`). Entries are separate nodes, so two toasts that appear
//     in the same moment are both read; each entry is removed after `liveTtlMs`;
//   - hiding the HUD (U22/U23) discards everything, cancels every timer and empties both regions; nothing is announced.

import { createToastQueue, liveRegionFor, toastAnnouncement } from "../../lib/toasts.mjs";

export const LEAVE_MS = 150; // = --hud-exit
export const LIVE_TTL_MS = 12000;
const MAX_LIVE_ENTRIES = 8;

export function createToastController(options = {}) {
  const queue = options.queue ?? createToastQueue({ toastDuration: options.toastDuration });
  const now = options.now ?? (() => performance.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (timer => clearTimeout(timer));
  const reducedMotion = options.reducedMotion ?? (() => false);
  const leaveMs = Number.isFinite(options.leaveMs) ? options.leaveMs : LEAVE_MS;
  const liveTtlMs = Number.isFinite(options.liveTtlMs) ? options.liveTtlMs : LIVE_TTL_MS;

  const listeners = new Set();
  const finishTimers = new Map(); // key -> timer
  const liveTimers = new Map(); // entry key -> timer
  let expiryTimer = null;
  let live = { status: [], alert: [] };
  let liveSeq = 0;
  let snapshot = null;
  let signature = "";

  function build() {
    const snap = queue.snapshot();
    // The `visible` array keeps its identity while nothing about the stack changed (the view runs its FLIP on identity).
    const next = snap.visible.map(item => `${item.id}:${item.leaving ? 1 : 0}:${item.durationMs}`).join("|");
    const visible = snapshot !== null && next === signature ? snapshot.visible : snap.visible;
    signature = next;
    snapshot = { hidden: snap.hidden, visible, waiting: snap.waitingText, live };
  }
  function emit() {
    build();
    for (const listener of [...listeners]) listener();
  }

  function dropLive(region, key) {
    live = { ...live, [region]: live[region].filter(entry => entry.key !== key) };
    liveTimers.delete(key);
  }
  function announce(toast) {
    const region = liveRegionFor(toast.type) === "alert" ? "alert" : "status";
    liveSeq += 1;
    const entry = { key: liveSeq, text: toastAnnouncement(toast) };
    const kept = [...live[region], entry];
    while (kept.length > MAX_LIVE_ENTRIES) {
      const old = kept.shift();
      const timer = liveTimers.get(old.key);
      if (timer !== undefined) clearTimer(timer);
      liveTimers.delete(old.key);
    }
    live = { ...live, [region]: kept };
    liveTimers.set(entry.key, setTimer(() => { dropLive(region, entry.key); emit(); }, liveTtlMs));
  }
  const announceAll = shown => { for (const toast of shown) announce(toast); };

  function rearm() {
    if (expiryTimer !== null) clearTimer(expiryTimer);
    expiryTimer = null;
    const next = queue.nextExpiry();
    if (next !== null) expiryTimer = setTimer(onExpiry, Math.max(0, next - now()));
  }
  function onExpiry() {
    expiryTimer = null;
    const started = queue.expire(now());
    for (const id of started) scheduleFinish(id);
    rearm();
    if (started.length > 0) emit();
  }
  function scheduleFinish(id) {
    const key = String(id);
    if (finishTimers.has(key)) return;
    const delay = reducedMotion() ? 0 : leaveMs;
    finishTimers.set(key, setTimer(() => {
      finishTimers.delete(key);
      const { shown } = queue.finishLeave(id, now());
      announceAll(shown);
      rearm();
      emit();
    }, delay));
  }

  function clearAllTimers() {
    if (expiryTimer !== null) clearTimer(expiryTimer);
    expiryTimer = null;
    for (const timer of finishTimers.values()) clearTimer(timer);
    finishTimers.clear();
    for (const timer of liveTimers.values()) clearTimer(timer);
    liveTimers.clear();
  }

  build();
  return {
    /** Offers one raw `toast` payload to the queue. Returns the queue result (`accepted`, `reason`, ...). */
    push(raw) {
      const result = queue.push(raw, now());
      if (!result.accepted) return result;
      if (result.evicting !== null) scheduleFinish(result.evicting);
      announceAll(result.shown);
      rearm();
      emit();
      return result;
    },
    /** true: discard everything, cancel timers, empty the regions (U22/U23). false: start from an empty stack. */
    setHidden(hidden) {
      const on = hidden === true;
      queue.setHidden(on);
      if (on) {
        clearAllTimers();
        live = { status: [], alert: [] };
      }
      emit();
    },
    /** 1 or 2; applies to toasts that appear from now on (the queue contract). */
    setToastDuration(value) {
      queue.setToastDuration(value);
    },
    /** Re-arms the timers after `suspend` (React StrictMode runs effects twice). */
    resume() {
      for (const region of ["status", "alert"]) {
        for (const entry of live[region]) {
          if (!liveTimers.has(entry.key)) liveTimers.set(entry.key, setTimer(() => { dropLive(region, entry.key); emit(); }, liveTtlMs));
        }
      }
      for (const item of queue.snapshot().visible) if (item.leaving) scheduleFinish(item.id);
      rearm();
    },
    /** Cancels every timer without touching the state (unmount). */
    suspend() {
      clearAllTimers();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
  };
}
