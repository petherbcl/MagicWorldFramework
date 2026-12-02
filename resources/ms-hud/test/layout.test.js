"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const layout = require("../server/layout");
const { normalize, validate, serialize, defaults, DEFAULT_LAYOUT, WIDGET_IDS } = layout;

const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "layout-cases.json"), "utf8"));
const BAD = { ok: false, code: "INVALID_LAYOUT" };

const clone = (value) => JSON.parse(JSON.stringify(value));

test("defaults follow plan 3.4 with money.dy 4.25 (U33)", () => {
  assert.deepEqual(clone(DEFAULT_LAYOUT), fixtures.defaults);
  assert.equal(DEFAULT_LAYOUT.widgets.money.dy, 4.25);
  assert.equal(DEFAULT_LAYOUT.widgets.identity.dy, 5.25);
  assert.deepEqual(DEFAULT_LAYOUT.widgets.toasts, { anchor: "tc", dx: 14, dy: 0, scale: "md", visible: true });
  assert.deepEqual([...WIDGET_IDS], ["identity", "health", "clock", "money", "toasts"]);
  assert.equal(DEFAULT_LAYOUT.toastDuration, 1);
});

test("scale steps are 90 / 100 / 120 percent", () => {
  assert.deepEqual({ ...layout.SCALE_FACTORS }, { sm: 0.9, md: 1, lg: 1.2 });
  assert.deepEqual([...layout.SCALES], ["sm", "md", "lg"]);
  for (const scale of layout.SCALES) {
    const input = clone(DEFAULT_LAYOUT);
    input.widgets.clock.scale = scale;
    assert.equal(validate(input).layout.widgets.clock.scale, scale);
  }
});

test("DEFAULT_LAYOUT is deeply frozen and defaults() returns independent copies", () => {
  assert.throws(() => { "use strict"; DEFAULT_LAYOUT.widgets.money.dy = 1; }, TypeError);
  const a = defaults();
  const b = defaults();
  a.widgets.money.dy = 9;
  assert.equal(b.widgets.money.dy, 4.25);
  assert.equal(DEFAULT_LAYOUT.widgets.money.dy, 4.25);
  assert.deepEqual(normalize(null), DEFAULT_LAYOUT);
  assert.notEqual(normalize(null).widgets, DEFAULT_LAYOUT.widgets);
});

test("fixture file has at least 25 cases with expected outcomes", () => {
  assert.ok(fixtures.cases.length >= 25);
  assert.ok(fixtures.cases.filter((c) => c.validate.ok).length >= 5);
  assert.ok(fixtures.cases.filter((c) => !c.validate.ok).length >= 20);
  for (const c of fixtures.cases) {
    assert.equal(typeof c.name, "string");
    assert.ok("input" in c && "validate" in c && "normalize" in c, c.name);
  }
});

for (const c of fixtures.cases) {
  test(`fixture validate: ${c.name}`, () => {
    const result = validate(c.input);
    if (c.validate.ok) {
      assert.deepEqual(result, c.validate);
      assert.deepEqual(validate(result.layout), c.validate, "idempotent");
    } else {
      assert.deepEqual(result, BAD);
    }
    assert.equal(Object.prototype.polluted, undefined);
  });

  test(`fixture normalize: ${c.name}`, () => {
    const result = normalize(c.input);
    assert.deepEqual(result, c.normalize);
    assert.deepEqual(normalize(result), result, "idempotent");
    assert.deepEqual(validate(result), { ok: true, layout: result }, "normalize output is always valid");
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call({}, "polluted"), false);
  });
}

test("validate rejects whole payloads: negative zero and rounding are normalised", () => {
  const input = clone(DEFAULT_LAYOUT);
  input.widgets.money.dx = -0;
  const result = validate(input);
  assert.equal(result.ok, true);
  assert.equal(Object.is(result.layout.widgets.money.dx, 0), true);
});

test("validate forces health and toasts visible and rounds to 2 decimals", () => {
  const input = clone(DEFAULT_LAYOUT);
  input.widgets.health.visible = false;
  input.widgets.toasts.visible = false;
  input.widgets.identity.dx = 1.23456;
  const { ok, layout: out } = validate(input);
  assert.equal(ok, true);
  assert.equal(out.widgets.health.visible, true);
  assert.equal(out.widgets.toasts.visible, true);
  assert.equal(out.widgets.identity.dx, 1.23);
  // the input is never mutated
  assert.equal(input.widgets.health.visible, false);
  assert.equal(input.widgets.identity.dx, 1.23456);
});

test("validate returns a new object and does not alias the input", () => {
  const input = clone(DEFAULT_LAYOUT);
  const { layout: out } = validate(input);
  assert.notEqual(out, input);
  assert.notEqual(out.widgets.clock, input.widgets.clock);
});

