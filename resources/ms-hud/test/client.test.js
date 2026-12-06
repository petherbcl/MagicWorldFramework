"use strict";

// Loads client/main.js in a vm sandbox with fake ArcaneMP client globals (Web, Hud, Key, LocalPlayer, Game, Events, timers).
// No game, no database. Scenarios (a) to (j) of STORY-05.01 plus the facts observed in game (docs/ms-hud-runtime-findings.md).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const plain = value => JSON.parse(JSON.stringify(value));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), plain(expected));
const SOURCE = fs.readFileSync(path.join(__dirname, "..", "client", "main.js"), "utf8");

const GROUPS = ["ActionRing", "Autosave", "HintHud", "Minimap", "NotificationPanel", "XpMeter"];
const LAYOUT = { version: 1, widgets: { identity: { anchor: "bl" } }, toastDuration: 1 };
const OPEN = {
  v: 1, identity: { name: "Harry Potter", house: "Gryffindor", role: null }, clock: { h: 21, m: 45, s: 10, scale: 1 }, money: null,
  hiddenWidgets: [], layout: LAYOUT, layoutSource: "default", keys: { edit: "f6" }, native: { hide: ["*"], keep: ["Minimap"] },
};

function harness({ groups = GROUPS, hideGroup = () => true, showGroup = () => true, focusFalse = () => false, focusTrueRefused = false, createThrows = false, labels = {}, locked = false, openFails = false } = {}) {
  const calls = [], handlers = {}, viewHandlers = new Map(), boundKeys = [], logs = [];
  let timers = [], nextTimer = 1, now = 1000, nextView = 1;
  const state = { hp: 200, max: 200, kneeling: false, dead: false, throws: false, nulls: false, locked };
  const view = { focused: false, alive: new Set() };
  const rec = (name, ...args) => calls.push([name, ...args]);
  const stat = value => { if (state.throws) throw new Error("boom"); return state.nulls ? null : value; };
  const sandbox = {
    console: { log: line => logs.push(String(line)) }, Date: { now: () => now },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.push({ id, fn, at: now + ms }); return id; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
    Events: { on: (name, fn) => { handlers[name] = fn; }, emitServer: (name, payload) => { if (openFails && name === "ms-hud:opened") throw new Error("boom"); rec("emitServer", name, payload); } },
    Web: {
      createView: (url, options) => { if (createThrows) throw new Error("boom"); const id = nextView++; view.alive.add(id); rec("createView", url, options, id); return id; },
      destroyView: id => { view.alive.delete(id); if (view.current === id) view.focused = false; rec("destroyView", id); return true; },
      focusView: (id, focused) => { rec("focusView", id, focused); if ((!focused && focusFalse(id)) || (focused && focusTrueRefused)) return false; view.focused = focused; view.current = id; return true; },
      hideView: id => { rec("hideView", id); return true; }, showView: id => { rec("showView", id); return true; },
      on: (id, name, fn) => { if (!viewHandlers.has(id)) viewHandlers.set(id, {}); viewHandlers.get(id)[name] = fn; },
      emit: (id, name, payload) => { rec("emit", name, payload); return true; },
    },
    Hud: { groups: () => { rec("groups"); if (groups === null) throw new Error("boom"); return groups; },
      hideGroup: name => { rec("hideGroup", name); return typeof hideGroup === "function" ? hideGroup(name) : true; },
      showGroup: name => { rec("showGroup", name); return typeof showGroup === "function" ? showGroup(name) : true; } },
    Key: { bind: (key, mode, handler) => { rec("bind", key, mode); boundKeys.push({ key, handler }); return true; },
      unbind: (key, mode, handler) => { rec("unbind", key, mode); for (let i = boundKeys.length - 1; i >= 0; i--) if (boundKeys[i].key === key && (!handler || boundKeys[i].handler === handler)) boundKeys.splice(i, 1); return true; },
      getLabel: key => { const v = typeof labels === "function" ? labels(key) : (key in labels ? labels[key] : key.toUpperCase()); if (v instanceof Error) throw v; return v; } },
    LocalPlayer: { stateInfo: { getHealth: () => stat(state.hp), getMaxHealth: () => stat(state.max), isNearDeathKneeling: () => stat(state.kneeling), isDead: () => stat(state.dead) } },
    Game: { areControlsLocked: () => { if (state.locked === "throw") throw new Error("boom"); return state.locked; } },
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: "client/main.js" });
  const advance = ms => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter(timer => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      now = due.at; timers = timers.filter(timer => timer !== due); due.fn();
    }
    now = target;
  };
  const named = (...names) => calls.filter(call => names.includes(call[0]));
  const toPage = name => calls.filter(call => call[0] === "emit" && call[1] === name).map(call => call[2]);
  const server = name => calls.filter(call => call[0] === "emitServer" && call[1] === name).map(call => call[2]);
  const currentView = () => [...view.alive].at(-1);
  const h = { calls, logs, state, view, handlers, advance, named, toPage, server, boundKeys,
    get timerCount() { return timers.length; },
    clear: () => { calls.length = 0; },
    native: (name, payload) => handlers[name](payload),
    emit: (name, payload) => handlers[name](typeof payload === "string" || payload === undefined ? payload : JSON.stringify(payload)),
    open: (payload = OPEN) => h.emit("ms-hud:open", payload),
    page: (name, payload, id = currentView()) => viewHandlers.get(id)[name](payload === undefined ? undefined : JSON.stringify(payload)),
    ready: () => h.page("ready"), shown: () => h.page("shown"),
    boot: (payload = OPEN) => { h.open(payload); h.ready(); h.shown(); },
    toggle: () => h.emit("ms-hud:toggle", {}),   // the server's answer to /hud
    press: key => { const found = boundKeys.find(entry => entry.key === key); assert.ok(found, "key " + key + " is bound"); found.handler(); },
    names: name => calls.filter(call => call[0] === name).map(call => call[1]),
  };
  return h;
}
const hidden = h => h.names("hideGroup");
const shownBack = h => h.names("showGroup");
const EXPECTED_HIDDEN = ["ActionRing", "Autosave", "HintHud", "NotificationPanel", "XpMeter"];
const editorOpen = h => h.toPage("editor").filter(e => e.open === true).length;

