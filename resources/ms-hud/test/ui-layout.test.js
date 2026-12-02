"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "ui-src", "src", "lib", "layout.mjs")).href);
const server = require("../server/layout");
// The fixture file uses 1e999 literals: JSON.parse turns them into Infinity.
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "layout-cases.json"), "utf8"));
const BAD = { ok: false, code: "INVALID_LAYOUT" };
const clone = value => JSON.parse(JSON.stringify(value));

test("constants and defaults are the same as the server's and the fixtures'", async () => {
  const page = await load();
  assert.deepEqual(clone(page.DEFAULT_LAYOUT), fixtures.defaults);
  assert.deepEqual(clone(page.DEFAULT_LAYOUT), clone(server.DEFAULT_LAYOUT));
  assert.deepEqual([...page.WIDGET_IDS], [...server.WIDGET_IDS]);
  assert.deepEqual([...page.ANCHORS], [...server.ANCHORS]);
  assert.deepEqual([...page.SCALES], [...server.SCALES]);
  assert.deepEqual({ ...page.SCALE_FACTORS }, { sm: 0.9, md: 1, lg: 1.2 });
  assert.deepEqual([...page.TOAST_DURATIONS], [1, 2]);
  assert.deepEqual([...page.FORCED_VISIBLE], [...server.FORCED_VISIBLE]);
  assert.equal(page.MAX_OFFSET, server.MAX_OFFSET);
  assert.equal(page.MAX_LAYOUT_BYTES, server.MAX_LAYOUT_BYTES);
  assert.equal(page.LAYOUT_VERSION, 1);
  assert.equal(page.DEFAULT_LAYOUT.widgets.money.dy, 4.25);
  assert.ok(Object.isFrozen(page.DEFAULT_LAYOUT.widgets.money));
  const a = page.defaults();
  a.widgets.money.dy = 9;
  assert.equal(page.defaults().widgets.money.dy, 4.25);
  assert.deepEqual(page.normalize(null), page.DEFAULT_LAYOUT);
});

test("the fixture file is the shared one (at least 25 cases, both outcomes)", () => {
  assert.ok(fixtures.cases.length >= 25);
  assert.ok(fixtures.cases.some(c => c.validate.ok));
  assert.ok(fixtures.cases.some(c => !c.validate.ok));
});

for (const c of fixtures.cases) {
  test(`fixture validate (page): ${c.name}`, async () => {
    const { validate } = await load();
    const result = validate(c.input);
    if (c.validate.ok) {
      assert.deepEqual(result, c.validate);
      assert.deepEqual(validate(result.layout), c.validate, "idempotent");
    } else {
      assert.deepEqual(result, BAD);
    }
    assert.deepEqual(result, server.validate(c.input), "same verdict as server/layout.js");
    assert.equal(Object.prototype.polluted, undefined);
  });

  test(`fixture normalize (page): ${c.name}`, async () => {
    const { normalize, validate } = await load();
    const result = normalize(c.input);
    assert.deepEqual(result, c.normalize);
    assert.deepEqual(result, server.normalize(c.input), "same result as server/layout.js");
    assert.deepEqual(normalize(result), result, "idempotent");
    assert.deepEqual(validate(result), { ok: true, layout: result }, "normalize output is always valid");
    assert.equal(Object.prototype.hasOwnProperty.call({}, "polluted"), false);
  });
}

test("validate compares raw values before rounding", async () => {
  const { validate, DEFAULT_LAYOUT } = await load();
  const make = (dx, dy, anchor = "tl") => {
    const layout = clone(DEFAULT_LAYOUT);
    layout.widgets.clock = { anchor, dx, dy, scale: "md", visible: true };
    return layout;
  };
  assert.equal(validate(make(60, 60)).ok, true);
  assert.deepEqual(validate(make(60.004, 0)), BAD, "60.004 would round to 60 but is above the limit");
  assert.deepEqual(validate(make(0, 60.0001)), BAD);
  assert.deepEqual(validate(make(-0.001, 0)), BAD);
  assert.equal(validate(make(-0, 0)).layout.widgets.clock.dx, 0);
  assert.equal(Object.is(validate(make(-0, 0)).layout.widgets.clock.dx, 0), true);
  assert.equal(validate(make(-60, 0, "tc")).ok, true);
  assert.deepEqual(validate(make(-60.001, 0, "bc")), BAD);
  assert.equal(validate(make(1.005, 2.345)).layout.widgets.clock.dx, 1);
  assert.equal(validate(make(1.234, 5.678)).layout.widgets.clock.dy, 5.68);
});