test("validate rejects hostile object shapes without throwing", () => {
  const good = clone(DEFAULT_LAYOUT);
  const cases = {
    "symbol key": () => { const l = clone(good); l[Symbol("x")] = 1; return l; },
    "non-enumerable extra key": () => { const l = clone(good); Object.defineProperty(l, "hidden", { value: 1, enumerable: false }); return l; },
    "getter instead of data property": () => {
      const l = clone(good);
      Object.defineProperty(l.widgets.clock, "dx", { get: () => 0, enumerable: true });
      return l;
    },
    "class instance": () => { class Layout {} const l = Object.assign(new Layout(), good); return l; },
    "Date": () => new Date(),
    "Map": () => new Map(),
    "function": () => () => good,
    "proxy that throws": () => new Proxy({}, { ownKeys() { throw new Error("boom"); }, getPrototypeOf() { throw new Error("boom"); } }),
    "bigint field": () => { const l = clone(good); l.widgets.clock.dx = 5n; return l; },
    "NaN field": () => { const l = clone(good); l.widgets.clock.dx = NaN; return l; },
    "boxed number": () => { const l = clone(good); l.widgets.clock.dx = new Number(1); return l; },
    "undefined": () => undefined,
  };
  for (const [name, make] of Object.entries(cases)) {
    assert.deepEqual(validate(make()), BAD, name);
  }
});

test("validate accepts a null-prototype layout", () => {
  const input = Object.assign(Object.create(null), clone(DEFAULT_LAYOUT));
  assert.equal(validate(input).ok, true);
});

test("validate enforces the byte cap (options.maxBytes) on the payload", () => {
  const size = Buffer.byteLength(JSON.stringify(DEFAULT_LAYOUT), "utf8");
  assert.ok(size < layout.MAX_LAYOUT_BYTES);
  assert.equal(validate(clone(DEFAULT_LAYOUT), { maxBytes: size }).ok, true);
  assert.deepEqual(validate(clone(DEFAULT_LAYOUT), { maxBytes: size - 1 }), BAD);
  assert.equal(layout.MAX_LAYOUT_BYTES, 2048);
});

test("the worst valid payload (long unrounded numbers) stays under 2048 bytes", () => {
  const input = clone(DEFAULT_LAYOUT);
  for (const id of WIDGET_IDS) {
    input.widgets[id].dx = 1.2345678901234567;
    input.widgets[id].dy = 59.99999999999999;
  }
  const result = validate(input);
  assert.equal(result.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(input), "utf8") <= layout.MAX_LAYOUT_BYTES);
  assert.ok(Buffer.byteLength(serialize(result.layout), "utf8") <= layout.MAX_LAYOUT_BYTES);
});

test("a payload padded past 2048 bytes is rejected", () => {
  const input = clone(DEFAULT_LAYOUT);
  input.padding = "x".repeat(3000);
  assert.deepEqual(validate(input), BAD);
  assert.equal(normalize(input).toastDuration, 1);
});

test("serialize produces canonical JSON of the normalised layout", () => {
  const json = serialize(null);
  assert.deepEqual(JSON.parse(json), DEFAULT_LAYOUT);
  assert.equal(json, JSON.stringify(DEFAULT_LAYOUT));
  const messy = clone(DEFAULT_LAYOUT);
  messy.widgets.health.visible = "no";
  messy.extra = true;
  assert.equal(serialize(messy), json);
  assert.equal(serialize(JSON.parse(serialize(messy))), json, "round trip");
});

test("serialize throws LayoutError over the cap", () => {
  assert.throws(
    () => serialize(DEFAULT_LAYOUT, { maxBytes: 10 }),
    (error) => error instanceof layout.LayoutError && error.code === "INVALID_LAYOUT",
  );
});

test("normalize never throws, whatever the input", () => {
  let deep = {};
  for (let i = 0; i < 100000; i += 1) deep = { widgets: deep };
  const circular = {};
  circular.widgets = circular;
  const withGetter = {};
  Object.defineProperty(withGetter, "widgets", { get() { throw new Error("boom"); }, enumerable: true });
  const inputs = [
    undefined, null, "", "string", "{\"version\":1}", 0, 1, NaN, Infinity, 5n, true, Symbol("s"),
    [], [1, 2, 3], {}, () => 1, new Date(), new Map(), deep, circular, withGetter,
    new Proxy({}, { get() { throw new Error("boom"); }, getOwnPropertyDescriptor() { throw new Error("boom"); } }),
    { widgets: "x", toastDuration: {} },
    { widgets: { clock: { anchor: "tr", dx: 1e308, dy: -1e308, scale: "md", visible: true } } },
    { widgets: { clock: { anchor: "tr", dx: "1e3", dy: [], scale: {}, visible: 1 } } },
  ];
  for (const input of inputs) {
    let result;
    assert.doesNotThrow(() => { result = normalize(input); });
    assert.deepEqual(validate(result), { ok: true, layout: result });
    assert.doesNotThrow(() => validate(input));
  }
});

