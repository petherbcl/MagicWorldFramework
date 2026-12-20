import { useEffect, useState, useSyncExternalStore } from "react";
import "./overlays.css";
import { UiIcon } from "./UiIcon.jsx";
import { on } from "../bridge.js";
import { createBannerFlow } from "../lib/searchOverlayFlow.js";

// The "being searched" banner (handoff 4.12, revision 2; plan TASK-24). State only: no button, no key hint, and it never takes the
// mouse (pointer-events: none), because the searched player cannot end the search (D23). Same view as the inventory (P16); it
// subscribes to its own message, so the owner only mounts it, before it sends "ready".
// The role="status" region stays mounted while empty, so the text that appears in it is announced.
export function SearchedBanner() {
  const [flow] = useState(() => createBannerFlow());
  const banner = useSyncExternalStore(flow.subscribe, flow.getState, flow.getState);

  useEffect(() => {
    const off = on("searched", flow.searched);
    return () => { off(); flow.clear(); };
  }, [flow]);

  return (
    <div className="inv-overlay inv-overlay--banner" role="status">
      {banner ? (
        <div className={`inv-card inv-searched${banner.leaving ? " is-leaving" : ""}`} data-state={banner.active ? "active" : "ended"}>
          <UiIcon name={banner.active ? "eye" : "info"} />
          <p>{banner.text}</p>
        </div>
      ) : null}
    </div>
  );
}
