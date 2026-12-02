import { useRef } from "react";
import { setVar } from "../../lib/cssvars.js";
import { AnchorPad } from "../ui/AnchorPad.jsx";
import { Button } from "../ui/Button.jsx";
import { IconSave } from "../ui/icons.jsx";
import { Segmented } from "../ui/Segmented.jsx";
import { LOCKED_REASONS, NO_FEED_REASON, WIDGET_NAMES, canToggle } from "./draft.mjs";
import { StatusIcon, IconReset } from "./icons.jsx";
import { WidgetRow } from "./WidgetRow.jsx";
import { WIDGET_IDS } from "../../lib/layout.mjs";
import "./edit.css";

const SCALE_OPTIONS = [
  { value: "sm", label: "90 %", ariaLabel: "Escala 90 %" },
  { value: "md", label: "100 %", ariaLabel: "Escala 100 %" },
  { value: "lg", label: "120 %", ariaLabel: "Escala 120 %" },
];
const DURATION_OPTIONS = [
  { value: 1, label: "Normal", ariaLabel: "Duração normal" },
  { value: 2, label: "Longa (×2)", ariaLabel: "Duração longa, o dobro" },
];

// The panel can be moved so the widgets (and the game) behind it can be reached: drag the header, or focus the
// "Mover painel" handle and use the arrow keys (Shift = bigger step). The position is kept in CSS variables through
// the CSSOM (CSP) and clamped to the viewport; the editor reads the panel's live rect to keep widgets out of it.
const MOVE_STEP = 16;
const MOVE_STEP_BIG = 64;
function usePanelMove(panelRef) {
  const drag = useRef(null);
  const place = (left, top) => {
    const panel = panelRef.current;
    if (!panel) return;
    const maxLeft = Math.max(0, window.innerWidth - panel.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - panel.offsetHeight);
    panel.classList.add("is-moved");
    setVar(panel, "--panel-x", `${Math.min(Math.max(0, left), maxLeft)}px`);
    setVar(panel, "--panel-y", `${Math.min(Math.max(0, top), maxTop)}px`);
  };
  const current = () => panelRef.current.getBoundingClientRect();
  return {
    onPointerDown: event => {
      if (event.button !== 0 || !panelRef.current) return;
      const rect = current();
      drag.current = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      place(rect.left, rect.top);
    },
    onPointerMove: event => { if (drag.current) place(event.clientX - drag.current.dx, event.clientY - drag.current.dy); },
    onPointerUp: event => { drag.current = null; event.currentTarget.releasePointerCapture?.(event.pointerId); },
    onPointerCancel: () => { drag.current = null; },
    onKeyDown: event => {
      const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!delta || event.altKey || event.ctrlKey || event.metaKey || !panelRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? MOVE_STEP_BIG : MOVE_STEP;
      const rect = current();
      place(rect.left + delta[0] * step, rect.top + delta[1] * step);
    },
  };
}

