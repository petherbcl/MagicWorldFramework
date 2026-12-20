import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import "./stage.css";
import { UiIcon } from "./UiIcon.jsx";
import { on, send } from "../bridge.js";
import { HOOD_TEXT, createHoodFlow, hoodState, isActivationKey } from "../lib/hoodFlow.js";

// Hood toggle of the equipment column (STORY-07.12). Rendered only while a worn piece is `hooded`. The rules are in lib/hoodFlow.js.
//   equipment, catalog   as EquipmentGrid; the shown state comes from the worn rows only
//   disabled             read-only inventory (offline): the banner gives the reason
//   onNotice(notice)     the footer notice, whose sr-only region announces the result
// `aria-disabled` instead of `disabled`, so the button keeps the focus while pending. Texts to be reviewed in STORY-07.10.
export function HoodToggle({ equipment, catalog, loading = false, disabled = false, onNotice }) {
  const latest = useRef(onNotice);
  latest.current = onNotice;
  const [flow] = useState(() => createHoodFlow({ send, notify: notice => latest.current?.(notice) }));
  const pending = useSyncExternalStore(flow.subscribe, flow.isPending, flow.isPending);
  const { shown, up } = hoodState(loading ? null : equipment, catalog);

  useEffect(() => {
    const off = [on("hoodResult", flow.result), on("closed", flow.clear)];
    return () => { off.forEach(stop => stop()); flow.clear(); };
  }, [flow]);
  useEffect(() => { if (shown) flow.observe(up); else flow.clear(); }, [flow, shown, up]);

  if (!shown) return null;
  const blocked = pending || disabled;
  const activate = () => { if (!blocked) flow.toggle(); };
  const onKeyDown = event => {
    if (!isActivationKey(event.key)) return;
    event.preventDefault(); // no second, native click
    if (!event.repeat) activate();
  };

  return (
    <button
      type="button"
      className={`inv-btn inv-btn--secondary inv-hood${pending ? " is-loading" : ""}`}
      aria-pressed={up}
      aria-disabled={blocked ? "true" : undefined}
      aria-busy={pending ? "true" : undefined}
      onClick={activate}
      onKeyDown={onKeyDown}
    >
      <span className="inv-btn__stack">
        <span className="inv-btn__idle">{up ? HOOD_TEXT.lower : HOOD_TEXT.raise}</span>
        <span className="inv-btn__busy"><UiIcon name="spinner" className="inv-spinner" />{HOOD_TEXT.pending}</span>
      </span>
    </button>
  );
}
