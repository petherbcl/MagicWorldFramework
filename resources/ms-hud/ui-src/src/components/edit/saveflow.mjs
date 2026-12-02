// Pure state machine of the editor session (TASK-15, handoff 4.6): draft vs baseline, selection, the discard question
// and the save flow `idle -> dirty -> saving -> saved | error`. No DOM, no React; tested by test/ui-edit.test.js.
//
// The component keeps this state in `useReducer` and turns transitions into effects:
//   status "saving"  -> send("save", { requestId, layout: draft }) once per requestId, with a safety timeout
//   status "saved"   -> after SAVED_CLOSE_MS send("editor:close")
// `dirty` is not stored: it is `!layoutEqual(draft, baseline)` (see `isDirty`). `idle` and `dirty` are both
// `status: "idle"`; `statusKey` tells them apart.

import { INVALID_LAYOUT, WIDGET_IDS, normalize, validate } from "../../lib/layout.mjs";
import { cloneLayout, layoutEqual } from "./draft.mjs";

export const MAX_REQUEST_ID = 2147483647;
export const SAVED_CLOSE_MS = 900;
// The script answers every save itself (also on its own timeout); this is only a page-side guard so a lost reply can
// never leave the editor stuck in "A guardar…". It is longer than any script timeout on purpose.
export const SAVE_TIMEOUT_MS = 30000;

// Texts of the status line (handoff 4.6). `strong` is the bold lead, `rest` the plain text after it.
export const STATUS_TEXT = Object.freeze({
  idle: { icon: "info", strong: "", rest: "Sem alterações para guardar." },
  dirty: { icon: "star", strong: "Alterações por guardar.", rest: "" },
  saving: { icon: "spinner", strong: "", rest: "A guardar…" },
  saved: { icon: "success", strong: "Guardado.", rest: "" },
});

// Save failures by server code. Only UNAVAILABLE talks about the connection. `blocked`: Guardar stays disabled until
// the player changes something (the same layout would fail again; the reason is in the text). `alert` is what the
// assertive region says.
export const ERROR_TEXT = Object.freeze({
  UNAVAILABLE: {
    icon: "cloudOff", strong: "Sem ligação.", rest: " Não foi possível guardar; o teu layout continua aqui. Tenta de novo.",
    alert: "Sem ligação. Não foi possível guardar. Tenta de novo.", retry: "Tentar de novo", blocked: false,
  },
  INVALID_LAYOUT: {
    icon: "warn", strong: "Layout inválido.", rest: " O servidor não aceitou esta disposição. Altera algo ou repõe as predefinições e guarda de novo.",
    alert: "Layout inválido. O servidor não aceitou esta disposição. Altera algo ou repõe as predefinições e guarda de novo.", retry: "Guardar", blocked: true,
  },
  RATE_LIMITED: {
    icon: "warn", strong: "Demasiado depressa.", rest: " Espera um instante e guarda de novo.",
    alert: "Demasiado depressa. Espera um instante e guarda de novo.", retry: "Tentar de novo", blocked: false,
  },
  INTERNAL: {
    icon: "error", strong: "Erro inesperado.", rest: " Não foi possível guardar; o teu layout continua aqui. Tenta de novo mais tarde.",
    alert: "Erro inesperado. Não foi possível guardar. Tenta de novo mais tarde.", retry: "Tentar de novo", blocked: false,
  },
});
export const KNOWN_ERROR_CODES = Object.freeze(Object.keys(ERROR_TEXT));

/** Any code the page does not know is treated as INTERNAL (handoff 4.6). */
export const errorCodeOf = code => (typeof code === "string" && Object.prototype.hasOwnProperty.call(ERROR_TEXT, code) ? code : "INTERNAL");

export function initialState() {
  return {
    open: false,
    baseline: null, // the saved layout the session started from (or the last confirmed save)
    draft: null, // what the HUD shows while editing
    selected: "identity",
    status: "idle", // idle | saving | saved | error
    requestId: null, // the save in flight
    nextRequestId: 1,
    errorCode: null,
    blocked: false, // INVALID_LAYOUT: Guardar disabled until the draft changes
    confirming: false, // the "Descartar as alterações?" question is showing
  };
}

export function isDirty(state) {
  return state.open && !layoutEqual(state.draft, state.baseline);
}

/** "idle" | "dirty" | "saving" | "saved" | "error", the key of the status line. */
export function statusKey(state) {
  if (state.status !== "idle") return state.status;
  return isDirty(state) ? "dirty" : "idle";
}