test("normalize falls back per widget and keeps the good ones", () => {
  const input = clone(DEFAULT_LAYOUT);
  input.widgets.identity.scale = "lg";
  input.widgets.clock.dx = 1e308;
  input.widgets.money.anchor = "nowhere";
  input.widgets.toasts.dx = -5; // valid: centre anchor
  input.toastDuration = 7;
  const out = normalize(input);
  assert.equal(out.widgets.identity.scale, "lg");
  assert.deepEqual(out.widgets.clock, DEFAULT_LAYOUT.widgets.clock);
  assert.deepEqual(out.widgets.money, DEFAULT_LAYOUT.widgets.money);
  assert.equal(out.widgets.toasts.dx, -5);
  assert.equal(out.toastDuration, 1);
});

test("normalize re-forces health and toasts and ignores unknown ids and the version", () => {
  const input = clone(DEFAULT_LAYOUT);
  input.version = 99;
  input.widgets.health.visible = false;
  input.widgets.toasts.visible = false;
  input.widgets.stamina = { anchor: "tl", dx: 0, dy: 0, scale: "md", visible: true };
  const out = normalize(input);
  assert.equal(out.version, 1);
  assert.equal(out.widgets.health.visible, true);
  assert.equal(out.widgets.toasts.visible, true);
  assert.equal("stamina" in out.widgets, false);
});

test("normalize does not read inherited properties", () => {
  const proto = { widgets: { clock: { anchor: "tl", dx: 3, dy: 3, scale: "lg", visible: true } }, toastDuration: 2 };
  const input = Object.create(proto);
  assert.equal(normalize(input).toastDuration, 1);
  assert.deepEqual(normalize(input), DEFAULT_LAYOUT);
});

test("prototype pollution payloads leave Object.prototype untouched", () => {
  const payloads = [
    "{\"__proto__\":{\"polluted\":true},\"version\":1}",
    "{\"constructor\":{\"prototype\":{\"polluted\":true}},\"version\":1}",
    "{\"version\":1,\"toastDuration\":1,\"widgets\":{\"__proto__\":{\"polluted\":true}}}",
    "{\"version\":1,\"toastDuration\":1,\"widgets\":{\"clock\":{\"__proto__\":{\"polluted\":true},\"anchor\":\"tr\",\"dx\":0,\"dy\":0,\"scale\":\"md\",\"visible\":true}}}",
  ];
  for (const text of payloads) {
    const input = JSON.parse(text);
    assert.deepEqual(validate(input), BAD, text);
    const out = normalize(input);
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(({}).polluted, undefined);
    assert.equal(out.polluted, undefined);
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
  }
});

test("validate cost does not depend on input size (10 000 keys under 50 ms)", () => {
  const wide = {};
  for (let i = 0; i < 10000; i += 1) wide[`k${i}`] = i;
  const wideWidgets = clone(DEFAULT_LAYOUT);
  wideWidgets.widgets = {};
  for (let i = 0; i < 10000; i += 1) wideWidgets.widgets[`w${i}`] = { anchor: "tl", dx: 0, dy: 0, scale: "md", visible: true };
  const wideWidget = clone(DEFAULT_LAYOUT);
  for (let i = 0; i < 10000; i += 1) wideWidget.widgets.clock[`f${i}`] = i;

  for (const input of [wide, wideWidgets, wideWidget]) {
    validate(input); // warm up
    const started = process.hrtime.bigint();
    const result = validate(input);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.deepEqual(result, BAD);
    assert.ok(elapsedMs < 50, `took ${elapsedMs} ms`);
    const startedNormalize = process.hrtime.bigint();
    normalize(input);
    assert.ok(Number(process.hrtime.bigint() - startedNormalize) / 1e6 < 50);
  }
});

test("validate and normalize are idempotent on every accepted fixture and on random valid layouts", () => {
  const anchors = layout.ANCHORS;
  let seed = 12345;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let n = 0; n < 200; n += 1) {
    const input = clone(DEFAULT_LAYOUT);
    for (const id of WIDGET_IDS) {
      const anchor = anchors[Math.floor(random() * anchors.length)];
      const center = layout.CENTER_ANCHORS.includes(anchor);
      input.widgets[id] = {
        anchor,
        dx: (center ? random() * 120 - 60 : random() * 60),
        dy: random() * 60,
        scale: layout.SCALES[Math.floor(random() * 3)],
        visible: random() > 0.5,
      };
    }
    input.toastDuration = random() > 0.5 ? 1 : 2;
    const first = validate(input);
    assert.equal(first.ok, true);
    assert.deepEqual(validate(first.layout), first);
    assert.deepEqual(normalize(first.layout), first.layout);
    assert.deepEqual(normalize(input), first.layout, "lenient and strict agree on valid input");
    for (const id of WIDGET_IDS) {
      const { dx, dy } = first.layout.widgets[id];
      assert.equal(Math.round(dx * 100) / 100, dx);
      assert.equal(Math.round(dy * 100) / 100, dy);
    }
  }
});
