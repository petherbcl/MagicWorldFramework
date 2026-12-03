// Icons of the information blocks (STORY-06.05). Same shapes as docs/design/mockups/menu-common.js: 24x24 viewBox,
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

const HEART = "M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.6-7 10-7 10z";
const SHIELD = "M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z";

const SHAPES = {
  heart: () => <path d={HEART} />,
  "heart-outline": () => <path d={HEART} />,
  "heart-half": () => (<><path d={HEART} /><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.5z" fill="currentColor" /></>),
  "heart-alert": () => (<><path d={HEART} /><path d="M12 9v4M12 15.5v.2" /></>),
  "heart-broken": () => (<><path d={HEART} /><path d="M12 7.5l-2 3 3 2-2 3.5" /></>),
  skull: () => (<><path d="M5.5 11a6.5 6.5 0 0 1 13 0v2.5l-1.5 1.5V19h-3v-2h-2v2H8v-4l-2.5-1.5z" /><path d="M9.5 11.5h.01M14.5 11.5h.01" /></>),
  coin: () => (<><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="4.5" /></>),
  clock: () => (<><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></>),
  "cloud-off": () => (<><path d="M4 4l16 16" /><path d="M7 17.5a4 4 0 0 1-.6-7.9 5.5 5.5 0 0 1 7.6-3.4" /><path d="M17.5 17.5H8" /><path d="M18.3 11.2a3.7 3.7 0 0 1-.8 6.3" /></>),
  retry: () => (<><path d="M4 12a8 8 0 1 0 2.5-5.8" /><path d="M4 5v4.5h4.5" /></>),
  person: () => (<><path d="M12 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z" /><path d="M5 20a7 7 0 0 1 14 0" /></>),
  shield: () => <path d={SHIELD} />,
  "shield-star": () => (<><path d={SHIELD} /><path d="M12 8.5l1 2 2.2.3-1.6 1.5.4 2.2-2-1.1-2 1.1.4-2.2-1.6-1.5 2.2-.3z" /></>),
  spinner: () => <path d="M12 3a9 9 0 1 0 9 9" />,
};

export const INFO_ICON_NAMES = Object.freeze(Object.keys(SHAPES));

/** One decorative icon by name (heart family, coin, clock, cloud-off, retry, person, shield, shield-star, spinner). Unknown name: nothing. */
export function InfoIcon({ name, className }) {
  const shape = Object.prototype.hasOwnProperty.call(SHAPES, name) ? SHAPES[name] : null;
  return shape ? <svg {...BASE} className={className}>{shape()}</svg> : null;
}
