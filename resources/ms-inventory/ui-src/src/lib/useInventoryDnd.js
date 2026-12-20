// React side of the moves (STORY-07.04): joins the move controller, the pointer gesture and the bridge. The page keeps the server
// snapshot; this hook returns what to draw (`view`, the snapshot with the pending moves on top), the `ui` maps of the three grids, the
// pointer / keyboard props every grid takes, and the ghost.
//
//   const dnd = useInventoryDnd({ snapshot, catalog, offline, secondaryReady, onNotice, onSplit, onActivate, onMenu });
//   <ItemGrid items={dnd.view.player.items} ui={dnd.ui.player} {...dnd.gridProps} />   (same for secondary and equipment)
//   <DragGhost ref={dnd.ghostRef} ghost={dnd.ghost} />                                 (outside the stage columns)
//
// `catalog` is a Map name -> definition. `onNotice(notice | null)` feeds the footer; null removes the hint of a drag.
// `onSplit` receives the quantity request ({ initial, max, confirm(n) }, the dialog is STORY-07.06). `onMenu` returns true when it
// opened something. Pressing, dragging and carrying never re-render a grid that has nothing new.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { newReqId, on, send } from "../bridge.js";
import { DRAG_THRESHOLD_PX } from "../tokens.js";
import { cellOf, createDragGesture } from "./dnd.js";
import { createMoveController, slotUi } from "./moveController.js";
import { applyChanges } from "./moveRules.js";

export function useInventoryDnd({ snapshot, catalog, offline = false, secondaryReady = true, onNotice, onSplit, onActivate, onMenu }) {
  const latest = useRef(null);
  latest.current = { snapshot, catalog, offline, secondaryReady, onNotice, onSplit, onActivate, onMenu };
  const ghostRef = useRef(null);
  const sizeRef = useRef(0);

  const [controller] = useState(() => createMoveController({
    getContext: () => latest.current,
    send,
    newReqId,
    notify: notice => latest.current.onNotice?.(notice),
    onSplit: request => latest.current.onSplit?.(request),
    onActivate: target => latest.current.onActivate?.(target),
    onMenu: intent => latest.current.onMenu?.(intent),
  }));
  const [gesture] = useState(() => createDragGesture({
    doc: document,
    win: window,
    threshold: DRAG_THRESHOLD_PX,
    ghost: () => ghostRef.current,
    onStart: (cell, split) => {
      if (!controller.grab(cell, "drag", split)) return false;
      sizeRef.current = cell.el.offsetWidth; // the only layout read of a drag
      return sizeRef.current;
    },
    onOver: (cell, split) => { controller.setSplit(split); controller.over(cell); },
    onDrop: (cell, split) => controller.drop(cell, split),
    onCancel: () => controller.cancel(),
    onClick: (cell, { ctrl }) => { if (ctrl) controller.quickMove(cell); },
  }));

  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  useEffect(() => {
    const off = [on("result", payload => controller.result(payload)), on("closed", () => { gesture.cancel(); controller.clear(); })];
    // Carrying: the focused slot shows what a drop would do, and Escape closes only the carry (also from a header button).
    const focus = event => { if (controller.getState().hold?.mode === "carry") controller.over(cellOf(event.target)); };
    const escape = event => {
      if (event.key !== "Escape" || controller.getState().hold?.mode !== "carry") return;
      event.preventDefault();
      event.stopPropagation();
      controller.cancel(true);
    };
    document.addEventListener("focusin", focus);
    document.addEventListener("keydown", escape, true);
    return () => {
      off.forEach(stop => stop());
      document.removeEventListener("focusin", focus);
      document.removeEventListener("keydown", escape, true);
      gesture.cancel();
      controller.clear();
    };
  }, [controller, gesture]);

  useEffect(() => { controller.reconcile(); }, [controller, snapshot, offline, secondaryReady]);

  const view = useMemo(() => applyChanges(snapshot, state.pending.flatMap(move => move.changes)), [snapshot, state.pending]);

  const uiRef = useRef(undefined);
  const ui = useMemo(() => slotUi(state, uiRef.current), [state]);
  uiRef.current = ui;

  const drag = state.hold?.mode === "drag" ? state.hold : null;
  const ghost = useMemo(
    () => (drag ? { image: catalog.get(drag.name)?.image, count: drag.count, split: drag.split, size: sizeRef.current } : null),
    [drag, catalog],
  );
  useLayoutEffect(() => { gesture.place(); }, [gesture, ghost]); // before the first paint of the ghost

  const handlers = useMemo(() => ({
    onPointerDown: event => {
      if (event.button !== 0) return;
      if (controller.getState().hold?.mode === "carry") controller.cancel(true); // the mouse takes over
      gesture.down(event);
    },
    onDoubleClick: event => {
      const cell = cellOf(event.target);
      if (cell && !event.ctrlKey && !event.shiftKey) controller.activate(cell);
    },
    onIntent: intent => controller.intent(intent),
  }), [controller, gesture]);
  const carrying = state.hold?.mode === "carry";
  const gridProps = useMemo(() => ({ ...handlers, carrying }), [handlers, carrying]);

  return { view, ui, gridProps, ghost, ghostRef, controller };
}
