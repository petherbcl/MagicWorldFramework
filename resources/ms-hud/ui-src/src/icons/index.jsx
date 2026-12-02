// Icons of the HUD widgets (TASK-13). Same paths as docs/design/mockups/hud-common.js: 24x24 viewBox, stroke 1.8,
// `currentColor`, decorative (aria-hidden). Presentation attributes only, never a `style` attribute.
// The edit-mode icons (grip, spinner, check, arrow, save) live in components/ui/icons.jsx (TASK-16).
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

const HEART = "M12 21s-8-5.2-8-11a4.6 4.6 0 0 1 8-3 4.6 4.6 0 0 1 8 3c0 5.8-8 11-8 11z";
// One health card exists at a time, so a fixed clip id is enough (an id from useId would contain colons).
const HALF_CLIP_ID = "ms-hud-heart-half-clip";

export function IconHeart({ className }) {
  return <svg {...BASE} className={className}><path d={HEART} fill="currentColor" /></svg>;
}

export function IconHeartOutline({ className }) {
  return <svg {...BASE} className={className}><path d={HEART} /></svg>;
}

export function IconHeartHalf({ className }) {
  return (
    <svg {...BASE} className={className}>
      <clipPath id={HALF_CLIP_ID}><rect x="0" y="12.5" width="24" height="12" /></clipPath>
      <path d={HEART} />
      <path d={HEART} fill="currentColor" clipPath={`url(#${HALF_CLIP_ID})`} />
    </svg>
  );
}

export function IconHeartAlert({ className }) {
  return <svg {...BASE} className={className}><path d={HEART} /><path d="M12 9v4.2M12 16h.01" /></svg>;
}

export function IconHeartBroken({ className }) {
  return <svg {...BASE} className={className}><path d={HEART} /><path d="M12.5 6.8 10.4 10.2l3.2 2.1-2.1 3.6" /></svg>;
}

export function IconSkull({ className }) {
  return (
    <svg {...BASE} className={className}>
      <path d="M12 3a7.5 7.5 0 0 0-7.5 7.5c0 2.5 1.2 4.2 3 5.3V20h3v-2h3v2h3v-4.2c1.8-1.1 3-2.8 3-5.3A7.5 7.5 0 0 0 12 3z" />
      <circle cx="9" cy="11" r="1.5" fill="currentColor" />
      <circle cx="15" cy="11" r="1.5" fill="currentColor" />
    </svg>
  );
}

export function IconCoin({ className }) {
  return (
    <svg {...BASE} className={className}>
      <circle cx="12" cy="12" r="9.2" />
      <circle cx="12" cy="12" r="6.2" strokeOpacity=".55" />
      <path d="M12 8.6l1.2 2.2 2.2 1.2-2.2 1.2L12 15.4l-1.2-2.2L8.6 12l2.2-1.2z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconUp({ className }) {
  return <svg {...BASE} className={className}><path d="M12 19V6M6.5 11.5 12 6l5.5 5.5" /></svg>;
}

export function IconDown({ className }) {
  return <svg {...BASE} className={className}><path d="M12 5v13M6.5 12.5 12 18l5.5-5.5" /></svg>;
}

export function IconEyeOff({ className }) {
  return (
    <svg {...BASE} className={className}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
      <path d="M3 3l18 18" />
    </svg>
  );
}

// Health icon by the key of lib/healthState.mjs STATE_ICONS (one component per shape, so a state change remounts the
// svg and the critical pulse starts again).
const HEALTH_ICONS = {
  "heart-outline": IconHeartOutline,
  heart: IconHeart,
  "heart-half": IconHeartHalf,
  "heart-alert": IconHeartAlert,
  "heart-broken": IconHeartBroken,
  skull: IconSkull,
};
export function HealthIcon({ name, className }) {
  const Icon = HEALTH_ICONS[name] || IconHeartOutline;
  return <Icon className={className} />;
}
