// Contract between this CEF page and client/main.js (the V8 client script). Plan section 4.5, handoff section 5.
// Payloads cross as JSON: page -> script with callEvent(name, JSON.stringify(payload)) (exactly two arguments),
// script -> page as a window CustomEvent(name, { detail }) (Web.emit). IDs are decimal strings. The page never
// talks to the server directly and never authorises anything.
//
// page -> script
//   "ms-menu:ready"   null                                   Page mounted; the script answers with ms-menu:state.
//   "ms-menu:hole"    { x, y, w, h, visible }                Integers, CSS px of the view (avatar preview anchor).
//   "ms-menu:close"   null                                   ESC with the view focused, or the close (X) button.
//   "ms-menu:action"  { id: "map" | "settings" }             Starts the hand-off to the native menu.
//   "ms-menu:retry"   null                                   The script resends ms-core:menu:open.
//
// script -> page
//   "ms-menu:state"      { load: "ready" | "loading" | "error", character: { name, house, year? } | null,
//                          account: { id, role } | null,
//                          vitals: { health: { hp, max, downed, dead } | null, money: number | null,
//                                    clock: { h, m } | null },
//                          playtime: { totalMinutes, sessionMinutes } | null,
//                          stats: [ { id, value } ]   (lastSession: ISO string or null),
//                          actions: { map, settings }  each { enabled, reason?: "DOWNED" | "BUSY" | "LOCKED", keyLabel? },
//                                       map may be { enabled: false, hidden: true }: no Map button (M is the game's own key),
//                          pauseKeyLabel?: string }
//   "ms-menu:preview"    { status: "ok" | "unavailable", reason?: "REFUSED" | "HDR" }
//   "ms-menu:transition" { id, state: "ready" | "failed", keyLabel? }
//   "ms-menu:closing"    null                                 Exit fade 150 ms (opacity only).
//   "ms-menu:refresh"    null                                 window event: report the hole again (force).
//   "amp:hole:cover"     { cover: string | null }             native window event of the avatar preview.

export const PAGE_TO_SCRIPT = Object.freeze([
  "ms-menu:ready", "ms-menu:hole", "ms-menu:close", "ms-menu:action", "ms-menu:retry",
]);
export const SCRIPT_TO_PAGE = Object.freeze([
  "ms-menu:state", "ms-menu:preview", "ms-menu:transition", "ms-menu:closing", "ms-menu:refresh", "amp:hole:cover",
]);

const native = typeof window.callEvent === "function";

// Sends an event to the client script. In a normal browser (`dev:menu`) the simulated server answers instead.
export function send(name, payload = null) {
  if (!PAGE_TO_SCRIPT.includes(name)) return;
  if (native) window.callEvent(name, JSON.stringify(payload));
  else if (import.meta.env.DEV) simulate(name, payload);
}

// Subscribes to one script -> page event. The handler gets the parsed payload (an object, or a JSON string parsed
// defensively); a malformed payload is ignored. Returns the unsubscribe function.
export function on(name, handler) {
  if (!SCRIPT_TO_PAGE.includes(name)) return () => {};
  const listener = event => {
    let detail = event.detail;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { return; }
    }
    handler(detail === undefined ? null : detail);
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

// ---------------------------------------------------------------------------------------------------------------
// `dev:menu` only: simulated client script. Dead code in the game build (import.meta.env.DEV is false there).
// Scenarios are chosen with `?scenario=<name>` and can be switched at runtime from the console with
// `window.__menuSim.scenario(name)`. Nothing here defines a Hud global.

export const SCENARIOS = /* @__PURE__ */ Object.freeze([
  "loading", "normal", "error", "no-preview", "hdr",
  "health-ok", "health-low", "health-critical", "health-downed", "health-dead", "health-none",
  "no-money", "handoff-ok", "handoff-failed", "handoff-silent",
]);

const HEALTH = {
  "health-ok": { hp: 100, max: 100, downed: false, dead: false },
  "health-low": { hp: 25, max: 100, downed: false, dead: false },
  "health-critical": { hp: 8, max: 100, downed: false, dead: false },
  "health-downed": { hp: 0, max: 100, downed: true, dead: false },
  "health-dead": { hp: 0, max: 100, downed: false, dead: true },
  "health-none": null,
};

function baseState(scenario) {
  const health = scenario in HEALTH ? HEALTH[scenario] : HEALTH["health-ok"];
  const blocked = health && (health.downed || health.dead);
  const reason = health?.downed ? "DOWNED" : "BUSY";
  const action = key => (blocked ? { enabled: false, reason, keyLabel: key } : { enabled: true, keyLabel: key });
  return {
    load: "ready",
    character: { name: "Elowen Ashby", house: "Ravenclaw", year: 5 },
    account: { id: "1042", role: "moderator" },
    vitals: { health, money: scenario === "no-money" ? null : 1250, clock: { h: 14, m: 35 } },
    playtime: { totalMinutes: 4325, sessionMinutes: 47 },
    stats: [{ id: "lastSession", value: "2026-12-01T21:30:00.000Z" }],
    actions: { map: action("M"), settings: action("ESC") },
    pauseKeyLabel: "ESC",
  };
}

function stateFor(scenario) {
  if (scenario === "loading") return { load: "loading" };
  if (scenario === "error") {
    return { ...baseState("normal"), load: "error", character: null, account: null,
      vitals: { health: null, money: null, clock: null }, playtime: null, stats: [] };
  }
  return baseState(scenario);
}

function emit(name, detail) {
  window.dispatchEvent(new CustomEvent(name, { detail: detail === null ? null : JSON.stringify(detail) }));
}

let current = "normal";
const timers = new Set();
function later(fn, ms) {
  const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
  timers.add(id);
}
function clearTimers() {
  for (const id of timers) clearTimeout(id);
  timers.clear();
}

function pushScenario(scenario) {
  if (!SCENARIOS.includes(scenario)) return;
  current = scenario;
  clearTimers();
  emit("ms-menu:state", stateFor(scenario));
  if (scenario === "no-preview") emit("ms-menu:preview", { status: "unavailable", reason: "REFUSED" });
  else if (scenario === "hdr") emit("ms-menu:preview", { status: "unavailable", reason: "HDR" });
  else if (scenario !== "loading" && scenario !== "error") emit("ms-menu:preview", { status: "ok" });
}

function simulate(name, payload) {
  if (name === "ms-menu:ready") {
    const wanted = new URLSearchParams(window.location.search).get("scenario");
    later(() => pushScenario(SCENARIOS.includes(wanted) ? wanted : current), 0);
  } else if (name === "ms-menu:retry") {
    emit("ms-menu:state", { load: "loading" });
    later(() => pushScenario("normal"), 600);
  } else if (name === "ms-menu:close") {
    emit("ms-menu:closing", null);
  } else if (name === "ms-menu:action" && payload && (payload.id === "map" || payload.id === "settings")) {
    const keyLabel = payload.id === "map" ? "M" : "ESC";
    if (current === "handoff-silent") return; // no answer: the page times out after 3 s
    later(() => {
      if (current === "handoff-failed") emit("ms-menu:transition", { id: payload.id, state: "failed" });
      else {
        emit("ms-menu:transition", { id: payload.id, state: "ready", keyLabel });
        later(() => emit("ms-menu:closing", null), 0);
      }
    }, 400);
  }
  // ms-menu:hole is accepted and ignored: there is no avatar preview in a normal browser.
}

if (import.meta.env.DEV) {
  window.__menuSim = Object.freeze({ scenarios: SCENARIOS, scenario: pushScenario });
}
