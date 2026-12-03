import "./info.css";

/** Explicit "no data" value: a dash for the eye (aria-hidden) and the word "indisponível" for screen readers only. */
export function Unavailable() {
  return (
    <>
      <span className="menu-empty" aria-hidden="true">—</span>
      <span className="sr-only">indisponível</span>
    </>
  );
}

/** Skeleton bar that replaces a value while loading. `size`: "s" | "m" | "l" | "bar" | "value" | "crest" (combinable with a space). */
export function Skeleton({ size = "m" }) {
  const classes = String(size).split(" ").filter(Boolean).map(part => `menu-skel--${part}`).join(" ");
  return <span className={`menu-skel ${classes}`} aria-hidden="true" />;
}

/** Label/value list: `rows` is `[{ key, label, value }]` (value is any node). One `<dt>`/`<dd>` pair per row. */
export function KeyValue({ rows }) {
  return (
    <dl className="menu-kv">
      {rows.map(row => (
        <KeyValueRow key={row.key} label={row.label}>{row.value}</KeyValueRow>
      ))}
    </dl>
  );
}

function KeyValueRow({ label, children }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