// ---- (a) native groups only after "shown", never when the page fails ------------------------------------------------------------
test("(a) the view is created unfocused at zIndex 10 and the handshake sends the open data with the edit key label", () => {
  const h = harness(); h.open();
  same(h.named("createView")[0].slice(1, 3), ["fw://resources/ms-hud/client/ui/index.html", { focus: false, zIndex: 10 }]);
  assert.equal(h.toPage("open").length, 0, "Web.emit before ready would be lost");
  h.ready();
  same(h.toPage("open"), [{ identity: OPEN.identity, clock: OPEN.clock, money: null, hiddenWidgets: [], layout: LAYOUT, layoutSource: "default", labels: { edit: "F6" } }]);
  assert.equal(h.names("groups").length, 0);
});
test("(a) native groups are hidden only after shown (all but keep), then ms-hud:opened with an exact empty payload", () => {
  const h = harness(); h.open(); h.ready();
  assert.equal(hidden(h).length, 0);
  h.shown();
  same(hidden(h), EXPECTED_HIDDEN);
  const order = h.calls.map(c => c[0] + ":" + (c[1] && typeof c[1] === "string" ? c[1] : "")).filter(x => /hideGroup|emitServer:ms-hud:opened/.test(x));
  assert.equal(order.at(-1), "emitServer:ms-hud:opened");
  same(h.server("ms-hud:opened"), [{}]);
  assert.equal(Object.keys(h.server("ms-hud:opened")[0]).length, 0);
});
test("(a) a second shown does not hide twice or ack twice", () => {
  const h = harness(); h.boot(); h.shown();
  assert.equal(hidden(h).length, EXPECTED_HIDDEN.length); assert.equal(h.server("ms-hud:opened").length, 1);
});
test("(a) the page failing never hides anything: failed event, 10 s watchdog, browserLoadingFailed with the right viewId", () => {
  let h = harness(); h.open(); h.ready(); h.page("failed", { code: "boom" });
  assert.equal(hidden(h).length, 0); same(h.server("ms-hud:failed"), [{ stage: "page" }]); assert.equal(h.view.alive.size, 0);

  h = harness(); h.open(); h.advance(9999); assert.equal(h.server("ms-hud:failed").length, 0);
  h.advance(2); same(h.server("ms-hud:failed"), [{ stage: "page" }]); assert.equal(hidden(h).length, 0); assert.equal(h.view.alive.size, 0);

  h = harness(); h.open(); const view = h.named("createView")[0][3];
  h.native("browserLoadingFailed", { viewId: view + 99, url: "x", isMainFrame: true }); assert.equal(h.server("ms-hud:failed").length, 0);
  h.native("browserLoadingFailed", { viewId: view, url: "x", isMainFrame: false }); assert.equal(h.server("ms-hud:failed").length, 0, "a sub-frame failure is not the page failing");
  h.native("browserLoadingFailed", { viewId: view, url: "x", errorCode: -6, isMainFrame: true });
  same(h.server("ms-hud:failed"), [{ stage: "page" }]); assert.equal(hidden(h).length, 0);
});
test("(a) the watchdog is cancelled by shown", () => {
  const h = harness(); h.boot(); h.advance(60000);
  assert.equal(h.server("ms-hud:failed").length, 0); assert.equal(shownBack(h).length, 0);
});
test("(a) createView throwing fails open without touching native groups", () => {
  const h = harness({ createThrows: true }); h.open();
  same(h.server("ms-hud:failed"), [{ stage: "page" }]); assert.equal(hidden(h).length, 0);
});
test("(a) Hud.groups() unreadable: nothing hidden, fails open with stage native", () => {
  const h = harness({ groups: null }); h.open(); h.ready(); h.shown();
  same(h.server("ms-hud:failed"), [{ stage: "native" }]); assert.equal(h.server("ms-hud:opened").length, 0); assert.equal(h.view.alive.size, 0);
});

// ---- effective native group list (U34) --------------------------------------------------------------------------------------------
test("native: '*' hides every real group except keep; unknown keep names are logged once and ignored; the group list is logged once", () => {
  const h = harness(); h.boot({ ...OPEN, native: { hide: ["*"], keep: ["Minimap", "Nope"] } });
  same(hidden(h), EXPECTED_HIDDEN);
  assert.equal(h.logs.filter(l => l.includes("Hud.groups()")).length, 1);
  assert.equal(h.logs.filter(l => l.includes("unknown native group") && l.includes("Nope")).length, 1);
});
test("native: an explicit list is intersected with Hud.groups(); unknown names are logged once and skipped", () => {
  const h = harness(); h.boot({ ...OPEN, native: { hide: ["XpMeter", "Ghost", "XpMeter", "Minimap"], keep: [] } });
  same(hidden(h), ["XpMeter", "Minimap"]);
  assert.equal(h.logs.filter(l => l.includes("Ghost")).length, 1);
});
test("native: an empty hide list hides nothing", () => {
  const h = harness(); h.boot({ ...OPEN, native: { hide: [], keep: [] } });
  assert.equal(hidden(h).length, 0); same(h.server("ms-hud:opened"), [{}]);
});
test("native: a hideGroup that throws or returns false is logged and skipped, never blocks, and is not 'shown' back", () => {
  const h = harness({ hideGroup: name => { if (name === "Autosave") throw new Error("boom"); return name === "HintHud" ? false : true; } });
  h.boot();
  same(hidden(h), EXPECTED_HIDDEN); same(h.server("ms-hud:opened"), [{}]);
  h.emit("ms-hud:close", { reason: "STOPPED" }); h.advance(150);
  same(shownBack(h), ["ActionRing", "NotificationPanel", "XpMeter"]);
  assert.ok(h.logs.some(l => l.includes("Autosave")) && h.logs.some(l => l.includes("HintHud")));
});

