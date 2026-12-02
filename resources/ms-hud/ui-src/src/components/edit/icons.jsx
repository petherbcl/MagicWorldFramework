// Icons the edit panel needs besides components/ui/icons.jsx (Grip, Spinner, Check, Arrow, Save). Same paths as
// docs/design/mockups/hud-common.js: 24x24, stroke 1.8, `currentColor`, decorative (aria-hidden). No `style` attribute.
import { IconCheck, IconSpinner } from "../ui/icons.jsx";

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

export const IconInfo = ({ className }) => (
  <svg {...BASE} className={className}><circle cx="12" cy="12" r="9.2" /><path d="M12 11v5.5M12 7.8h.01" /></svg>
);
export const IconStar = ({ className }) => (
  <svg {...BASE} fill="currentColor" stroke="none" className={className}><path d="M12 2l2.2 7.8L22 12l-7.8 2.2L12 22l-2.2-7.8L2 12l7.8-2.2z" /></svg>
);
export const IconWarn = ({ className }) => (
  <svg {...BASE} className={className}><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4.5M12 17.5h.01" /></svg>
);
export const IconError = ({ className }) => (
  <svg {...BASE} className={className}><path d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7z" /><path d="M9 9l6 6M15 9l-6 6" /></svg>
);
export const IconLock = ({ className }) => (
  <svg {...BASE} className={className}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
);
export const IconCloudOff = ({ className }) => (
  <svg {...BASE} className={className}><path d="M3 3l18 18" /><path d="M7 18h10a4 4 0 0 0 1.5-7.7A6 6 0 0 0 9.5 7" /><path d="M5.5 10.5A4.5 4.5 0 0 0 7 18" /></svg>
);
export const IconReset = ({ className }) => (
  <svg {...BASE} className={className}><path d="M4 12a8 8 0 1 0 2.5-5.8" /><path d="M4 4v5h5" /></svg>
);

// Status line icon by the key of saveflow.mjs (STATUS_TEXT / ERROR_TEXT).
const STATUS_ICONS = {
  info: IconInfo, star: IconStar, spinner: IconSpinner, success: IconCheck,
  cloudOff: IconCloudOff, warn: IconWarn, error: IconError,
};
export function StatusIcon({ name }) {
  const Icon = STATUS_ICONS[name] || IconInfo;
  return <Icon />;
}
