import { reasonMessage } from "../reasons.js";
import { fmtNum } from "../format.js";
import { UiIcon } from "./UiIcon.jsx";

// Panels of the stage (handoff 4.1 to 4.4). `Panel` is the opaque column with its header (icon roundel, eyebrow, title, subtitle, side
// slot), a vertical scroll body and an optional foot (the weight meter of STORY-07.03). The grids themselves are children.
// `SecondaryPanel` adds the texts of the secondary variants (handoff 4.3) and the closed-by-the-server block.

export const EQUIPMENT_TITLE_ID = "inv-title-equipment";
export const PLAYER_TITLE_ID = "inv-title-player";
export const SECONDARY_TITLE_ID = "inv-title-secondary";

// `index` is the column's place in the entrance (0, 1, 2): the stagger of the stage animation.
export function Panel({ variant, eyebrow, title, titleId, subtitle, icon, side, coins, foot, loading = false, busy = false, index = 0, children }) {
  const classes = ["inv-col", "inv-panel", variant === "equipment" ? "inv-equip" : ""].filter(Boolean).join(" ");
  return (
    <section className={classes} style={{ "--i": index }} aria-labelledby={titleId} aria-busy={loading || busy ? "true" : undefined}>
      <header className="inv-head">
        {icon ? <span className="inv-head__icon"><UiIcon name={icon} /></span> : null}
        <div>
          <p className="inv-eyebrow">{eyebrow}</p>
          <h2 className="inv-title" id={titleId}>
            {loading ? <><span className="inv-skel inv-skel--title" aria-hidden="true" /><span className="sr-only">A carregar…</span></> : title}
          </h2>
          {subtitle != null || loading ? <p className="inv-sub inv-count">{loading ? "A carregar…" : subtitle}</p> : null}
        </div>
        {coins !== undefined || side ? (
          <div className="inv-head__side">
            {coins !== undefined ? <Coins amount={coins} loading={loading} /> : null}
            {side}
          </div>
        ) : null}
      </header>
      <div className="inv-body">{children}</div>
      {foot ?? null}
    </section>
  );
}

// Galleons (handoff 4.2): icon + number + the word, never colour alone. `amount` is the sum of the currency items, computed by the caller.
function Coins({ amount, loading }) {
  return (
    <p className="inv-coins" aria-busy={loading ? "true" : undefined}>
      <span className="inv-coins__value">
        <UiIcon name="coin" />
        {loading ? <span className="inv-skel inv-skel--coins" aria-hidden="true" /> : fmtNum(amount)}
      </span>
      <span className="inv-coins__label">Galeões</span>
    </p>
  );
}

const SECONDARY_HEADINGS = Object.freeze({
  ground: { icon: "ground", eyebrow: "Chão", title: "Chão", subtitle: "Itens à tua volta. Larga aqui para os deixar no chão.", button: null },
  stash: { icon: "chest", eyebrow: "Baú", title: null, subtitle: null, button: { label: "Fechar", aria: "Fechar baú e ver o chão" } },
  container: { icon: "backpack", eyebrow: "Mochila", title: null, subtitle: null, button: { label: "Fechar", aria: "Fechar mochila e ver o chão" } },
  search: { icon: "search", eyebrow: "Revista", title: "Revistar", subtitle: "Jogador mais próximo", button: { label: "Terminar revista", aria: null } },
});

// Header texts of the secondary kinds (handoff 4.3 table). `label` is the stash / container name sent by the server (a search never shows
// an identity, so its title is fixed). Unknown kinds fall back to the Ground, which is always a valid secondary.
export function secondaryHeading(kind, { label, used, slots, state = "ready" }) {
  const base = Object.prototype.hasOwnProperty.call(SECONDARY_HEADINGS, kind) ? SECONDARY_HEADINGS[kind] : SECONDARY_HEADINGS.ground;
  const count = `${fmtNum(used)} de ${fmtNum(slots)} slots ocupados`;
  let subtitle = base.subtitle === null ? count : base.subtitle;
  if (kind === "search") subtitle = `${base.subtitle} · ${count}`;
  if (state === "loading") subtitle = `A abrir ${base.eyebrow.toLowerCase()}…`;
  if (state === "closed") subtitle = "Fechado pelo servidor";
  return { icon: base.icon, eyebrow: base.eyebrow, title: base.title ?? label ?? base.eyebrow, subtitle, button: state === "closed" ? null : base.button };
}

// The block that replaces a secondary grid when the server closed it (handoff 4.3, texts of CLOSED_PANEL in reasons.js). `onToGround` is
// the «Ver o chão» action (the page sends "secondary:close", the server answers with the Ground).
export function PanelClosed({ kind, onToGround }) {
  const message = reasonMessage("CLOSED", { kind });
  return (
    <div className="inv-closed" role="status">
      <UiIcon name="lock" className="inv-closed__icon" />
      <h3>{message.title ?? message.lead}</h3>
      <p>{message.text}</p>
      <button type="button" className="inv-btn inv-btn--secondary" onClick={onToGround}>
        <UiIcon name="ground" />Ver o chão
      </button>
    </div>
  );
}

// state: "ready" | "loading" | "closed". Children are the grid (and, below it, `foot` the weight meter); they are not rendered while the
// server has the secondary closed. Handlers: onClose (stash / backpack, back to the Ground), onEndSearch (the searcher's own button),
// onToGround («Ver o chão» of the closed block).
export function SecondaryPanel({ kind, label, used = 0, slots = 0, state = "ready", index = 2, onClose, onEndSearch, onToGround, foot, children }) {
  const heading = secondaryHeading(kind, { label, used, slots, state });
  const button = heading.button && (
    <button
      type="button"
      className="inv-btn inv-btn--secondary"
      aria-label={heading.button.aria ?? undefined}
      onClick={kind === "search" ? onEndSearch : onClose}
    >
      {heading.button.label}
    </button>
  );
  const showHint = kind === "ground" && state === "ready" && used === 0;
  return (
    <Panel
      index={index}
      titleId={SECONDARY_TITLE_ID}
      icon={heading.icon}
      eyebrow={heading.eyebrow}
      title={heading.title}
      subtitle={heading.subtitle}
      side={button}
      busy={state === "loading"}
      foot={state === "closed" ? null : foot}
    >
      {state === "closed" ? <PanelClosed kind={kind} onToGround={onToGround} /> : (
        <>
          {showHint ? <p className="inv-ground-hint">Não há nada no chão à tua volta.</p> : null}
          {children}
        </>
      )}
    </Panel>
  );
}
