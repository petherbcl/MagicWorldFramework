"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Static checks over the already built page (client/ui/, produced by `npm run build:ui`, never hand-edited) and
// over the page sources (ui-src/src). Nothing here runs the build.
const ROOT = path.join(__dirname, "..");
const UI = path.join(ROOT, "client", "ui");
const SRC = path.join(ROOT, "ui-src", "src");
const read = file => fs.readFileSync(file, "utf8");

function files(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...files(full)); else result.push(full);
  }
  return result;
}
const html = () => read(path.join(UI, "index.html"));
const assets = () => files(path.join(UI, "assets"));
const bundles = () => assets().filter(file => file.endsWith(".js"));
const styles = () => assets().filter(file => file.endsWith(".css"));

test("the build output exists", () => {
  assert.ok(fs.existsSync(path.join(UI, "index.html")), "run npm.cmd run build:ui --prefix resources/ms-hud first");
  assert.ok(bundles().length >= 1);
});

test("index.html loads classic deferred scripts: no type=module and no crossorigin", () => {
  const page = html();
  const scripts = [...page.matchAll(/<script\b[^>]*>/gi)].map(match => match[0]);
  assert.ok(scripts.length >= 1);
  for (const tag of scripts) {
    assert.match(tag, /\bdefer\b/, `script without defer: ${tag}`);
    assert.match(tag, /\bsrc="\.\/assets\/[^"]+\.js"/, `script is not a local relative file: ${tag}`);
  }
  assert.doesNotMatch(page, /type\s*=\s*["']?module/i);
  assert.doesNotMatch(page, /crossorigin/i);
  assert.doesNotMatch(page, /modulepreload/i);
});

test("there is exactly one CSS file and the page links it", () => {
  assert.equal(styles().length, 1, "exactly one CSS file");
  const links = [...html().matchAll(/<link\b[^>]*rel\s*=\s*["']stylesheet["'][^>]*>/gi)];
  assert.equal(links.length, 1);
  assert.match(links[0][0], new RegExp(`href="\\./assets/${path.basename(styles()[0]).replace(/[.]/g, "\\.")}"`));
});

test("the local font is referenced by a relative URL and the file exists", () => {
  const css = read(styles()[0]);
  const urls = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map(match => match[1]);
  const fonts = urls.filter(url => /\.woff2?$/i.test(url));
  assert.ok(fonts.length >= 1, "a font url() is present");
  for (const url of urls) {
    assert.match(url, /^\.\/[^/:]+$/, `non-relative or nested url(${url})`);
    assert.ok(fs.existsSync(path.join(UI, "assets", url.slice(2))), `${url} is missing from assets/`);
  }
});

test("no external URL in the page, the stylesheet or the script code", () => {
  const page = html();
  // The only absolute URL allowed in the markup would be none at all (the CSP is default-src 'none').
  const markupUrls = [...page.matchAll(/(?:src|href|action|poster)\s*=\s*["']([^"']*)["']/gi)].map(match => match[1]);
  for (const url of markupUrls) assert.doesNotMatch(url, /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i, `external reference ${url}`);
  assert.doesNotMatch(page, /@import|url\(\s*["']?https?:/i);

  // CSS: strip comments (the Tailwind banner carries its home page), then no scheme anywhere.
  const css = read(styles()[0]).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /@import/i);
  assert.doesNotMatch(css, /(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i, "external URL in CSS");

  // JS: React and the DOM code carry XML namespace identifiers and one docs link in an error message. They are
  // identifiers, never fetched. Everything else is rejected, and so is any network API.
  const allowed = [/^http:\/\/www\.w3\.org\//, /^https:\/\/react\.dev\/errors\//];
  for (const file of bundles()) {
    const code = read(file);
    for (const match of code.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'`)]*/gi)) {
      const url = match[0];
      if (!/^https?:/i.test(url)) continue;
      assert.ok(allowed.some(pattern => pattern.test(url)), `unexpected external URL in ${path.basename(file)}: ${url}`);
    }
    assert.doesNotMatch(code, /\bfetch\s*\(|new\s+XMLHttpRequest|new\s+WebSocket|sendBeacon|importScripts/, "network API in the bundle");
  }
});

test("the page does not define a global Hud (the game's Hud API lives in the client script)", () => {
  for (const file of bundles()) {
    const code = read(file);
    assert.match(code, /^\s*\(function\s*\(\)\s*\{/, "the bundle is a classic IIFE");
    assert.match(code, /\}\)\(\);?\s*$/, "the IIFE is closed at the end");
    assert.doesNotMatch(code, /\b(?:window|globalThis|self|top|parent)\s*\.\s*Hud\b|\b(?:window|globalThis|self)\s*\[\s*["'`]Hud["'`]\s*\]/, "assignment to a global Hud");
    assert.doesNotMatch(code, /^\s*(?:var|let|const|function|class)\s+Hud\b/m, "top-level Hud declaration");
    assert.doesNotMatch(code, /\bdefineProperty\(\s*(?:window|globalThis|self)\s*,\s*["'`]Hud["'`]/);
  }
  for (const file of files(SRC).filter(name => /\.(?:jsx?|mjs)$/.test(name))) {
    const code = read(file);
    assert.doesNotMatch(code, /\b(?:window|globalThis|self)\s*\.\s*Hud\b|\b(?:window|globalThis|self)\s*\[\s*["'`]Hud["'`]\s*\]/, `${path.relative(ROOT, file)} sets a global Hud`);
    assert.doesNotMatch(code, /^\s*(?:var|let|const|function|class)\s+Hud\b/m, `${path.relative(ROOT, file)} declares a top-level Hud`);
  }
});

test("the page source has no HTML sink, eval or dynamic code", () => {
  const sources = files(SRC).filter(name => /\.(?:jsx?|mjs)$/.test(name));
  assert.ok(sources.length >= 1);
  for (const file of sources) {
    const code = read(file);
    const where = path.relative(ROOT, file);
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write/, `${where} uses an HTML sink`);
    assert.doesNotMatch(code, /\beval\s*\(|new\s+Function\s*\(/, `${where} uses eval or Function`);
    assert.doesNotMatch(code, /setTimeout\s*\(\s*["'`]|setInterval\s*\(\s*["'`]/, `${where} passes a string to a timer`);
  }
});
