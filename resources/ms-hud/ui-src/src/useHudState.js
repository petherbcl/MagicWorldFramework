import { useCallback, useEffect, useRef, useState } from "react";
import { on, send } from "./bridge.js";
import { parseClock } from "./lib/clock.mjs";
import { applyVisibility, initialVisibility } from "./lib/visibility.mjs";
import { defaults, normalize } from "./lib/layout.mjs";
import { parseAmount } from "./lib/money.mjs";

// Application state of the page (plan 4.4). Subscribes to the script -> page events `open`, `health`, `identity`,
// `clock`, `money`, `widgets`, `layout`, `visibility`, `editor` and `close`, sends `ready` when it starts and `shown`
// once the first frame is painted. `toast` belongs to ToastStack (TASK-14) and `saved` to EditLayer (TASK-15), with one
// exception noted in `saved` below. Every payload is validated here: a malformed one is ignored, never thrown.

const NAME_MAX = 200;
const ROLE_MAX = 64;
const ENTER_MS = 600; // entrance: 200 ms animation + 4 x 40 ms stagger, with margin
const TOGGLE_DELAY_MS = 50;
const SIDE_WIDGETS = ["identity", "clock", "money"];

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const clean = (value, max) => {
  if (typeof value !== "string") return null;
  const text = [...value.trim()].slice(0, max).join("");
  return text === "" ? null : text;
};

// `{ name, house, role | null }` or null. The house is checked by the card (an unknown one gets the neutral crest).
function readIdentity(raw) {
  if (!isObject(raw)) return null;
  const name = clean(raw.name, NAME_MAX);
  if (name === null) return null;
  return { name, house: typeof raw.house === "string" ? raw.house : "Unaffiliated", role: clean(raw.role, ROLE_MAX) };
}

const readHidden = raw => (isObject(raw) && Array.isArray(raw.hidden) ? raw.hidden.filter(id => SIDE_WIDGETS.includes(id)) : []);
const stamp = () => performance.now();

const INITIAL = Object.freeze({
  phase: "pre", // "pre" (waiting for `open`) | "open" | "closed"
  openId: 0, // changes on every `open`
  entering: false,
  identity: null,
  health: null, // last { hp, max, downed, dead }; null = no reading yet (placeholder)
  clock: null, // { snapshot: { h, m, s, scale }, receivedAt } | null
  money: null, // number | null (null = no economy: the widget is not shown)
  hiddenWidgets: [],
  layout: defaults(), // saved layout (server or default)
  draftLayout: null, // editor draft (EditLayer); widgets read draftLayout ?? layout
  labels: { edit: null, toggle: null },
  hidden: false, // HUD hidden by the toggle key (owned by the client script)
  hint: { text: null, on: false },
  toggleText: "",
  editorOpen: false,
});

