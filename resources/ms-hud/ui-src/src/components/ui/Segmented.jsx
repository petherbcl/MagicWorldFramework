import { useId } from "react";
import { cx, forcedClass } from "./classes.js";

// Segmented selector (scale 90 / 100 / 120 %) over native radios inside role="radiogroup": arrows move and select,
// Tab enters and leaves the group, all by the browser. Controlled: `value` + `onChange(nextValue)`.
//  options: [{ value, label, ariaLabel? }]. The selected option is cyan text + lighter fill + an underline mark.
//  - `disabled`: real attribute on every radio, opacity 0.5 (the caller writes the reason).
//  - `loading`: shimmer per option, opacity 0.75, changes ignored, still focusable.
export function Segmented({ label, options, value, onChange, disabled = false, loading = false, full = false, describedBy, forced, className }) {
  const name = useId();
  const handleChange = next => {
    if (loading || disabled) return;
    if (onChange) onChange(next);
  };
  return (
    <div
      className={cx("seg", full && "seg--full", full && options.length === 2 && "seg--2", className)}
      role="radiogroup"
      aria-label={label}
      aria-describedby={describedBy}
      aria-busy={loading ? "true" : undefined}
    >
      {options.map(option => {
        const checked = option.value === value;
        return (
          <label
            key={option.value}
            className={cx("seg__opt", disabled && "is-disabled", loading && "is-loading", !loading && !disabled && forcedClass(forced))}
          >
            <input
              className="seg__input"
              type="radio"
              name={name}
              value={option.value}
              aria-label={option.ariaLabel || option.label}
              aria-disabled={loading ? "true" : undefined}
              checked={checked}
              disabled={disabled}
              onChange={() => handleChange(option.value)}
            />
            <span className="seg__face">{option.label}</span>
          </label>
        );
      })}
    </div>
  );
}