// ---- (b) every group hidden is shown again exactly once on every exit ---------------------------------------------------------------
const EXITS = {
  "server close SESSION_ENDED (after the fade)": h => { h.emit("ms-hud:close", { reason: "SESSION_ENDED" }); h.advance(150); },
  "server close PAGE_TIMEOUT": h => h.emit("ms-hud:close", { reason: "PAGE_TIMEOUT" }),
  "server close with an unknown reason": h => h.emit("ms-hud:close", { reason: "whatever" }),
  "resourceStop of ms-hud": h => h.emit("resourceStop", "ms-hud"),
  "page failed": h => h.page("failed", { code: "x" }),
  "browserLoadingFailed": h => h.native("browserLoadingFailed", { viewId: [...h.view.alive][0], isMainFrame: true }),
  "a second open": h => h.open({ ...OPEN, native: { hide: [], keep: [] } }),
};
for (const [name, exit] of Object.entries(EXITS)) {
  test("(b) exits: " + name, () => {
    const h = harness(); h.boot(); h.clear();
    exit(h); h.advance(1000);
    const back = shownBack(h);
    same([...back].sort(), [...EXPECTED_HIDDEN].sort());
    assert.equal(new Set(back).size, back.length, "each group exactly once");
    // idempotent: no group is shown a second time by the later exits
    h.emit("ms-hud:close", { reason: "STOPPED" }); h.emit("resourceStop", "ms-hud"); h.advance(1000);
    assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length);
  });
}
test("(b) a thrown native call in the handshake (emergency): groups come back and ms-hud:failed client is sent", () => {
  const h = harness({ openFails: true }); h.open(); h.ready(); h.shown();
  same(hidden(h), EXPECTED_HIDDEN);
  same([...shownBack(h)].sort(), [...EXPECTED_HIDDEN].sort());
  same(h.server("ms-hud:failed"), [{ stage: "client" }]); assert.equal(h.view.alive.size, 0); assert.equal(h.timerCount, 0);
});
test("(b) a second open returns the first one's groups before hiding again, and shows each exactly once overall", () => {
  const h = harness(); h.boot(); h.open(); h.ready(); h.shown();
  same(hidden(h), [...EXPECTED_HIDDEN, ...EXPECTED_HIDDEN]);
  assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length);
  const firstShow = h.calls.findIndex(c => c[0] === "showGroup"), secondHide = h.calls.findIndex((c, i) => i > firstShow && c[0] === "hideGroup");
  assert.ok(firstShow >= 0 && secondHide > firstShow);
  assert.equal(h.named("createView").length, 2); assert.equal(h.view.alive.size, 1);
});
test("(b) a showGroup that throws never skips the others and is not retried", () => {
  const h = harness({ showGroup: name => { if (name === "HintHud") throw new Error("boom"); return true; } });
  h.boot(); h.emit("resourceStop", "ms-hud");
  assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length);
  assert.equal(h.view.alive.size, 0);
});
test("(b) failure paths give the native HUD back BEFORE telling the server; normal closes fade 150 ms first", () => {
  let h = harness(); h.boot(); h.clear(); h.page("failed", { code: "x" });
  const idx = pred => h.calls.findIndex(pred);
  assert.ok(idx(c => c[0] === "showGroup") < idx(c => c[0] === "emitServer" && c[1] === "ms-hud:failed"));
  assert.ok(idx(c => c[0] === "showGroup") < idx(c => c[0] === "destroyView"), "groups before the view");

  h = harness(); h.boot(); h.clear(); h.emit("ms-hud:close", { reason: "SESSION_ENDED" });
  same(h.toPage("close"), [{ reason: "SESSION_ENDED" }]);
  assert.equal(shownBack(h).length, 0); assert.equal(h.named("destroyView").length, 0);
  h.advance(149); assert.equal(shownBack(h).length, 0);
  h.advance(2); assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length); assert.equal(h.named("destroyView").length, 1);
});
test("(b) a second open or resourceStop during the exit fade completes it at once", () => {
  let h = harness(); h.boot(); h.emit("ms-hud:close", { reason: "SESSION_ENDED" }); h.open(); h.ready();
  assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length); assert.equal(h.view.alive.size, 1);
  h = harness(); h.boot(); h.emit("ms-hud:close", { reason: "SESSION_ENDED" }); h.emit("resourceStop", "ms-hud");
  assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length); assert.equal(h.view.alive.size, 0);
});
test("resourceStop of another resource is ignored", () => {
  const h = harness(); h.boot(); h.clear(); h.emit("resourceStop", "ms-spawn");
  assert.equal(h.calls.length, 0);
});

