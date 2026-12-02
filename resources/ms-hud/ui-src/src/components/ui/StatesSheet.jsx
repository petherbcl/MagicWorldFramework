import { useState } from "react";
import { AnchorPad } from "./AnchorPad.jsx";
import { Button } from "./Button.jsx";
import { DragHandle } from "./DragHandle.jsx";
import { IconSave } from "./icons.jsx";
import { Segmented } from "./Segmented.jsx";
import { Switch } from "./Switch.jsx";

// dev:ui scenario for TASK-16 (mirror of docs/design/mockups/hud-states.html): every control in the six states.
// Mount it from a dev-only entry (e.g. `<StatesSheet />` rendered when the URL hash is `#states`); it is not part of
// the HUD page and nothing in production imports it. Specimens are decorative: they use the forced state classes
// (`forced`), the real `disabled` and `loading` props, and are taken out of the Tab order by `inert`.
const STATES = [
  { id: "default", title: "Predefinido" },
  { id: "hover", title: "Hover", forced: "hover" },
  { id: "active", title: "Ativo", forced: "active" },
  { id: "focus", title: "Foco", forced: "focus" },
  { id: "disabled", title: "Desativado", disabled: true },
  { id: "loading", title: "A carregar", loading: true },
];
const SCALE = [{ value: "sm", label: "90 %", ariaLabel: "Escala 90 %" }, { value: "md", label: "100 %", ariaLabel: "Escala 100 %" }, { value: "lg", label: "120 %", ariaLabel: "Escala 120 %" }];
const noop = () => {};
const REASON = "Motivo: não há nada para guardar.";

function Specimen({ children }) { return <span className="ui-sheet__spec" inert>{children}</span>; }

const ROWS = [
  ["Botão primário", "Guardar, Tentar de novo", (s, k) => (
    <Button variant="primary" icon={<IconSave />} forced={s.forced} disabled={s.disabled} loading={s.loading} loadingLabel="A guardar…" aria-describedby={s.disabled ? `reason-${k}` : undefined}>Guardar</Button>)],
  ["Botão secundário", "Repor predefinições, Cancelar", (s, k) => (
    <Button variant="secondary" forced={s.forced} disabled={s.disabled} loading={s.loading} aria-describedby={s.disabled ? `reason-${k}` : undefined}>Cancelar</Button>)],
  ["Botão destrutivo", "Descartar", (s, k) => (
    <Button variant="destructive" forced={s.forced} disabled={s.disabled} loading={s.loading} aria-describedby={s.disabled ? `reason-${k}` : undefined}>Descartar</Button>)],
  ["Puxador de arrastar", "pílula com o nome (32 px de altura)", (s) => (
    <DragHandle inline name="Relógio" forced={s.forced} disabled={s.disabled} loading={s.loading} dragging={false} />)],
  ["Interruptor, ligado", "mostrar / ocultar widget", (s, k) => (
    <Switch checked onChange={noop} label="Mostrar Relógio" forced={s.forced} disabled={s.disabled} loading={s.loading} describedBy={s.disabled ? `reason-${k}` : undefined} />)],
  ["Interruptor, desligado", "", (s, k) => (
    <Switch checked={false} onChange={noop} label="Mostrar Relógio" forced={s.forced} disabled={s.disabled} loading={s.loading} describedBy={s.disabled ? `reason-${k}` : undefined} />)],
  ["Seletor de escala", "90 / 100 / 120 %, 100 % escolhido", (s, k) => (
    <Segmented label="Escala" options={SCALE} value="md" onChange={noop} forced={s.forced} disabled={s.disabled} loading={s.loading} describedBy={s.disabled ? `reason-${k}` : undefined} />)],
  ["Botão de âncora", "à direita: o atual, pressionado", (s, k) => (
    <AnchorPad value="tr" onChange={noop} forced={s.forced} disabled={s.disabled} loading={s.loading} describedBy={s.disabled ? `reason-${k}` : undefined} />)],
];

export function StatesSheet() {
  return (
    <main className="ui-sheet is-editing">
      <h1>Modo de edição: 6 estados</h1>
      <table aria-label="Estados dos componentes">
        <thead><tr><th scope="col">Componente</th>{STATES.map(s => <th key={s.id} scope="col">{s.title}</th>)}</tr></thead>
        <tbody>
          {ROWS.map(([name, hint, render], r) => (
            <tr key={name}>
              <th scope="row">{name}{hint ? <small>{hint}</small> : null}</th>
              {STATES.map(s => {
                const k = `${r}-${s.id}`;
                return (
                  <td key={s.id}>
                    <Specimen>{render(s, k)}</Specimen>
                    {s.disabled ? <small id={`reason-${k}`} className="ui-sheet__reason">{REASON}</small> : null}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}

// Live scenario: real, interactive controls (keyboard only works: Tab, Space, arrows, Enter).
export function LiveControls() {
  const [on, setOn] = useState(true);
  const [scale, setScale] = useState("md");
  const [anchor, setAnchor] = useState("tr");
  const [saving, setSaving] = useState(false);
  return (
    <section className="ui-sheet is-editing" aria-label="Controlos ao vivo">
      <Switch checked={on} onChange={setOn} label="Mostrar Relógio" loading={saving} />
      <Segmented label="Escala" options={SCALE} value={scale} onChange={setScale} loading={saving} />
      <AnchorPad value={anchor} onChange={setAnchor} loading={saving} />
      <DragHandle inline name="Relógio" loading={saving} />
      <Button variant="primary" icon={<IconSave />} loading={saving} loadingLabel="A guardar…" onClick={() => setSaving(true)}>Guardar</Button>
      <Button variant="secondary" disabled={!saving} onClick={() => setSaving(false)}>Cancelar</Button>
    </section>
  );
}
