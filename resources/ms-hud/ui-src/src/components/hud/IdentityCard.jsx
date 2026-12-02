import { HudWidget } from "./HudWidget.jsx";
import { houseInfo } from "./houses.js";

/**
 * Identity card: house crest (decorative), name on one line with an ellipsis, house label, optional role badge.
 * Not interactive. `identity` = { name, house, role | null }; without it the widget is not shown.
 */
export function IdentityCard({ identity, off = false }) {
  const house = houseInfo(identity?.house);
  return (
    <HudWidget id="identity" visible={identity != null && !off}>
      <section className="hud-card hud-identity" data-house={house.key} aria-label="Personagem">
        <img className="hud-identity__crest" src={house.crest} alt="" width="128" height="128" draggable="false" />
        <div className="hud-identity__body">
          <p className="hud-identity__name">{identity?.name ?? ""}</p>
          <p className="hud-identity__meta">
            <span>{house.label}</span>
            {identity?.role ? <span className="hud-role">{identity.role}</span> : null}
          </p>
        </div>
      </section>
    </HudWidget>
  );
}