// ---- (c) focus only while the editor is open ------------------------------------------------------------------------------------------
const EDITOR_EXITS = {
  "user close (editor:close)": h => h.page("editor:close"),
  "death": h => { h.state.dead = true; h.state.hp = 0; h.advance(250); },
  "unconsciousness": h => { h.state.kneeling = true; h.advance(250); },
  "10 min watchdog": h => h.advance(10 * 60 * 1000),
  "server close": h => h.emit("ms-hud:close", { reason: "SESSION_LOST" }),
  "resourceStop": h => h.emit("resourceStop", "ms-hud"),
  "page failed": h => h.page("failed", { code: "x" }),
  "a second open": h => h.open(),
  "localDowned event": h => { h.state.kneeling = true; h.emit("localDowned"); },
};
for (const [name, exit] of Object.entries(EDITOR_EXITS)) {
  test("(c) the view is focused only while the editor is open and every exit leaves it unfocused: " + name, () => {
    const h = harness(); h.boot();
    assert.equal(h.view.focused, false);
    assert.ok(h.named("createView").every(c => c[2].focus === false));
    h.press("f6");
    assert.equal(h.view.focused, true); same(h.toPage("editor"), [{ open: true }]);
    exit(h); h.advance(500);
    assert.equal(h.view.focused, false);
    assert.equal(h.named("hideView", "showView").length, 0);
    assert.ok(h.named("createView").every(c => c[2].focus === false));
  });
}
test("(c) forced and user closes tell the page the reason", () => {
  let h = harness(); h.boot(); h.press("f6"); h.page("editor:close"); same(h.toPage("editor").at(-1), { open: false, reason: "USER" });
  h = harness(); h.boot(); h.press("f6"); h.state.dead = true; h.advance(250); same(h.toPage("editor").at(-1), { open: false, reason: "DEAD" });
  h = harness(); h.boot(); h.press("f6"); h.state.kneeling = true; h.advance(250); same(h.toPage("editor").at(-1), { open: false, reason: "DOWNED" });
  h = harness(); h.boot(); h.press("f6"); h.advance(10 * 60 * 1000); same(h.toPage("editor").at(-1), { open: false, reason: "WATCHDOG" });
  h = harness(); h.boot(); h.press("f6"); h.emit("resourceStop", "ms-hud"); same(h.toPage("editor").at(-1), { open: false, reason: "TEARDOWN" });
});
test("(c) damage alone does not close the editor", () => {
  const h = harness(); h.boot(); h.press("f6"); h.state.hp = 20; h.advance(250);
  assert.equal(h.view.focused, true); assert.equal(h.toPage("editor").length, 1);
});
test("(c) focusView(true) returning false aborts without telling the page and leaves nothing to release", () => {
  const h = harness({ focusTrueRefused: true }); h.boot(); h.press("f6");
  assert.equal(h.toPage("editor").length, 0);
  h.clear(); h.emit("resourceStop", "ms-hud");
  assert.equal(h.named("focusView").length, 0, "nothing was focused, nothing to release");
  assert.equal(h.view.alive.size, 0);
});
test("(c) focusView(false) failing: bounded retries, then destroyView (never hideView/showView) and the view is recreated; groups stay hidden", () => {
  const h = harness({ focusFalse: () => true }); h.boot(); h.press("f6");
  h.page("editor:close");
  assert.equal(h.named("focusView").filter(c => c[2] === false).length, 1, "first attempt is immediate");
  h.advance(100); h.advance(100);
  assert.equal(h.named("focusView").filter(c => c[2] === false).length, 3, "bounded: three tries");
  assert.equal(h.named("destroyView").length, 1);
  assert.equal(h.named("createView").length, 2);
  assert.equal(h.view.focused, false); assert.equal(h.named("hideView", "showView").length, 0);
  assert.equal(shownBack(h).length, 0, "the HUD stays on: native groups still hidden");
  assert.ok(h.named("createView").every(c => c[2].focus === false));
  // the new page repeats the handshake; shown does not hide again nor re-ack
  h.clear(); h.ready();
  assert.equal(h.toPage("open").length, 1); h.shown();
  assert.equal(hidden(h).length, 0); assert.equal(h.server("ms-hud:opened").length, 0);
  h.press("f6"); assert.equal(editorOpen(h), 1, "the editor opens again on the new view");
});
test("(c) the recreated page that never shows fails open", () => {
  const h = harness({ focusFalse: () => true }); h.boot(); h.press("f6"); h.page("editor:close"); h.advance(200);
  h.advance(10001);
  same(h.server("ms-hud:failed"), [{ stage: "page" }]); assert.equal(shownBack(h).length, EXPECTED_HIDDEN.length);
});
test("(c) teardown with focusView(false) failing destroys the view at once", () => {
  const h = harness({ focusFalse: () => true }); h.boot(); h.press("f6"); h.emit("ms-hud:close", { reason: "SESSION_ENDED" });
  assert.equal(h.view.alive.size, 0); assert.equal(h.view.focused, false);
});
test("(c) while the focus is being released F6 and /hud do nothing", () => {
  const h = harness({ focusFalse: () => true }); h.boot(); h.press("f6"); h.page("editor:close"); h.clear();
  h.boundKeys.find(k => k.key === "f6").handler(); h.toggle();
  assert.equal(h.calls.length, 0);
});

// ---- (d) F6 ---------------------------------------------------------------------------------------------------------------------------
test("(d) F6 opens the editor only when controls are not locked and the player is not dead or unconscious", () => {
  let h = harness({ locked: true }); h.boot(); h.press("f6");
  assert.equal(h.named("focusView").length, 0); assert.equal(h.toPage("editor").length, 0);
  h = harness({ locked: "throw" }); h.boot(); h.press("f6"); assert.equal(h.named("focusView").length, 0);
  h = harness(); h.state.dead = true; h.state.hp = 0; h.boot(); h.press("f6"); assert.equal(h.named("focusView").length, 0);
  h = harness(); h.state.kneeling = true; h.boot(); h.press("f6"); assert.equal(h.named("focusView").length, 0);
  h = harness(); h.boot(); h.press("f6"); same(h.named("focusView").map(c => c.slice(2)), [[true]]); same(h.toPage("editor"), [{ open: true }]);
});
test("(d) F6 does nothing before the page was shown", () => {
  const h = harness(); h.open(); h.ready();
  assert.equal(h.boundKeys.length, 0); assert.equal(h.named("focusView").length, 0);
});
test("(d) with the HUD hidden F6 sends visibility {hidden:false} and then opens the editor; the HUD stays visible after editor:close", () => {
  const h = harness(); h.boot(); h.toggle(); h.clear();
  h.press("f6");
  const order = h.calls.filter(c => c[0] === "emit" && (c[1] === "visibility" || c[1] === "editor")).map(c => c[1] + JSON.stringify(c[2]));
  same(order, ['visibility{"hidden":false}', 'editor{"open":true}']);
  assert.ok(h.calls.findIndex(c => c[0] === "focusView") > h.calls.findIndex(c => c[0] === "emit" && c[1] === "visibility"));
  h.clear(); h.page("editor:close");
  assert.equal(h.toPage("visibility").length, 0, "nothing hides the HUD again");
  h.toggle(); assert.equal(h.toPage("visibility")[0].hidden, true, "the HUD was visible, so /hud hides it now");
});
test("(d) with the HUD hidden and the editor refused the HUD is shown anyway", () => {
  const h = harness({ locked: true }); h.boot(); h.toggle(); h.clear(); h.press("f6");
  same(h.toPage("visibility"), [{ hidden: false }]); assert.equal(h.named("focusView").length, 0); assert.equal(h.toPage("editor").length, 0);
});
test("(d) focusView(true) returning false: no editor event, HUD still shown", () => {
  const h = harness({ focusTrueRefused: true }); h.boot(); h.toggle(); h.clear(); h.press("f6");
  same(h.toPage("visibility"), [{ hidden: false }]); assert.equal(h.toPage("editor").length, 0);
  h.toggle(); assert.equal(h.toPage("visibility").at(-1).hidden, true);
});

