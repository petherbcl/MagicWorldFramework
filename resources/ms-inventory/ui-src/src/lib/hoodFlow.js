// Hood toggle rules (STORY-07.12, plan 4.13 ruling 3). Pure module (no window): tools/check.mjs drives it with fake timers.
// The hood is one character-level state. The page never holds it: the shown state is what the worn rows say (server `opened` / `update`).
// A request goes `hood { up }` -> `hoodResult { ok }` (LocalPlayer.setHood in the client script) -> a server `update` with the new state.
// While it waits the toggle is pending; with no answer, or no report within the move timeout after `ok`, it settles on the rows as they are.
import { GEAR_SLOT_ORDER } from "../contract.js";
import { TIMEOUT_MESSAGE } from "../reasons.js";
import { PENDING_TIMEOUT_MS } from "../tokens.js";

// pt-PT texts, to be reviewed in STORY-07.10.
export const HOOD_TEXT = Object.freeze({
  raise: "Levantar capuz",
  lower: "Baixar capuz",
  pending: "A mudar o capuz…",
  raised: "Capuz: levantado.",
  lowered: "Capuz: baixado.",
  failed: "Não foi possível mudar o capuz.",
});

// { shown, up }: shown when a worn piece is `hooded` in the catalog; up when any worn hooded row says so.
export function hoodState(equipment, catalog) {
  const hooded = GEAR_SLOT_ORDER
    .map(slot => (equipment && Object.hasOwn(equipment, slot) ? equipment[slot] : null))
    .filter(piece => piece && catalog.get(piece.name)?.hooded === true);
  return { shown: hooded.length > 0, up: hooded.some(piece => piece.metadata?.gear?.hoodUp === true) };
}

// Keys that activate the toggle, from `event.key` (the physical code arrives empty in this CEF, ruling 4.13-8).
export const isActivationKey = key => key === "Enter" || key === " ";

export function createHoodFlow({
  send, notify,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer),
}) {
  let up = false;     // the state the worn rows show
  let waiting = null; // { target, accepted, timer }
  let noticeSeq = 0;
  const listeners = new Set();

  const publish = () => { for (const listener of listeners) listener(); };
  const tell = (kind, message) => { noticeSeq += 1; notify({ ...message, kind, id: now() + noticeSeq / 1000 }); };
  const release = () => { clearTimer(waiting.timer); waiting = null; publish(); };
  const succeed = () => { const raised = waiting.target; release(); tell("ok", { text: raised ? HOOD_TEXT.raised : HOOD_TEXT.lowered }); };
  const arm = () => setTimer(() => { release(); tell("error", TIMEOUT_MESSAGE); }, PENDING_TIMEOUT_MS);

  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isPending: () => waiting !== null,

    toggle() {
      if (waiting) return false;
      waiting = { target: !up, accepted: false, timer: arm() };
      publish();
      send("hood", { up: waiting.target });
      return true;
    },

    // `hoodResult`: the boolean of setHood. A late one (nothing waiting) is ignored.
    result(payload) {
      if (!waiting || waiting.accepted) return;
      if (payload?.ok !== true) { release(); tell("error", { text: HOOD_TEXT.failed }); return; }
      if (up === waiting.target) { succeed(); return; }
      waiting.accepted = true;
      clearTimer(waiting.timer);
      waiting.timer = arm(); // the report has the full timeout from the accepted answer
    },

    // The state of the worn rows, after every change of the equipment.
    observe(next) {
      up = next === true;
      if (waiting?.accepted && up === waiting.target) succeed();
    },

    // The toggle is gone (no hooded piece, inventory closed): drop the request without a notice.
    clear() { if (waiting) release(); },
  };
}
