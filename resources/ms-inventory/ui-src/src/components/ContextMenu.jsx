import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./floating.css";
import { ItemIcon } from "./ItemIcon.jsx";
import { UiIcon } from "./UiIcon.jsx";
import { fmtNum } from "../format.js";
import { placeFloating } from "../lib/floating.js";
import { menuEntries, menuKey } from "../lib/menuModel.js";
import { rowAt } from "../lib/moveRules.js";

const MENU_CLOSE_MS = 100; // --inv-menu-out (--duration-instant): the closing menu stays mounted this long

// The slot the menu came from; looked up again by its stable key if the node was replaced.
const originOf = menu => (menu.element?.isConnected ? menu.element : document.querySelector(`[role="gridcell"][data-k="${menu.key}"]`));
const focusOrigin = menu => originOf(menu)?.focus({ preventScroll: true });

// Context menu of a slot (handoff 4.7, STORY-07.05). It decides nothing: the entries come from lib/menuModel.js and the choice goes to
// `onSelect(entry, { inv, slot })`, after the focus is back on the slot (a dialog opened by the owner may then take it).
//   menu      from useContextMenu, or null          view / catalog / offline   what is drawn
//   using     key ("p:3") of the slot whose use is running, or null            openKey   the catalog's open key (left to the stage)
// An entry with `loading: true` (set by an owner that runs a long action) shows a spinner, is `aria-busy` and ignores activation.
export function ContextMenu({ menu, view, catalog, offline = false, using = null, openKey, onSelect, onClose }) {
  const openedRef = useRef(null); // { id, name }: the item the menu was opened on
  const row = menu ? rowAt(view, menu) : null;
  if (row && openedRef.current?.id !== menu.id) openedRef.current = { id: menu.id, name: row.name };
  const valid = !!row && openedRef.current?.name === row.name;
  const def = valid ? catalog.get(row.name) ?? null : null;
  const live = valid ? { menu, row, def, entries: menuEntries({ ref: menu, row, def, secondary: view.secondary, offline, using }) } : null;

  // What was last drawn stays for the exit animation.
  const lastRef = useRef(null);
  if (live) lastRef.current = live;
  const [goneId, setGoneId] = useState(null);
  const showing = live ?? (lastRef.current && lastRef.current.menu.id !== goneId ? lastRef.current : null);
  const closing = !live && !!showing;

  useEffect(() => {
    if (!closing) return undefined;
    const timer = setTimeout(() => setGoneId(lastRef.current.menu.id), MENU_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [closing]);

  // The item moved away or changed under the menu.
  useEffect(() => {
    if (!menu || valid) return;
    focusOrigin(menu);
    onClose();
  }, [menu, valid, onClose]);

  if (!showing) return null;
  return <MenuSurface key={showing.menu.id} {...showing} closing={closing} openKey={openKey} onSelect={onSelect} onClose={onClose} />;
}

function MenuSurface({ menu, row, def, entries, closing, openKey, onSelect, onClose }) {
  const ref = useRef(null);
  const reasonId = useId();
  const label = def?.label ?? "Item desconhecido";
  const items = () => [...ref.current.querySelectorAll('[role="menuitem"]')];

  // Once per menu: place it, then focus the first available entry (the first one when all are disabled).
  useLayoutEffect(() => {
    const el = ref.current;
    const { point } = menu;
    const box = placeFloating({
      anchor: point ? { left: point.x, right: point.x, top: point.y, bottom: point.y } : originOf(menu).getBoundingClientRect(),
      size: { width: el.offsetWidth, height: el.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      gap: point ? 0 : undefined,
      alignBottom: true,
    });
    el.style.translate = `${box.x}px ${box.y}px`;
    el.style.setProperty("--menu-origin", `${box.originX} ${box.originY}`);
    const all = items();
    (all.find(item => item.getAttribute("aria-disabled") !== "true") ?? all[0])?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const origin = closing ? null : originOf(menu);
    if (!origin) return undefined;
    origin.setAttribute("aria-haspopup", "menu");
    origin.setAttribute("aria-expanded", "true");
    return () => { origin.removeAttribute("aria-haspopup"); origin.removeAttribute("aria-expanded"); };
  }, [closing, menu]);

  // A press outside closes without taking the focus.
  useEffect(() => {
    if (closing) return undefined;
    const outside = event => { if (!ref.current.contains(event.target)) onClose(); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [closing, onClose]);

  const onKeyDown = event => {
    const all = items();
    const action = menuKey(event.key, { ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey }, {
      index: all.indexOf(document.activeElement),
      labels: entries.filter(entry => !entry.separator).map(entry => entry.label),
      openKey,
    });
    if (!action) return;
    if (action.type === "tab") {
      // Not prevented: with the focus back on the slot, the browser's own Tab moves on from there (no trap).
      focusOrigin(menu);
      onClose();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (action.type === "focus") { all[action.index].focus(); return; }
    focusOrigin(menu);
    onClose();
  };

  const activate = entry => {
    if (closing || entry.reason || entry.loading) return;
    focusOrigin(menu);
    onClose();
    onSelect?.(entry, { inv: menu.inv, slot: menu.slot });
  };

  return (
    <div
      ref={ref}
      role="menu"
      className={`inv-menu${closing ? " is-closing" : ""}`}
      aria-label={`Ações: ${label}`}
      aria-hidden={closing ? "true" : undefined}
      onKeyDown={onKeyDown}
      onContextMenu={event => event.preventDefault()}
    >
      <div className="inv-menu__head" role="presentation">
        <ItemIcon image={def?.image} />
        <strong>{label}{row.count > 1 ? ` (${fmtNum(row.count)})` : ""}</strong>
      </div>
      {entries.map(entry => {
        if (entry.separator) return <div key={entry.key} className="inv-menu__sep" role="separator" />;
        const describedBy = entry.reason ? `${reasonId}${entry.key}` : undefined;
        return (
          <button
            key={entry.key}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`inv-menu__item${entry.loading ? " is-loading" : ""}`}
            aria-disabled={entry.reason ? "true" : undefined}
            aria-describedby={describedBy}
            aria-busy={entry.loading ? "true" : undefined}
            onClick={() => activate(entry)}
          >
            <UiIcon name={entry.loading ? "spinner" : entry.icon} className={entry.loading ? "inv-spinner" : undefined} />
            <span className="inv-menu__label">{entry.label}</span>
            <span className="inv-menu__key" aria-hidden="true">{entry.reason ? <UiIcon name="lock" /> : entry.shortcut}</span>
            {entry.reason ? <span className="inv-menu__reason" id={describedBy}>{entry.reason}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
