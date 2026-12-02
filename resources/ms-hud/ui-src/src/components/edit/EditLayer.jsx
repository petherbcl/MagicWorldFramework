import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { on, send } from "../../bridge.js";
import { setVar } from "../../lib/cssvars.js";
import { WIDGET_IDS } from "../../lib/layout.mjs";
import { DragHandle } from "../ui/DragHandle.jsx";
import {
  ANCHOR_LABELS, DEFAULT_EDIT_KEY_LABEL, HIDDEN_NOTE, NO_FEED_NOTE, WIDGET_NAMES,
  arrowDirection, boxOf, describeMove, dragTo, isEditKey, nudge, resetLayout, setAnchor, setScale, setToastDuration, setVisible,
} from "./draft.mjs";
import { EditPanel } from "./EditPanel.jsx";
import {
  SAVED_CLOSE_MS, SAVE_TIMEOUT_MS, closeRequest, editKeyAction, escapeAction, initialState, reduce, view,
} from "./saveflow.mjs";
import "./edit.css";

// =====================================================================================================================
// EditLayer: the edit mode of the HUD page (plan TASK-15, handoff 4.6 and 5, mockups hud-edit.html and hud-states.html).
//
// It renders nothing until the client script sends `editor { open: true }` (F6, refused while dead/downed/controls
// locked) and removes itself when it sends `editor { open: false, reason }`, whatever the reason. A forced reason
// (DEAD, DOWNED, WATCHDOG, TEARDOWN) discards the draft without any question.
//
// PROPS
//   savedLayout  the saved layout the HUD is showing (a valid layout, see lib/layout.mjs). Read ONCE per session, when
//                the editor opens: it becomes the baseline of "dirty" and of Cancel. Changes to it while the editor is
//                open are ignored on purpose: a late `layout` event (outage recovery) is therefore applied after the
//                editor closes, because the HudFrame shows the draft meanwhile (see onDraft).
//   onDraft      onDraft(layout | null). The layout the HudFrame must show live while editing; called with every
//                change of the draft and with `null` when the editor closes (then the HudFrame goes back to
//                `savedLayout`). Without it the HUD would not follow the editor.
//   onCommit     optional, onCommit(layout). Called when a save was confirmed, with the NORMALISED layout the server
//                answered. The App must store it as its `savedLayout` (or take it from the `saved` event itself);
//                otherwise the HUD goes back to the old layout when the editor closes.
//   unfed        optional string[]: widgets that have no data and cannot be shown, e.g. ["money"] while no economy
//                feeds the money widget (ghost "Sem economia ligada: não aparece", disabled switch). Default [].
//   editKeyLabel optional, the label of the edit key as `open.labels.edit` gives it ("F6", "INSERT", "PAGEUP"...).
//                Default "F6". The page closes the editor with it because a focused view receives the key itself and
//                `Key.bind` of the script does not fire. Only `event.key` is read (`event.code` is empty in the game).
//
// DOM CONVENTION (shared with the HUD widgets, TASK-13)
//   Every HUD widget root carries `data-hud-widget="identity|health|clock|money|toasts"` (the toast column may carry
//   `data-widget="toasts"` instead; both are accepted). The editor measures the unscaled layout box
//   (offsetWidth/offsetHeight) of `[data-hud-widget="<id>"]`, every 500 ms and on resize while
//   open, and places its own overlay (outline, drag handle) with `placement()` from lib/layout.mjs. A widget that is
//   not in the DOM (hidden, no data, empty toast column) gets a typical size instead. The widgets themselves stay
//   `pointer-events: none`: all pointer input goes to the overlay, so the HudFrame needs no edit-mode code.
//
// BEHAVIOUR (details in draft.mjs and saveflow.mjs, both pure and tested)
//   draft vs baseline ("sujo"); drag with 32 px snap (Alt off) converted to the nearest anchor + offset; arrows 8 px and
//   Shift+arrows 32 px on the handle; anchor buttons; scale 90/100/120; toast duration; switches (health and toasts
//   locked); reset to the defaults (reversible with Cancelar); save flow with requestId matching, stale replies
//   ignored, failure texts per code, retry keeping the draft; close 0.9 s after "Guardado" through `editor:close`;
//   Escape and the edit key close (asking first when dirty); focus on the panel title on open; the panel is first in
//   the DOM, then the handles (Tab order panel -> handles).
// =====================================================================================================================

const LEAVE_MS = 150; // --hud-exit
const NO_IDS = [];

const readViewport = () => ({
  width: window.innerWidth,
  height: window.innerHeight,
  rem: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
});

