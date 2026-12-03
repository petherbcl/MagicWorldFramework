"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Static checks over the already built menu page (client/menu/, produced by `npm run build:menu`, never hand-edited),
// over the page sources (menu-ui-src/src) and over the packaging in package.json. Nothing here runs the build.
const ROOT = path.join(__dirname, "..");
const MENU = path.join(ROOT, "client", "menu");
const SRC = path.join(ROOT, "menu-ui-src", "src");
const read = file => fs.readFileSync(file, "utf8");
const manifest = JSON.parse(read(path.join(ROOT, "package.json")));

function files(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...files(full)); else result.push(full);
  }
  return result;
}
const html = () => read(path.join(MENU, "index.html"));
const assets = () => files(path.join(MENU, "assets"));
const bundles = () => assets().filter(file => file.endsWith(".js"));
const styles = () => assets().filter(file => file.endsWith(".css"));

test("the build output exists", () => {
  assert.ok(fs.existsSync(path.join(MENU, "index.html")), "run npm.cmd run build:menu --prefix resources/ms-core first");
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
    assert.ok(fs.existsSync(path.join(MENU, "assets", url.slice(2))), `${url} is missing from assets/`);
  }
});

test("the page carries the 'self'-only CSP", () => {
  assert.match(html(), /http-equiv="Content-Security-Policy"[^>]*script-src 'self'[^>]*style-src 'self'/);
});

test("no external URL in the page, the stylesheet or the script code", () => {
  const page = html();
  const markupUrls = [...page.matchAll(/(?:src|href|action|poster)\s*=\s*["']([^"']*)["']/gi)].map(match => match[1]);
  for (const url of markupUrls) assert.doesNotMatch(url, /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i, `external reference ${url}`);
  assert.doesNotMatch(page, /@import|url\(\s*["']?https?:/i);

  const css = read(styles()[0]).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /@import/i);
  assert.doesNotMatch(css, /(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i, "external URL in CSS");

  // React and the DOM code carry XML namespace identifiers and one docs link in an error message (never fetched).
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

test("the page does not define a global Hud (the game's Hud API lives in the client scripts)", () => {
  const globalHud = /\b(?:window|globalThis|self|top|parent)\s*\.\s*Hud\b|\b(?:window|globalThis|self)\s*\[\s*["'`]Hud["'`]\s*\]/;
  for (const file of bundles()) {
    const code = read(file);
    assert.match(code, /^\s*\(function\s*\(\)\s*\{/, "the bundle is a classic IIFE");
    assert.match(code, /\}\)\(\);?\s*$/, "the IIFE is closed at the end");
    assert.doesNotMatch(code, globalHud, "assignment to a global Hud");
    assert.doesNotMatch(code, /^\s*(?:var|let|const|function|class)\s+Hud\b/m, "top-level Hud declaration");
    assert.doesNotMatch(code, /\bdefineProperty\(\s*(?:window|globalThis|self)\s*,\s*["'`]Hud["'`]/);
  }
  for (const file of files(SRC).filter(name => /\.(?:jsx?|mjs)$/.test(name))) {
    const code = read(file);
    assert.doesNotMatch(code, globalHud, `${path.relative(ROOT, file)} sets a global Hud`);
    assert.doesNotMatch(code, /^\s*(?:var|let|const|function|class)\s+Hud\b/m, `${path.relative(ROOT, file)} declares a top-level Hud`);
  }
});

test("the simulated server is dev-only dead code in the game build", () => {
  for (const file of bundles()) assert.doesNotMatch(read(file), /__menuSim|handoff-silent/, "simulation left in the bundle");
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

test("the page does not import the transitions-polish _root.css", () => {
  for (const file of files(SRC).filter(name => /\.(?:css|jsx?|mjs)$/.test(name))) {
    // Only an actual import counts: the shared tokens file mentions _root.css in a comment.
    assert.doesNotMatch(read(file), /(?:@import|\bimport\b|\bfrom\b)[^;\n]*_root\.css/,`${path.relative(ROOT, file)} imports _root.css`);
  }
});

test("the --menu-* tokens are present in the page tokens", () => {
  const css = read(path.join(SRC, "styles", "design-tokens.css"));
  for (const token of ["--menu-panel-bg", "--menu-hole-fill", "--menu-action-h", "--menu-hole-settle-ms"]) {
    assert.ok(css.includes(`${token}:`), `${token} missing`);
  }
});

test("packaging: every mafiahub.files and clientScripts path exists", () => {
  const { files: declared, clientScripts, serverScripts } = manifest.mafiahub;
  assert.ok(declared.includes("client/menu/**"), "client/menu/** is shipped to clients");
  for (const entry of [...clientScripts, ...serverScripts]) {
    assert.ok(fs.existsSync(path.join(ROOT, entry)), `${entry} does not exist`);
  }
  for (const entry of declared) {
    if (entry.endsWith("/**")) {
      const dir = path.join(ROOT, entry.slice(0, -3));
      assert.ok(fs.existsSync(dir) && files(dir).length >= 1, `${entry} matches no file`);
    } else {
      assert.ok(fs.existsSync(path.join(ROOT, entry)), `${entry} does not exist`);
    }
  }
});

test("packaging: the registration page (client/ui) is still shipped and present", () => {
  for (const entry of ["client/ui/index.html", "client/ui/app.js", "client/ui/style.css"]) {
    assert.ok(manifest.mafiahub.files.includes(entry), `${entry} dropped from mafiahub.files`);
    assert.ok(fs.existsSync(path.join(ROOT, entry)), `${entry} missing`);
  }
});

test("scripts: build:menu and dev:menu delegate to menu-ui-src", () => {
  assert.match(manifest.scripts["build:menu"], /--prefix menu-ui-src/);
  assert.match(manifest.scripts["dev:menu"], /--prefix menu-ui-src/);
});
