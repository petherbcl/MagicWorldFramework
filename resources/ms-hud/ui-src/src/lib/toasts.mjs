// Pure toast queue of the page (plan 5.2, handoff 4.5, U22, U23). No DOM, no React, no timers, no runtime globals:
// every call that depends on time receives `now` (milliseconds, any monotonic source) from the caller.
//
// Rules (handoff 4.5):
//   - at most `maxVisible` (4) toasts on screen, the rest wait; the stack shows "+N em espera";
//   - `error` sits on top; when the stack is full a new `error` makes the lowest-priority visible toast leave
//     (info, then success, then warning; the oldest of its rank) and takes the slot once that toast is gone;
//   - two errors never replace each other: the second waits (errors queue ahead of non-errors, first come first served);
//   - waiting room (plan 5.2): 20 non-error entries (the oldest is dropped) and 8 errors (the oldest is dropped);
//   - a toast that starts to leave still occupies its slot until `finishLeave` (the exit animation), like the mockup;
//   - hidden HUD (U22/U23): everything visible or waiting is DISCARDED and every toast that arrives is rejected
//     (`HIDDEN`), errors included; nothing is queued, and the stack is empty when the HUD shows again;
//   - `toastDuration` 2 doubles the time a toast stays (WCAG 2.2.1), applied when the toast is shown.
//
//   createToastQueue(options)  the queue (see the method list at the bottom)
//   parseToast(raw)            validation of the `toast` page event payload

export const TOAST_TYPES = Object.freeze(["info", "success", "warning", "error"]);
// Higher wins. Used to pick the toast an arriving error pushes out.
export const TOAST_RANK = Object.freeze({ info: 0, success: 1, warning: 2, error: 3 });
// Word read before the text by screen readers (visual toasts are aria-hidden).
export const TOAST_WORDS = Object.freeze({ info: "Informação", success: "Sucesso", warning: "Aviso", error: "Erro" });
export const MAX_VISIBLE = 4;
export const MAX_QUEUED = 20; // waiting non-error toasts
export const MAX_QUEUED_ERRORS = 8; // waiting error toasts
// The server resolves and clamps `ms` (plan 4.1: 1000..30000); the page checks the same bounds.
export const MIN_MS = 1000;
export const MAX_MS = 30000;
const MAX_TITLE = 48;
const MAX_TEXT = 240;

/** 2 when the layout asks for long toasts (`toastDuration: 2`), else 1. */
export function durationFactor(toastDuration) {
  return toastDuration === 2 ? 2 : 1;
}

/** Time a toast stays on screen once shown: the server's `ms` times the duration preference. */
export function effectiveMs(ms, toastDuration) {
  return ms * durationFactor(toastDuration);
}

/** "+3 em espera" (nothing for 0). */
export function waitingText(count) {
  return Number.isSafeInteger(count) && count > 0 ? `+${count} em espera` : "";
}

/** Live region that carries the toast: errors interrupt (`alert`), everything else is polite (`status`). */
export function liveRegionFor(type) {
  return type === "error" ? "alert" : "status";
}

/**
 * Splits text on `**bold**` pairs into `[{ text, bold }]`. Only these pairs are recognised (never HTML): the caller renders each
 * piece as a React text node, `bold` ones inside <strong>. An unpaired `**` stays literal.
 */
export function parseEmphasis(value) {
  const parts = [];
  const re = /\*\*([^*]+?)\*\*/g;
  let last = 0, m;
  while ((m = re.exec(value)) !== null) {
    if (m.index > last) parts.push({ text: value.slice(last, m.index), bold: false });
    parts.push({ text: m[1], bold: true });
    last = m.index + m[0].length;
  }
  if (last < value.length) parts.push({ text: value.slice(last), bold: false });
  return parts;
}

const plain = value => parseEmphasis(value).map(part => part.text).join("");

/** Screen reader sentence: "Erro: Título. Texto" (title optional). The `**` markers are not spoken. */
export function toastAnnouncement(toast) {
  const title = toast.title ? `${plain(toast.title)}. ` : "";
  return `${TOAST_WORDS[toast.type]}: ${title}${plain(toast.text)}`;
}

/**
 * Validates one `toast` event payload `{ id, type, title | null, text, ms }`. Returns a fresh
 * `{ id, type, title, text, ms }` or `null`. The text is only ever rendered as a text node; this only checks shape and size.
 */
export function parseToast(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { id, type, title, text, ms } = raw;
  const idOk = (Number.isSafeInteger(id) && id >= 0) || (typeof id === "string" && id.length >= 1 && id.length <= 32);
  if (!idOk) return null;
  if (typeof type !== "string" || !TOAST_TYPES.includes(type)) return null;
  if (typeof text !== "string") return null;
  const body = text.trim();
  if (body.length < 1 || body.length > MAX_TEXT) return null;
  let heading = null;
  if (title !== null && title !== undefined) {
    if (typeof title !== "string") return null;
    const trimmed = title.trim();
    if (trimmed.length > MAX_TITLE) return null;
    heading = trimmed.length > 0 ? trimmed : null;
  }
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return { id, type, title: heading, text: body, ms: Math.min(MAX_MS, Math.max(MIN_MS, Math.round(ms))) };
}

const positiveInt = (value, fallback) => (Number.isSafeInteger(value) && value >= 1 ? value : fallback);

