// Toast type icons (TASK-14). Same paths as docs/design/mockups/hud-common.js (i-info, i-success, i-warn, i-error):
// 24x24, stroke 1.8, currentColor, decorative. The shape (circle "i", circle check, triangle, octagon "x") tells the type,
// the colour only reinforces. Presentation attributes only, never a `style` attribute.
const BASE = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": "true",
  focusable: "false",
};

export function IconInfo({ className }) {
  return (
    <svg {...BASE} className={className}>
      <circle cx="12" cy="12" r="9.2" />
      <path d="M12 11v5.5M12 7.8h.01" />
    </svg>
  );
}

export function IconSuccess({ className }) {
  return (
    <svg {...BASE} className={className}>
      <circle cx="12" cy="12" r="9.2" />
      <path d="M7.5 12.5l3 3 6-6.5" />
    </svg>
  );
}

export function IconWarn({ className }) {
  return (
    <svg {...BASE} className={className}>
      <path d="M12 3l9.5 17h-19z" />
      <path d="M12 10v4.5M12 17.5h.01" />
    </svg>
  );
}

export function IconError({ className }) {
  return (
    <svg {...BASE} className={className}>
      <path d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7z" />
      <path d="M9 9l6 6M15 9l-6 6" />
    </svg>
  );
}

export const TOAST_ICONS = Object.freeze({ info: IconInfo, success: IconSuccess, warning: IconWarn, error: IconError });
