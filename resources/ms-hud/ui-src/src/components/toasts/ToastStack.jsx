import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { on } from "../../bridge.js";
import { setVar } from "../../lib/cssvars.js";
import { SCALE_FACTORS, defaults, normalize } from "../../lib/layout.mjs";
import { applyVisibility, initialVisibility } from "../../lib/visibility.mjs";
import { Toast } from "./Toast.jsx";
import { createToastController } from "./toastController.mjs";
import "./toasts.css";

const FLIP_MS = 200;
const FLIP_EASING = "cubic-bezier(0.2,0,0,1)";

export const prefersReducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Hook behind <ToastStack />, exported so dev:ui (and anything else) can drive and inspect it.
 *
 * Subscribes straight to the bridge:
 *   toast       -> the queue (max 4 visible, "+N em espera", an error pushes out the lowest priority, two-phase exit)
 *   visibility  -> hidden discards everything and mutes the live regions; shown starts empty (U22/U23)
 *   open/layout/saved -> the toast widget's placement and the `toastDuration` preference (1 or 2: long = x2). A layout
 *                  that arrives while the editor is open (events `editor`) waits until it closes, like App applies it.
 *
 * `options.layout` (optional) replaces the bridge-driven layout and `options.toastDuration` (optional, 1|2) overrides
 * the layout's preference; give them when the owner of the layout state wants to control the stack.
 * Returns { controller, view, layout, widget, toastDuration }: `view` = { hidden, visible, waiting, live }.
 */
export function useToastStack(options = {}) {
  const [controller] = useState(() => createToastController({ reducedMotion: prefersReducedMotion }));
  const [bridgeLayout, setBridgeLayout] = useState(() => defaults());
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  useEffect(() => {
    controller.resume();
    let visibility = initialVisibility();
    let editorOpen = false;
    let pending = null;
    const applyLayout = raw => setBridgeLayout(normalize(raw));
    const offer = raw => {
      if (raw === undefined) return;
      if (editorOpen) pending = raw; else applyLayout(raw);
    };
    const offs = [
      on("open", detail => { editorOpen = false; pending = null; if (detail && detail.layout !== undefined) applyLayout(detail.layout); }),
      on("layout", detail => offer(detail && detail.layout)),
      on("saved", detail => { if (detail && detail.ok === true) offer(detail.layout); }),
      on("editor", detail => {
        if (!detail || typeof detail.open !== "boolean") return;
        editorOpen = detail.open;
        if (!editorOpen && pending !== null) { const raw = pending; pending = null; applyLayout(raw); }
      }),
      on("visibility", detail => {
        const result = applyVisibility(visibility, detail);
        if (!result.changed) return;
        visibility = result.state;
        controller.setHidden(result.state.hidden);
      }),
      on("toast", detail => { controller.push(detail); }),
    ];
    return () => {
      for (const off of offs) off();
      controller.suspend();
    };
  }, [controller]);

  const layout = options.layout !== undefined ? normalize(options.layout) : bridgeLayout;
  const toastDuration = options.toastDuration === 1 || options.toastDuration === 2 ? options.toastDuration : layout.toastDuration;
  useEffect(() => { controller.setToastDuration(toastDuration); }, [controller, toastDuration]);

  return { controller, view, layout, widget: layout.widgets.toasts, toastDuration };
}

/**
 * The toast widget. Mount it once inside the HUD frame (`.hud-frame`, position fixed): it places itself with the layout's
 * toast anchor (`tc` default, `tr`, `tl`, `bc`, also `bl`/`br`), dx/dy in rem and scale. Props are optional, see useToastStack.
 */
export function ToastStack(props) {
  const { view, widget } = useToastStack(props);
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const tops = useRef(new Map());
  const placementKey = `${widget.anchor}|${widget.dx}|${widget.dy}|${widget.scale}`;
  const lastPlacement = useRef(placementKey);
  const factor = SCALE_FACTORS[widget.scale] ?? 1;

  // Placement values through the CSSOM (CSP: no style attribute).
  useLayoutEffect(() => {
    setVar(rootRef.current, "--dx", `${widget.dx}rem`);
    setVar(rootRef.current, "--dy", `${widget.dy}rem`);
    setVar(rootRef.current, "--w-scale", factor);
  }, [widget.dx, widget.dy, factor]);

  // FLIP: when the stack changes, toasts that kept their DOM node slide from their old screen position to the new one
  // (transform only, 200 ms). Skipped with reduced motion and when the placement itself just changed.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const moved = lastPlacement.current !== placementKey;
    lastPlacement.current = placementKey;
    const reduced = prefersReducedMotion();
    const next = new Map();
    for (const element of list.children) {
      const id = element.dataset.id;
      const top = element.getBoundingClientRect().top;
      next.set(id, top);
      const before = tops.current.get(id);
      if (before === undefined || moved || reduced || typeof element.animate !== "function") continue;
      const delta = before - top;
      if (Math.abs(delta) > 1) {
        // The element lives inside the scaled widget, so the translate is in local (unscaled) pixels.
        element.animate([{ transform: `translateY(${delta / factor}px)` }, { transform: "none" }], { duration: FLIP_MS, easing: FLIP_EASING });
      }
    }
    tops.current = next;
  }, [view.visible, placementKey, factor]);

  return (
    <>
      <div ref={rootRef} className="ms-toasts" data-widget="toasts" data-anchor={widget.anchor} data-scale={widget.scale}>
        <div ref={listRef} className="ms-toasts__list">
          {view.visible.map(toast => <Toast key={toast.id} toast={toast} />)}
        </div>
        {view.waiting !== "" ? <div className="ms-toasts__queue" aria-hidden="true">{view.waiting}</div> : null}
      </div>
      {/* Persistent regions, always mounted (a region added together with its text is not announced reliably).
          Errors interrupt (alert); the rest is polite (status). Empty and mute while the HUD is hidden. */}
      <div className="ms-toasts-live">
        <div role="status" aria-live="polite" data-region="status">
          {view.live.status.map(entry => <p key={entry.key}>{entry.text}</p>)}
        </div>
        <div role="alert" data-region="alert">
          {view.live.alert.map(entry => <p key={entry.key}>{entry.text}</p>)}
        </div>
      </div>
    </>
  );
}
