import { formatMinutes } from "../lib/duration.mjs";
import { formatLastSession } from "../lib/lastSession.mjs";
import { InfoBlock } from "./InfoBlock.jsx";
import { Skeleton, Unavailable } from "./KeyValue.jsx";
import { StatList } from "./StatList.jsx";

/**
 * "Tempo de jogo" block (handoff 7.3): total and this session ("128 h 42 min"), and "Última sessão" only when the state
 * carries one (no previous session: the row is hidden and the grid reflows). Loading: skeleton for each row. Error: "—".
 * `state.lastSession` is an ISO instant or `null`; an unformattable one hides the row.
 */
export function PlaytimeBlock({ state, index = 4 }) {
  const loading = state.load === "loading";
  const error = state.load === "error";
  const playtime = state.playtime;

  let items;
  if (loading) {
    items = [
      { id: "total", label: "Tempo de jogo total", value: <Skeleton size="m" /> },
      { id: "session", label: "Esta sessão", value: <Skeleton size="m" /> },
      { id: "lastSession", label: "Última sessão", value: <Skeleton size="m" /> },
    ];
  } else if (error) {
    items = [
      { id: "total", label: "Tempo de jogo total", value: <Unavailable /> },
      { id: "session", label: "Esta sessão", value: <Unavailable /> },
      { id: "lastSession", label: "Última sessão", value: <Unavailable /> },
    ];
  } else {
    const total = playtime === null ? null : formatMinutes(playtime.totalMinutes);
    const session = playtime === null ? null : formatMinutes(playtime.sessionMinutes);
    items = [
      { id: "total", label: "Tempo de jogo total", value: total ?? <Unavailable /> },
      { id: "session", label: "Esta sessão", value: session ?? <Unavailable /> },
    ];
    const last = formatLastSession(state.lastSession);
    if (last !== null) items.push({ id: "lastSession", label: "Última sessão", value: last, small: true });
  }
  return (
    <InfoBlock id="menu-b-play" title="Tempo de jogo" index={index} wide busy={loading}>
      <StatList items={items} />
    </InfoBlock>
  );
}
