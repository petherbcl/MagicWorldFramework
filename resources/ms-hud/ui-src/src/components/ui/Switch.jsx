import { IconCheck, IconSpinner } from "./icons.jsx";
import { cx, forcedClass } from "./classes.js";

// Show/hide switch over a native checkbox with role="switch" (Space toggles, focus ring on the track).
// Controlled: `checked` + `onChange(nextChecked)`.
//  - On = thumb on the right with a check and cyan track; off = thumb on the left (never colour alone).
//  - `disabled`: real attribute, opacity 0.5; the reason is written by the caller under the widget name and linked
//    with `describedBy`.
//  - `loading`: spinner in the thumb, no changes accepted (aria-disabled + the change is ignored, so the controlled
//    checkbox keeps its value), still focusable.
export function Switch({ checked, onChange, label, disabled = false, loading = false, describedBy, forced, className }) {
  const handleChange = event => {
    if (loading || disabled) return;
    if (onChange) onChange(event.target.checked);
  };
  return (
    <label className={cx("switch", disabled && "is-disabled", loading && "is-loading", !loading && !disabled && forcedClass(forced), className)}>
      <input
        className="switch__input"
        type="checkbox"
        role="switch"
        aria-label={label}
        aria-describedby={describedBy}
        aria-disabled={loading ? "true" : undefined}
        aria-busy={loading ? "true" : undefined}
        checked={Boolean(checked)}
        disabled={disabled}
        onChange={handleChange}
      />
      <span className="switch__track">
        <span className="switch__thumb">
          <IconCheck className="switch__check" />
          <IconSpinner className="switch__spin" />
        </span>
      </span>
    </label>
  );
}
