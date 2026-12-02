import { useState } from "react";

// Digit-only cross-fade of a short numeric string (clock minutes, money value). Only the characters that changed get a
// slot with the old character fading out and the new one in (150 ms, 0.14 em, transform + opacity only). Adapted from
// transitions.dev 36-number-subtle-change, blur dropped (see hud.css). Reduced motion: CSS hides the old character and
// removes the animation. `animate={false}` swaps the text with no motion (hidden HUD, first value, silent updates).
//
// The previous value is kept in state (set while rendering, the documented "adjust state on prop change" pattern), so an
// unrelated re-render never replays or cancels the animation.
export function SubtleNumber({ value, animate = true, as: Tag = "span", className, ...rest }) {
  const [memory, setMemory] = useState({ value, prev: null, up: true });
  if (memory.value !== value) {
    const sameLength = memory.value.length === value.length;
    setMemory({ value, prev: animate && sameLength ? memory.value : null, up: value > memory.value });
  }
  const { prev, up } = memory.value === value ? memory : { prev: null, up: true };

  const chars = [...value];
  return (
    <Tag {...rest} className={["t-subtle-number", prev !== null ? "is-animating" : "", className].filter(Boolean).join(" ")} data-dir={up ? "up" : "down"}>
      {chars.map((ch, index) => {
        const old = prev !== null ? [...prev][index] : undefined;
        if (old === undefined || old === ch) return <span key={`s${index}`}>{ch}</span>;
        // A changed character gets a new key per value, so it remounts and the animation plays once.
        return (
          <span key={`c${index}:${value}`} className="t-subtle-slot">
            <span className="t-subtle-old" aria-hidden="true">{old}</span>
            <span className="t-subtle-new">{ch}</span>
          </span>
        );
      })}
    </Tag>
  );
}
