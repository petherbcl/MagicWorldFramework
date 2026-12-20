import { useEffect, useMemo, useRef, useState } from "react";
import "./dev.css";
import { ContextMenu } from "../components/ContextMenu.jsx";
import { DragGhost } from "../components/DragGhost.jsx";
import { EquipmentGrid } from "../components/EquipmentGrid.jsx";
import { GiveDialog } from "../components/GiveDialog.jsx";
import { InventoryStage } from "../components/InventoryStage.jsx";
import { ItemGrid } from "../components/ItemGrid.jsx";
import { EQUIPMENT_TITLE_ID, PLAYER_TITLE_ID, Panel, SECONDARY_TITLE_ID, SecondaryPanel } from "../components/Panel.jsx";
import { QuantityDialog } from "../components/QuantityDialog.jsx";
import { SearchRequest } from "../components/SearchRequest.jsx";
import { SearchedBanner } from "../components/SearchedBanner.jsx";
import { Tooltip } from "../components/Tooltip.jsx";
import { UseStrip } from "../components/UseStrip.jsx";
import { WeightMeter } from "../components/WeightMeter.jsx";
import { reasonMessage, send } from "../bridge.js";
import { fmtKg, fmtNum } from "../format.js";
import { markUseSlot, usingKey } from "../lib/itemUseFlow.js";
import { keyOf, moveRequest, quickTarget, rowAt } from "../lib/moveRules.js";
import { useContextMenu } from "../lib/useContextMenu.js";
import { useInventoryDnd } from "../lib/useInventoryDnd.js";
import { useItemUse } from "../lib/useItemUse.js";
import { SEARCH_END_REASONS } from "../lib/searchOverlayFlow.js";
import { carriedWeight, slotsText } from "../slotModel.js";
import { BEHAVIOURS, GIVE_SCENARIOS, REFUSE_CODES, SECONDARY_KINDS_MOCK, cancelSearch, onLog, open, promptSearch, reset, searchedBanner, serverClose, setBehaviour, setGiveScenario, setRefuseCode, state as mockState } from "./mockServer.js";
import { useDevInventory } from "./useDevInventory.js";

// dev:ui only. The real stage, panels, grids, drag and drop and dialogs against the mocked server, with controls for the five mock
// behaviours. It is NOT the inventory page: STORY-07.09 builds the page state.
const BEHAVIOUR_LABELS = {
  accept: "Aceita", slow: "Lento (2,5 s)", refuse: "Recusa", silent: "Não responde", interruptUse: "Interrompe o uso (morte)",
};
const GIVE_LABELS = { ok: "Dar: mais próximo", changes: "Dar: muda ao confirmar", ambiguous: "Dar: empate", none: "Dar: ninguém", gone: "Dar: afastou-se" };

const KEY_LABEL_CHOICES = { catalog: "Do catálogo", numpad: "Numpad 1", long: "Numpad 1 + Left Shift (atalhos longos)" };

