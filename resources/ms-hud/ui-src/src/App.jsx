import { HealthBar } from "./components/hud/HealthBar.jsx";
import { HudFrame } from "./components/hud/HudFrame.jsx";
import { IdentityCard } from "./components/hud/IdentityCard.jsx";
import { MoneyWidget } from "./components/hud/MoneyWidget.jsx";
import { WorldClock } from "./components/hud/WorldClock.jsx";
import { useHudState } from "./useHudState.js";
import { ToastStack } from "./components/toasts/ToastStack.jsx";
import { EditLayer } from "./components/edit/EditLayer.jsx";

// Root of the HUD page. All state lives in useHudState (script -> page events, validated). The widgets read
// `draftLayout ?? layout`: the editor previews a draft live, and everyone falls back to the saved layout when it is null.
// The frame hides EVERYTHING when `hidden` (U22); only the hint and the toggle region sit outside the hidden subtree.
export function App() {
  const { phase, entering, identity, health, clock, money, hiddenWidgets, layout, draftLayout, setDraftLayout, labels, hidden, hint, toggleText } = useHudState();
  const frameState = phase === "pre" ? "pre" : phase === "closed" ? "closed" : hidden ? "hidden" : "shown";
  const live = phase !== "pre"; // the widgets exist from the first `open` on (kept while the exit fade runs)

  return (
    <>
      <HudFrame layout={draftLayout ?? layout} state={frameState} entering={entering} hint={hint} toggleText={toggleText}>
        {live ? (
          <>
            <IdentityCard identity={identity} off={hiddenWidgets.includes("identity")} />
            <HealthBar health={health} hidden={hidden} />
            <WorldClock clock={clock} off={hiddenWidgets.includes("clock")} hidden={hidden} />
            <MoneyWidget amount={money} off={hiddenWidgets.includes("money")} hidden={hidden} />
            {/* The stack places itself from the layout; it gets the draft so the editor previews it live. It sits inside the
                frame, so it hides with the rest (U22/U23). */}
            <ToastStack layout={draftLayout ?? layout} />

          </>
        ) : null}
      </HudFrame>
      <EditLayer savedLayout={layout} onDraft={setDraftLayout}
        unfed={money === null ? ["money"] : undefined} editKeyLabel={labels?.edit ?? undefined} />
    </>
  );
}