test("a widget with one bad field returns whole to its default in normalize", async () => {
  const { normalize, DEFAULT_LAYOUT } = await load();
  const input = clone(DEFAULT_LAYOUT);
  input.widgets.clock = { anchor: "br", dx: 5, dy: 6, scale: "xx", visible: false }; // bad scale: anchor, dx, dy and visible are lost too
  input.widgets.money = { anchor: "bl", dx: 3, dy: 4, scale: "lg", visible: false }; // good
  input.widgets.identity = { anchor: "bl", dx: 1e999 === Infinity ? Infinity : 1, dy: 1, scale: "lg", visible: false };
  const out = normalize(input);
  assert.deepEqual(out.widgets.clock, DEFAULT_LAYOUT.widgets.clock);
  assert.deepEqual(out.widgets.identity, DEFAULT_LAYOUT.widgets.identity);
  assert.deepEqual(out.widgets.money, { anchor: "bl", dx: 3, dy: 4, scale: "lg", visible: false });
});

test("normalize ignores version and forces health and toasts visible", async () => {
  const { normalize, DEFAULT_LAYOUT } = await load();
  const input = clone(DEFAULT_LAYOUT);
  input.version = 99;
  input.widgets.health.visible = false;
  input.widgets.toasts.visible = false;
  input.widgets.clock.visible = false;
  const out = normalize(input);
  assert.equal(out.version, 1);
  assert.equal(out.widgets.health.visible, true);
  assert.equal(out.widgets.toasts.visible, true);
  assert.equal(out.widgets.clock.visible, false);
  assert.deepEqual(normalize({ ...clone(DEFAULT_LAYOUT), version: undefined }), DEFAULT_LAYOUT);
});

test("normalize and validate never throw on hostile input", async () => {
  const { normalize, validate } = await load();
  const hostile = [
    undefined, null, 0, "x", [], () => 1, Symbol("x"), new Date(), new Map(), 5n,
    new Proxy({}, { ownKeys() { throw new Error("boom"); }, getPrototypeOf() { throw new Error("boom"); }, getOwnPropertyDescriptor() { throw new Error("boom"); } }),
    { widgets: new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("boom"); }, getPrototypeOf() { return Object.prototype; } }) },
    JSON.parse('{"__proto__": {"polluted": 1}, "widgets": {"__proto__": {"polluted": 1}}}'),
    Object.assign(Object.create(null), clone(fixtures.defaults)),
  ];
  for (const value of hostile) {
    assert.doesNotThrow(() => normalize(value));
    assert.doesNotThrow(() => validate(value));
    assert.equal(validate(normalize(value)).ok, true);
  }
  assert.equal(validate(Object.assign(Object.create(null), clone(fixtures.defaults))).ok, true);
  assert.equal(Object.prototype.polluted, undefined);
  const getter = clone(fixtures.defaults);
  Object.defineProperty(getter.widgets.clock, "dx", { get: () => 0, enumerable: true });
  assert.deepEqual(validate(getter), BAD);
  const symbolKey = clone(fixtures.defaults);
  symbolKey[Symbol("x")] = 1;
  assert.deepEqual(validate(symbolKey), BAD);
  class Layout {}
  assert.deepEqual(validate(Object.assign(new Layout(), clone(fixtures.defaults))), BAD);
});

