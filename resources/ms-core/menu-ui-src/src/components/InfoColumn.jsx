import { AccountBlock } from "./AccountBlock.jsx";
import { CharacterBlock } from "./CharacterBlock.jsx";
import { ErrorBanner } from "./ErrorBanner.jsx";
import { PlaytimeBlock } from "./PlaytimeBlock.jsx";
import { StateBlock } from "./StateBlock.jsx";
import "./info.css";

/**
 * Information column (handoff 2): error banner (only when `state.load` is "error"), then Personagem + Conta, Estado (full
 * width) and Tempo de jogo (full width). `state` is the NORMALISED state (`normalizeState`). `retrying` and `onRetry` belong to
 * the owner of the page state (the banner only reports the click). `enter` false suppresses the entrance (a data refresh must
 * not replay it). The column never contains the avatar hole.
 */
export function InfoColumn({ state, retrying = false, onRetry, enter = true }) {
  return (
    <div className={enter ? "menu-info" : "menu-info no-enter"}>
      {state.load === "error" ? <ErrorBanner retrying={retrying} onRetry={onRetry} /> : null}
      <CharacterBlock state={state} />
      <AccountBlock state={state} />
      <StateBlock state={state} />
      <PlaytimeBlock state={state} />
    </div>
  );
}
