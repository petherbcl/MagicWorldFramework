// Mock server for `npm run dev` in a normal browser. NEVER part of the game build (bridge.js imports it only when
// import.meta.env.DEV). It answers the page like client/main.js would and exposes `window.__hudMock` so every scenario
// can be replayed from the console, e.g. __hudMock.health("low"), __hudMock.toast("error"), __hudMock.hide().
import { handle as handleEdit } from "./mock-edit.js";
const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

const DEFAULT_LAYOUT = () => ({
  version: 1,
  widgets: {
    identity: { anchor: "bl", dx: 0, dy: 5.25, scale: "md", visible: true },
    health: { anchor: "bl", dx: 0, dy: 0, scale: "md", visible: true },
    clock: { anchor: "tr", dx: 0, dy: 0, scale: "md", visible: true },
    money: { anchor: "tr", dx: 0, dy: 4.25, scale: "md", visible: true },
    toasts: { anchor: "tc", dx: 14, dy: 0, scale: "md", visible: true },
  },
  toastDuration: 1,
});

const HEALTH = {
  ok: { hp: 100, max: 100, downed: false, dead: false },
  "ok-partial": { hp: 73, max: 100, downed: false, dead: false },
  low: { hp: 25, max: 100, downed: false, dead: false },
  critical: { hp: 10, max: 100, downed: false, dead: false },
  down: { hp: 0, max: 100, downed: true, dead: false },
  dead: { hp: 0, max: 100, downed: false, dead: true },
};
const TOAST_MS = { info: 5000, success: 4000, warning: 7000, error: 10000 };

const state = {
  identity: { name: "Aurelia Thornwood", house: "Gryffindor", role: null },
  clock: { h: 21, m: 45, s: 0, scale: 1 },
  money: 1250,
  hiddenWidgets: [],
  layout: DEFAULT_LAYOUT(),
  hidden: false,
  saveMode: "ok", // ok | invalid | rate | internal | offline | silent (no reply: the client script would time out)
};
let toastId = 0;

const open = () => emit("open", {
  identity: state.identity, clock: state.clock, money: state.money, hiddenWidgets: state.hiddenWidgets,
  layout: state.layout, layoutSource: "default", labels: { edit: "F6", toggle: "F7" },
});

const scenarios = {
  health: name => emit("health", HEALTH[name] || HEALTH.ok),
  clock: (h, m, scale = 1) => { state.clock = { h, m, s: 0, scale }; emit("clock", state.clock); },
  money: amount => { state.money = amount; emit("money", { amount }); }, // null = no economy connected
  identity: (name, house, role = null) => { state.identity = { name, house, role }; emit("identity", state.identity); },
  toast: (type = "info", text = "Mensagem de exemplo.", title = null, ms) =>
    emit("toast", { id: ++toastId, type, title, text, ms: ms ?? TOAST_MS[type] }),
  widgets: hidden => { state.hiddenWidgets = hidden; emit("widgets", { hidden }); },
  hide: () => { state.hidden = true; emit("visibility", { hidden: true, keyLabel: "F7" }); },
  show: () => { state.hidden = false; emit("visibility", { hidden: false }); },
  editor: (isOpen = true, reason = "USER") => emit("editor", isOpen ? { open: true } : { open: false, reason }),
  layout: layout => { state.layout = layout; emit("layout", { layout, source: "saved" }); },
  saveMode: mode => { state.saveMode = mode; },
  close: (reason = "SESSION_ENDED") => emit("close", { reason }),
  reopen: open,
  // TASK-13 presets (each one is reachable from the console, e.g. __hudMock.longName()).
  longName: () => scenarios.identity("Aurelia Guinevere Thornwood-Ravenscroft de Montmorency", state.identity.house, state.identity.role),
  normalName: () => scenarios.identity("Aurelia Thornwood", state.identity.house, state.identity.role),
  role: (label = "Professor de Poções") => scenarios.identity(state.identity.name, state.identity.house, label),
  noRole: () => scenarios.identity(state.identity.name, state.identity.house, null),
  house: house => scenarios.identity(state.identity.name, house, state.identity.role), // Unaffiliated|Gryffindor|Hufflepuff|Ravenclaw|Slytherin
  noEconomy: () => scenarios.money(null),
  money4: () => scenarios.money(1234),
  money9: () => scenarios.money(999999999),
  gain: (n = 250) => scenarios.money((state.money ?? 0) + n),
  loss: (n = 120) => scenarios.money(Math.max(0, (state.money ?? 0) - n)),
  frozenClock: () => scenarios.clock(21, 45, 0),
  minute: () => scenarios.clock(state.clock.m === 59 ? (state.clock.h + 1) % 24 : state.clock.h, (state.clock.m + 1) % 60, state.clock.scale),
  midnight: () => scenarios.clock(23, 59, 60), // scale 60: the minute turns every second, wraps to 00:00 by itself
  hideKey: label => { state.hidden = true; emit("visibility", { hidden: true, ...(label === undefined ? { keyLabel: "F7" } : label === null ? {} : { keyLabel: label }) }); },
  hiddenWidgets: ids => scenarios.widgets(ids), // e.g. ["identity", "clock"]
  states: () => Object.keys(HEALTH), // names accepted by health(): ok, ok-partial, low, critical, down, dead
  fall: () => { scenarios.health("ok"); setTimeout(() => emit("health", { hp: 40, max: 100, downed: false, dead: false }), 400); },
  pending: () => emit("open", { // reopen with no health reading yet (the placeholder) until health() is called
    identity: state.identity, clock: state.clock, money: state.money, hiddenWidgets: state.hiddenWidgets,
    layout: state.layout, layoutSource: "default", labels: { edit: "F6", toggle: "F7" },
  }),
};