// The "Editar HUD" side panel (role="dialog", aria-modal; handoff 4.6). It is the FIRST thing in the DOM of the edit
// layer, so Tab goes panel -> drag handles; it does not trap Tab. Purely presentational: EditLayer owns the state.
//
// Props
//   draft        the draft layout being edited
//   selected     id of the widget the "Selecionado" controls act on
//   unfed        ids of widgets that have no data and cannot be shown (money without an economy)
//   flow         `view(state)` of saveflow.mjs: { key, saving, text, alert, saveLabel, saveDisabled, error }
//   confirming   the discard question replaces the buttons
//   live         text of the polite announcement region (moves, reset, switches); lives INSIDE the dialog because
//                aria-modal hides everything outside it from assistive technology
//   panelRef, titleRef   refs to the <aside> (its rect keeps widgets out of it) and to the title (initial focus)
//   onSelect(id), onToggle(id, visible), onScale(scale), onAnchor(anchor), onToastDuration(1|2)
//   onReset(), onCancel(), onSave(), onKeep(), onDiscard()
export function EditPanel({
  draft, selected, unfed = [], flow, confirming, live, panelRef, titleRef,
  onSelect, onToggle, onScale, onAnchor, onToastDuration, onReset, onCancel, onSave, onKeep, onDiscard,
}) {
  const move = usePanelMove(panelRef);
  const saving = flow.saving;
  const widget = draft.widgets[selected];
  const text = flow.text;
  return (
    <aside
      ref={panelRef}
      className="edit-panel"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-title"
      aria-describedby="edit-sub"
      aria-busy={saving ? "true" : undefined}
    >
      <header className="edit-panel__head" onPointerDown={move.onPointerDown} onPointerMove={move.onPointerMove} onPointerUp={move.onPointerUp} onPointerCancel={move.onPointerCancel}>
        <button type="button" className="edit-panel__move" aria-label="Mover painel. Usa as setas; com Shift o passo é maior." title="Arrastar para mover" onKeyDown={move.onKeyDown}>
          <span aria-hidden="true">⠿</span>
        </button>
        <h2 className="edit-panel__title" id="edit-title" ref={titleRef} tabIndex={-1}>Editar HUD</h2>
        <p className="edit-panel__sub" id="edit-sub">Arrasta os widgets, muda a escala ou esconde o que não precisas.</p>
      </header>

      <div className="edit-panel__body">
        <fieldset className="edit-group">
          <legend>Widgets</legend>
          <ul className="edit-list">
            {WIDGET_IDS.map(id => {
              const noFeed = unfed.includes(id);
              const locked = !canToggle(id, unfed);
              const reason = noFeed ? NO_FEED_REASON : LOCKED_REASONS[id] || null;
              return (
                <WidgetRow
                  key={id}
                  id={id}
                  name={WIDGET_NAMES[id]}
                  reason={reason}
                  checked={draft.widgets[id].visible && !noFeed}
                  locked={locked}
                  selected={selected === id}
                  loading={saving}
                  onSelect={onSelect}
                  onToggle={onToggle}
                />
              );
            })}
          </ul>
        </fieldset>

        <fieldset className="edit-group">
          <legend>Selecionado: {WIDGET_NAMES[selected]}</legend>
          <div className="edit-field">
            <fieldset className="edit-group">
              <legend>Escala</legend>
              <Segmented label="Escala do widget" full options={SCALE_OPTIONS} value={widget.scale} onChange={onScale} loading={saving} />
            </fieldset>
          </div>
          <div className="edit-field">
            <fieldset className="edit-group">
              <legend>Âncora</legend>
              <AnchorPad value={widget.anchor} onChange={onAnchor} loading={saving} />
            </fieldset>
          </div>
        </fieldset>

        <fieldset className="edit-group">
          <legend>Duração das notificações</legend>
          <Segmented label="Duração das notificações" full options={DURATION_OPTIONS} value={draft.toastDuration} onChange={onToastDuration} loading={saving} />
        </fieldset>
      </div>

      <footer className="edit-panel__foot">
        <p className="edit-status" id="edit-status" role="status" data-s={flow.key}>
          <StatusIcon name={text.icon} />
          <span>{text.strong ? <strong>{text.strong}</strong> : null}{text.rest}</span>
        </p>
        <p className="edit-sr" role="alert">{flow.alert}</p>
        {confirming ? (
          <div className="edit-confirm is-on" role="group" aria-labelledby="edit-confirm-text">
            <p id="edit-confirm-text"><strong>Descartar as alterações?</strong> Perdes o que mudaste e que ainda não guardaste.</p>
            <div className="edit-actions">
              <Button variant="secondary" data-edit-keep onClick={onKeep}>Continuar a editar</Button>
              <Button variant="destructive" data-edit-discard onClick={onDiscard}>Descartar</Button>
            </div>
          </div>
        ) : (
          <div className="edit-actions">
            <Button variant="secondary" className="btn--wide" icon={<IconReset />} disabled={saving} data-edit-reset onClick={onReset}>Repor predefinições</Button>
            <Button variant="secondary" disabled={saving} data-edit-cancel onClick={onCancel}>Cancelar</Button>
            <Button
              variant="primary"
              icon={<IconSave />}
              loading={saving}
              loadingLabel="A guardar…"
              disabled={flow.saveDisabled}
              aria-describedby={flow.saveDisabled ? "edit-status" : undefined}
              data-edit-save
              onClick={onSave}
            >
              {flow.saveLabel}
            </Button>
          </div>
        )}
      </footer>
      <p className="edit-sr" role="status" aria-live="polite">{live}</p>
    </aside>
  );
}