export function useHudState() {
  const [state, setState] = useState(INITIAL);
  const patch = useCallback(change => setState(previous => ({ ...previous, ...(typeof change === "function" ? change(previous) : change) })), []);
  const setDraftLayout = useCallback(draft => patch({ draftLayout: draft ?? null }), [patch]);

  const visibilityRef = useRef(initialVisibility());
  const timers = useRef({ enter: 0, hint: 0, toggle: 0 });
  const editorOpenRef = useRef(false);
  const pendingLayoutRef = useRef(null); // a late `layout` that arrived while the editor was open

  // Event subscriptions and the handshake: `ready` once React is mounted (the script answers with `open`).
  useEffect(() => {
    const t = timers.current;
    const offs = [];
    const sub = (name, handler) => offs.push(on(name, payload => { try { handler(payload); } catch { /* a bad payload never breaks the page */ } }));

    sub("open", payload => {
      if (!isObject(payload)) return;
      const clock = parseClock(payload.clock);
      const money = parseAmount(payload.money === undefined ? null : payload.money);
      const labels = isObject(payload.labels) ? payload.labels : {};
      pendingLayoutRef.current = null;
      clearTimeout(t.enter);
      t.enter = setTimeout(() => patch({ entering: false }), ENTER_MS);
      patch(previous => ({
        phase: "open",
        openId: previous.openId + 1,
        entering: true,
        identity: readIdentity(payload.identity),
        health: null,
        clock: clock === null ? null : { snapshot: clock, receivedAt: stamp() },
        money: money.ok ? money.amount : null,
        hiddenWidgets: readHidden({ hidden: payload.hiddenWidgets }),
        layout: normalize(payload.layout),
        draftLayout: null,
        labels: { edit: clean(labels.edit, 16), toggle: clean(labels.toggle, 16) },
      }));
    });

    sub("health", payload => {
      if (isObject(payload)) patch({ health: payload }); // validated by the health tracker (lib/healthState.mjs)
    });
    sub("identity", payload => {
      const identity = readIdentity(payload);
      if (identity !== null) patch({ identity });
    });
    sub("clock", payload => {
      const snapshot = parseClock(payload);
      if (snapshot !== null) patch({ clock: { snapshot, receivedAt: stamp() } });
    });
    sub("money", payload => {
      if (!isObject(payload) || !Object.prototype.hasOwnProperty.call(payload, "amount")) return;
      const parsed = parseAmount(payload.amount);
      if (parsed.ok) patch({ money: parsed.amount });
    });
    sub("widgets", payload => patch({ hiddenWidgets: readHidden(payload) }));

    sub("layout", payload => {
      if (!isObject(payload)) return;
      const layout = normalize(payload.layout);
      // Applied when the editor is closed: a layout swap under the player's hand would move the widgets being edited.
      if (editorOpenRef.current) pendingLayoutRef.current = layout;
      else patch({ layout });
    });

    // DEVIATION (reported): `saved` is EditLayer's, but after a successful save the saved layout (`layout`) must become the
    // reply's layout, otherwise closing the editor would go back to the old one. Read-only side effect, idempotent.
    sub("saved", payload => {
      if (isObject(payload) && payload.ok === true && isObject(payload.layout)) patch({ layout: normalize(payload.layout) });
    });

    sub("editor", payload => {
      if (!isObject(payload) || typeof payload.open !== "boolean") return;
      editorOpenRef.current = payload.open;
      if (payload.open) {
        patch({ editorOpen: true });
        return;
      }
      const late = pendingLayoutRef.current;
      pendingLayoutRef.current = null;
      patch(late === null ? { editorOpen: false, draftLayout: null } : { editorOpen: false, draftLayout: null, layout: late });
    });

    sub("visibility", payload => {
      const result = applyVisibility(visibilityRef.current, payload);
      if (!result.changed) return;
      visibilityRef.current = result.state;
      clearTimeout(t.hint);
      clearTimeout(t.toggle);
      // The two toggle phrases are the only text announced while toggling: the region is emptied and written ~50 ms later.
      patch({ hidden: result.state.hidden, toggleText: "" });
      if (result.announce) t.toggle = setTimeout(() => patch({ toggleText: result.announce }), TOGGLE_DELAY_MS);
      if (result.hint !== null) {
        patch(previous => ({ hint: { text: result.hint, on: true } }));
        t.hint = setTimeout(() => patch(previous => ({ hint: { text: previous.hint.text, on: false } })), result.hintMs);
      } else {
        patch(previous => ({ hint: { text: previous.hint.text, on: false } }));
      }
    });

    sub("close", () => {
      clearTimeout(t.hint);
      patch(previous => ({ phase: "closed", entering: false, hint: { text: previous.hint.text, on: false } }));
    });

    send("ready");
    return () => {
      offs.forEach(off => off());
      clearTimeout(t.enter);
      clearTimeout(t.hint);
      clearTimeout(t.toggle);
    };
  }, [patch]);

  // `shown`: the first frame of each `open` is painted (two animation frames after the commit that rendered the widgets).
  useEffect(() => {
    if (state.openId === 0 || state.phase !== "open") return undefined;
    let second = 0;
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => send("shown")); });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [state.openId, state.phase]);

  return { ...state, setDraftLayout };
}
