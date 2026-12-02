// Icons used by the edit-mode controls (TASK-16). Same paths as docs/design/mockups/hud-common.js: 24x24 viewBox,
// stroke 1.8, `currentColor`, decorative (aria-hidden). Presentation attributes only, never a `style` attribute.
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

export function IconGrip({ className }) {
  return (
    <svg {...BASE} className={className}>
      <g fill="currentColor" stroke="none">
        <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" />
        <circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
        <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
      </g>
    </svg>
  );
}

export function IconSpinner({ className }) {
  return (
    <svg {...BASE} strokeWidth={2.2} className={className}>
      <circle cx="12" cy="12" r="9" strokeOpacity=".25" />
      <path d="M21 12a9 9 0 0 0-9-9" />
    </svg>
  );
}

export function IconCheck({ className }) {
  return (
    <svg {...BASE} className={className}>
      <circle cx="12" cy="12" r="9.2" />
      <path d="M7.5 12.5l3 3 6-6.5" />
    </svg>
  );
}

// Points up; AnchorPad rotates it with a static CSS class per anchor.
export function IconArrow({ className }) {
  return (
    <svg {...BASE} className={className}>
      <path d="M12 19V6M6.5 11.5 12 6l5.5 5.5" />
    </svg>
  );
}

export function IconSave({ className }) {
  return (
    <svg {...BASE} className={className}>
      <path d="M5 3h11l3 3v15H5z" />
      <path d="M8 3v5h7V3M8 21v-7h8v7" />
    </svg>
  );
}
