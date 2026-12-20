// Inline SVG interface icons of the stage (handoff 4.14: no sprite file, nothing to fetch under the CSP). Paths translated from the
// <symbol> set of docs/design/mockups/inventory-common.js. Decorative only: the visible text or the aria-label of the control names it.
// Item icons are a different thing (ItemIcon.jsx).
const STROKE = Object.freeze({ strokeWidth: 1.8 });

const ICONS = Object.freeze({
  close: { body: <path d="M6 6l12 12M18 6L6 18" /> },
  bag: { body: <><path d="M5 9h14l-1.2 11H6.2z" /><path d="M9 9V7a3 3 0 0 1 6 0v2" /></> },
  chest: { body: <><rect x="3" y="9" width="18" height="11" rx="1.5" /><path d="M3 9a9 5 0 0 1 18 0" /><path d="M3 13h18" /><rect x="10.5" y="11.5" width="3" height="4" rx=".6" /></> },
  ground: { body: <><path d="M3 19h18" /><path d="M6 19l2.5-5h7L18 19" /><path d="M9.5 14l1-3h3l1 3" /></> },
  backpack: { body: <><rect x="5" y="7" width="14" height="13" rx="3" /><path d="M9 7V5.5a3 3 0 0 1 6 0V7" /><path d="M5 12h14" /><rect x="10" y="11" width="4" height="3" rx=".6" /></> },
  search: { body: <><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5.5 5.5" /></> },
  coin: { body: <><circle cx="12" cy="12" r="9.2" /><circle cx="12" cy="12" r="6.2" strokeOpacity=".55" /><path d="M12 8.6l1.2 2.2 2.2 1.2-2.2 1.2L12 15.4l-1.2-2.2L8.6 12l2.2-1.2z" fill="currentColor" stroke="none" /></> },
  lock: { body: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></> },
  cloudOff: { body: <><path d="M3 3l18 18" /><path d="M7 18h10a4 4 0 0 0 1.5-7.7A6 6 0 0 0 9.5 7" /><path d="M5.5 10.5A4.5 4.5 0 0 0 7 18" /></> },
  reset: { body: <><path d="M4 12a8 8 0 1 0 2.5-5.8" /><path d="M4 4v5h5" /></> },
  info: { body: <><circle cx="12" cy="12" r="9.2" /><path d="M12 11v5.5M12 7.8h.01" /></> },
  success: { body: <><circle cx="12" cy="12" r="9.2" /><path d="M7.5 12.5l3 3 6-6.5" /></> },
  error: { body: <><path d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7z" /><path d="M9 9l6 6M15 9l-6 6" /></> },
  spinner: { stroke: { strokeWidth: 2.6 }, body: <><circle cx="12" cy="12" r="9" strokeOpacity=".25" /><path d="M21 12a9 9 0 0 0-9-9" /></> },
  // Context menu entries (STORY-07.05).
  use: { body: <><path d="M9 3h6M10 3v5L5.5 17a2.5 2.5 0 0 0 2.2 3.6h8.6a2.5 2.5 0 0 0 2.2-3.6L14 8V3" /><path d="M7.5 14h9" /></> },
  equip: { body: <path d="M8 4 4 7l2 4 2-1v10h8V10l2 1 2-4-4-3a4 4 0 0 1-8 0z" /> },
  unequip: { body: <><path d="M8 4 4 7l2 4 2-1v10h5" /><path d="M16 4l4 3-2 4-2-1v3" /><path d="M8 4a4 4 0 0 0 8 0" /><path d="M15 18h6M18 15l3 3-3 3" /></> },
  open: { body: <><path d="M3 10h18v10H3z" /><path d="M3 10l3-6h12l3 6" /><path d="M12 17v-4M10 15l2-2 2 2" /></> },
  split: { body: <><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><path d="M8 7.5 20 18M8 16.5 20 6" /></> },
  give: { body: <><rect x="9" y="3" width="8" height="7" rx="1" /><path d="M3 14h3l4 1.5h4a1.5 1.5 0 0 1 0 3h-4" /><path d="M14 18.5l5-2.5a1.5 1.5 0 0 1 1.5 2.6L14 22H6l-3-1.5" /></> },
  drop: { body: <><path d="M12 3v12M7 10l5 5 5-5" /><path d="M4 20h16" /></> },
  extra: { body: <g fill="currentColor"><circle cx="6" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="18" cy="12" r="1.4" /></g> },
  // Quantity and give dialogs (STORY-07.06).
  minus: { stroke: { strokeWidth: 2.2 }, body: <path d="M5 12h14" /> },
  plus: { stroke: { strokeWidth: 2.2 }, body: <path d="M12 5v14M5 12h14" /> },
  warn: { body: <><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4.5M12 17.5h.01" /></> },
  users: { body: <><circle cx="9" cy="8" r="3.2" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><circle cx="17" cy="9" r="2.5" /><path d="M15.5 14.2A4.5 4.5 0 0 1 21 18.5" /></> },
  // Search overlays of the target side (STORY-07.08).
  eye: { body: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></> },
  hourglass: { body: <path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9" /> },
});

export function UiIcon({ name, className }) {
  const icon = Object.prototype.hasOwnProperty.call(ICONS, name) ? ICONS[name] : null;
  if (!icon) return null;
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...(icon.stroke ?? STROKE)}
    >
      {icon.body}
    </svg>
  );
}
