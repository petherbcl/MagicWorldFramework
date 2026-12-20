import { memo } from "react";
import "./grid.css";
import { Glyph } from "./SlotGlyphs.jsx";
import { fmtKg } from "../format.js";
import { limitMessage, weightRatio, weightState, weightValueText, WEIGHT_WORDS } from "../slotModel.js";

// Weight meter of handoff 4.2 plus the line under it. `weight` and `max` are grams; `max` null means no limit (the Ground): text only.
//   normal               gold fill
//   >= 90 %              amber fill with wide stripes + the word «Perto do limite» + «Perto do limite. Restam 3,0 kg.»
//   full                 ember fill with fine stripes + the word «Cheio» + «Peso máximo atingido. Larga ou guarda algo ...»
// Colour is never the only cue: word + stripes + text. `role="meter"` carries the same words in aria-valuetext. Worn gear is not part of
// `weight` (the owner sums the inventory rows only, slotModel.carriedWeight). No `style` string: the fill uses a CSS variable set by React.
export const WeightMeter = memo(function WeightMeter({ weight, max, loading = false }) {
  const label = <span className="inv-weight__label"><Glyph name="weight" />Peso</span>;
  if (max == null) {
    return (
      <div className="inv-weight inv-weight--unlimited" data-state="ok">
        <p className="inv-weight__head">{label}<span>{loading ? <span className="inv-weight__skel" style={{ width: "7rem" }} /> : <><span className="inv-weight__value">{fmtKg(weight)}</span> · sem limite</>}</span></p>
      </div>
    );
  }
  const state = loading ? "ok" : weightState(weight, max);
  const message = loading ? null : limitMessage(weight, max);
  return (
    <div>
      <div className={`inv-weight${loading ? " is-loading" : ""}`} data-state={state}>
        <p className="inv-weight__head">
          <span className="inv-weight__label"><Glyph name="weight" />Peso{state !== "ok" ? <span className="inv-weight__state">{WEIGHT_WORDS[state]}</span> : null}</span>
          {loading ? <span className="inv-weight__skel" style={{ width: "7rem" }} /> : <span className="inv-weight__value">{fmtKg(weight)} / {fmtKg(max)}</span>}
        </p>
        <div
          className="inv-weight__track" role="meter" aria-label="Peso" aria-valuemin={0} aria-valuemax={max}
          aria-valuenow={Math.min(weight, max)} aria-valuetext={loading ? "a carregar" : weightValueText(weight, max)}
        >
          <span className="inv-weight__fill" style={{ "--w": loading ? 0 : weightRatio(weight, max) }} />
          <span className="inv-weight__tick" />
        </div>
      </div>
      <p className={`inv-limit${state === "full" ? " inv-limit--full" : ""}`}>
        {message ? <><Glyph name={state === "full" ? "error" : "warn"} /><span><strong>{message.lead}</strong> {message.text}</span></> : null}
      </p>
    </div>
  );
});
