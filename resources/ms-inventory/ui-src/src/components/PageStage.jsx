import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ContextMenu } from "./ContextMenu.jsx";
import { DragGhost } from "./DragGhost.jsx";
import { EquipmentGrid } from "./EquipmentGrid.jsx";
import { GiveDialog } from "./GiveDialog.jsx";
import { InventoryStage } from "./InventoryStage.jsx";
import { ItemGrid } from "./ItemGrid.jsx";
import { EQUIPMENT_TITLE_ID, PLAYER_TITLE_ID, Panel, SECONDARY_TITLE_ID, SecondaryPanel } from "./Panel.jsx";
import { QuantityDialog } from "./QuantityDialog.jsx";
import { SearchRequest } from "./SearchRequest.jsx";
import { SearchedBanner } from "./SearchedBanner.jsx";
import { Tooltip } from "./Tooltip.jsx";
import { UseStrip } from "./UseStrip.jsx";
import { WeightMeter } from "./WeightMeter.jsx";
import { newReqId, on, onSent, send } from "../bridge.js";
import { cellOf } from "../lib/dnd.js";
import { markUseSlot, usingKey } from "../lib/itemUseFlow.js";
import { keyOf, rowAt } from "../lib/moveRules.js";
import { closeKeyAction } from "../lib/pageKeys.js";
import { createPageStore } from "../lib/pageStore.js";
import { useContextMenu } from "../lib/useContextMenu.js";
import { useInventoryDnd } from "../lib/useInventoryDnd.js";
import { useItemUse } from "../lib/useItemUse.js";
import { carriedWeight, slotsText } from "../slotModel.js";

// The real page (STORY-07.09): the state of lib/pageStore.js drawn with the components of the earlier stories. The consent card and the
// "being searched" banner are always mounted; the inventory is mounted per opening, so a closed inventory leaves no pending UI behind.
// There is no authority here and no call to the HUD: every action is a request and the server decides.

// pt-PT text written by the developer, to be reviewed in STORY-07.10. «Abrir» a backpack and «Largar» have their own messages (STORY-04.12,
// "container:open" and "drop" in contract.js); only a backpack lying in the right-hand panel cannot be opened from there.
const NOTICES = Object.freeze({
  backpackElsewhere: "Passa primeiro a mochila para o teu inventário.",
});
const noticeId = () => Date.now() + Math.random();

export default function PageStage() {
  const [store] = useState(() => createPageStore({ send, newReqId }));
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const lastSlot = useRef(null); // the last active slot of the player grid, kept across openings (handoff 9)

  // "ready" goes out last: the effects of the overlays below (children) ran before this one, so no message of the script is lost.
  useEffect(() => {
    const off = [
      on("catalog", store.catalog), on("opened", store.opened), on("update", store.update), on("closed", store.close),
      on("offline", store.offline), on("received", store.received), on("result", store.result), onSent(store.sent),
    ];
    send("ready");
    return () => { off.forEach(stop => stop()); store.dispose(); };
  }, [store]);

  return (
    <>
      {state.snapshot ? <Inventory key={state.session} store={store} state={state} lastSlot={lastSlot} /> : null}
      <SearchedBanner />
      <SearchRequest />
    </>
  );
}