// Page -> script events, answered like the real client script and server would.
export function handle(name, payload) {
  if (handleEdit(name, payload)) return;
  if (name === "ready") setTimeout(() => { open(); scenarios.health("ok-partial"); }, 150);
  else if (name === "save" && payload && Number.isInteger(payload.requestId)) {
    const { requestId, layout } = payload;
    const reply = detail => setTimeout(() => emit("saved", detail), 500);
    if (state.saveMode === "ok") { state.layout = layout; reply({ requestId, ok: true, layout }); }
    else if (state.saveMode === "invalid") reply({ requestId, ok: false, code: "INVALID_LAYOUT" });
    else if (state.saveMode === "rate") reply({ requestId, ok: false, code: "RATE_LIMITED" });
    else if (state.saveMode === "internal") reply({ requestId, ok: false, code: "INTERNAL" });
    else if (state.saveMode === "offline") reply({ requestId, ok: false, code: "UNAVAILABLE" });
    // "silent": no reply at all.
  } else if (name === "editor:close") emit("editor", { open: false, reason: "USER" });
  else if (name === "failed") console.warn("[ms-hud mock] page reported failure", payload);
  // "shown" needs no answer in the mock (the script would hide the native groups here).
}

window.__hudMock = scenarios;

// ---- Toast scenarios (TASK-14): the scenarios of docs/design/mockups/hud-toasts.html, replayable from the console ----
// __hudMock.toasts.flood(), .errorFull(), .types(), .xss(), .long(true), .anchor("bc"), .hide(), .show()
const TOAST_SAMPLES = {
  info: ["Diário atualizado", "Foi adicionada uma nova entrada ao teu diário."],
  success: [null, "Poção entregue ao Professor Snape."],
  warning: ["Perto do toque de recolher", "Faltam 10 minutos para o toque de recolher."],
  error: ["Sem ligação ao servidor", "A tentar voltar a ligar. As tuas alterações não foram guardadas."],
};
const sampleToast = type => scenarios.toast(type, TOAST_SAMPLES[type][1], TOAST_SAMPLES[type][0]);
const TOAST_ANCHORS = { tc: { dx: 14, dy: 0 }, tr: { dx: 0, dy: 0 }, tl: { dx: 0, dy: 0 }, bc: { dx: 0, dy: 6 } };
window.__hudMock.toasts = {
  types: () => ["info", "success", "warning", "error"].forEach(sampleToast),
  flood: () => ["info", "success", "warning", "info", "success", "warning", "info"]
    .forEach((type, i) => setTimeout(() => scenarios.toast(type, `Mensagem ${i + 1} de 7.`), i * 120)),
  errorFull: () => {
    ["info", "success", "info", "warning"].forEach(type => scenarios.toast(type, "Pilha a encher."));
    setTimeout(() => sampleToast("error"), 400);
  },
  longText: () => scenarios.toast("info", "Texto longo sem título: o toast cresce em altura e nunca corta o texto, mesmo quando a mensagem do servidor é comprida."),
  // Text is rendered as text: this must show the literal characters and create no <img>.
  xss: () => scenarios.toast("warning", "<img src=x onerror=alert(1)>", "<b>título</b>"),
  long: (on = true) => scenarios.layout({ ...state.layout, toastDuration: on ? 2 : 1 }),
  anchor: (anchor = "tc") => {
    const place = TOAST_ANCHORS[anchor] || TOAST_ANCHORS.tc;
    const toasts = { anchor: TOAST_ANCHORS[anchor] ? anchor : "tc", dx: place.dx, dy: place.dy, scale: "md", visible: true };
    scenarios.layout({ ...state.layout, widgets: { ...state.layout.widgets, toasts } });
  },
  hide: scenarios.hide,
  show: scenarios.show,
};
