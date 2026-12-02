import { Switch } from "../ui/Switch.jsx";
import { IconLock } from "./icons.jsx";
import "./edit.css";

// One row of the "Widgets" list of the edit panel (handoff 4.6): name, the written reason when the switch cannot be
// used ("Obrigatório: ...", "Sem economia ligada."), a lock mark and the Mostrar / ocultar switch.
//
// Props
//   id        widget id (identity | health | clock | money | toasts)
//   name      pt-PT name ("Relógio")
//   reason    text shown under the name and linked to the switch (aria-describedby), or null
//   checked   the widget is shown in the draft (and has data)
//   locked    the switch is disabled (health, toasts, a widget without data); `reason` says why
//   selected  this is the widget the side controls act on
//   loading   saving: the switch is in its Loading state and ignores changes
//   onSelect(id)            a click on the row, or focus entering it (keyboard users select by Tab)
//   onToggle(id, visible)   the switch changed
export function WidgetRow({ id, name, reason, checked, locked, selected, loading = false, onSelect, onToggle }) {
  const whyId = reason ? `edit-why-${id}` : undefined;
  return (
    <li
      className={`edit-row${selected ? " is-selected" : ""}`}
      data-id={id}
      onClick={event => { if (!event.target.closest(".switch")) onSelect(id); }}
      onFocus={() => onSelect(id)}
    >
      <span className="edit-row__name">
        {name}
        {reason ? <small id={whyId}>{reason}</small> : null}
      </span>
      {locked ? <IconLock className="edit-row__lock" /> : null}
      <Switch
        checked={checked}
        disabled={locked}
        loading={loading}
        label={`Mostrar ${name}`}
        describedBy={whyId}
        onChange={visible => onToggle(id, visible)}
      />
    </li>
  );
}