/**
 * Creates a queue. Options: `maxVisible`, `maxQueued`, `maxQueuedErrors` (all default to the constants above),
 * `toastDuration` (1 or 2).
 *
 * Methods (all synchronous; `now` in ms):
 *   push(raw, now)         -> { accepted, reason?, shown, evicting, queued, dropped }
 *                             reason: HIDDEN | INVALID_TOAST | DUPLICATE. `shown` are the toasts that appeared now
 *                             (announce them), `evicting` the id that was told to leave for an error (or null),
 *                             `queued` true when the new toast waits, `dropped` the ids lost to the waiting room caps.
 *   startLeave(id)         -> boolean   the toast begins its exit animation (still occupies its slot)
 *   finishLeave(id, now)   -> { shown }  the exit ended: the slot is freed and the queue is drained
 *   expire(now)            -> id[]      visible toasts whose time is up begin to leave (the caller animates them)
 *   nextExpiry()           -> number | null   when to call `expire` next (a single timer is enough)
 *   setHidden(hidden)      -> { discarded }   true discards everything (U22/U23); false starts from an empty stack
 *   setToastDuration(n)    applies to toasts shown from now on
 *   snapshot()             -> { hidden, visible, queued, waitingText }   `visible` entries: { id, type, title, text, ms, durationMs, expiresAt, leaving }
 */
export function createToastQueue(options = {}) {
  const maxVisible = positiveInt(options.maxVisible, MAX_VISIBLE);
  const maxQueued = positiveInt(options.maxQueued, MAX_QUEUED);
  const maxQueuedErrors = positiveInt(options.maxQueuedErrors, MAX_QUEUED_ERRORS);
  let factor = durationFactor(options.toastDuration);
  let hidden = false;
  const visible = [];
  const queue = [];

  const keyOf = id => String(id);
  const present = key => visible.some(item => item.key === key) || queue.some(item => item.key === key);
  const viewOf = item => ({
    id: item.id,
    type: item.type,
    title: item.title,
    text: item.text,
    ms: item.ms,
    durationMs: item.durationMs,
    expiresAt: item.expiresAt,
    leaving: item.leaving,
  });

  function show(item, now, shown) {
    item.durationMs = item.ms * factor;
    item.expiresAt = now + item.durationMs;
    item.leaving = false;
    // Errors go above the first non-error; everything else is appended (order of arrival).
    const firstNonError = visible.findIndex(other => other.type !== "error");
    if (item.type === "error" && firstNonError !== -1) visible.splice(firstNonError, 0, item);
    else visible.push(item);
    shown.push(viewOf(item));
  }

  function drain(now, shown) {
    while (visible.length < maxVisible && queue.length > 0) show(queue.shift(), now, shown);
  }

  // Errors wait ahead of non-errors and behind older errors; non-errors wait at the end.
  function enqueue(item) {
    if (item.type === "error") {
      const index = queue.findIndex(other => other.type !== "error");
      queue.splice(index === -1 ? queue.length : index, 0, item);
    } else {
      queue.push(item);
    }
  }

  function enforceCaps() {
    const dropped = [];
    const trim = (isKind, limit) => {
      let count = queue.filter(isKind).length;
      while (count > limit) {
        const index = queue.findIndex(isKind); // oldest of its kind
        dropped.push(queue[index].id);
        queue.splice(index, 1);
        count -= 1;
      }
    };
    trim(item => item.type !== "error", maxQueued);
    trim(item => item.type === "error", maxQueuedErrors);
    return dropped;
  }

  // The visible, not already leaving toast an arriving error would push out: lowest rank, oldest of that rank.
  function pickVictim() {
    let victim = null;
    for (const item of visible) {
      if (item.leaving) continue;
      if (victim === null || TOAST_RANK[item.type] < TOAST_RANK[victim.type]) victim = item;
    }
    return victim !== null && TOAST_RANK[victim.type] < TOAST_RANK.error ? victim : null;
  }

  return {
    push(raw, now) {
      const result = { accepted: false, shown: [], evicting: null, queued: false, dropped: [] };
      if (hidden) return { ...result, reason: "HIDDEN" };
      const parsed = parseToast(raw);
      if (parsed === null) return { ...result, reason: "INVALID_TOAST" };
      const item = { ...parsed, key: keyOf(parsed.id), durationMs: 0, expiresAt: 0, leaving: false };
      if (present(item.key)) return { ...result, reason: "DUPLICATE" };
      result.accepted = true;

      if (visible.length < maxVisible) {
        show(item, now, result.shown);
        return result;
      }
      if (item.type === "error") {
        const victim = pickVictim();
        if (victim !== null) {
          victim.leaving = true;
          result.evicting = victim.id;
        }
      }
      enqueue(item);
      result.queued = queue.includes(item);
      result.dropped = enforceCaps();
      if (result.dropped.includes(item.id)) result.queued = false;
      return result;
    },

    startLeave(id) {
      const item = visible.find(other => other.key === keyOf(id));
      if (item === undefined || item.leaving) return false;
      item.leaving = true;
      return true;
    },

    finishLeave(id, now) {
      const shown = [];
      const index = visible.findIndex(other => other.key === keyOf(id));
      if (index === -1) return { shown };
      visible.splice(index, 1);
      drain(now, shown);
      return { shown };
    },

    expire(now) {
      const started = [];
      for (const item of visible) {
        if (!item.leaving && item.expiresAt <= now) {
          item.leaving = true;
          started.push(item.id);
        }
      }
      return started;
    },

    nextExpiry() {
      let next = null;
      for (const item of visible) {
        if (!item.leaving && (next === null || item.expiresAt < next)) next = item.expiresAt;
      }
      return next;
    },

    setHidden(value) {
      const on = value === true;
      let discarded = 0;
      if (on) {
        discarded = visible.length + queue.length;
        visible.length = 0;
        queue.length = 0;
      }
      hidden = on;
      return { discarded };
    },

    setToastDuration(toastDuration) {
      factor = durationFactor(toastDuration);
    },

    snapshot() {
      return {
        hidden,
        visible: visible.map(viewOf),
        queued: queue.length,
        waitingText: waitingText(queue.length),
      };
    },
  };
}