function measure(previous) {
  const merged = { ...previous };
  let changed = false;
  for (const id of WIDGET_IDS) {
    // The HUD widgets carry data-hud-widget; the toast column (ToastStack) carries data-widget.
    const element = document.querySelector(`[data-hud-widget="${id}"], [data-widget="${id}"]`);
    if (!element || !(element.offsetWidth > 0) || !(element.offsetHeight > 0)) continue; // keep the last known size
    const next = { width: element.offsetWidth, height: element.offsetHeight };
    const old = previous[id];
    if (!old || old.width !== next.width || old.height !== next.height) { merged[id] = next; changed = true; }
  }
  return changed ? merged : previous;
}

const sameViewport = (a, b) => a.width === b.width && a.height === b.height && a.rem === b.rem;

// Overlay of one widget: outline, ghost body and the drag handle. Positioned with CSSOM custom properties only.
function EditBox({ id, box, selected, dragging, ghost, note, loading, onPointerDown, onPointerMove, onPointerEnd, onHandleKeyDown, onHandleFocus }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !box) return;
    setVar(element, "--bx", `${box.x.toFixed(1)}px`);
    setVar(element, "--by", `${box.y.toFixed(1)}px`);
    setVar(element, "--bw", `${box.width.toFixed(1)}px`);
    setVar(element, "--bh", `${box.height.toFixed(1)}px`);
  });
  if (!box) return null;
  const className = ["edit-box", selected && "is-selected", dragging && "is-dragging", ghost && "is-ghost", loading && "is-loading"].filter(Boolean).join(" ");
  return (
    <div
      ref={ref}
      className={className}
      data-edit-box={id}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
    >
      <div className="edit-outline" aria-hidden="true" />
      {ghost || id === "toasts" ? (
        <div className={id === "toasts" && !ghost ? "edit-toast-placeholder" : "edit-box__body"} aria-hidden="true">
          {id === "toasts" && !ghost ? "As notificações aparecem aqui" : null}
        </div>
      ) : null}
      {note ? <span className="edit-ghost-note" aria-hidden="true">{note}</span> : null}
      <DragHandle
        name={WIDGET_NAMES[id]}
        label={`Mover ${WIDGET_NAMES[id]}`}
        data-edit-handle={id}
        dragging={dragging}
        loading={loading}
        onKeyDown={onHandleKeyDown}
        onFocus={onHandleFocus}
      />
    </div>
  );
}