/** What the panel needs to draw the footer. */
export function view(state) {
  const key = statusKey(state);
  const error = key === "error" ? ERROR_TEXT[errorCodeOf(state.errorCode)] : null;
  const saving = key === "saving";
  return {
    key,
    saving,
    error,
    text: error || STATUS_TEXT[key],
    alert: error ? error.alert : "",
    saveLabel: error ? error.retry : "Guardar",
    // Disabled: nothing to save (the status line says so), already saved, or a blocked failure. While saving the
    // button is "loading" instead (aria-disabled), so a focused button keeps its focus.
    saveDisabled: !saving && (key === "idle" || key === "saved" || (key === "error" && state.blocked)),
    locked: saving, // every editing control is in its Loading state
  };
}

const nextId = id => (id >= MAX_REQUEST_ID ? 1 : id + 1);

function afterEdit(state, draft) {
  return { ...state, draft, status: "idle", requestId: null, errorCode: null, blocked: false, confirming: false };
}

/**
 * Reducer. Actions:
 *   open { layout }       the editor opened (script `editor { open: true }`); baseline = normalised saved layout
 *   close                 any close (script `editor { open: false, ... }`, every reason): the draft is dropped, no question
 *   select { id }
 *   edit { draft }        a new draft (drag, keys, anchor, scale, switch, duration, reset); ignored while saving
 *   save                  Guardar / Tentar de novo
 *   saved { reply }       the `saved` event; ignored unless it answers the request in flight
 *   saveTimeout { requestId }
 *   askDiscard | keepEditing
 */
export function reduce(state, action) {
  switch (action.type) {
    case "open": {
      if (state.open) return state;
      const baseline = normalize(action.layout);
      return { ...initialState(), open: true, baseline, draft: cloneLayout(baseline), nextRequestId: state.nextRequestId };
    }
    case "close":
      // The draft stays readable for the exit fade; `open: false` is what matters.
      return state.open ? { ...state, open: false, status: "idle", requestId: null, errorCode: null, blocked: false, confirming: false } : state;
    case "select":
      return state.open && WIDGET_IDS.includes(action.id) && state.selected !== action.id ? { ...state, selected: action.id } : state;
    case "edit": {
      if (!state.open || state.status === "saving" || !action.draft) return state;
      if (layoutEqual(action.draft, state.draft)) return state;
      return afterEdit(state, action.draft);
    }
    case "save": {
      if (!state.open || state.confirming || state.status === "saving" || state.status === "saved") return state;
      if (state.status === "error" && state.blocked) return state;
      if (!isDirty(state)) return state;
      const checked = validate(state.draft);
      if (!checked.ok) {
        // Cannot happen with the editor's own operations; never send what the server would reject.
        return { ...state, status: "error", errorCode: INVALID_LAYOUT, blocked: true, requestId: null };
      }
      return {
        ...state,
        draft: cloneLayout(checked.layout),
        status: "saving",
        requestId: state.nextRequestId,
        nextRequestId: nextId(state.nextRequestId),
        errorCode: null,
        blocked: false,
      };
    }
    case "saved": {
      const reply = action.reply;
      if (!state.open || state.status !== "saving" || state.requestId === null) return state;
      if (!reply || typeof reply !== "object" || reply.requestId !== state.requestId) return state; // stale or foreign reply
      if (reply.ok === true) {
        // The server's layout is the normalised one and becomes both the baseline and the draft.
        const layout = normalize(reply.layout);
        return { ...state, baseline: layout, draft: cloneLayout(layout), status: "saved", requestId: null, errorCode: null, blocked: false };
      }
      if (reply.ok !== false) return state;
      const code = errorCodeOf(reply.code);
      return { ...state, status: "error", requestId: null, errorCode: code, blocked: ERROR_TEXT[code].blocked };
    }
    case "saveTimeout":
      if (!state.open || state.status !== "saving" || state.requestId !== action.requestId) return state;
      return { ...state, status: "error", requestId: null, errorCode: "INTERNAL", blocked: false };
    case "askDiscard":
      return state.open && state.status !== "saving" && isDirty(state) && !state.confirming ? { ...state, confirming: true } : state;
    case "keepEditing":
      return state.confirming ? { ...state, confirming: false } : state;
    default:
      return state;
  }
}

/**
 * What a close request (Cancelar, Escape, F6) does: "none" while saving, "ask" with unsaved changes, else "close"
 * (the component sends `editor:close`; the layer closes when the script answers).
 */
export function closeRequest(state) {
  if (!state.open || state.status === "saving") return "none";
  return isDirty(state) ? "ask" : "close";
}

/** Escape: dismisses the discard question; otherwise like a close request. */
export function escapeAction(state) {
  if (state.confirming) return "keep";
  return closeRequest(state);
}

/** F6: a close request; with the question already showing it does nothing (the player must choose). */
export function editKeyAction(state) {
  if (state.confirming) return "none";
  return closeRequest(state);
}
