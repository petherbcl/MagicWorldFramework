import { formatKeyLabel } from "../lib/keys.mjs";

// Key cap (`kbd`). Renders nothing unless the label passes the shared key label rule (handoff 5.2): the page never
// shows an empty cap and never writes "Prime  para...".
const KBD =
  "inline-grid h-7 min-w-7 place-items-center rounded-card border border-b-2 border-brass px-2 font-serif text-sm " +
  "font-bold leading-none text-parchment bg-linear-to-b from-ink-raised to-night-mid normal-case tracking-normal";

export function KeyCap({ keyLabel, className = "" }) {
  const label = formatKeyLabel(keyLabel);
  if (label === null) return null;
  return <kbd className={`${KBD} ${className}`.trim()}>{label}</kbd>;
}

// Hint line of the footer, e.g. "ESC Fechar". Without a valid key label it shows only the text.
export function KeyHint({ keyLabel, children }) {
  return (
    <p className="m-0 inline-flex items-center gap-2 whitespace-nowrap text-sm text-mist">
      <KeyCap keyLabel={keyLabel} />
      <span>{children}</span>
    </p>
  );
}

export default KeyHint;
