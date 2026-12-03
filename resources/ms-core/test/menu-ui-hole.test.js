"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// STORY-06.04: the pure hole protocol (src/hole.mjs) plus static checks over the panel CSS and the components.
const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "menu-ui-src", "src");
const read = file => fs.readFileSync(file, "utf8");
const loadHole = () => import(pathToFileURL(path.join(SRC, "hole.mjs")).href);

// A manual clock and a fake rect, so the protocol runs without timers or a DOM.
function harness(hole, rect = { left: 393, top: 285, width: 310.6, height: 518 }, settleMs = 360) {
  const sent = [];
  const timers = [];
  let now = 0;
  const state = { rect };
  const reporter = hole.createHoleReporter({
    getRect: () => state.rect,
    send: message => sent.push({ at: now, ...message }),
    settleMs,
    setTimer: (fn, ms) => { const timer = { fn, at: now + ms, live: true }; timers.push(timer); return timer; },
    clearTimer: timer => { timer.live = false; },
  });
  const advance = ms => {
    now += ms;
    for (const timer of timers) if (timer.live && timer.at <= now) { timer.live = false; timer.fn(); }
  };
  return { reporter, sent, state, advance, timers };
}

test("hole: integers, hidden first, visible only after the settle time", async () => {
  const hole = await loadHole();
  const h = harness(hole);
  h.reporter.start();
  assert.deepEqual(h.sent, [{ at: 0, x: 393, y: 285, w: 311, h: 518, visible: false }]);
  h.advance(359);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent.some(message => message.visible), false, "never visible before 360 ms");
  h.advance(1);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[1], { at: 360, x: 393, y: 285, w: 311, h: 518, visible: true });
  assert.equal(h.reporter.settled, true);
});

test("hole: only sends when the result changes, force resends", async () => {
  const hole = await loadHole();
  const h = harness(hole);
  h.reporter.start();
  h.advance(360);
  const before = h.sent.length;
  h.reporter.report();
  h.reporter.report();
  h.state.rect = { left: 393.2, top: 284.6, width: 310.8, height: 517.9 }; // rounds to the same integers
  h.reporter.report();
  assert.equal(h.sent.length, before, "same integers, nothing sent");
  h.state.rect = { left: 400, top: 285, width: 311, height: 518 };
  h.reporter.report();
  assert.equal(h.sent.length, before + 1, "moved, sent once");
  h.reporter.report();
  assert.equal(h.sent.length, before + 1);
  h.reporter.refresh();
  h.reporter.refresh();
  assert.equal(h.sent.length, before + 3, "ms-menu:refresh forces a resend each time");
  assert.equal(h.sent.at(-1).visible, true);
});

test("hole: resizing during the entry never reports visible before the settle time", async () => {
  const hole = await loadHole();
  const h = harness(hole);
  h.reporter.start();
  h.advance(100);
  h.state.rect = { left: 10, top: 20, width: 300, height: 500 };
  h.reporter.report();
  h.reporter.refresh();
  assert.ok(h.sent.every(message => !message.visible));
  h.advance(260);
  assert.equal(h.sent.at(-1).visible, true);
  assert.deepEqual([h.sent.at(-1).x, h.sent.at(-1).w], [10, 300]);
});

test("hole: hide reports visible false first, once, and cancels the entry", async () => {
  const hole = await loadHole();
  const early = harness(hole);
  early.reporter.start();
  early.advance(100);
  early.reporter.hide();
  early.advance(1000);
  assert.ok(early.sent.every(message => !message.visible), "closed during the entry: never visible");
  assert.equal(early.timers.every(timer => !timer.live), true);

  const late = harness(hole);
  late.reporter.start();
  late.advance(360);
  assert.equal(late.sent.at(-1).visible, true);
  late.reporter.hide();
  assert.equal(late.sent.at(-1).visible, false);
  const count = late.sent.length;
  late.reporter.hide();
  late.reporter.report();
  assert.equal(late.sent.length, count, "nothing after hide except a forced refresh");
  late.reporter.refresh();
  assert.equal(late.sent.at(-1).visible, false);
});