// ---- (d2) menus and server suppression hide the whole HUD ---------------------------------------------------------------------------
test("(d2) a game menu that locks the controls hides the HUD and gives it back when the lock goes", () => {
  const h = harness(); h.boot(); h.clear();
  h.state.locked = true; h.advance(300);
  same(h.toPage("visibility"), [{ hidden: true }]);
  h.advance(1000); same(h.toPage("visibility"), [{ hidden: true }], "no repeat while the menu stays open");
  h.state.locked = false; h.advance(300);
  same(h.toPage("visibility"), [{ hidden: true }, { hidden: false }]);
});
test("(d2) the menu sampler is blind while the editor holds the focus, and F6 does nothing under a menu", () => {
  const h = harness(); h.boot(); h.press("f6"); h.clear();
  h.state.locked = true; h.advance(1000);
  assert.equal(h.toPage("visibility").length, 0);
  h.page("editor:close"); h.state.locked = false; h.advance(1000); h.clear();
  h.state.locked = true; h.advance(300); h.clear(); h.press("f6");
  assert.equal(h.named("focusView").length, 0); assert.equal(h.toPage("editor").length, 0);
});
test("(d2) ms-hud:suppress hides and shows independently of the player's /hud and the menu", () => {
  const h = harness(); h.boot(); h.clear();
  h.emit("ms-hud:suppress", { hidden: true }); same(h.toPage("visibility"), [{ hidden: true }]);
  h.toggle(); same(h.toPage("visibility"), [{ hidden: true }], "already hidden: the combined state did not change");
  h.emit("ms-hud:suppress", { hidden: false }); same(h.toPage("visibility"), [{ hidden: true }], "/hud still hides it");
  h.toggle(); same(h.toPage("visibility").at(-1), { hidden: false });
  h.emit("ms-hud:suppress", { hidden: "yes" }); h.emit("ms-hud:suppress", "garbage"); assert.equal(h.toPage("visibility").length, 2);
});

// ---- (e) /hud (ms-hud:toggle) and the hint -------------------------------------------------------------------------------------------
test("(e) ms-hud:toggle toggles: hide with the hint, show without one", () => {
  const h = harness(); h.boot(); h.clear();
  h.toggle(); h.toggle();
  same(h.toPage("visibility"), [{ hidden: true, hint: true }, { hidden: false }]);
  assert.equal(h.named("focusView").length, 0);
});
test("(e) ms-hud:toggle is ignored before the page was shown and without a session", () => {
  let h = harness(); h.toggle(); assert.equal(h.calls.length, 0);
  h = harness(); h.open(); h.ready(); h.clear(); h.toggle(); h.shown();
  assert.equal(h.toPage("visibility").length, 0, "the toggle before shown did not hide the HUD");
});
test("(e) ms-hud:toggle is inert with the editor open and never touches the editor", () => {
  const h = harness(); h.boot(); h.press("f6"); h.clear();
  h.toggle();
  assert.equal(h.calls.length, 0);
  h.page("editor:close"); h.clear(); h.toggle();
  assert.equal(h.named("focusView").length, 0); assert.equal(h.toPage("editor").length, 0);
});
test("(e) the open labels are validated too (an invalid label is null) and there is no toggle label", () => {
  const h = harness({ labels: { f6: "​" } }); h.open(); h.ready();
  same(h.toPage("open")[0].labels, { edit: null });
});

// ---- (e2) /hud also hides the native groups of MS_HUD_NATIVE_KEEP ------------------------------------------------------------------
test("(e2) /hud hides the kept native groups with the HUD and shows exactly those again", () => {
  const h = harness(); h.boot({ ...OPEN, native: { hide: ["*"], keep: ["Minimap", "XpMeter"] } }); h.clear();
  h.toggle();
  same(hidden(h), ["Minimap", "XpMeter"]); assert.equal(shownBack(h).length, 0);
  h.clear(); h.toggle();
  same(shownBack(h), ["Minimap", "XpMeter"]); assert.equal(hidden(h).length, 0);
  same(h.toPage("visibility"), [{ hidden: false }]);
});
test("(e2) a kept group the game refused to hide, or does not know, is never shown back", () => {
  const h = harness({ hideGroup: name => name !== "Minimap" });
  h.boot({ ...OPEN, native: { hide: ["*"], keep: ["Minimap", "Autosave", "Nope"] } }); h.clear();
  h.toggle(); same(hidden(h), ["Minimap", "Autosave"]);
  h.clear(); h.toggle(); same(shownBack(h), ["Autosave"]);
});
test("(e2) with a list of names to hide (no keep) /hud touches no native group", () => {
  const h = harness(); h.boot({ ...OPEN, native: { hide: ["XpMeter"], keep: [] } }); h.clear();
  h.toggle(); h.toggle();
  assert.equal(hidden(h).length + shownBack(h).length, 0);
});
test("(e2) F6 with the HUD hidden shows the kept groups again", () => {
  const h = harness(); h.boot(); h.toggle(); h.clear();
  h.press("f6");
  same(shownBack(h), ["Minimap"]);
});
test("(e2) menus and ms-hud:suppress never touch the kept groups", () => {
  const h = harness(); h.boot(); h.clear();
  h.emit("ms-hud:suppress", { hidden: true }); h.state.locked = true; h.advance(300);
  h.emit("ms-hud:suppress", { hidden: false }); h.state.locked = false; h.advance(300);
  assert.equal(hidden(h).length + shownBack(h).length, 0);
});
test("(e2) a teardown while hidden gives every group back exactly once, kept ones included", () => {
  for (const close of [h => h.emit("resourceStop", "ms-hud"), h => { h.emit("ms-hud:close", { reason: "SESSION_ENDED" }); h.advance(200); }, h => h.page("failed", { code: "x" })]) {
    const h = harness(); h.boot(); h.toggle(); h.clear();
    close(h); h.advance(1000);
    same([...shownBack(h)].sort(), [...EXPECTED_HIDDEN, "Minimap"].sort());
  }
});
test("(e2) a reopen while hidden gives the kept groups back and the new session starts visible", () => {
  const h = harness(); h.boot(); h.toggle(); h.clear();
  h.boot();
  assert.equal(shownBack(h).filter(name => name === "Minimap").length, 1);
  assert.equal(hidden(h).includes("Minimap"), false, "the new session does not hide the kept group by itself");
});

