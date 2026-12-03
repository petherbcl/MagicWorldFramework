import "./info.css";

/**
 * Extensible statistics list (handoff 7.3): `items` is `[{ id, label, value, small? }]`, one `<div class="menu-stat">` with
 * `<dt>` / `<dd>` each (`value` is any node; `small` uses the one-line small style of a date). The grid reflows by itself
 * (`auto-fit`), so adding or hiding a statistic needs no other change.
 */
export function StatList({ items }) {
  return (
    <dl className="menu-stats">
      {items.map(item => (
        <div className="menu-stat" key={item.id}>
          <dt>{item.label}</dt>
          <dd className={item.small ? "is-small" : undefined}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
