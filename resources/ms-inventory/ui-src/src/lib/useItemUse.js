// React side of the use with a duration (STORY-07.07): joins the use flow and the bridge.
//
//   const use = useItemUse({ onNotice });
//   use.request({ slot, rev, name, label, image })    menu «Usar», double click
//   <InventoryStage strip={use.state && use.state.phase !== "pending" ? <UseStrip key={use.state.reqId} use={use.state} onCancel={use.cancel} /> : undefined} />
//   markUseSlot(ui.player, use.state), usingKey(use.state)   the slot and the context menu
//
// `onNotice(notice)` feeds the footer (second use, refusal, timeout).
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { newReqId, on, onSent, send } from "../bridge.js";
import { createItemUseFlow } from "./itemUseFlow.js";

export function useItemUse({ onNotice }) {
  const latest = useRef(onNotice);
  latest.current = onNotice;
  const [flow] = useState(() => createItemUseFlow({ send, newReqId, notify: notice => latest.current?.(notice) }));
  const state = useSyncExternalStore(flow.subscribe, flow.getState, flow.getState);

  useEffect(() => {
    const off = [on("result", flow.result), on("use:ended", flow.ended), on("closed", flow.clear), onSent(flow.sent)];
    return () => { off.forEach(stop => stop()); flow.clear(); };
  }, [flow]);

  return { state, request: flow.request, cancel: flow.cancel };
}