test("validate enforces the byte cap with the server's rule", async () => {
  const { validate, DEFAULT_LAYOUT } = await load();
  const size = Buffer.byteLength(JSON.stringify(DEFAULT_LAYOUT), "utf8");
  assert.equal(validate(DEFAULT_LAYOUT, { maxBytes: size }).ok, true);
  assert.deepEqual(validate(DEFAULT_LAYOUT, { maxBytes: size - 1 }), BAD);
  assert.deepEqual(server.validate(DEFAULT_LAYOUT, { maxBytes: size - 1 }), BAD);
  const long = clone(DEFAULT_LAYOUT);
  long.widgets.clock.dx = 1.123456789012345678;
  const rawSize = Buffer.byteLength(JSON.stringify(long), "utf8");
  assert.deepEqual(validate(long, { maxBytes: rawSize - 1 }), BAD, "raw payload size counts");
  assert.equal(validate(long, { maxBytes: rawSize }).ok, true);
  // a 10 000 key input is rejected quickly on the key count
  const big = {};
  for (let i = 0; i < 10000; i += 1) big[`k${i}`] = i;
  const started = process.hrtime.bigint();
  assert.deepEqual(validate(big), BAD);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 50);
});

// ---------------------------------------------------------------------------------------------------------------------
// placement
// ---------------------------------------------------------------------------------------------------------------------

const VIEWPORTS = {
  "1280x720 (16:9)": { width: 1280, height: 720 },
  "1920x1080 (16:9)": { width: 1920, height: 1080 },
  "2560x1440 (16:9)": { width: 2560, height: 1440 },
  "2560x1080 (21:9)": { width: 2560, height: 1080 },
  "3440x1440 (21:9)": { width: 3440, height: 1440 },
  "1024x768 (4:3)": { width: 1024, height: 768 },
  "1600x1200 (4:3)": { width: 1600, height: 1200 },
  "1080x1920 (portrait)": { width: 1080, height: 1920 },
};
// Typical widget boxes in px at 16 px per rem (identity/health 19 rem, clock pill 9 rem, money 13 rem, toasts 22 rem).
const SIZES = [{ width: 19 * 16, height: 5 * 16 }, { width: 9 * 16, height: 3.5 * 16 }, { width: 13 * 16, height: 3 * 16 }, { width: 22 * 16, height: 12 * 16 }];

test("safeArea: centred 16:9 frame and the --hud-safe margin", async () => {
  const { safeArea, rootFontPx } = await load();
  assert.equal(rootFontPx(1920), 16);
  assert.equal(rootFontPx(800), 16);
  assert.equal(rootFontPx(2560), 20);
  assert.equal(rootFontPx(5000), 20);
  const hd = safeArea({ width: 1920, height: 1080 });
  assert.deepEqual(hd.frame, { left: 0, top: 0, width: 1920, height: 1080 });
  assert.equal(hd.margin, 28.8, "1.5vw at 1920");
  assert.deepEqual(hd.safe, { left: 28.8, top: 28.8, right: 1920 - 28.8, bottom: 1080 - 28.8 });
  const ultra = safeArea({ width: 2560, height: 1080 });
  assert.equal(ultra.frame.width, 1920);
  assert.equal(ultra.frame.left, 320);
  assert.equal(ultra.frame.height, 1080);
  assert.equal(ultra.margin, 38.4);
  const square = safeArea({ width: 1024, height: 768 });
  assert.equal(square.frame.width, 1024);
  assert.equal(square.frame.height, 576);
  assert.equal(square.frame.top, 96);
  assert.equal(safeArea({ width: 800, height: 450 }).margin, 16, "minimum 1 rem");
  assert.equal(safeArea({ width: 8000, height: 4500, rem: 20 }).margin, 50, "maximum 2.5 rem");
  for (const bad of [null, undefined, {}, { width: 0, height: 10 }, { width: 10, height: NaN }, { width: -1, height: 5 }, "x"]) assert.equal(safeArea(bad), null);
});