function Inventory({ store, state, lastSlot }) {
  const { offline, closing, secondaryClosed } = state;
  const catalog = useMemo(() => new Map((state.catalog?.items ?? []).map(item => [item.name, item])), [state.catalog]);
  const [dialog, setDialog] = useState(null); // { id, mode: "split" | "give" | "drop", from, name, confirm? }
  const dialogSeq = useRef(0);
  const openDialog = next => { dialogSeq.current += 1; setDialog({ ...next, id: dialogSeq.current }); };
  const info = text => store.setNotice({ id: noticeId(), kind: "info", text });

  const menuRef = useRef(null);
  const use = useItemUse({ onNotice: store.setNotice });
  const dnd = useInventoryDnd({
    snapshot: state.snapshot,
    catalog,
    offline,
    secondaryReady: !secondaryClosed,
    onNotice: store.setNotice,
    onSplit: ({ from, name, confirm }) => openDialog({ mode: "split", from, name, confirm }),
    onActivate: ({ inv, slot, def }) => {
      if (inv === "player" && def?.usable) startUse(slot);
      else if (def?.kind === "container") { if (inv === "player") openBackpack(slot); else info(NOTICES.backpackElsewhere); }
    },
    onMenu: intent => menuRef.current?.openFromKey(intent) === true,
  });
  const menu = useContextMenu(dnd.controller);
  menuRef.current = menu;
  const gridProps = useMemo(() => ({ ...dnd.gridProps, onContextMenu: menu.onContextMenu }), [dnd.gridProps, menu.onContextMenu]);
  const snap = dnd.view;
  const rev = snap.player.rev;
  const playerUi = useMemo(() => markUseSlot(dnd.ui.player, use.state), [dnd.ui.player, use.state]);

  // «Abrir» on a backpack of the player's own grid: the server makes it the right-hand panel (the answer only matters when it refuses).
  function openBackpack(slot) { store.request("container:open", { slot, rev }); }
  // «Largar»: onto the open Ground by the move (the Ground is a drop slot grid), otherwise (a stash, a backpack or a search is open) by the
  // "drop" message, which creates a new drop and leaves the panel as it is.
  const dropFrom = (from, amount) => (snap.secondary?.kind === "ground"
    ? dnd.controller.dropToGround(from, amount)
    : store.request("drop", { slot: from.slot, count: amount, rev }));

  function startUse(slot) {
    const row = rowAt(snap, { inv: "player", slot });
    if (!row) return;
    const def = catalog.get(row.name);
    use.request({ slot, rev, name: row.name, label: def?.label ?? "Item desconhecido", image: def?.image });
  }

  const onMenuSelect = (entry, ref) => {
    const name = rowAt(snap, ref)?.name;
    if (entry.id === "equip" || entry.id === "unequip") dnd.controller.activate(ref);
    else if (entry.id === "use") startUse(ref.slot);
    else if (entry.id === "action") store.request("action", { slot: ref.slot, actionId: entry.actionId, rev });
    else if (entry.id === "split") dnd.controller.splitFrom(ref);
    else if (entry.id === "give") openDialog({ mode: "give", from: ref, name });
    else if (entry.id === "drop") openDialog({ mode: "drop", from: ref, name });
    else if (entry.id === "open") { if (ref.inv === "player") openBackpack(ref.slot); else info(NOTICES.backpackElsewhere); }
  };

  // Closing (server or page): whatever was pending is dropped now, the fade then unmounts the rest.
  useEffect(() => {
    if (!closing) return;
    setDialog(null);
    menu.close();
    dnd.controller.clear();
  }, [closing]);

  // Escape closes the top level, the open key closes everything (the page has the focus, so Key.bind does not fire).
  const openKey = state.catalog?.openKey;
  const hasDialog = !!dialog;
  const hasMenu = !!menu.menu;
  useEffect(() => {
    if (closing) return undefined;
    const onKey = event => {
      const action = closeKeyAction(event, { openKey, dialog: hasDialog, menu: hasMenu });
      if (!action) return;
      event.preventDefault();
      if (action === "dialog") setDialog(null);
      else if (action === "menu") menu.close();
      else send("close");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closing, openKey, hasDialog, hasMenu, menu.close]);

  // Opening focuses the last active slot of the player grid, unless the consent card holds the focus.
  const playerGrid = useRef(null);
  const loading = !state.catalog;
  useEffect(() => {
    const remember = event => { const cell = cellOf(event.target); if (cell?.inv === "player") lastSlot.current = cell.key; };
    document.addEventListener("focusin", remember);
    return () => document.removeEventListener("focusin", remember);
  }, [lastSlot]);
  useEffect(() => {
    if (loading || document.activeElement?.closest?.(".inv-consent-layer")) return;
    if (!playerGrid.current?.focus(lastSlot.current ?? undefined)) playerGrid.current?.focus();
  }, [loading, lastSlot]);

  const dialogRow = dialog ? rowAt(snap, dialog.from) : null;
  const dialogCount = dialogRow && dialogRow.name === dialog.name ? dialogRow.count : 0;
  const dialogDef = dialog ? catalog.get(dialog.name) : undefined;
  const closeDialog = () => setDialog(null);
  const dialogView = !dialog ? null : dialog.mode === "give" ? (
    <GiveDialog
      key={dialog.id}
      slot={dialog.from.slot}
      count={dialogCount}
      def={dialogDef}
      rev={rev}
      distanceCm={state.catalog?.distances?.give}
      sourceKey={keyOf(dialog.from)}
      offline={offline}
      onNotice={({ kind, ...message }) => store.setNotice({ ...message, kind, id: noticeId() })}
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
      onConfirm={amount => (dialog.mode === "split" ? dialog.confirm(amount) : dropFrom(dialog.from, amount))}
      onClose={closeDialog}
    />
  );

  return (
    <>
      <InventoryStage
        loading={loading}
        closing={closing}
        offline={offline}
        retrying={state.retrying}
        onRetry={store.retry}
        notice={state.notice}
        openKeyLabel={state.catalog?.openKeyLabel}
        strip={use.state && use.state.phase !== "pending" ? <UseStrip key={use.state.reqId} use={use.state} onCancel={use.cancel} /> : undefined}
        onClose={() => send("close")}
        overlays={closing ? null : (
          <>
            <Tooltip view={snap} catalog={catalog} offline={offline} suppressed={!!dnd.ghost || dnd.gridProps.carrying || hasMenu || hasDialog} />
            <ContextMenu
              menu={menu.menu}
              view={snap}
              catalog={catalog}
              offline={offline}
              using={usingKey(use.state)}
              openKey={openKey}
              onSelect={onMenuSelect}
              onClose={menu.close}
            />
            {dialogView}
          </>
        )}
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
            <EquipmentGrid equipment={snap.player.equipment} catalog={catalog} ui={dnd.ui.equipment} loading={loading} disabled={offline} onNotice={store.setNotice} {...gridProps} />
          </Panel>
        )}
        player={(
          <Panel
            index={1}
            eyebrow="Inventário"
            title={snap.player.label ?? "Inventário"}
            titleId={PLAYER_TITLE_ID}
            icon="bag"
            subtitle={slotsText(snap.player.items, snap.player.slots)}
            coins={snap.player.items.reduce((total, row) => total + (catalog.get(row.name)?.kind === "currency" ? row.count : 0), 0)}
            loading={loading}
            foot={<WeightMeter weight={carriedWeight(snap.player.items, catalog)} max={snap.player.maxWeight} />}
          >
            <ItemGrid ref={playerGrid} inv="player" slots={snap.player.slots} items={snap.player.items} catalog={catalog} ui={playerUi} loading={loading} disabled={offline} {...gridProps} />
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
            onToGround={() => send("secondary:close")}
            foot={<WeightMeter weight={carriedWeight(snap.secondary.items, catalog)} max={snap.secondary.maxWeight} />}
          >
            <ItemGrid inv="secondary" title={snap.secondary.label} slots={snap.secondary.slots} items={snap.secondary.items} catalog={catalog} ui={dnd.ui.secondary} disabled={offline} {...gridProps} />
          </SecondaryPanel>
        ) : null}
      />
      <DragGhost ref={dnd.ghostRef} ghost={closing ? null : dnd.ghost} />
    </>
  );
}