// ---- (f) keys from the server --------------------------------------------------------------------------------------------------------
test("(f) key bindings: lower-cased, Key.unbind first, only on shown, 'down' state", () => {
  const h = harness(); h.open({ ...OPEN, keys: { edit: " F5 " } }); h.ready();
  assert.equal(h.boundKeys.length, 0); h.shown();
  same(h.named("unbind", "bind").map(c => c.slice(0, 3)), [["unbind", "f5", undefined], ["bind", "f5", "down"]]);
  same(h.boundKeys.map(k => k.key), ["f5"]);
});
test("(f) invalid key names from the server are ignored without throwing", () => {
  for (const keys of [{ edit: "f1" }, { edit: "escape" }, { edit: 5 }, { edit: {} }, {}, null, "x", { edit: "" }, { edit: " " }]) {
    const h = harness(); h.boot({ ...OPEN, keys });
    assert.equal(h.boundKeys.length, 0, JSON.stringify(keys));
    same(h.server("ms-hud:opened"), [{}]);
  }
  const h = harness(); h.boot({ ...OPEN, keys: { edit: "f6", toggle: "f7" } });
  same(h.boundKeys.map(k => k.key), ["f6"], "a stale toggle key from an older server is never bound");
});
test("(f) numpad, insert and friends are accepted", () => {
  for (const key of ["numpad0", "num9", "insert", "delete", "home", "end", "pageup", "pagedown", "f5", "f8"]) {
    const h = harness(); h.boot({ ...OPEN, keys: { edit: key } }); assert.equal(h.boundKeys[0].key, key);
  }
});
test("(f) unbinding on teardown uses the exact handlers", () => {
  const h = harness(); h.boot(); h.clear(); h.emit("resourceStop", "ms-hud");
  same(h.named("unbind").map(c => [c[1], c[2]]), [["f6", "down"]]); assert.equal(h.boundKeys.length, 0);
});
test("(f) a throwing bind or getLabel never throws out of the script", () => {
  const h = harness({ labels: () => new Error("x") }); h.boot(); assert.equal(h.server("ms-hud:failed").length, 0);
});

// ---- (g) health ------------------------------------------------------------------------------------------------------------------------
test("(g) health is rounded and sent only when the integer or the state changes (regeneration ~10/s is decimals)", () => {
  const h = harness(); h.state.hp = 100.4166; h.boot();
  same(h.toPage("health"), [{ hp: 100, max: 200, downed: false, dead: false }]);
  h.state.hp = 100.49; h.advance(250); assert.equal(h.toPage("health").length, 1);
  h.state.hp = 100.51; h.advance(250); same(h.toPage("health").at(-1), { hp: 101, max: 200, downed: false, dead: false });
  h.advance(250); h.advance(250); assert.equal(h.toPage("health").length, 2, "no change, no message");
  h.state.kneeling = true; h.advance(250); same(h.toPage("health").at(-1), { hp: 101, max: 200, downed: true, dead: false });
  h.state.kneeling = false; h.state.dead = true; h.state.hp = 0; h.advance(250); same(h.toPage("health").at(-1), { hp: 0, max: 200, downed: false, dead: true });
});
test("(g) null getters keep the last known value and getters that throw are tolerated", () => {
  const h = harness(); h.boot(); const before = h.toPage("health").length;
  h.state.nulls = true; h.advance(1000); assert.equal(h.toPage("health").length, before);
  h.state.nulls = false; h.state.throws = true; h.advance(1000); assert.equal(h.toPage("health").length, before);
  assert.equal(h.server("ms-hud:failed").length, 0);
  h.state.throws = false; h.state.hp = 150; h.advance(250); same(h.toPage("health").at(-1), { hp: 150, max: 200, downed: false, dead: false });
});
test("(g) no pawn at the start: nothing is sent (the page has the pending state), the first reading is sent when it exists", () => {
  const h = harness(); h.state.nulls = true; h.boot(); assert.equal(h.toPage("health").length, 0);
  h.state.nulls = false; h.advance(250); assert.equal(h.toPage("health").length, 1);
});
test("(g) localDowned and localDownedEnd sample at once and the sampler runs every 250 ms", () => {
  const h = harness(); h.boot(); const base = h.toPage("health").length;
  h.state.kneeling = true; h.emit("localDowned"); assert.equal(h.toPage("health").length, base + 1);
  h.state.kneeling = false; h.state.hp = 0; h.state.dead = true; h.native("localDownedEnd", { wasDead: true }); assert.equal(h.toPage("health").length, base + 2);
  h.state.dead = false; h.state.hp = 200; h.advance(249); assert.equal(h.toPage("health").length, base + 2); h.advance(1); assert.equal(h.toPage("health").length, base + 3);
});
test("(g) sampling stops after teardown and the events are ignored without a session", () => {
  const h = harness(); h.boot(); h.emit("resourceStop", "ms-hud");
  assert.equal(h.timerCount, 0); h.clear(); h.state.hp = 5; h.advance(5000); h.emit("localDowned"); h.native("localDownedEnd", { wasDead: false });
  assert.equal(h.calls.length, 0);
});
test("(g) the health read while the page was not ready reaches the recreated page", () => {
  const h = harness({ focusFalse: () => true }); h.boot(); h.press("f6"); h.page("editor:close"); h.advance(200); h.clear(); h.ready();
  same(h.toPage("health"), [{ hp: 200, max: 200, downed: false, dead: false }]);
});

