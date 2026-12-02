import { forwardRef } from "react";
import { IconGrip } from "./icons.jsx";
import { cx, forcedClass, withoutHandlers } from "./classes.js";

// Drag handle: pill with the grip and the widget name, 32 px high (--hud-handle). It is a real button so the
// keyboard alternative (arrows 8 px, Shift 32 px) lives on the same element; TASK-15 supplies the handlers.
//  - `dragging` is the active look while a drag is running (the widget also glows through EditLayer).
//  - `loading` (saving): shimmer, cursor progress, no handlers, still focusable (aria-disabled).
//  - `disabled`: real attribute.
// `inline` positions it in the normal flow (states sheet); in the editor it is placed over the widget by CSS.
export const DragHandle = forwardRef(function DragHandle(
  { name, label, disabled = false, loading = false, dragging = false, inline = false, forced, className, ...rest },
  ref,
) {
  const props = loading ? withoutHandlers(rest) : rest;
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      className={cx("edit-handle", inline && "edit-handle--inline", dragging && "is-dragging-self", loading && "is-loading", !loading && forcedClass(forced), className)}
      disabled={disabled}
      aria-label={label || `Mover ${name}`}
      aria-disabled={loading ? "true" : undefined}
      aria-busy={loading ? "true" : undefined}
    >
      <IconGrip />
      <span>{name}</span>
    </button>
  );
});
