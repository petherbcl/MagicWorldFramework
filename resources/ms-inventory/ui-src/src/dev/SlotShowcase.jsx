import { useEffect, useMemo, useRef, useState } from "react";
import "./showcase.css";
import { EquipmentGrid } from "../components/EquipmentGrid.jsx";
import { IconVariantContext } from "../components/ItemIcon.jsx";
import { ItemGrid } from "../components/ItemGrid.jsx";
import { WeightMeter } from "../components/WeightMeter.jsx";
import { ROW_VARIANTS } from "../components/gridMarkup.js";
import { GEAR_SLOT_ORDER } from "../bridge.js";
import { fmtKg } from "../format.js";
import { iconFile } from "../iconFile.js";
import { renderCounts, resetRenderCounts } from "../renderCount.js";
import { carriedWeight, slotsText } from "../slotModel.js";
import { MOCK_CATALOG, MOCK_START } from "./mockData.js";

// dev:ui only (open it with `?view=grids`). STORY-07.03 harness: every slot state of handoff 4.5 side by side, the equipment grid, the
// weight meter, the two ARIA row variants, a keyboard carry mock, the icon file names and the render counters of the 150-slot grids.
// It is NOT the inventory stage (STORY-07.02) and ships nothing to the game build. Nothing here has been opened in a browser or in game.
const CATALOG = new Map(MOCK_CATALOG.items.map(item => [item.name, item]));
const item = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });

// One slot per state. `ui` is the transient state a controller would set; `force` only exists for hover / active / focus in dev:ui.
const CASES = [
  { label: "Vazio", row: null },
  { label: "Ocupado", row: ["potion", 3] },
  { label: "Hover (forçado)", row: ["galleon", 1250], ui: { force: "hover" } },
  { label: "Ativo, premido (forçado)", row: ["key"], ui: { force: "active" } },
  { label: "Foco do teclado (forçado)", row: ["moonstone", 12], ui: { force: "focus" } },
  { label: "A arrastar (origem)", row: ["feather", 48], ui: { dragging: true } },
  { label: "Alvo válido: mover", row: null, ui: { target: "ok", glyph: "move" } },
  { label: "Alvo válido: juntar", row: ["potion", 2], ui: { target: "ok", glyph: "merge" } },
  { label: "Alvo válido: trocar", row: ["key"], ui: { target: "ok", glyph: "swap" } },
  { label: "Alvo inválido", row: ["letter"], ui: { target: "bad" } },
  { label: "Pendente", row: ["potion", 3], ui: { pending: true } },
  { label: "Recusado (com tremor)", row: ["letter"], refused: true },
  { label: "Em uso", row: ["potion", 3], ui: { using: true } },
  { label: "Partido (durabilidade 0)", row: ["broom", 1, { durability: 0 }] },
  { label: "Durabilidade alta (> 50 %)", row: ["gloves", 1, { durability: 100 }] },
  { label: "Durabilidade gasta (<= 50 %)", row: ["hat", 1, { durability: 40 }] },
  { label: "Durabilidade muito gasta (<= 20 %)", row: ["hat", 1, { durability: 18 }] },
  { label: "Transporte por teclado", row: ["feather", 48], ui: { carrying: true } },
  { label: "Sem ícone (troca única)", row: ["mystery"] },
  { label: "Único (selo de cera)", row: ["letter", 1, { signedBy: "Aurelia Thornwood" }] },
  { label: "Quantidade grande", row: ["galleon", 12500] },
  { label: "Item desconhecido", row: ["item-removido", 2] },
];
const CASE_SLOTS = 30;

const HOUSES = ["", "Gryffindor", "Hufflepuff", "Ravenclaw", "Slytherin", "Unaffiliated"];

