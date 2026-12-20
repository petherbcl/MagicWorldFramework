import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./floating.css";
import { Glyph } from "./SlotGlyphs.jsx";
import { cellOf } from "../lib/dnd.js";
import { createTooltipController, placeFloating } from "../lib/floating.js";
import { rowAt } from "../lib/moveRules.js";
import { tooltipModel } from "../lib/tooltipModel.js";
import { TOOLTIP_DELAY_MS } from "../tokens.js";

// The one tooltip of the inventory (handoff 4.6, STORY-07.05). It listens on the document for the slots of every grid, so the grids
// need no wiring. Pointer hover shows it; focus shows it only when the last input was the keyboard, so there are never two.
// The slot gets `aria-describedby` only while the tooltip is visible. Position and origin are written through CSSOM only.
//   view        the inventory as drawn (useInventoryDnd's `view`)      catalog  Map name -> definition
//   offline     no footer hints                                        suppressed  true while dragging, carrying, or a menu / dialog is open
export function Tooltip({ view, catalog, offline = false, suppressed = false }) {
  const id = useId();
  const ref = useRef(null);
  const [state, setState] = useState({ target: null, visible: false, instant: false, moved: 0 });
  const [controller] = useState(() => createTooltipController({
    delayMs: TOOLTIP_DELAY_MS,
    onShow: (target, instant) => setState(previous => ({ ...previous, target, instant, visible: true })),
    onHide: () => setState(previous => ({ ...previous, visible: false, instant: false })),
  }));

  useEffect(() => {
    let keyboard = false;
    const over = event => {
      const cell = cellOf(event.target);
      if (cell) {
        if (cell.el.dataset.empty === undefined) controller.point(cell);
        else controller.leave();
      } else if (!event.target.closest?.('[role="grid"]')) {
        controller.leave(); // the gap between two slots belongs to the grid: crossing it keeps the swap instant
      }
    };
    const out = event => { if (!event.relatedTarget) controller.leave(); }; // the pointer left the page
    const focus = event => { if (keyboard) over(event); };
    const blur = event => { if (keyboard && !cellOf(event.relatedTarget)) controller.leave(); };
    const key = () => { keyboard = true; };
    const press = () => { keyboard = false; };
    // Moving the focus can scroll a grid: the tooltip follows its slot instead of closing.
    const scroll = () => setState(previous => (previous.visible ? { ...previous, moved: previous.moved + 1 } : previous));
    const listeners = [
      [document, "pointerover", over], [document, "pointerout", out], [document, "focusin", focus], [document, "focusout", blur],
      [document, "keydown", key, true], [document, "pointerdown", press, true], [document, "scroll", scroll, true],
      [window, "resize", scroll],
    ];
    for (const [target, type, listener, capture] of listeners) target.addEventListener(type, listener, capture);
    return () => {
      for (const [target, type, listener, capture] of listeners) target.removeEventListener(type, listener, capture);
      controller.leave();
    };
  }, [controller]);

  useEffect(() => { controller.suppress(suppressed); }, [controller, suppressed]);

  const row = state.target ? rowAt(view, state.target) : null;
  const def = row ? catalog.get(row.name) ?? null : null;
  const visible = state.visible && !suppressed && !!row;
  // The item left the slot while the tooltip was up.
  useEffect(() => { if (state.visible && !row) controller.leave(); }, [controller, state.visible, row]);

  useLayoutEffect(() => {
    if (!visible) return undefined;
    const slot = state.target.el;
    if (!slot.isConnected) { controller.leave(); return undefined; }
    const tip = ref.current;
    const box = placeFloating({
      anchor: slot.getBoundingClientRect(),
      size: { width: tip.offsetWidth, height: tip.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    tip.style.translate = `${box.x}px ${box.y}px`;
    tip.style.setProperty("--tip-origin", `${box.originX} ${box.originY}`);
    slot.setAttribute("aria-describedby", id);
    return () => slot.removeAttribute("aria-describedby");
  }, [controller, id, visible, state.target, state.moved, row, def, offline]);

  const model = row ? tooltipModel({ row, def, inv: state.target.inv, offline }) : null;
  return (
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className="inv-tip"
      data-show={visible ? "true" : "false"}
      data-instant={visible && state.instant ? "" : undefined}
      data-rarity={model?.rarity?.id}
      aria-hidden={visible ? undefined : "true"}
    >
      {model ? <TooltipContent model={model} /> : null}
    </div>
  );
}

function TooltipContent({ model }) {
  const { kind, rarity, name, tags, description, pairs, durability, gear, footer } = model;
  return (
    <>
      {kind || rarity ? (
        <p className="inv-tip__eyebrow">
          <span>{kind}</span>
          {rarity ? <span className="inv-tip__rarity">{rarity.word}</span> : null}
        </p>
      ) : null}
      <p className="inv-tip__name">{name}</p>
      {tags.length > 0 ? (
        <ul className="inv-tip__tags">
          {tags.map(tag => <li key={tag.id} className={`is-${tag.id}`}><Glyph name={tag.glyph} />{tag.text}</li>)}
        </ul>
      ) : null}
      {description ? <p className="inv-tip__desc">{description}</p> : null}
      {pairs.length > 0 ? (
        <div className="inv-tip__sec">
          <dl className="inv-tip__kv">
            {pairs.map(pair => <Pair key={pair.label} {...pair} />)}
          </dl>
        </div>
      ) : null}
      {durability ? (
        <div className="inv-tip__sec">
          <p className="inv-tip__sec-title">Durabilidade</p>
          <div className="inv-tip__dur">
            <span className="inv-slot__dur" data-level={durability.level} style={{ "--d": durability.ratio }}><i /></span>
            <span>{durability.text}</span>
          </div>
          {durability.level === "broken" ? <p className="inv-tip__foot">Não se pode usar até ser reparado.</p> : null}
        </div>
      ) : null}
      {gear ? (
        <div className="inv-tip__sec">
          <p className="inv-tip__sec-title">{gear.title}</p>
          <dl className="inv-tip__kv">
            {gear.rows.map(entry => <Pair key={entry.label} {...entry} />)}
          </dl>
        </div>
      ) : null}
      {footer ? <p className="inv-tip__foot">{footer}</p> : null}
    </>
  );
}

function Pair({ label, value, long = false, up = false }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={long ? "is-text" : up ? "is-up" : undefined}>{value}</dd>
    </>
  );
}