test("hole: unusable rects are not sent, an empty rect is reported hidden, dispose is final", async () => {
  const hole = await loadHole();
  const h = harness(hole, null);
  h.reporter.start();
  assert.equal(h.sent.length, 0);
  h.state.rect = { left: Number.NaN, top: 0, width: 10, height: 10 };
  h.reporter.report();
  assert.equal(h.sent.length, 0);
  h.state.rect = { left: 5, top: 6, width: 0, height: 0 };
  h.advance(360);
  assert.deepEqual(h.sent.map(message => message.visible), [false], "zero size is never visible");
  h.reporter.dispose();
  h.state.rect = { left: 1, top: 1, width: 5, height: 5 };
  h.reporter.report();
  h.reporter.refresh();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(hole.measure({ left: 1.5, top: 2.4, width: 3.5, height: 4.49 }), { x: 2, y: 2, w: 4, h: 4 });
  assert.equal(hole.measure(undefined), null);
});

test("hole: settle time, preview and cover helpers", async () => {
  const hole = await loadHole();
  assert.equal(hole.readSettleMs(" 360"), 360);
  assert.equal(hole.readSettleMs(""), 360);
  assert.equal(hole.readSettleMs("abc"), 360);
  assert.equal(hole.readSettleMs("-5"), 360);
  assert.equal(hole.readSettleMs("999999"), 360);
  assert.equal(hole.readSettleMs(undefined, 100), 100);
  assert.equal(hole.isPreviewOff({ status: "unavailable", reason: "HDR" }), true);
  assert.equal(hole.isPreviewOff({ status: "ok" }), false);
  assert.equal(hole.isPreviewOff(null), false);
  assert.equal(hole.isPreviewOff("unavailable"), false);
  assert.match(hole.previewReasonText("HDR"), /HDR/);
  assert.equal(hole.previewReasonText("NO_CHARACTER"), hole.previewReasonText("REFUSED"));
  assert.equal(hole.coverValue({ cover: "linear-gradient(180deg, #1A2A37 0%, #0F1B25 100%)" }), "linear-gradient(180deg, #1A2A37 0%, #0F1B25 100%)");
  assert.equal(hole.coverValue({ cover: null }), "");
  assert.equal(hole.coverValue({ cover: 5 }), "");
  assert.equal(hole.coverValue(null), "");
  assert.equal(hole.coverValue({ cover: "x".repeat(513) }), "");
});

// ---------------------------------------------------------------------------------------------------------------
// Static CSS checks. Source CSS always; the compiled CSS too when client/menu exists (npm run build:menu).

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

// Flattens rules (also inside @media/@supports/@layer) into { selector, body } and collects @keyframes bodies.
function parseCss(raw) {
  const css = stripComments(raw);
  const rules = [];
  const keyframes = [];
  function walk(text) {
    let index = 0;
    while (index < text.length) {
      const open = text.indexOf("{", index);
      if (open === -1) break;
      const head = text.slice(index, open).trim();
      let depth = 1;
      let cursor = open + 1;
      while (cursor < text.length && depth > 0) {
        if (text[cursor] === "{") depth += 1;
        else if (text[cursor] === "}") depth -= 1;
        cursor += 1;
      }
      const body = text.slice(open + 1, cursor - 1);
      if (/^@keyframes\b/.test(head)) keyframes.push({ name: head, body });
      else if (/^@/.test(head)) walk(body);
      else rules.push({ selector: head.split(";").pop().trim(), body });
      index = cursor;
    }
  }
  walk(css);
  return { rules, keyframes };
}

const FORBIDDEN_ANIMATED = /\b(?:box-shadow|width|height|top|left|inset|all)\b/;