test("placement mirrors hud.css for each anchor (1920x1080, rem 16)", async () => {
  const { placement } = await load();
  const viewport = { width: 1920, height: 1080 };
  const size = { width: 200, height: 100 };
  const base = { dx: 2, dy: 3, scale: "md", visible: true };
  const at = (anchor, extra = {}) => placement({ ...base, anchor, ...extra }, viewport, size);
  const m = 28.8;
  assert.deepEqual([at("tl").x, at("tl").y], [m + 32, m + 48]);
  assert.deepEqual([at("tr").x, at("tr").y], [1920 - m - 32 - 200, m + 48]);
  assert.deepEqual([at("bl").x, at("bl").y], [m + 32, 1080 - m - 48 - 100]);
  assert.deepEqual([at("br").x, at("br").y], [1920 - m - 32 - 200, 1080 - m - 48 - 100]);
  assert.deepEqual([at("tc").x, at("tc").y], [960 + 32 - 100, m + 48]);
  assert.deepEqual([at("bc").x, at("bc").y], [960 + 32 - 100, 1080 - m - 48 - 100]);
  assert.equal(at("tc", { dx: -2 }).x, 960 - 32 - 100, "negative dx moves a centred widget left");
  assert.deepEqual(at("tl").clamped, { x: false, y: false });
  assert.deepEqual([at("tl").dx, at("tl").dy], [2, 3]);
});

test("placement scales the box from the anchor corner (90 / 100 / 120 %)", async () => {
  const { placement } = await load();
  const viewport = { width: 1920, height: 1080 };
  const size = { width: 200, height: 100 };
  const tr = scale => placement({ anchor: "tr", dx: 0, dy: 0, scale }, viewport, size);
  assert.equal(tr("sm").width, 180);
  assert.equal(tr("md").width, 200);
  assert.equal(tr("lg").width, 240);
  for (const scale of ["sm", "md", "lg"]) assert.ok(Math.abs(tr(scale).x + tr(scale).width - (1920 - 28.8)) < 1e-9, "the right edge stays on the margin");
  const bl = placement({ anchor: "bl", dx: 0, dy: 0, scale: "lg" }, viewport, size);
  assert.ok(Math.abs(bl.y + bl.height - (1080 - 28.8)) < 1e-9, "the bottom edge stays on the margin");
  assert.equal(bl.x, 28.8);
});

test("placement clamps a dy of 60 rem into the safe area and reports the effective offsets", async () => {
  const { placement } = await load();
  const viewport = { width: 1920, height: 1080 };
  const size = { width: 300, height: 100 };
  const out = placement({ anchor: "tl", dx: 0, dy: 60, scale: "md" }, viewport, size);
  assert.equal(out.clamped.y, true);
  assert.equal(out.clamped.x, false);
  assert.ok(Math.abs(out.y - (1080 - 28.8 - 100)) < 1e-9);
  assert.ok(Math.abs(out.dy - (1080 - 2 * 28.8 - 100) / 16) < 1e-9);
  assert.equal(out.dx, 0);
  // feeding the effective offsets back changes nothing
  const again = placement({ anchor: "tl", dx: out.dx, dy: out.dy, scale: "md" }, viewport, size);
  assert.equal(again.clamped.y, false);
  assert.ok(Math.abs(again.y - out.y) < 1e-9);
  // bottom anchor with a big dy
  const bottom = placement({ anchor: "br", dx: 60, dy: 60, scale: "lg" }, viewport, size);
  assert.deepEqual(bottom.clamped, { x: false, y: true }, "60 rem of dx still fits at 1920 wide");
  assert.ok(bottom.x >= 28.8 && bottom.y >= 28.8);
  // centred anchor pushed past the edge
  const centred = placement({ anchor: "tc", dx: 60, dy: 0, scale: "md" }, { width: 800, height: 450 }, { width: 352, height: 100 });
  assert.equal(centred.clamped.x, true);
  assert.ok(centred.x + centred.width <= 800 - 16 + 1e-9);
});