// ---- (h) save ---------------------------------------------------------------------------------------------------------------------------
test("(h) save forwards exactly { requestId, layout } and nothing else", () => {
  const h = harness(); h.boot(); h.clear();
  const layout = { version: 1, widgets: {}, toastDuration: 2 };
  h.page("save", { requestId: 7, layout, userId: "9", extra: 1 });
  same(h.server("ms-hud:save"), [{ requestId: 7, layout }]);
  assert.deepEqual(Object.keys(h.server("ms-hud:save")[0]).sort(), ["layout", "requestId"]);
});
test("(h) a save with no server reply gets saved { ok:false, code:'UNAVAILABLE' } after 12 s", () => {
  const h = harness(); h.boot(); h.page("save", { requestId: 3, layout: {} });
  h.advance(11999); assert.equal(h.toPage("saved").length, 0);
  h.advance(2); same(h.toPage("saved"), [{ requestId: 3, ok: false, code: "UNAVAILABLE" }]);
  h.advance(60000); assert.equal(h.toPage("saved").length, 1);
});
test("(h) the server reply is forwarded and cancels the timeout", () => {
  const h = harness(); h.boot();
  h.page("save", { requestId: 4, layout: {} }); h.emit("ms-hud:saved", { requestId: 4, ok: true, layout: LAYOUT });
  h.page("save", { requestId: 5, layout: {} }); h.emit("ms-hud:saved", { requestId: 5, ok: false, code: "RATE_LIMITED" });
  h.advance(30000);
  same(h.toPage("saved"), [{ requestId: 4, ok: true, layout: LAYOUT }, { requestId: 5, ok: false, code: "RATE_LIMITED" }]);
});
test("(h) invalid save requests from the page are not forwarded", () => {
  const h = harness(); h.boot(); h.clear();
  for (const payload of [{ requestId: 0, layout: {} }, { requestId: 2147483648, layout: {} }, { requestId: 1.5, layout: {} }, { requestId: "1", layout: {} }, { layout: {} },
    { requestId: 1 }, { requestId: 1, layout: [] }, { requestId: 1, layout: null }, null, "x", 5]) h.page("save", payload);
  assert.equal(h.server("ms-hud:save").length, 0); h.advance(20000); assert.equal(h.toPage("saved").length, 0);
});
test("(h) save timers die with the session", () => {
  const h = harness(); h.boot(); h.page("save", { requestId: 3, layout: {} }); h.emit("resourceStop", "ms-hud");
  assert.equal(h.timerCount, 0); h.advance(20000); assert.equal(h.toPage("saved").length, 0);
});

// ---- (i) malformed server payloads ------------------------------------------------------------------------------------------------------
test("(i) a malformed ms-hud:open is ignored: no view, no keys, no groups", () => {
  const bad = [null, "not json", 5, [], {}, { ...OPEN, v: 2 }, { ...OPEN, identity: null }, { ...OPEN, identity: { name: "", house: "x", role: null } },
    { ...OPEN, identity: { name: "A", house: 5, role: null } }, { ...OPEN, clock: { h: 24, m: 0, s: 0, scale: 1 } }, { ...OPEN, clock: "x" }, { ...OPEN, money: -1 },
    { ...OPEN, money: 1.5 }, { ...OPEN, hiddenWidgets: ["health"] }, { ...OPEN, hiddenWidgets: "x" }, { ...OPEN, layout: [] }, { ...OPEN, layout: null },
    { ...OPEN, layoutSource: "other" }, { ...OPEN, native: null }, { ...OPEN, native: { hide: "*", keep: [] } }, { ...OPEN, native: { hide: [1], keep: [] } },
    { ...OPEN, native: { hide: [], keep: [""] } }, { ...OPEN, native: { hide: new Array(65).fill("A"), keep: [] } }];
  for (const payload of bad) {
    const h = harness(); h.emit("ms-hud:open", payload === null ? "null" : payload);
    assert.equal(h.named("createView").length, 0, JSON.stringify(payload));
  }
});
test("(i) malformed live events are ignored and never reach the page", () => {
  const h = harness(); h.boot(); h.clear();
  const bad = {
    "ms-hud:clock": [null, "x", { h: 1 }, { h: 1.5, m: 0, s: 0, scale: 1 }, { h: 1, m: 0, s: 0, scale: -1 }, { h: 1, m: 0, s: 0, scale: 601 }, { h: 1, m: 0, s: 0, scale: "1" }],
    "ms-hud:identity": [null, {}, { name: "A" }, { name: "", house: "x", role: null }, { name: "A", house: "x", role: 5 }],
    "ms-hud:money": [null, {}, { amount: -1 }, { amount: 1.5 }, { amount: "5" }, { amount: undefined }],
    "ms-hud:toast": [null, {}, { id: 1, type: "bad", title: null, text: "t", ms: 4000 }, { id: 1, type: "info", title: null, text: "", ms: 4000 }, { id: 1, type: "info", title: null, text: "x".repeat(241), ms: 4000 },
      { id: 1, type: "info", title: 5, text: "t", ms: 4000 }, { id: 1, type: "info", title: null, text: "t", ms: 10 }, { id: "a", type: "info", title: null, text: "t", ms: 4000 }, { id: 1, type: "info", text: "t", ms: 4000 }],
    "ms-hud:widgets": [null, {}, { hidden: "identity" }, { hidden: ["health"] }, { hidden: [1] }],
    "ms-hud:layout": [null, {}, { layout: [], source: "saved" }, { layout: {}, source: "x" }],
    "ms-hud:saved": [null, {}, { requestId: 0, ok: true, layout: {} }, { requestId: 1, ok: "yes" }, { requestId: 1, ok: true }, { requestId: 1, ok: false }, { requestId: 1, ok: false, code: "" }, { requestId: "1", ok: false, code: "X" }],
    "ms-hud:close": [null, "x", 5, []],
  };
  for (const [name, payloads] of Object.entries(bad)) for (const payload of payloads) h.emit(name, payload === null ? "null" : payload);
  assert.equal(h.calls.length, 0);
  assert.equal(h.view.alive.size, 1, "a malformed close did not close anything");
});
test("(i) valid live events are forwarded with only the whitelisted fields", () => {
  const h = harness(); h.boot(); h.clear();
  h.emit("ms-hud:clock", { h: 3, m: 4, s: 5, scale: 2, junk: 1 }); same(h.toPage("clock"), [{ h: 3, m: 4, s: 5, scale: 2 }]);
  h.emit("ms-hud:identity", { name: "A B", house: "Slytherin", role: "Prefeito", userId: "9" }); same(h.toPage("identity"), [{ name: "A B", house: "Slytherin", role: "Prefeito" }]);
  h.emit("ms-hud:money", { amount: 1234, x: 1 }); h.emit("ms-hud:money", { amount: null }); same(h.toPage("money"), [{ amount: 1234 }, { amount: null }]);
  h.emit("ms-hud:toast", { id: 1, type: "error", title: null, text: "<img src=x onerror=1>", ms: 10000, z: 1 }); same(h.toPage("toast"), [{ id: 1, type: "error", title: null, text: "<img src=x onerror=1>", ms: 10000 }]);
  h.emit("ms-hud:widgets", { hidden: ["money", "money", "clock"] }); same(h.toPage("widgets"), [{ hidden: ["money", "clock"] }]);
  h.emit("ms-hud:layout", { layout: LAYOUT, source: "saved" }); same(h.toPage("layout"), [{ layout: LAYOUT, source: "saved" }]);
});
test("events with no session are ignored", () => {
  const h = harness();
  for (const name of ["ms-hud:clock", "ms-hud:identity", "ms-hud:money", "ms-hud:toast", "ms-hud:widgets", "ms-hud:layout", "ms-hud:saved", "ms-hud:close"]) h.emit(name, { reason: "STOPPED", amount: 1 });
  assert.equal(h.calls.length, 0);
});
test("events that arrive before the page is ready are not lost: state goes into open, toasts are buffered", () => {
  const h = harness(); h.open();
  h.emit("ms-hud:money", { amount: 50 }); h.emit("ms-hud:clock", { h: 1, m: 2, s: 3, scale: 0 }); h.emit("ms-hud:widgets", { hidden: ["clock"] });
  h.emit("ms-hud:toast", { id: 1, type: "info", title: null, text: "oi", ms: 4000 });
  assert.equal(h.toPage("toast").length, 0);
  h.ready();
  const open = h.toPage("open")[0];
  assert.equal(open.money, 50); same(open.clock, { h: 1, m: 2, s: 3, scale: 0 }); same(open.hiddenWidgets, ["clock"]);
  same(h.toPage("toast"), [{ id: 1, type: "info", title: null, text: "oi", ms: 4000 }]);
});
test("a recreated page gets the clock advanced by the elapsed real time", () => {
  const h = harness({ focusFalse: () => true }); h.boot({ ...OPEN, clock: { h: 23, m: 59, s: 0, scale: 1 } });
  h.press("f6"); h.page("editor:close"); h.advance(200); h.clear();
  h.advance(2000); h.ready();   // ~2.2 s real at scale 1 = ~132 game seconds
  const clock = h.toPage("open")[0].clock;
  assert.equal(clock.h, 0); assert.ok(clock.m === 2 || clock.m === 1);
});
test("a recreated page receives the hidden state without the hint", () => {
  const h = harness({ focusFalse: () => true }); h.boot(); h.toggle(); h.toggle(); h.toggle();
  h.page("editor:close"); h.press("f6");
  h.clear(); h.page("editor:close"); h.advance(250); h.ready();
  assert.ok(h.toPage("visibility").every(v => v.hint === undefined));
});