export default function DevStage() {
  const { state: s, request } = useDevInventory();
  useEffect(() => { send("ready"); }, []); // after useDevInventory subscribed (effects run in order), so the first catalog is not lost
  const [controls, setControls] = useState(mockState());
  const [log, setLog] = useState([]);
  useEffect(() => onLog(entry => setLog(list => [entry, ...list].slice(0, 40))), []);

  // Global states of the stage that have no message in contract.js yet (offline, the server closing the secondary): the harness drives
  // them locally so every state of handoff 4.13 can be looked at. The real wiring from the wire is not part of this story.
  const [offline, setOffline] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [secondaryClosed, setSecondaryClosed] = useState(false);
  const [forceLoading, setForceLoading] = useState(false);
  const [keyLabelChoice, setKeyLabelChoice] = useState("catalog");
  const [devNotice, setDevNotice] = useState(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const retryTimer = useRef(0);
  useEffect(() => () => clearTimeout(retryTimer.current), []);
  const retry = () => { setRetrying(true); retryTimer.current = setTimeout(() => setRetrying(false), 1500); }; // the harness never reconnects by itself
  const showNotice = (kind, message) => setDevNotice({ id: Date.now() + Math.random(), kind, ...message });

  const catalog = useMemo(() => new Map((s.catalog?.items ?? []).map(item => [item.name, item])), [s.catalog]);
  const [dialog, setDialog] = useState(null); // { id, mode: "split" | "give" | "drop", from, name, confirm? }
  const dialogSeq = useRef(0);
  const openDialog = next => { dialogSeq.current += 1; setDialog({ ...next, id: dialogSeq.current }); };
  const menuRef = useRef(null);
  const use = useItemUse({ onNotice: setDevNotice });
  const dnd = useInventoryDnd({
    snapshot: s.snapshot,
    catalog,
    offline,
    secondaryReady: !secondaryClosed,
    onNotice: next => setDevNotice(next ?? { id: Date.now() + Math.random(), cleared: true }),
    onSplit: ({ from, name, confirm }) => openDialog({ mode: "split", from, name, confirm }),
    onActivate: ({ inv, slot, row, def }) => {
      if (inv === "player" && def?.usable) startUse(slot);
      else setDevNotice({ id: Date.now() + Math.random(), kind: "info", text: `Duplo clique em ${def?.label ?? row.name}: sem uso direto (abrir é de outra story).` });
    },
    onMenu: intent => menuRef.current?.openFromKey(intent) === true,
  });
  const menu = useContextMenu(dnd.controller);
  menuRef.current = menu;
  const gridProps = useMemo(() => ({ ...dnd.gridProps, onContextMenu: menu.onContextMenu }), [dnd.gridProps, menu.onContextMenu]);
  const snap = dnd.view;
  const refresh = () => setControls(mockState());
  const rev = snap?.player.rev ?? 0;
  const playerUi = useMemo(() => markUseSlot(dnd.ui.player, use.state), [dnd.ui.player, use.state]);
  const startUse = slot => {
    const row = rowAt(snap, { inv: "player", slot });
    if (!row) return;
    const def = catalog.get(row.name);
    use.request({ slot, rev, name: row.name, label: def?.label ?? "Item desconhecido", image: def?.image });
  };
  useEffect(() => { if (s.closed) setDialog(null); }, [s.closed]);

  const loading = !snap || !s.catalog || forceLoading;
  const newest = devNotice && (!s.notice || devNotice.id > s.notice.id) ? devNotice : s.notice;
  const notice = newest?.cleared ? null : newest;
  // The open key label is the catalog's (ruling 2); the other choices only reproduce multi-word labels, as the game's Key.getLabel can return.
  const openKeyLabel = keyLabelChoice === "catalog" ? s.catalog?.openKeyLabel : "Numpad 1";
  const shortcutLabels = keyLabelChoice === "long" ? { close: "Escape", split: "Left Shift", other: "Left Ctrl" } : undefined;

  const slotOf = name => snap?.player.items.find(row => row.name === name)?.slot;
  const pendingKeys = () => new Set(dnd.controller.getState().pending.flatMap(move => move.keys));
  // «Dividir…» of the menu has no destination: the new stack goes to the first free slot of the same inventory, through the same
  // path as a split drag (the controller then asks for the quantity).
  const splitFromMenu = ref => {
    const inventory = snap[ref.inv];
    const taken = new Set(inventory.items.map(row => row.slot));
    const pending = pendingKeys();
    for (let slot = 1; slot <= inventory.slots; slot += 1) {
      if (taken.has(slot) || pending.has(keyOf({ inv: ref.inv, slot }))) continue;
      if (dnd.controller.grab(ref, "drag", true)) dnd.controller.drop({ inv: ref.inv, slot }, true);
      return;
    }
    showNotice("error", reasonMessage("NO_SPACE"));
  };
  // Drop is a `move` to the ground. The contract only reaches the secondary that is open, so with a stash, bag or search open there
  // is no request for it (open point of STORY-07.05).
  const dropToGround = (from, count, label) => {
    const target = quickTarget({ view: snap, catalog, from, pending: pendingKeys(), secondaryReady: !secondaryClosed });
    if (!target.to) { showNotice("error", target.why); return; }
    request("move", `Largar ${fmtNum(count)} x ${label} no chão`, moveRequest(snap, from, target.to, count));
  };
  // Stand-in for the owner of the menu choices: «Abrir» is another story.
  const onMenuSelect = (entry, ref) => {
    const name = rowAt(snap, ref)?.name;
    if (entry.id === "equip" || entry.id === "unequip") dnd.controller.activate(ref);
    else if (entry.id === "use") startUse(ref.slot);
    else if (entry.id === "action") request("action", entry.label, { slot: ref.slot, actionId: entry.actionId, rev });
    else if (entry.id === "split") splitFromMenu(ref);
    else if (entry.id === "give") openDialog({ mode: "give", from: ref, name });
    else if (entry.id === "drop" && snap.secondary?.kind === "ground") openDialog({ mode: "drop", from: ref, name });
    else if (entry.id === "drop") showNotice("info", { text: "Largar só funciona com o chão à direita (ponto em aberto)." });
    else showNotice("info", { text: `«${entry.label}» é de outra story.` });
  };

  const dialogRow = dialog && snap ? rowAt(snap, dialog.from) : null;
  const dialogCount = dialogRow && dialogRow.name === dialog.name ? dialogRow.count : 0;
  const dialogDef = dialog ? catalog.get(dialog.name) : undefined;
  const closeDialog = () => setDialog(null);
  const dialogView = !dialog || !snap ? null : dialog.mode === "give" ? (
    <GiveDialog
      key={dialog.id}
      slot={dialog.from.slot}
      count={dialogCount}
      def={dialogDef}
      rev={rev}
      distanceCm={s.catalog?.distances?.give}
      sourceKey={keyOf(dialog.from)}
      offline={offline}
      onNotice={({ kind, ...message }) => showNotice(kind, message)}
      onClose={closeDialog}
    />
  ) : (
    <QuantityDialog
      key={dialog.id}
      mode={dialog.mode}
      count={dialogCount}
      def={dialogDef}
      sourceKey={keyOf(dialog.from)}
      offline={offline}
      onConfirm={amount => (dialog.mode === "split" ? dialog.confirm(amount) : dropToGround(dialog.from, amount, dialogDef?.label ?? dialog.name))}
      onClose={closeDialog}
    />
  );
  const act = {
    move: () => { const from = slotOf("moonstone"); if (from) request("move", "Mover pedra-da-lua", { from: { inv: "player", slot: from }, to: { inv: "player", slot: 20 }, count: 1, rev }); },
    drop: () => { const from = slotOf("moonstone"); if (from) request("move", "Largar pedra-da-lua no chão", { from: { inv: "player", slot: from }, to: { inv: "secondary", slot: 10 }, count: 1, rev, toRev: snap.secondary.rev }); },
    equip: () => { const from = slotOf("hat"); if (from) request("move", "Vestir o chapéu", { from: { inv: "player", slot: from }, to: { inv: "equipment", slot: "Head" }, count: 1, rev }); },
    wrong: () => { const from = slotOf("hat"); if (from) request("move", "Vestir o chapéu nas costas", { from: { inv: "player", slot: from }, to: { inv: "equipment", slot: "Back" }, count: 1, rev }); },
    use: () => { const slot = slotOf("potion"); if (slot) startUse(slot); },
    cancel: () => use.cancel(),
    peek: () => request("give:peek", "Procurar o jogador mais próximo"),
    give: () => { const slot = slotOf("feather"); if (slot) request("give", "Dar 1 pena", { slot, count: 1, token: "tk-stale", rev }); },
    action: () => { const slot = slotOf("letter"); if (slot) request("action", "Ler carta", { slot, actionId: "read", rev }); },
    stale: () => { const from = slotOf("moonstone"); if (from) request("move", "Mover com rev antigo", { from: { inv: "player", slot: from }, to: { inv: "player", slot: 21 }, count: 1, rev: rev - 1 }); },
  };

  return (
    <div className="dev-root" lang="pt-PT">
      <div className="dev-world" aria-hidden="true" />
      <InventoryStage
        loading={loading}
        offline={offline}
        retrying={retrying}
        onRetry={retry}
        notice={notice}
        openKeyLabel={openKeyLabel}
        shortcutLabels={shortcutLabels}
        strip={use.state && use.state.phase !== "pending" ? <UseStrip key={use.state.reqId} use={use.state} onCancel={use.cancel} /> : undefined}
        onClose={() => send("close")}
        overlays={snap ? (
          <>
            <Tooltip view={snap} catalog={catalog} offline={offline} suppressed={!!dnd.ghost || dnd.gridProps.carrying || !!menu.menu || !!dialog} />
            <ContextMenu
              menu={menu.menu}
              view={snap}
              catalog={catalog}
              offline={offline}
              using={usingKey(use.state)}
              openKey={s.catalog?.openKey}
              onSelect={onMenuSelect}
              onClose={menu.close}
            />
            {dialogView}
          </>
        ) : null}
        equipment={(
          <Panel
            variant="equipment"
            index={0}
            eyebrow="Vestuário"
            title="Equipamento"
            titleId={EQUIPMENT_TITLE_ID}
            loading={loading}
            foot={<p className="inv-equip__note">Arrasta peças de roupa para as ranhuras.</p>}
          >
            {snap ? <EquipmentGrid equipment={snap.player.equipment} catalog={catalog} ui={dnd.ui.equipment} disabled={offline} onNotice={setDevNotice} {...gridProps} /> : null}
          </Panel>
        )}
        player={(
          <Panel
            index={1}
            eyebrow="Inventário"
            title={snap?.player.label ?? "Inventário"}
            titleId={PLAYER_TITLE_ID}
            icon="bag"
            subtitle={snap ? slotsText(snap.player.items, snap.player.slots) : undefined}
            coins={snap ? snap.player.items.reduce((total, row) => total + (catalog.get(row.name)?.kind === "currency" ? row.count : 0), 0) : 0}
            loading={loading}
            foot={snap ? <WeightMeter weight={carriedWeight(snap.player.items, catalog)} max={snap.player.maxWeight} /> : null}
          >
            {snap ? <ItemGrid inv="player" slots={snap.player.slots} items={snap.player.items} catalog={catalog} ui={playerUi} disabled={offline} {...gridProps} /> : null}
          </Panel>
        )}
        secondary={loading ? (
          <Panel index={2} eyebrow="Chão" titleId={SECONDARY_TITLE_ID} icon="ground" loading />
        ) : snap.secondary ? (
          <SecondaryPanel
            kind={snap.secondary.kind}
            label={snap.secondary.label}
            used={snap.secondary.items.length}
            slots={snap.secondary.slots}
            state={secondaryClosed ? "closed" : "ready"}
            onClose={() => send("secondary:close")}
            onEndSearch={() => send("search:end")}
            onToGround={() => { setSecondaryClosed(false); send("secondary:close"); }}
            foot={<WeightMeter weight={carriedWeight(snap.secondary.items, catalog)} max={snap.secondary.maxWeight} />}
          >
            <ItemGrid inv="secondary" title={snap.secondary.label} slots={snap.secondary.slots} items={snap.secondary.items} catalog={catalog} ui={dnd.ui.secondary} disabled={offline} {...gridProps} />
          </SecondaryPanel>
        ) : null}
      />
      <DragGhost ref={dnd.ghostRef} ghost={dnd.ghost} />
      <SearchedBanner />
      <SearchRequest />
      {s.closed ? <p className="dev-banner dev-closed-flag" role="status">O servidor fechou o inventário.</p> : null}

      <button type="button" className="dev-toggle dev-btn" aria-expanded={panelOpen} onClick={() => setPanelOpen(open => !open)}>{panelOpen ? "Esconder controlos" : "Controlos"}</button>
      <aside className="dev-controls" aria-label="Controlos do servidor simulado" hidden={!panelOpen}>
        <fieldset>
          <legend>Servidor</legend>
          {BEHAVIOURS.map(name => (
            <label key={name}><input type="radio" name="behaviour" checked={controls.behaviour === name} onChange={() => { setBehaviour(name); refresh(); }} /> {BEHAVIOUR_LABELS[name]}</label>
          ))}
          <label>Código da recusa{" "}
            <select value={controls.refuseCode} onChange={event => { setRefuseCode(event.target.value); refresh(); }}>
              {REFUSE_CODES.map(code => <option key={code} value={code}>{code}</option>)}
            </select>
          </label>
          <label>Dar{" "}
            <select value={controls.giveScenario} onChange={event => { setGiveScenario(event.target.value); refresh(); }}>
              {GIVE_SCENARIOS.map(name => <option key={name} value={name}>{GIVE_LABELS[name]}</option>)}
            </select>
          </label>
        </fieldset>
        <fieldset>
          <legend>Pedidos</legend>
          <div className="dev-buttons">
            {Object.entries({ move: "Mover", drop: "Largar", equip: "Vestir", wrong: "Vestir (ranhura errada)", use: "Usar poção", cancel: "Cancelar uso", peek: "Dar: procurar", give: "Dar (token antigo)", action: "Ação extra", stale: "Rev antigo" }).map(([key, label]) => (
              <button key={key} type="button" className="dev-btn" onClick={act[key]}>{label}</button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Painel secundário</legend>
          <div className="dev-buttons">
            {SECONDARY_KINDS_MOCK.map(kind => <button key={kind} type="button" className="dev-btn" onClick={() => { open(kind); refresh(); }}>{kind}</button>)}
            <button type="button" className="dev-btn" onClick={() => serverClose()}>Servidor fecha</button>
            <button type="button" className="dev-btn" onClick={() => { reset(); refresh(); }}>Repor</button>
          </div>
        </fieldset>
        <fieldset>
          <legend>Revista (lado do alvo)</legend>
          <div className="dev-buttons">
            <button type="button" className="dev-btn" onClick={promptSearch}>Pedido de revista</button>
            <button type="button" className="dev-btn" onClick={cancelSearch}>Cancelar pedido</button>
            <button type="button" className="dev-btn" onClick={() => searchedBanner()}>A ser revistado</button>
            {SEARCH_END_REASONS.map(reason => <button key={reason} type="button" className="dev-btn" onClick={() => searchedBanner(reason)}>Fim: {reason}</button>)}
          </div>
        </fieldset>
        <fieldset>
          <legend>Estados do palco</legend>
          <label><input type="checkbox" checked={offline} onChange={event => setOffline(event.target.checked)} /> Sem ligação (só leitura)</label>
          <label><input type="checkbox" checked={secondaryClosed} onChange={event => setSecondaryClosed(event.target.checked)} /> Secundário fechado pelo servidor</label>
          <label><input type="checkbox" checked={forceLoading} onChange={event => setForceLoading(event.target.checked)} /> A carregar (primeira abertura)</label>
          <label>Rótulos das teclas{" "}
            <select value={keyLabelChoice} onChange={event => setKeyLabelChoice(event.target.value)}>
              {Object.entries(KEY_LABEL_CHOICES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <div className="dev-buttons">
            <button type="button" className="dev-btn" onClick={() => showNotice("error", reasonMessage("WEIGHT", { after: fmtKg(31200), max: fmtKg(30000) }))}>Aviso: peso</button>
            <button type="button" className="dev-btn" onClick={() => showNotice("error", reasonMessage("NO_SPACE"))}>Aviso: cheio</button>
            <button type="button" className="dev-btn" onClick={() => showNotice("error", reasonMessage("NO_SPACE", { side: "other" }))}>Aviso: outro lado</button>
            <button type="button" className="dev-btn" onClick={() => showNotice("ok", { text: "Largaste 2 x Pena de fwooper no chão." })}>Aviso: sucesso</button>
            <button type="button" className="dev-btn" onClick={() => showNotice("info", { text: "O jogador aceitou a revista." })}>Aviso: info</button>
          </div>
          {s.catalog ? <p className="dev-sub">Tecla de abrir (catálogo): [{s.catalog.openKeyLabel}] · distâncias (cm): {Object.entries(s.catalog.distances).map(([k, v]) => `${k} ${v}`).join(", ")}</p> : null}
        </fieldset>
        <details>
          <summary>Mensagens ({log.length})</summary>
          <ol className="dev-log">
            {log.map((entry, index) => <li key={index}><b>{entry.direction}</b> {entry.name} <code>{JSON.stringify(entry.payload)}</code></li>)}
          </ol>
        </details>
      </aside>
    </div>
  );
}