test("placement never leaves the safe area: every anchor, extreme offsets, scales, 16:9, 21:9 and 4:3", async () => {
  const { placement, safeArea, ANCHORS, SCALES, MAX_OFFSET } = await load();
  let checked = 0;
  for (const viewport of Object.values(VIEWPORTS)) {
    const { safe } = safeArea(viewport);
    for (const anchor of ANCHORS) {
      for (const scale of SCALES) {
        for (const [dx, dy] of [[0, 0], [MAX_OFFSET, MAX_OFFSET], [MAX_OFFSET, 0], [0, MAX_OFFSET], [14, 4.25], [-MAX_OFFSET, 0], [-MAX_OFFSET, MAX_OFFSET], [13.37, 41.9]]) {
          if (dx < 0 && !["tc", "bc"].includes(anchor)) continue;
          for (const size of SIZES) {
            const out = placement({ anchor, dx, dy, scale }, viewport, size);
            const label = JSON.stringify({ viewport, anchor, scale, dx, dy, size });
            assert.ok(out !== null, label);
            assert.equal(out.overflow, false, label);
            const eps = 1e-6;
            assert.ok(out.x >= safe.left - eps && out.x + out.width <= safe.right + eps, `x outside the safe area ${label}`);
            assert.ok(out.y >= safe.top - eps && out.y + out.height <= safe.bottom + eps, `y outside the safe area ${label}`);
            // the effective offsets are valid layout values and reproduce the same position
            const again = placement({ anchor, dx: out.dx, dy: out.dy, scale }, viewport, size);
            assert.ok(Math.abs(again.x - out.x) < 1e-6 && Math.abs(again.y - out.y) < 1e-6, `offsets do not round trip ${label}`);
            checked += 1;
          }
        }
      }
    }
  }
  assert.ok(checked > 1000);
});

test("the default layout fits at 1920x1080 and 2560x1080 without clamping", async () => {
  const { placement, DEFAULT_LAYOUT } = await load();
  for (const viewport of [VIEWPORTS["1920x1080 (16:9)"], VIEWPORTS["2560x1080 (21:9)"], VIEWPORTS["2560x1440 (16:9)"]]) {
    const rem = viewport.width >= 2560 ? 20 : 16;
    for (const [id, widget] of Object.entries(DEFAULT_LAYOUT.widgets)) {
      const out = placement(widget, viewport, { width: 19 * rem, height: 5 * rem });
      assert.deepEqual(out.clamped, { x: false, y: false }, id);
    }
  }
});

test("on ultrawide the widgets sit in the 16:9 frame, not at the monitor edges", async () => {
  const { placement } = await load();
  const out = placement({ anchor: "tl", dx: 0, dy: 0, scale: "md" }, { width: 3440, height: 1440 }, { width: 100, height: 50 });
  assert.ok(out.x > 400, `x is ${out.x}`);
  const right = placement({ anchor: "tr", dx: 0, dy: 0, scale: "md" }, { width: 3440, height: 1440 }, { width: 100, height: 50 });
  assert.ok(right.x + right.width < 3440 - 400);
});

test("placement returns null for unusable input and a box larger than the safe area is flagged", async () => {
  const { placement } = await load();
  const good = { anchor: "tl", dx: 0, dy: 0, scale: "md" };
  const viewport = { width: 1920, height: 1080 };
  assert.equal(placement(null, viewport, { width: 1, height: 1 }), null);
  assert.equal(placement({ ...good, anchor: "zz" }, viewport, { width: 1, height: 1 }), null);
  assert.equal(placement({ ...good, scale: "xl" }, viewport, { width: 1, height: 1 }), null);
  assert.equal(placement({ ...good, dx: NaN }, viewport, { width: 1, height: 1 }), null);
  assert.equal(placement(good, null, { width: 1, height: 1 }), null);
  assert.equal(placement(good, viewport, { width: -1, height: 1 }), null);
  assert.equal(placement(good, viewport, null), null);
  assert.deepEqual(placement(good, viewport).width, 0, "size defaults to a point");
  const huge = placement(good, viewport, { width: 5000, height: 5000 });
  assert.equal(huge.overflow, true);
  assert.equal(huge.x, 28.8);
  assert.equal(huge.y, 28.8);
});