// ---- (j) idempotent teardown -----------------------------------------------------------------------------------------------------------
test("(j) teardown is idempotent: a second call changes nothing", () => {
  const h = harness(); h.boot(); h.press("f6");
  h.emit("resourceStop", "ms-hud");
  const total = h.calls.length, timers = h.timerCount;
  h.emit("resourceStop", "ms-hud"); h.emit("ms-hud:close", { reason: "STOPPED" }); h.page("failed", { code: "x" }, 1); h.advance(100000);
  assert.equal(h.calls.length, total); assert.equal(timers, 0); assert.equal(h.timerCount, 0);
  assert.equal(h.server("ms-hud:failed").length, 0);
});
test("(j) teardown releases in order: editor focus, key bindings, health timer, watchdogs, native groups, view", () => {
  const h = harness(); h.boot(); h.press("f6"); h.page("save", { requestId: 1, layout: {} }); h.clear();
  h.emit("ms-hud:close", { reason: "PAGE_TIMEOUT" });
  const kinds = h.calls.map(c => c[0] === "focusView" ? "focus" : c[0] === "unbind" ? "keys" : c[0] === "showGroup" ? "groups" : c[0] === "destroyView" ? "view" : null).filter(Boolean);
  const first = name => kinds.indexOf(name);
  assert.ok(first("focus") < first("keys") && first("keys") < first("groups") && first("groups") < first("view"), kinds.join(","));
  assert.equal(h.timerCount, 0, "health timer, editor watchdog, page watchdog and save timer are all gone");
});
test("(j) after teardown the page events of the dead view are ignored", () => {
  const h = harness(); h.boot(); const view = h.named("createView")[0][3]; h.emit("resourceStop", "ms-hud"); h.clear();
  for (const [name, payload] of [["ready"], ["shown"], ["editor:close"], ["failed", { code: "x" }], ["save", { requestId: 1, layout: {} }]]) h.page(name, payload, view);
  assert.equal(h.calls.length, 0);
});
test("a new session after a teardown starts clean (hidden state, keys, groups)", () => {
  const h = harness(); h.boot(); h.toggle(); h.emit("resourceStop", "ms-hud"); h.clear();
  h.boot(); h.clear(); h.toggle();
  same(h.toPage("visibility"), [{ hidden: true, hint: true }]);
  assert.equal(h.boundKeys.length, 1);
});

// ---- hygiene ----------------------------------------------------------------------------------------------------------------------------
test("the script never shadows the global Hud, never uses hideView/showView or innerHTML-like sinks", () => {
  assert.equal(/\b(?:const|let|var|function)\s+Hud\b/.test(SOURCE), false);
  assert.equal(/Web\.(hideView|showView)\(/.test(SOURCE), false);
  assert.equal(/focus:\s*true/.test(SOURCE), false);
  assert.equal(/process\.env|require\(/.test(SOURCE), false);
});
