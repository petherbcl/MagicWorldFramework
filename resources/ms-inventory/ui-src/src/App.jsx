import { Suspense, lazy } from "react";
import PageStage from "./components/PageStage.jsx";

// Root of the inventory page. The game build renders the real page (components/PageStage.jsx, STORY-07.09). `dev:ui` renders the harness
// stage of src/dev/ against the mocked server instead; the harness is behind import.meta.env.DEV, so neither it nor the mocked server nor
// its CSS reaches client/ui/. "ready" (what tells the client script that React mounted, so it can send the buffered events) is sent by the
// stage itself, after it subscribed: Web.emit before that point is lost.
// dev:ui only: `?view=grids` opens the slot / grid / weight harness of STORY-07.03, `?view=page` the real page against the mocked server.
const view = import.meta.env.DEV ? new URLSearchParams(window.location.search).get("view") : null;
const DevStage = import.meta.env.DEV ? lazy(() => import("./dev/DevStage.jsx")) : null;
const GridShowcase = import.meta.env.DEV ? lazy(() => import("./dev/SlotShowcase.jsx")) : null;

export function App() {
  const View = !import.meta.env.DEV || view === "page" ? PageStage : view === "grids" ? GridShowcase : DevStage;
  return <Suspense fallback={null}><View /></Suspense>;
}
