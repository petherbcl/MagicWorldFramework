import { InfoIcon } from "../icons/InfoIcons.jsx";
import { formatClock } from "../lib/clock.mjs";
import { describeHealth } from "../lib/healthState.mjs";
import { fmtNum } from "../lib/money.mjs";
import { HealthMeter } from "./HealthMeter.jsx";
import { InfoBlock } from "./InfoBlock.jsx";
import { Skeleton, Unavailable } from "./KeyValue.jsx";

// `state.vitals.clock` is already a "HH:MM" string (normalizeState); it is shown as is, never with a date.
function Tile({ icon, label, children }) {
  return (
    <div className="menu-tile">
      <p className="menu-tile__label"><InfoIcon name={icon} />{label}</p>
      {children}
    </div>
  );
}

const Dash = () => <p className="menu-tile__value"><Unavailable /></p>;

/**
 * "Estado" block (handoff 7.2): three tiles, Vida, Dinheiro and Hora do mundo. Loading: skeletons (no phrase). Error: "—" in
 * every tile. Ready: health reading (6 states, or "Sem leitura ainda"), money with hard-space thousands or "Sem economia", and
 * the world time as `HH:MM` only (no date line). The tiles never disappear, so the grid does not jump.
 */
export function StateBlock({ state, index = 3 }) {
  const loading = state.load === "loading";
  const error = state.load === "error";
  const { health, money, clock } = state.vitals;

  let healthIcon = "heart";
  let healthBody;
  let moneyBody;
  let clockBody;
  if (loading) {
    healthBody = <><Skeleton size="m value" /><Skeleton size="bar" /></>;
    moneyBody = <Skeleton size="m value" />;
    clockBody = <Skeleton size="s value" />;
  } else if (error) {
    healthBody = <Dash />;
    moneyBody = <Dash />;
    clockBody = <Dash />;
  } else {
    const view = describeHealth(health);
    if (view.meter) healthIcon = view.icon;
    healthBody = <HealthMeter health={health} />;
    moneyBody = money === null
      ? (
        <>
          <p className="menu-tile__value menu-empty" aria-hidden="true">—</p>
          <p className="sr-only">Sem economia ligada.</p>
          <p className="menu-tile__sub">Sem economia</p>
        </>
      )
      : <p className="menu-tile__value">{fmtNum(money)} <small>Galeões</small></p>;
    // Defensive: the normalised clock is a string, but a raw `{ h, m }` is formatted too (never a date).
    const text = typeof clock === "string" ? clock : formatClock(clock);
    clockBody = text === null ? <Dash /> : <p className="menu-tile__value"><time dateTime={text}>{text}</time></p>;
  }
  return (
    <InfoBlock id="menu-b-state" title="Estado" index={index} wide busy={loading}>
      <div className="menu-tiles">
        <Tile icon={healthIcon} label="Vida">{healthBody}</Tile>
        <Tile icon="coin" label="Dinheiro">{moneyBody}</Tile>
        <Tile icon="clock" label="Hora do mundo">{clockBody}</Tile>
      </div>
    </InfoBlock>
  );
}