function checkCss(css, where) {
  const { rules, keyframes } = parseCss(css);
  const panelRules = rules.filter(rule => rule.selector.split(",").some(part => part.trim() === ".menu-panel"));
  assert.ok(panelRules.length >= 1, `${where}: .menu-panel rule present`);
  for (const rule of panelRules) {
    assert.doesNotMatch(rule.body, /(?:^|[;{\s])background(?:-[a-z]+)?\s*:/, `${where}: .menu-panel has no background`);
  }
  for (const rule of rules) {
    for (const [, value] of rule.body.matchAll(/(?:^|;)\s*transition(?:-property)?\s*:([^;]*)/g)) {
      assert.doesNotMatch(value.replace(/var\(--[a-z-]+\)/g, ""), FORBIDDEN_ANIMATED, `${where}: ${rule.selector} animates a forbidden property`);
    }
  }
  for (const frames of keyframes) {
    assert.doesNotMatch(frames.body, /(?:^|[;{\s])(?:box-shadow|width|height|top|left|inset)\s*:/, `${where}: ${frames.name} animates a forbidden property`);
  }
  const hole = rules.filter(rule => /^#hole\b/.test(rule.selector));
  assert.ok(hole.length >= 1, `${where}: #hole rule present`);
  for (const rule of hole) {
    assert.doesNotMatch(rule.body, /(?:^|;)\s*(?:transition|animation)[a-z-]*\s*:/, `${where}: #hole is never animated`);
    assert.doesNotMatch(rule.body, /(?:^|;)\s*transform\s*:/, `${where}: #hole is never transformed`);
  }
  const body = rules.filter(rule => rule.selector.split(",").some(part => part.trim() === ".menu-body"));
  assert.ok(body.length >= 1);
  for (const rule of body) {
    assert.doesNotMatch(rule.body, /(?:^|;)\s*(?:position|z-index|transform|filter|opacity|isolation|will-change|contain|perspective|backdrop-filter)\s*:/,
      `${where}: .menu-body must not create a stacking context`);
  }
  const panel = panelRules.map(rule => rule.body).join(";");
  assert.match(panel, /overflow:\s*hidden/, `${where}: panel clips the hole shadow`);
  assert.match(panel, /isolation:\s*isolate/, `${where}: panel isolates`);
}

test("panel CSS (source): no panel background, nothing forbidden animated, body without stacking context", () => {
  checkCss(read(path.join(SRC, "styles", "menu-panel.css")), "menu-panel.css");
});

test("panel CSS (compiled): same rules on the build output", t => {
  const assetsDir = path.join(ROOT, "client", "menu", "assets");
  if (!fs.existsSync(assetsDir)) return t.skip("client/menu not built");
  const sheets = fs.readdirSync(assetsDir).filter(name => name.endsWith(".css"));
  assert.equal(sheets.length, 1);
  const css = read(path.join(assetsDir, sheets[0]));
  checkCss(css, sheets[0]);
  assert.match(css, /100vmax/, "the hole fill and the scrim use the 100vmax shadows");
});

test("reduced motion: panel and block animations drop to ~0 ms including their delays", () => {
  const css = stripComments(read(path.join(SRC, "styles", "menu-panel.css")));
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.menu-panel[^{]*\{[^}]*animation-duration:\s*0\.01ms/);
  assert.match(reduced, /animation-delay:\s*0s/);
});

// The hole is sized by the same formula as the reference CSS: a 3:5 box from the panel height minus fixed parts.
test("hole geometry: 3:5 and the reference sizes at 1920x1080, 2560x1440 and 21:9 (tolerance 2 px)", () => {
  const css = stripComments(read(path.join(SRC, "styles", "menu-panel.css")));
  assert.match(css, /--hole-h:\s*calc\(var\(--menu-panel-h\) - 2px - 2 \* var\(--menu-panel-pad\) - var\(--menu-header-h\) - var\(--menu-footer-h\) - var\(--space-4\)\)/);
  assert.match(css, /--hole-w:\s*calc\(var\(--hole-h\) \* 3 \/ 5\)/);
  const html = stripComments(read(path.join(SRC, "index.css")));
  assert.match(html, /font-size:\s*clamp\(16px, 0\.625vw \+ 4px, 20px\)/);

  const size = (vw, vh) => {
    const rem = Math.min(20, Math.max(16, 0.00625 * vw + 4)); // clamp(16px, 0.625vw + 4px, 20px)
    const panelH = Math.min(47 * rem, 0.94 * vh);
    const compact = vh <= 800;
    const pad = (compact ? 1.25 : 2) * rem;
    const header = (compact ? 4 : 4.5) * rem;
    const footer = (compact ? 4.5 : 5) * rem;
    const h = panelH - 2 - 2 * pad - header - footer - 1 * rem;
    return { w: h * 3 / 5, h };
  };
  for (const [vw, vh, ref] of [[1920, 1080, { w: 311, h: 518 }], [2560, 1440, { w: 389, h: 648 }], [2560, 1080, { w: 389, h: 648 }], [3440, 1440, { w: 389, h: 648 }]]) {
    const got = size(vw, vh);
    assert.ok(Math.abs(got.w - ref.w) <= 2 && Math.abs(got.h - ref.h) <= 2, `${vw}x${vh}: got ${got.w.toFixed(1)}x${got.h.toFixed(1)}, reference ${ref.w}x${ref.h}`);
    assert.ok(Math.abs(got.w / got.h - 0.6) < 1e-9, `${vw}x${vh}: ratio 3:5`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Static checks over the components.

test("components: dialog semantics, ESC on event.key, initial focus on the h1, no HTML sinks", () => {
  const panel = read(path.join(SRC, "components", "MenuPanel.jsx"));
  const header = read(path.join(SRC, "components", "MenuHeader.jsx"));
  const hole = read(path.join(SRC, "components", "AvatarHole.jsx"));
  const app = read(path.join(SRC, "App.jsx"));
  assert.match(panel, /role="dialog"/);
  assert.match(panel, /aria-modal="true"/);
  assert.match(panel, /aria-labelledby="menu-title"/);
  assert.match(panel, /event\.key\s*!==\s*"Escape"/);
  assert.doesNotMatch(panel, /keyCode|event\.code|\.which\b/);
  assert.match(panel, /focus\(\{ preventScroll: true \}\)/);
  assert.match(header, /<h1[^>]*tabIndex=\{-1\}/);
  assert.match(header, /aria-label="Fechar menu"/);
  assert.match(hole, /aria-hidden="true"/);
  assert.match(hole, /ResizeObserver/);
  assert.match(hole, /ms-menu:refresh/);
  assert.match(hole, /amp:hole:cover/);
  assert.match(app, /closeSent/, "close is sent once");
  for (const code of [panel, header, hole, app]) {
    assert.doesNotMatch(code, /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|\beval\s*\(|new\s+Function\s*\(/);
    assert.doesNotMatch(code, /\bstyle=\{/, "no inline style attribute (CSP): dynamic values go through lib/cssvars.js");
    assert.doesNotMatch(code, /\.style\./, "no direct style writes outside lib/cssvars.js");
  }
});

// Revision 3 (mirrored layout): info column on the LEFT, hole column on the RIGHT, DOM order = visual order.
test("layout: .menu-info comes before #hole in the DOM and the grid puts the hole column on the right", () => {
  const panel = read(path.join(SRC, "components", "MenuPanel.jsx"));
  const infoAt = panel.indexOf("{info}");
  const holeAt = panel.indexOf("<AvatarHole");
  assert.ok(infoAt !== -1 && holeAt !== -1 && infoAt < holeAt, "info is rendered before AvatarHole inside .menu-body");
  const column = read(path.join(SRC, "components", "InfoColumn.jsx"));
  assert.match(column, /"menu-info/, "InfoColumn renders .menu-info");

  const { rules } = parseCss(read(path.join(SRC, "styles", "menu-panel.css")));
  const body = rules.filter(rule => rule.selector.split(",").some(part => part.trim() === ".menu-body"));
  const columns = body.map(rule => /grid-template-columns:\s*([^;]+)/.exec(rule.body)?.[1].trim()).find(Boolean);
  assert.equal(columns, "minmax(0, 1fr) var(--hole-w)", "info column first (flexible), hole column last (fixed)");
  for (const rule of rules) {
    if (/\.menu-info|#hole|\.menu-body/.test(rule.selector)) assert.doesNotMatch(rule.body, /(?:^|;)\s*order\s*:/, `${rule.selector} must not reorder with CSS`);
  }
});