function RenderCounters() {
  const [snapshot, setSnapshot] = useState({});
  useEffect(() => { const timer = setInterval(() => setSnapshot({ ...renderCounts }), 400); return () => clearInterval(timer); }, []);
  const names = Object.keys(snapshot).sort();
  return (
    <div className="sc-counters" role="group" aria-label="Contadores de renderização">
      <button type="button" className="sc-btn" onClick={() => { resetRenderCounts(); setSnapshot({}); }}>Repor contadores</button>
      <table>
        <thead><tr><th scope="col">Componente</th><th scope="col">Renderizações</th></tr></thead>
        <tbody>{names.map(name => <tr key={name}><th scope="row">{name}</th><td>{snapshot[name]}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function measure(host) {
  const grid = host?.querySelector('[role="grid"]');
  if (!grid) return null;
  const origin = grid.getBoundingClientRect();
  const cells = [...grid.querySelectorAll('[role="gridcell"]')].map(cell => {
    const box = cell.getBoundingClientRect();
    return [box.left - origin.left, box.top - origin.top, box.width, box.height].map(n => Math.round(n * 10) / 10).join(",");
  });
  return { rowDisplay: getComputedStyle(grid.querySelector('[role="row"]')).display, cells };
}

export default function SlotShowcase() {
  const [shake, setShake] = useState(false);
  const [carry, setCarry] = useState(null); // { grid, key }
  const [spoken, setSpoken] = useState("");
  const [log, setLog] = useState([]);
  const [bare, setBare] = useState(false);
  const [gender, setGender] = useState("f");
  const [house, setHouse] = useState("Gryffindor");
  const [geometry, setGeometry] = useState("");
  const [equipDom, setEquipDom] = useState("");
  const variantHosts = useRef({});
  const equipHost = useRef(null);

  const variant = useMemo(() => ({ gender, house: house || null }), [gender, house]);

  const caseItems = useMemo(() => CASES.flatMap((entry, index) => entry.row ? [item(index + 1, ...entry.row)] : []), []);
  const baseUi = useMemo(() => Object.fromEntries(CASES.flatMap((entry, index) => entry.ui ? [[`p:${index + 1}`, Object.freeze(entry.ui)]] : [])), []);
  const refusedKey = `p:${CASES.findIndex(entry => entry.refused) + 1}`;
  const caseUi = useMemo(() => {
    const ui = { ...baseUi, [refusedKey]: Object.freeze({ refused: true, shaking: shake }) };
    if (carry?.grid === "cases") ui[carry.key] = Object.freeze({ ...ui[carry.key], carrying: true });
    return ui;
  }, [baseUi, refusedKey, shake, carry]);

  const equipment = useMemo(() => {
    const base = {
      Back: { name: "cloak", metadata: { durability: 62, gear: { hoodUp: false } } }, Face: { name: "glasses", metadata: {} },
      Neck: { name: "scarf", metadata: { durability: 90 } }, Hand: { name: "gloves", metadata: { durability: 100 } },
      Head: { name: "hat", metadata: { durability: 18 } }, Outfit: { name: "outfit", metadata: {} },
    };
    if (bare) { delete base.Head; delete base.Outfit; }
    // Keys outside the six (ruling 4.13-1): the grid must ignore them. JSON.parse gives a real own "__proto__" key.
    return { ...base, ...JSON.parse('{"Extra1":{"name":"hat","metadata":{}},"Extra2":{"name":"hat","metadata":{}},"__proto__":{"name":"hat","metadata":{}}}') };
  }, [bare]);
  const equipUi = useMemo(() => (carry?.grid === "equipment" ? { [carry.key]: Object.freeze({ carrying: true }) } : undefined), [carry]);

  const bigItems = useMemo(() => {
    const names = ["galleon", "potion", "moonstone", "feather", "letter", "key"];
    return Array.from({ length: 100 }, (_, index) => item(index + 1, names[index % names.length], index % 3 === 0 ? 1 : 5)).filter((_, index) => index % 4 !== 3);
  }, []);
  const bigItemsB = useMemo(() => bigItems.slice(0, 20), [bigItems]);
  const smallItems = useMemo(() => [item(1, "potion", 3), item(2, "hat", 1, { durability: 40 }), item(5, "galleon", 250)], []);
  const startItems = MOCK_START.player.items;

  useEffect(() => { setEquipDom(`${equipHost.current?.querySelectorAll('[role="gridcell"]').length ?? 0} ranhuras; elementos "Extra" no DOM: ${equipHost.current?.querySelectorAll('[data-k*="Extra" i], [data-k*="proto" i]').length ?? 0}`); }, [equipment]);

  const intentFor = grid => intent => {
    setLog(list => [`${grid}: ${intent.type}${intent.split ? " (dividir)" : ""} em ${intent.key}${intent.occupied ? "" : " (vazio)"}`, ...list].slice(0, 10));
    if (intent.type === "pick") { setCarry({ grid, key: intent.key }); setSpoken(`A transportar o item do slot ${intent.key}. Escolhe o destino com as setas ou Tab e prime Espaço. Escape cancela.`); return true; }
    if (intent.type === "drop") { setCarry(null); setSpoken(`Pousado em ${intent.key}. (Simulação: nada muda de sítio.)`); return true; }
    if (intent.type === "escape" && carry) { setCarry(null); setSpoken("Cancelado."); return true; }
    return intent.type === "menu" || intent.type === "quick";
  };
  const carrying = !!carry;

  const shakeOnce = () => { setShake(false); setTimeout(() => setShake(true), 30); setTimeout(() => setShake(false), 400); };
  const compare = () => {
    const a = measure(variantHosts.current.contents), b = measure(variantHosts.current["row-element"]);
    if (!a || !b) return;
    const same = a.cells.length === b.cells.length && a.cells.every((cell, index) => cell === b.cells[index]);
    setGeometry(`contents: linhas "display: ${a.rowDisplay}"; row-element: linhas "display: ${b.rowDisplay}"; ${a.cells.length} células; geometria ${same ? "igual" : "DIFERENTE"}.`);
  };

  return (
    <IconVariantContext.Provider value={variant}>
      <div className="sc-root" lang="pt-PT">
        <h1>Grelhas, slots e peso (dev:ui)</h1>
        <p className="sc-note">Harness da STORY-07.03. Só existe em <code>dev:ui</code>. Setas, Home/End, Ctrl+Home/End, Enter, Espaço, Shift+Espaço, Ctrl+Enter e Escape funcionam nas grelhas com registo de intenções.</p>
        <p className="sc-spoken" role="status">{spoken}</p>
        <ol className="sc-log" aria-label="Intenções do teclado">{log.map((line, index) => <li key={index}>{line}</li>)}</ol>

        <section aria-labelledby="sc-states">
          <h2 id="sc-states">Estados do slot</h2>
          <div className="sc-row">
            <div className="sc-panel">
              <ItemGrid inv="player" slots={CASE_SLOTS} items={caseItems} catalog={CATALOG} ui={caseUi} carrying={carrying} onIntent={intentFor("cases")} />
              <button type="button" className="sc-btn" onClick={shakeOnce}>Repetir o tremor do recusado</button>
            </div>
            <ol className="sc-legend" aria-label="Legenda dos slots">
              {CASES.map((entry, index) => <li key={entry.label} value={index + 1}>{entry.label}</li>)}
            </ol>
          </div>
        </section>

        <section aria-labelledby="sc-ro">
          <h2 id="sc-ro">Só de leitura, a carregar, equipamento</h2>
          <div className="sc-row">
            <div className="sc-panel"><p>Só de leitura (<code>aria-disabled</code>)</p><ItemGrid inv="player" slots={6} items={smallItems} catalog={CATALOG} disabled label="Só de leitura, 6 slots" /></div>
            <div className="sc-panel"><p>A carregar (um só brilho)</p><ItemGrid inv="secondary" title="Baú" slots={12} items={[]} catalog={CATALOG} loading label="A carregar, 12 slots" /></div>
            <div className="sc-equip" ref={equipHost}>
              <p><label><input type="checkbox" checked={bare} onChange={event => setBare(event.target.checked)} /> Fato e Cabeça vazios</label></p>
              <EquipmentGrid equipment={equipment} catalog={CATALOG} ui={equipUi} carrying={carrying} onIntent={intentFor("equipment")} />
              <p className="sc-note">{equipDom}</p>
            </div>
          </div>
        </section>

        <section aria-labelledby="sc-weight">
          <h2 id="sc-weight">Peso e contadores</h2>
          <div className="sc-row">
            <div className="sc-panel"><p>12,5 de 30,0 kg</p><WeightMeter weight={12500} max={30000} /></div>
            <div className="sc-panel"><p>27 de 30 kg</p><WeightMeter weight={27000} max={30000} /></div>
            <div className="sc-panel"><p>30 de 30 kg</p><WeightMeter weight={30000} max={30000} /></div>
            <div className="sc-panel"><p>Chão (sem limite)</p><WeightMeter weight={3200} max={null} /></div>
            <div className="sc-panel"><p>A carregar</p><WeightMeter weight={0} max={30000} loading /></div>
          </div>
          <p className="sc-note">Inventário inicial do mock com a capa vestida: {slotsText(startItems, 50)}; {fmtKg(carriedWeight(startItems, CATALOG))} (o equipamento vestido não conta).</p>
        </section>

        <section aria-labelledby="sc-aria">
          <h2 id="sc-aria">Variante ARIA das linhas</h2>
          <div className="sc-row">
            {ROW_VARIANTS.map(name => (
              <div key={name} className="sc-panel" ref={el => { variantHosts.current[name] = el; }}>
                <p><code>{name}</code></p>
                <ItemGrid inv="player" slots={14} items={smallItems} catalog={CATALOG} rowVariant={name} label={`Variante ${name}, 14 slots`} />
              </div>
            ))}
          </div>
          <button type="button" className="sc-btn" onClick={compare}>Comparar geometria</button> <span className="sc-note">{geometry}</span>
        </section>

        <section aria-labelledby="sc-icons">
          <h2 id="sc-icons">Nomes dos ícones (valor simulado até a OP-10)</h2>
          <p>
            <label>Género <select value={gender} onChange={event => setGender(event.target.value)}><option value="f">f</option><option value="m">m</option></select></label>{" "}
            <label>Casa <select value={house} onChange={event => setHouse(event.target.value)}>{HOUSES.map(name => <option key={name} value={name}>{name || "(desconhecida)"}</option>)}</select></label>
          </p>
          <ul className="sc-note">
            {["ga_back_017.webp", "ga_head_075.png", "galleon.svg", "dev-potion.svg"].map(name => <li key={name}><code>{name}</code> → <code>{iconFile(name, variant)}</code></li>)}
          </ul>
        </section>

        <section aria-labelledby="sc-perf">
          <h2 id="sc-perf">150 slots (100 + 50) e contadores</h2>
          <p className="sc-note">Passa o rato por cima das duas grelhas: os contadores não podem mudar. Ao mudar o foco com o teclado, o esperado é renderizarem só a grelha e os dois slots que trocam de paragem de Tab (por confirmar no navegador).</p>
          <RenderCounters />
          <div className="sc-row">
            <div className="sc-panel sc-scroll"><ItemGrid inv="player" slots={100} items={bigItems} catalog={CATALOG} label="Grelha grande, 100 slots" /></div>
            <div className="sc-panel sc-scroll"><ItemGrid inv="secondary" title="Baú grande" slots={50} items={bigItemsB} catalog={CATALOG} /></div>
          </div>
        </section>
        <p className="sc-note">Ordem das ranhuras: {GEAR_SLOT_ORDER.join(", ")}.</p>
      </div>
    </IconVariantContext.Provider>
  );
}
