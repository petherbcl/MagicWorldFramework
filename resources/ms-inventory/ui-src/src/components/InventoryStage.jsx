import { useEffect, useId, useState } from "react";
import "./stage.css";
import { FooterHints } from "./FooterHints.jsx";
import { Notice, OfflineBanner } from "./Notice.jsx";
import { PLAYER_TITLE_ID } from "./Panel.jsx";
import { UiIcon } from "./UiIcon.jsx";

// The inventory stage (handoff 2, 4.1, 4.13, 4.15; plan TASK-18): a decorative scrim, three opaque columns (equipment | player |
// secondary), the offline banner above them and the footer (shortcuts or use strip | notice zone | X button) below.
//
// This component is layout and global state only; it holds no inventory data. The columns are passed as nodes (Panel / SecondaryPanel
// with the grids of STORY-07.03 inside), and everything the stage shows comes in as props:
//   equipment, player, secondary   the three columns, in this order (Panel `index` 0, 1, 2 drives the entrance stagger)
//   loading                        first open: the dialog is aria-busy (the panels draw their own skeletons)
//   offline, retrying, onRetry     the read-only banner and its «Tentar de novo» button (the grids are told `offline` by their owner)
//   notice                         the footer notice, see Notice.jsx
//   openKeyLabel, shortcutLabels   the open key label of the catalog payload (never a constant here) and optional label overrides
//   strip                          while given, replaces the shortcut list in the footer (the use strip of STORY-07.07)
//   onClose                        the X button; it is never disabled, leaving is always possible
//   overlays                       the floating surfaces (tooltip, context menu): inside the aria-modal dialog so they are read
//   closing                        adds the 150 ms exit fade (the owner unmounts the stage when it ends)
//
// The entrance (scrim fade + columns rising, staggered) is CSS and plays when the stage mounts, that is once per open; the no-enter class
// then switches it off so nothing replays if a column is remounted later. Reduced motion removes it (stage.css).
const ENTRANCE_DONE_MS = 400;

export function InventoryStage({
  equipment, player, secondary,
  loading = false,
  offline = false, retrying = false, onRetry,
  notice,
  openKeyLabel, shortcutLabels,
  strip,
  onClose,
  closing = false,
  overlays,
}) {
  const descriptionId = useId();
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setEntered(true), ENTRANCE_DONE_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className={`inv-stage${closing ? " is-closing" : ""}`}>
      <div
        className={`inv-layout${entered ? " no-enter" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={PLAYER_TITLE_ID}
        aria-describedby={descriptionId}
        aria-busy={loading ? "true" : undefined}
      >
        <p className="sr-only" id={descriptionId}>
          Inventário aberto. Setas para navegar nos slots, Enter para ações, Espaço para pegar e pousar, Escape para fechar.
        </p>
        <div className="inv-banner-wrap">
          {offline ? <OfflineBanner retrying={retrying} onRetry={onRetry} /> : null}
        </div>
        {equipment}
        {player}
        {secondary}
        <footer className="inv-footer" data-using={strip ? "true" : undefined}>
          <div className="inv-footer__lead">
            {strip ?? <FooterHints openKeyLabel={openKeyLabel} labels={shortcutLabels} />}
          </div>
          <Notice notice={notice} />
          <button type="button" className="inv-close" aria-label="Fechar inventário" onClick={onClose}>
            <UiIcon name="close" />
          </button>
        </footer>
        {overlays}
      </div>
    </div>
  );
}