export function EditLayer({ savedLayout, onDraft, onCommit, unfed = NO_IDS, editKeyLabel = DEFAULT_EDIT_KEY_LABEL }) {
  const [state, dispatch] = useReducer(reduce, undefined, initialState);
  const [leaving, setLeaving] = useState(false);
  const [viewport, setViewport] = useState(readViewport);
  const [sizes, setSizes] = useState({});
  const [live, setLive] = useState("");
  const [draggingId, setDraggingId] = useState(null);

  // Latest values for the event handlers that outlive a render.
  const stateRef = useRef(state);
  const viewportRef = useRef(viewport);
  const sizesRef = useRef(sizes);
  const savedRef = useRef(savedLayout);
  const unfedRef = useRef(unfed);
  const labelRef = useRef(editKeyLabel);
  const onDraftRef = useRef(onDraft);
  const onCommitRef = useRef(onCommit);
  stateRef.current = state;
  viewportRef.current = viewport;
  sizesRef.current = sizes;
  savedRef.current = savedLayout;
  unfedRef.current = unfed;
  labelRef.current = editKeyLabel;
  onDraftRef.current = onDraft;
  onCommitRef.current = onCommit;

  const panelRef = useRef(null);
  const titleRef = useRef(null);
  const dragRef = useRef(null);
  const liveTimer = useRef(0);
  const leaveTimer = useRef(0);
  const wasOpen = useRef(false);
  const wasConfirming = useRef(false);

  const announce = useCallback(message => {
    clearTimeout(liveTimer.current);
    setLive(""); // clear first so the same text is read again
    liveTimer.current = setTimeout(() => setLive(message), 50);
  }, []);

  const getCtx = () => {
    const rect = panelRef.current ? panelRef.current.getBoundingClientRect() : null;
    return {
      viewport: viewportRef.current,
      sizes: sizesRef.current,
      panel: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null,
    };
  };

  // ---- Script events -------------------------------------------------------------------------------------------
  useEffect(() => {
    const offEditor = on("editor", detail => {
      if (detail === null || typeof detail !== "object") return;
      if (detail.open === true) dispatch({ type: "open", layout: savedRef.current });
      else if (detail.open === false) dispatch({ type: "close" }); // every reason: draft dropped, no question
    });
    const offSaved = on("saved", detail => dispatch({ type: "saved", reply: detail })); // matched by requestId in the reducer
    return () => { offEditor(); offSaved(); };
  }, []);

  // ---- Visible while open and for the exit fade ----------------------------------------------------------------
  useEffect(() => {
    if (state.open) {
      clearTimeout(leaveTimer.current);
      setLeaving(false);
    } else if (wasOpen.current) {
      dragRef.current = null; // a drag in progress ends with the session
      setDraggingId(null);
      setLeaving(true);
      leaveTimer.current = setTimeout(() => setLeaving(false), LEAVE_MS);
    }
    wasOpen.current = state.open;
  }, [state.open]);
  useEffect(() => () => { clearTimeout(leaveTimer.current); clearTimeout(liveTimer.current); }, []);

  // The HUD frame sits above the dimming layer while editing (hud.css .is-editing .hud-frame).
  const shown = state.open || leaving;
  useEffect(() => {
    if (!shown) return undefined;
    document.documentElement.classList.add("is-editing");
    return () => document.documentElement.classList.remove("is-editing");
  }, [shown]);

  // ---- The HudFrame follows the draft --------------------------------------------------------------------------
  useEffect(() => {
    if (onDraftRef.current) onDraftRef.current(state.open ? state.draft : null);
  }, [state.open, state.draft]);
  useEffect(() => () => { if (onDraftRef.current) onDraftRef.current(null); }, []);
  useEffect(() => {
    if (state.status === "saved" && onCommitRef.current) onCommitRef.current(state.baseline);
  }, [state.status, state.baseline]);

  // ---- Measuring ------------------------------------------------------------------------------------------------
  useEffect(() => {
    if (!state.open) return undefined;
    const update = () => {
      setViewport(previous => { const next = readViewport(); return sameViewport(previous, next) ? previous : next; });
      setSizes(previous => measure(previous));
    };
    update();
    const timer = setInterval(update, 500);
    window.addEventListener("resize", update);
    return () => { clearInterval(timer); window.removeEventListener("resize", update); };
  }, [state.open]);

  // ---- Save flow effects ----------------------------------------------------------------------------------------
  useEffect(() => {
    // One send per requestId; the draft cannot change while saving.
    if (state.status === "saving" && state.requestId !== null) send("save", { requestId: state.requestId, layout: state.draft });
  }, [state.status, state.requestId]);
  useEffect(() => {
    if (state.status !== "saving") return undefined;
    const requestId = state.requestId;
    const timer = setTimeout(() => dispatch({ type: "saveTimeout", requestId }), SAVE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [state.status, state.requestId]);
  useEffect(() => {
    // "Guardado." stays 0.9 s; any edit or close before that cancels the timer (state.status changes).
    if (!state.open || state.status !== "saved") return undefined;
    const timer = setTimeout(() => send("editor:close"), SAVED_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [state.open, state.status]);

  // ---- Focus ----------------------------------------------------------------------------------------------------
  const focusIn = selector => {
    const panel = panelRef.current;
    const element = panel ? panel.querySelector(selector) : null;
    if (element && typeof element.focus === "function") element.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (state.open && titleRef.current) titleRef.current.focus({ preventScroll: true }); // initial focus: the title
  }, [state.open]);
  useEffect(() => {
    if (!state.open) { wasConfirming.current = false; return; }
    if (state.confirming) focusIn("[data-edit-keep]");
    else if (wasConfirming.current) focusIn("[data-edit-cancel]");
    wasConfirming.current = state.confirming;
  }, [state.confirming, state.open]);
  useEffect(() => {
    if (state.status !== "error") return;
    if (state.blocked) { if (titleRef.current) titleRef.current.focus({ preventScroll: true }); } // Guardar is disabled
    else focusIn("[data-edit-save]");
  }, [state.status, state.errorCode]);

  // ---- Escape and the edit key (the focused view gets them; the script's Key.bind does not fire) -----------------
  const run = action => {
    if (action === "keep") dispatch({ type: "keepEditing" });
    else if (action === "ask") dispatch({ type: "askDiscard" });
    else if (action === "close") send("editor:close");
  };
  useEffect(() => {
    if (!state.open) return undefined;
    const onKey = event => {
      const escape = event.key === "Escape";
      if (!escape && !isEditKey(event, labelRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      run(escape ? escapeAction(stateRef.current) : editKeyAction(stateRef.current));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [state.open]);

  // ---- Editing --------------------------------------------------------------------------------------------------
  const locked = () => stateRef.current.status === "saving";
  const apply = change => {
    const current = stateRef.current;
    if (current.status === "saving") return null;
    const next = change(current.draft, getCtx());
    dispatch({ type: "edit", draft: next });
    return next;
  };
  const selected = state.selected;
  const select = id => dispatch({ type: "select", id });

  const onToggle = (id, visible) => {
    select(id);
    apply(layout => setVisible(layout, id, visible, unfedRef.current));
    announce(`${WIDGET_NAMES[id]}: ${visible ? "visível" : "oculto"}.`);
  };
  const onScale = scale => { apply((layout, ctx) => setScale(layout, stateRef.current.selected, scale, ctx)); };
  const onAnchor = anchor => {
    const id = stateRef.current.selected;
    if (apply((layout, ctx) => setAnchor(layout, id, anchor, ctx))) announce(`${WIDGET_NAMES[id]} ancorado ao ${ANCHOR_LABELS[anchor]}.`);
  };
  const onToastDuration = value => { apply(layout => setToastDuration(layout, value)); };
  const onReset = () => {
    if (apply(() => resetLayout())) announce("Predefinições repostas. Ainda não guardaste.");
  };
  const onCancel = () => run(closeRequest(stateRef.current));
  const onSave = () => dispatch({ type: "save" });

  // ---- Drag and keyboard move -------------------------------------------------------------------------------------
  const onBoxPointerDown = id => event => {
    if (event.button !== 0 || locked()) return;
    select(id);
    const start = boxOf(stateRef.current.draft, id, getCtx());
    if (!start) return;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* a pointer that is already gone: the drag simply ends on pointerup */ }
    dragRef.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, start, moved: false, last: null };
    setDraggingId(id);
  };
  const onBoxPointerMove = id => event => {
    const drag = dragRef.current;
    if (!drag || drag.id !== id || drag.pointerId !== event.pointerId) return;
    const next = apply((layout, ctx) => dragTo(layout, id, drag.start, event.clientX - drag.x, event.clientY - drag.y, ctx, { snap: !event.altKey }));
    if (next) { drag.last = next; drag.moved = true; }
  };
  const onBoxPointerEnd = event => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDraggingId(null);
    if (drag.moved && drag.last) announce(describeMove(drag.id, drag.last.widgets[drag.id]));
  };
  const onHandleKeyDown = id => event => {
    const direction = arrowDirection(event.key);
    if (!direction || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const next = apply((layout, ctx) => nudge(layout, id, direction[0], direction[1], ctx, { shift: event.shiftKey }));
    if (next) announce(describeMove(id, next.widgets[id]));
  };

  if (!shown || !state.draft) return null;

  const flow = view(state);
  const draft = state.draft;
  const ctx = { viewport, sizes, panel: null };
  return (
    <div className={`edit-root is-editing${leaving ? " is-leaving" : ""}${flow.saving ? " is-saving" : ""}`} data-edit={state.open ? "open" : "leaving"}>
      <EditPanel
        draft={draft}
        selected={selected}
        unfed={unfed}
        flow={flow}
        confirming={state.confirming}
        live={live}
        panelRef={panelRef}
        titleRef={titleRef}
        onSelect={select}
        onToggle={onToggle}
        onScale={onScale}
        onAnchor={onAnchor}
        onToastDuration={onToastDuration}
        onReset={onReset}
        onCancel={onCancel}
        onSave={onSave}
        onKeep={() => dispatch({ type: "keepEditing" })}
        onDiscard={() => send("editor:close")}
      />

      <div className="edit-scrim" aria-hidden="true">
        <div className="edit-frame">
          <div className="edit-grid" />
          <div className="edit-safe"><span>Área segura</span></div>
        </div>
      </div>

      <div className="edit-boxes">
        {WIDGET_IDS.map(id => {
          const widget = draft.widgets[id];
          const noFeed = unfed.includes(id);
          const ghost = noFeed || !widget.visible;
          return (
            <EditBox
              key={id}
              id={id}
              box={boxOf(draft, id, ctx)}
              selected={selected === id}
              dragging={draggingId === id}
              ghost={ghost}
              note={noFeed ? NO_FEED_NOTE : !widget.visible ? HIDDEN_NOTE : null}
              loading={flow.saving}
              onPointerDown={onBoxPointerDown(id)}
              onPointerMove={onBoxPointerMove(id)}
              onPointerEnd={onBoxPointerEnd}
              onHandleKeyDown={onHandleKeyDown(id)}
              onHandleFocus={() => select(id)}
            />
          );
        })}
      </div>

      <p className="edit-hint" aria-hidden="true">
        <span>Arrasta pelo puxador ou por cima do widget</span>
        <span><kbd>←</kbd><kbd>↑</kbd><kbd>↓</kbd><kbd>→</kbd> movem 8 px</span>
        <span><kbd>Shift</kbd> + setas movem 32 px</span>
        <span><kbd>Alt</kbd> desliga o magnetismo</span>
        <span><kbd>Esc</kbd> cancela</span>
      </p>
    </div>
  );
}
