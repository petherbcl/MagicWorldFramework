// Build checks of the inventory page (STORY-07.01). No UI test runner is added in v1 (plan 4.12 ruling 11), so the rules the story states
// as "a review or a build check searches the sources" are enforced here with plain node (no dependency):
//   node tools/check.mjs          the sources under src/ and the contracts (codes, tokens, mocked catalog)
//   node tools/check.mjs --dist   additionally the build output in ../client/ui (run it after `npm run build`)
// Exit code 1 on any failure; every failure names the file and the rule.
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const uiRoot = join(here, "..");
const src = join(uiRoot, "src");
const resource = join(uiRoot, "..");
const require = createRequire(import.meta.url);
const failures = [];
const notes = [];
const fail = (where, message) => failures.push(`${where}: ${message}`);
const rel = file => relative(resource, file).split(sep).join("/");
const read = file => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// ---- 1. Source rules (ruling 4.13-8 and 4.13-9, PR-6) -----------------------------------------------------------------------------
// Comments are stripped first so a rule can be quoted in a comment without tripping itself.
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
const SOURCE_RULES = [
  [/\bstyle\s*=\s*["'`]/, 'a style="" attribute (CSSOM only; the CSP blocks inline styles)', ["js", "jsx"]],
  [/setAttribute\(\s*["'`]style["'`]/, 'setAttribute("style") (use style.setProperty / style.translate / classes)', ["js", "jsx"]],
  [/<style[\s>]/, "an injected <style> element (style-src 'self')", ["js", "jsx"]],
  [/createElement\(\s*["'`]style["'`]/, 'createElement("style") (style-src \'self\')', ["js", "jsx"]],
  [/adoptedStyleSheets|insertRule\(/, "a constructed stylesheet (style-src 'self')", ["js", "jsx"]],
  [/dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML/, "raw HTML injection", ["js", "jsx"]],
  [/\.style\.transform\b|setProperty\(\s*["'`]transform["'`]|\btransform\s*:\s*["'`]/, "a transform write (use the individual translate / scale properties, no transform fallback, ruling 4.13-9)", ["js", "jsx"]],
  [/\b(?:e|ev|evt|event|nativeEvent|keyEvent)\.code\b/, "KeyboardEvent.code (it arrives empty in this CEF, read event.key, ruling 4.13-8)", ["js", "jsx"]],
  [/\bKeyboardEvent\.code\b/, "KeyboardEvent.code (read event.key)", ["js", "jsx"]],
  [/\.code\s*[!=]==?\s*["'`](?:Key[A-Z]|Digit\d|Numpad|Arrow\w+|Escape|Enter|Space|Tab)\b/, "a key name compared with .code (read event.key)", ["js", "jsx"]],
  [/type\s*=\s*["']module["']|crossorigin/i, 'type="module" / crossorigin (classic IIFE with defer, PR-6)', ["js", "jsx"]],
];
const SERVICE_CODES_NOT_ON_WIRE = ["TOO_HEAVY", "REVISION_CONFLICT", "SLOT_LOCKED", "ACCESS_DENIED", "TOO_FAR", "ITEM_BROKEN", "DATABASE_UNAVAILABLE", "NOT_READY"];

for (const file of walk(src)) {
  const ext = file.split(".").pop();
  if (!["js", "jsx", "css"].includes(ext)) continue;
  const text = stripComments(read(file));
  for (const [pattern, what, exts] of SOURCE_RULES) {
    if (exts.includes(ext) && pattern.test(text)) fail(rel(file), `found ${what}`);
  }
  if (ext !== "css") {
    for (const code of SERVICE_CODES_NOT_ON_WIRE) {
      if (new RegExp(`["'\`]${code}["'\`]`).test(text)) fail(rel(file), `spells the service code "${code}" (the page only knows wire codes, plan 4.12 ruling 1)`);
    }
  }
}

// ---- 2. Tokens: the copied design tokens and the JS mirror ----------------------------------------------------------------------------
const invDecls = css => {
  const map = new Map();
  for (const match of css.matchAll(/^\s*(--inv-[a-z0-9-]+)\s*:\s*([^;]+);/gm)) map.set(match[1], match[2].trim());
  return map;
};
const copied = invDecls(read(join(src, "styles", "design-tokens.css")));
const designFile = join(resource, "..", "..", "docs", "design", "design-tokens.css");
if (existsSync(designFile)) {
  const design = invDecls(read(designFile));
  if (design.size === 0) fail("docs/design/design-tokens.css", "no --inv-* tokens found (INVENTORY EXTENSION block missing)");
  for (const [name, value] of design) {
    if (!copied.has(name)) fail("src/styles/design-tokens.css", `missing ${name} of the design file`);
    else if (copied.get(name) !== value) fail("src/styles/design-tokens.css", `${name} differs from docs/design/design-tokens.css ("${copied.get(name)}" vs "${value}")`);
  }
  for (const name of copied.keys()) if (!design.has(name)) fail("src/styles/design-tokens.css", `${name} is not in the design file (tokens are copied, not redefined)`);
} else {
  notes.push("docs/design/design-tokens.css not present (docs/ is not versioned): the token copy was not compared with the design file");
}
if (copied.size === 0) fail("src/styles/design-tokens.css", "no --inv-* tokens found");

const { TOKEN_VALUES } = await import(pathToFileURL(join(src, "tokens.js")).href);
for (const [name, value] of Object.entries(TOKEN_VALUES)) {
  const css = copied.get(name);
  const parsed = css === undefined ? null : /^(\d+(?:\.\d+)?)(?:ms|px)?$/.exec(css);
  if (!parsed) fail("src/tokens.js", `${name} is not a plain number in the CSS (${css ?? "missing"})`);
  else if (Number(parsed[1]) !== value) fail("src/tokens.js", `${name} is ${value} here but ${css} in the CSS`);
}

// ---- 3. Wire codes, reason texts, mocked catalog -------------------------------------------------------------------------------------
const codes = require(join(resource, "server", "codes.js"));
const contract = await import(pathToFileURL(join(src, "contract.js")).href);
const reasons = await import(pathToFileURL(join(src, "reasons.js")).href);
const mock = await import(pathToFileURL(join(src, "dev", "mockServer.js")).href);
const mockData = await import(pathToFileURL(join(src, "dev", "mockData.js")).href);

const wire = new Set(codes.WIRE_CODES);
const known = new Set([...reasons.HANDOFF_CODES, ...reasons.GENERIC_CODES]);
for (const code of wire) if (!known.has(code)) fail("src/reasons.js", `wire code ${code} (server/codes.js) has no text and is not listed as generic`);
for (const code of known) if (!wire.has(code)) fail("src/reasons.js", `${code} is not a wire code of server/codes.js (the page never receives it)`);
for (const code of reasons.GENERIC_CODES) if (reasons.HANDOFF_CODES.includes(code)) fail("src/reasons.js", `${code} is both generic and handoff`);

const generic = reasons.reasonMessage("DEFINITELY_NOT_A_CODE");
for (const code of [...wire, "DEFINITELY_NOT_A_CODE", "__proto__", undefined, null, 42]) {
  const message = reasons.reasonMessage(code);
  const text = reasons.messageText(message);
  if (!message.text || text.trim().length < 5) fail("src/reasons.js", `empty text for ${String(code)}`);
  if (typeof code === "string" && code.length > 3 && text.includes(code)) fail("src/reasons.js", `the text of ${code} shows the raw code`);
  const isGeneric = message.generic === true;
  if (reasons.GENERIC_CODES.includes(code) !== isGeneric && wire.has(code)) fail("src/reasons.js", `${code}: generic flag does not match GENERIC_CODES`);
  if (!wire.has(code) && !isGeneric) fail("src/reasons.js", `${String(code)} is not a wire code and must get the generic text`);
}
if (generic.generic !== true) fail("src/reasons.js", "an unknown code must map to the generic text");

// The handoff section 11 / 4.9 / 4.10 texts that the story names, verbatim.
const expectText = (label, actual, expected) => { if (actual !== expected) fail("src/reasons.js", `${label}: "${actual}" is not the handoff text "${expected}"`); };
const t = (code, ctx) => reasons.messageText(reasons.reasonMessage(code, ctx));
const NB = " ";
expectText("OFFLINE", t("OFFLINE"), "Sem ligação ao servidor. O inventário está só de leitura.");
expectText("WEIGHT", t("WEIGHT", { after: `31,2${NB}kg`, max: `30,0${NB}kg` }), `Peso máximo excedido: ficarias com 31,2${NB}kg / 30,0${NB}kg.`);
expectText("NO_SPACE", t("NO_SPACE"), "Inventário cheio: não há slots livres.");
expectText("WRONG_SLOT", t("WRONG_SLOT", { slot: "Head" }), "A ranhura Cabeça só aceita peças de cabeça.");
expectText("STALE", t("STALE"), "O servidor recusou. O inventário mudou entretanto; o item voltou ao lugar.");
expectText("BROKEN", t("BROKEN"), "Está partido. Repara-o primeiro.");
expectText("BUSY", t("BUSY"), "Já estás a usar outro item. Espera que acabe ou cancela-o.");
expectText("TARGET_GONE", t("TARGET_GONE"), "Não foi possível dar. O jogador afastou-se ou tem o inventário cheio. Tenta de novo: o servidor volta a procurar o mais próximo.");
expectText("TARGET_CHANGED", t("TARGET_CHANGED"), "O jogador mais próximo mudou. Confirma de novo para dar a quem está agora mais perto.");
expectText("NO_TARGET give", t("NO_TARGET", { distanceCm: 300 }), `Ninguém por perto. Só podes dar ao jogador mais próximo, até 3${NB}m. Aproxima-te de alguém e procura de novo.`);
expectText("NO_TARGET search", t("NO_TARGET", { context: "search", distanceCm: 300 }), `Ninguém por perto para revistar. Aproxima-te de alguém (até 3${NB}m).`);
expectText("AMBIGUOUS_TARGET search", t("AMBIGUOUS_TARGET", { context: "search" }), "Há mais do que um jogador à mesma distância. Aproxima-te de quem queres.");
expectText("ALREADY_SEARCHED", t("ALREADY_SEARCHED"), "Esse jogador já está a ser revistado.");
expectText("CLOSED stash", t("CLOSED", { kind: "stash" }), "Baú fechado. O servidor fechou o baú: outro jogador está a usá-lo ou afastaste-te.");
expectText("DEAD", reasons.messageText(reasons.useEndMessage("DEAD")), "Interrompido: morreste.");
expectText("MOVED", reasons.messageText(reasons.useEndMessage("MOVED")), "Cancelado: moveste o item.");
expectText("timeout", reasons.messageText(reasons.TIMEOUT_MESSAGE), "Sem resposta do servidor. O item voltou ao lugar. Tenta de novo.");
for (const reason of codes.USE_END_REASONS) {
  if (!reasons.USE_END_CODES.includes(reason)) fail("src/reasons.js", `use-end reason ${reason} has no text`);
  else if (reasons.useEndMessage(reason).generic) fail("src/reasons.js", `use-end reason ${reason} fell back to the generic text`);
}

// The mocked server must only offer wire codes, and its catalog must follow contract.js.
const refuse = new Set(mock.REFUSE_CODES);
for (const code of wire) if (!refuse.has(code)) fail("src/dev/mockServer.js", `the mocked server cannot refuse with ${code}`);
for (const code of refuse) if (!wire.has(code)) fail("src/dev/mockServer.js", `${code} is not a wire code`);

const catalog = mockData.MOCK_CATALOG;
if (typeof catalog.openKey !== "string" || !catalog.openKey) fail("src/dev/mockData.js", "the mocked catalog has no openKey (ruling 2)");
if (typeof catalog.openKeyLabel !== "string" || !catalog.openKeyLabel) fail("src/dev/mockData.js", "the mocked catalog has no openKeyLabel");
for (const key of ["interact", "give", "search"]) if (!Number.isFinite(catalog.distances?.[key])) fail("src/dev/mockData.js", `distances.${key} missing (ruling 2, OP-1)`);
const worn = new Set();
for (const item of catalog.items) {
  if (!contract.IMAGE_PATTERN.test(item.image)) fail("src/dev/mockData.js", `${item.name}: image "${item.image}" breaks the plan 4.12 ruling 7 pattern`);
  if (item.kind === "gear") {
    if (!contract.GEAR_SLOTS.includes(item.gearSlot)) fail("src/dev/mockData.js", `${item.name}: gearSlot "${item.gearSlot}" is not one of the six native slots`);
    if (typeof item.hooded !== "boolean") fail("src/dev/mockData.js", `${item.name}: gear rows carry hooded (ruling 4.13-3)`);
    worn.add(item.gearSlot);
  } else if ("hooded" in item || "gearSlot" in item) fail("src/dev/mockData.js", `${item.name}: hooded / gearSlot only on gear rows`);
}
for (const slot of contract.GEAR_SLOTS) if (!worn.has(slot)) fail("src/dev/mockData.js", `no mocked gear piece for the ${slot} slot`);
if (contract.GEAR_SLOTS.length !== 6 || contract.GEAR_SLOT_ORDER.length !== 6 || Object.keys(contract.GEAR_SLOT_LABELS).length !== 6) fail("src/contract.js", "exactly six gear slots (ruling 4.13-1)");
if (!catalog.items.some(item => item.hooded) || !catalog.items.some(item => item.kind === "gear" && !item.hooded)) fail("src/dev/mockData.js", "the mocked catalog needs a hooded and a not hooded gear row (07.12)");

// Gear slot constant of the server (STORY-02.03, server/items.js), when it exists yet.
const itemsFile = join(resource, "server", "items.js");
if (existsSync(itemsFile)) {
  try {
    const items = require(itemsFile);
    const serverSlots = items.GEAR_SLOTS ?? items.gearSlots;
    if (Array.isArray(serverSlots) || (serverSlots && typeof serverSlots[Symbol.iterator] === "function")) {
      const a = [...serverSlots].sort().join(",");
      const b = [...contract.GEAR_SLOTS].sort().join(",");
      if (a !== b) fail("src/contract.js", `GEAR_SLOTS (${b}) differs from server/items.js (${a})`);
    } else notes.push("server/items.js exists but exports no GEAR_SLOTS array: the slot names were not compared");
    if (items.IMAGE_PATTERN instanceof RegExp && items.IMAGE_PATTERN.source !== contract.IMAGE_PATTERN.source) fail("src/contract.js", `IMAGE_PATTERN differs from server/items.js (${contract.IMAGE_PATTERN.source} vs ${items.IMAGE_PATTERN.source})`);
    if (items.KINDS && [...items.KINDS].sort().join(",") !== [...contract.ITEM_KINDS].sort().join(",")) fail("src/contract.js", "ITEM_KINDS differs from server/items.js KINDS");
  } catch (error) { notes.push(`server/items.js could not be loaded (${error.message}): the slot names were not compared`); }
} else notes.push("server/items.js does not exist yet (STORY-02.03): the gear slot names were not compared with the server constant");

// ---- 3b. Pure grid rules (STORY-07.03): icon names, keyboard model, slot labels, weight meter ----------------------------------------
{
  const { iconFile } = await import(pathToFileURL(join(src, "iconFile.js")).href);
  const { navTarget, keyIntent } = await import(pathToFileURL(join(src, "gridNav.js")).href);
  const model = await import(pathToFileURL(join(src, "slotModel.js")).href);
  const same = (where, actual, expected) => { if (actual !== expected) fail(where, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };

  const variant = iconFile("ga_back_017.webp", { gender: "f", house: "Gryffindor" });
  same("src/iconFile.js", variant, "ga_back_017_f_gryffindor.webp");
  if (!contract.IMAGE_PATTERN.test(variant)) fail("src/iconFile.js", "the variant name breaks the image pattern");
  same("src/iconFile.js galleon", iconFile("galleon.svg", { gender: "f", house: "Gryffindor" }), "galleon.svg");
  same("src/iconFile.js unknown house", iconFile("ga_back_017.webp", { gender: "m", house: "Nowhere" }), "ga_back_017.webp");
  same("src/iconFile.js unaffiliated", iconFile("ga_head_075.png", { gender: "x", house: "Unaffiliated" }), "ga_head_075_m_gryffindor.png");
  same("src/iconFile.js uppercase", iconFile("GA_Back_017.webp", { gender: "f", house: "Gryffindor" }), "GA_Back_017.webp");

  const nav = (key, index, mods = {}, count = 50) => navTarget(key, mods, { index, cols: 6, count });
  same("src/gridNav.js left edge", nav("ArrowLeft", 6), 6);
  same("src/gridNav.js top edge", nav("ArrowUp", 2), 2);
  same("src/gridNav.js right edge", nav("ArrowRight", 5), 5);
  same("src/gridNav.js down", nav("ArrowDown", 5), 11);
  same("src/gridNav.js down into the partial row", nav("ArrowDown", 44), 49);
  same("src/gridNav.js bottom edge", nav("ArrowDown", 48), 48);
  same("src/gridNav.js home", nav("Home", 8), 6);
  same("src/gridNav.js end of the partial row", nav("End", 48), 49);
  same("src/gridNav.js ctrl+home", nav("Home", 30, { ctrl: true }), 0);
  same("src/gridNav.js ctrl+end", nav("End", 3, { ctrl: true }), 49);
  same("src/gridNav.js other key", nav("a", 3), null);
  const intent = (key, mods, state) => keyIntent(key, mods ?? {}, state)?.type ?? null;
  same("src/gridNav.js enter", intent("Enter", {}, { occupied: true }), "menu");
  same("src/gridNav.js enter on empty", intent("Enter", {}, { occupied: false }), null);
  same("src/gridNav.js space", intent(" ", {}, { occupied: true }), "pick");
  same("src/gridNav.js shift+space", keyIntent(" ", { shift: true }, { occupied: true })?.split, true);
  same("src/gridNav.js space carrying", intent(" ", {}, { carrying: true }), "drop");
  same("src/gridNav.js enter carrying", intent("Enter", {}, { carrying: true }), "drop");
  same("src/gridNav.js ctrl+enter", intent("Enter", { ctrl: true }, { occupied: true }), "quick");
  same("src/gridNav.js escape", intent("Escape", {}, {}), "escape");

  const catalogMap = new Map(mockData.MOCK_CATALOG.items.map(entry => [entry.name, entry]));
  const feather = { slot: 9, name: "feather", count: 48, metadata: {} };
  same("src/slotModel.js label", model.slotLabel({ row: feather, def: catalogMap.get("feather"), position: 9, total: 50 }), "Pena de fwooper, 48 unidades, slot 9 de 50");
  same("src/slotModel.js empty label", model.slotLabel({ row: null, position: 7, total: 50 }), "slot 7 de 50, vazio");
  same("src/slotModel.js broken", model.durLevel(model.durabilityOf({ metadata: { durability: 0 } })), "broken");
  same("src/slotModel.js worn", model.durLevel(18), "low");
  same("src/slotModel.js weight 27/30", model.weightState(27000, 30000), "near");
  same("src/slotModel.js weight 26.9/30", model.weightState(26900, 30000), "ok");
  same("src/slotModel.js weight 30/30", model.weightState(30000, 30000), "full");
  same("src/slotModel.js no limit", model.weightState(99999, null), "ok");
  if (!/perto do limite/.test(model.weightValueText(27000, 30000))) fail("src/slotModel.js", "aria-valuetext at 27 of 30 kg lacks «perto do limite»");
  if (!/^Perto do limite\./.test(model.limitMessage(27000, 30000)?.lead ?? "")) fail("src/slotModel.js", "the near-limit line must start with «Perto do limite.»");
  if (!/Restam/.test(model.limitMessage(27000, 30000)?.text ?? "")) fail("src/slotModel.js", "the near-limit line must say «Restam ...»");
  if (!/Peso máximo atingido/.test(model.limitMessage(30000, 30000)?.lead ?? "")) fail("src/slotModel.js", "the full line must say «Peso máximo atingido.»");
  const startRows = mockData.MOCK_START.player.items;
  if (!model.slotsText(startRows, 50).startsWith(`${startRows.length} de 50 slots`)) fail("src/slotModel.js", "the slot counter must count only inventory rows (worn gear is outside it)");
}

// ---- 3c. Moves (STORY-07.04): local rules, move payload, optimistic overlay, refusal and timeout ------------------------------------
{
  const rules = await import(pathToFileURL(join(src, "lib", "moveRules.js")).href);
  const { createMoveController } = await import(pathToFileURL(join(src, "lib", "moveController.js")).href);
  const same = (where, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(where, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
  const catalogMap = new Map(mockData.MOCK_CATALOG.items.map(entry => [entry.name, entry]));
  const ground = mockData.MOCK_START.secondaries.ground;
  const snapshot = { player: mockData.MOCK_START.player, secondary: ground };
  const p = slot => ({ inv: "player", slot });
  const s = slot => ({ inv: "secondary", slot });
  const e = slot => ({ inv: "equipment", slot });
  const slotOf = name => snapshot.player.items.find(row => row.name === name).slot;
  const free = 20;

  same("src/lib/moveRules.js payload inside one inventory", rules.moveRequest(snapshot, p(1), p(free), 1), { from: p(1), to: p(free), count: 1, rev: 1 });
  same("src/lib/moveRules.js payload to the ground", Object.keys(rules.moveRequest(snapshot, p(1), s(9), 1)), ["from", "to", "count", "rev", "toRev"]);
  same("src/lib/moveRules.js payload to the body", "toRev" in rules.moveRequest(snapshot, p(slotOf("hat")), e("Head"), 1), false);
  const why = (from, to, extra) => {
    const result = rules.checkMove({ view: snapshot, catalog: catalogMap, from, to, ...extra });
    return result.ok ? result.op : result.same ? "same" : reasons.messageText(result.why);
  };
  same("src/lib/moveRules.js move", why(p(slotOf("feather")), p(free)), "move");
  same("src/lib/moveRules.js merge", why(s(2), p(slotOf("feather"))), "merge");
  same("src/lib/moveRules.js swap", why(p(slotOf("key")), p(slotOf("letter"))), "swap");
  same("src/lib/moveRules.js equip", why(p(slotOf("hat")), e("Head")), "equip");
  same("src/lib/moveRules.js unequip", why(e("Back"), p(free)), "unequip");
  same("src/lib/moveRules.js wrong gear slot", why(p(slotOf("hat")), e("Back")), "A ranhura Costas só aceita capas e peças de costas.");
  same("src/lib/moveRules.js equipment to ground", why(e("Back"), s(9)), "Passa primeiro a peça para o teu inventário.");
  same("src/lib/moveRules.js backpack into itself", why(p(slotOf("backpack")), s(1), { view: { player: snapshot.player, secondary: { ...mockData.MOCK_START.secondaries.container, key: "container:mock-container-1" } } }), "Não podes guardar a mochila dentro dela própria.");
  same("src/lib/moveRules.js offline", why(p(1), p(free), { offline: true }), "Sem ligação ao servidor. O inventário está só de leitura.");
  same("src/lib/moveRules.js pending", why(p(1), p(free), { pending: new Set([`p:${free}`]) }), "Esse slot está à espera do servidor.");

  // The controller with fake timers and a recorded wire.
  const sent = [];
  const notices = [];
  const splits = [];
  let timers = [];
  let sequence = 0;
  const context = { snapshot, catalog: catalogMap, offline: false, secondaryReady: true };
  const controller = createMoveController({
    getContext: () => context,
    send: (name, payload) => sent.push({ name, payload }),
    newReqId: () => `c${++sequence}`,
    notify: notice => notices.push(notice),
    onSplit: request => splits.push(request),
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer); },
  });
  const fire = ms => { for (const timer of timers.filter(entry => entry.ms === ms)) { timers = timers.filter(entry => entry !== timer); timer.fn(); } };
  const text = () => (notices.at(-1) ? reasons.messageText(notices.at(-1)) : null);
  const shown = () => rules.applyChanges(snapshot, controller.getState().pending.flatMap(move => move.changes));
  const feather = slotOf("feather");
  const where = "src/lib/moveController.js";

  controller.grab(p(feather), "drag");
  controller.drop(p(free));
  same(`${where} optimistic`, [rules.rowAt(shown(), p(free))?.name, rules.rowAt(shown(), p(feather))], ["feather", null]);
  same(`${where} pending keys`, controller.getState().pending[0].keys, [`p:${feather}`, `p:${free}`]);
  controller.grab(p(free), "drag");
  same(`${where} pending slot cannot be dragged`, [controller.getState().hold, text()], [null, "Esse slot está à espera do servidor."]);
  controller.result({ reqId: "c1", ok: true });
  same(`${where} accepted`, [controller.getState().pending.length, text()], [0, "Moveste 48 x Pena de fwooper."]);

  controller.grab(p(feather), "drag");
  controller.drop(p(free));
  controller.result({ reqId: "c2", ok: false, code: "STALE" });
  same(`${where} refused restores`, shown() === snapshot, true);
  same(`${where} refused source`, [...controller.getState().refused], [`p:${feather}`]);
  same(`${where} refused text`, text(), "O servidor recusou. O inventário mudou entretanto; o item voltou ao lugar.");
  fire(3000);
  same(`${where} refused ends after 3 s`, controller.getState().refused.size, 0);

  controller.grab(p(feather), "drag");
  controller.drop(p(free));
  fire(5000);
  same(`${where} timeout restores`, [shown() === snapshot, text()], [true, "Sem resposta do servidor. O item voltou ao lugar. Tenta de novo."]);
  same(`${where} late answer ignored`, controller.result({ reqId: "c3", ok: true }), false);

  const before = sent.length;
  controller.grab(p(feather), "drag");
  controller.drop(null);
  same(`${where} drop outside sends nothing (D25)`, sent.length, before);
  controller.grab(p(slotOf("hat")), "drag");
  controller.drop(e("Neck"));
  same(`${where} wrong slot sends nothing`, [sent.length, text()], [before, "A ranhura Pescoço só aceita peças de pescoço."]);

  controller.grab(p(feather), "drag", true);
  controller.drop(p(free), true);
  same(`${where} split asks for half`, [sent.length, splits.at(-1)?.initial, splits.at(-1)?.max], [before, 24, 47]);
  splits.at(-1).confirm(24);
  same(`${where} split payload`, sent.at(-1).payload, { reqId: "c4", from: p(feather), to: p(free), count: 24, rev: 1 });
  controller.result({ reqId: "c4", ok: true });

  controller.quickMove(p(feather)); // the ground already holds feathers in slot 2
  same(`${where} ctrl+click to the first equal stack`, sent.at(-1).payload, { reqId: "c5", from: p(feather), to: s(2), count: 48, rev: 1, toRev: 1 });
  controller.result({ reqId: "c5", ok: true });
  same(`${where} ground text`, text(), "Largaste 48 x Pena de fwooper no chão.");
  controller.quickMove(p(slotOf("key")));
  same(`${where} ctrl+click to the first free slot`, sent.at(-1).payload.to, s(3));
  controller.result({ reqId: "c6", ok: true });

  const mouse = (() => { controller.grab(p(feather), "drag"); controller.over(p(free)); controller.drop(p(free), false); return sent.at(-1).payload; })();
  controller.result({ reqId: mouse.reqId, ok: true });
  controller.intent({ type: "pick", split: false, ...p(feather) });
  controller.over(p(free));
  controller.intent({ type: "drop", split: false, ...p(free) });
  same(`${where} keyboard carry sends the same move`, { ...sent.at(-1).payload, reqId: mouse.reqId }, mouse);
  controller.clear();
  same(`${where} clear cancels the timers`, timers.length, 0);
}

// ---- 3d. Tooltip and context menu (STORY-07.05): placement, intent, content, entries, keyboard model ------------------------------
{
  const { placeFloating, createTooltipController } = await import(pathToFileURL(join(src, "lib", "floating.js")).href);
  const { menuEntries, menuKey } = await import(pathToFileURL(join(src, "lib", "menuModel.js")).href);
  const { tooltipModel } = await import(pathToFileURL(join(src, "lib", "tooltipModel.js")).href);
  const same = (where, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(where, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
  const catalogMap = new Map(mockData.MOCK_CATALOG.items.map(entry => [entry.name, entry]));

  const viewport = { width: 1920, height: 1080 };
  const size = { width: 320, height: 400 };
  const placed = (left, top) => placeFloating({ anchor: { left, right: left + 80, top, bottom: top + 80 }, size, viewport });
  same("src/lib/floating.js right of the slot", placed(100, 100), { x: 188, y: 100, originX: "left", originY: "top" });
  same("src/lib/floating.js right edge flips", placed(1830, 100), { x: 1502, y: 100, originX: "right", originY: "top" });
  same("src/lib/floating.js moves up until it fits", placed(100, 990), { x: 188, y: 672, originX: "left", originY: "bottom" });
  const point = placeFloating({ anchor: { left: 1900, right: 1900, top: 1070, bottom: 1070 }, size, viewport, gap: 0, alignBottom: true });
  same("src/lib/floating.js menu at a corner point", point, { x: 1580, y: 670, originX: "right", originY: "bottom" });

  let timers = [];
  const shown = [];
  const tip = createTooltipController({
    delayMs: 80,
    onShow: (target, instant) => shown.push([target.key, instant]),
    onHide: () => shown.push("hide"),
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer); },
  });
  const fire = () => { for (const timer of timers.splice(0)) timer.fn(); };
  tip.point({ key: "p:3" });
  same("src/lib/floating.js intent delay", [shown.length, timers.map(timer => timer.ms)], [0, [80]]);
  fire();
  tip.point({ key: "p:4" });
  same("src/lib/floating.js instant swap", [shown, timers.length], [[["p:3", false], ["p:4", true]], 0]);
  tip.suppress(true);
  tip.point({ key: "p:5" });
  same("src/lib/floating.js suppressed hides and ignores", [shown.at(-1), timers.length], ["hide", 0]);
  tip.suppress(false);
  tip.point({ key: "p:5" });
  tip.leave();
  same("src/lib/floating.js leaving cancels the intent", [shown.length, timers.length], [3, 0]);

  const model = (name, extra = {}, inv = "player") => tooltipModel({ row: { name, count: 1, metadata: {}, ...extra }, def: catalogMap.get(name), inv });
  same("src/lib/tooltipModel.js rare", model("cloak", {}, "equipment").rarity, { id: "rare", word: "Raro" });
  same("src/lib/tooltipModel.js no rarity", model("key").rarity, null);
  same("src/lib/tooltipModel.js broken", model("broom", { metadata: { durability: 0 } }).durability.text, "0 % · partido");
  same("src/lib/tooltipModel.js offline has no hints", tooltipModel({ row: { name: "key", count: 1, metadata: {} }, def: catalogMap.get("key"), inv: "player", offline: true }).footer, null);
  same("src/lib/tooltipModel.js gear stats", model("cloak", { metadata: { gear: { stats: { level: 12, offense: 0, defense: 34, cooldown: 8 } } } }, "equipment").gear.rows.map(row => row.value), ["12", "0", "34", "−8 %"]);

  const entries = (name, inv = "player", extra = {}, row = {}) => menuEntries({
    ref: { inv, slot: inv === "equipment" ? "Back" : 2 },
    row: { name, count: 1, metadata: {}, ...row },
    def: catalogMap.get(name),
    secondary: { key: "ground", kind: "ground" },
    ...extra,
  });
  const brief = list => list.map(entry => (entry.separator ? "-" : `${entry.label}${entry.reason ? `: ${entry.reason}` : ""}`));
  same("src/lib/menuModel.js broken potion", brief(entries("potion", "player", {}, { metadata: { durability: 0 }, count: 3 })), ["Usar: Está partido. Repara-o primeiro.", "Dividir…", "Dar…", "Largar…"]);
  same("src/lib/menuModel.js worn piece", brief(entries("cloak", "equipment")), ["Desequipar", "Largar…: Passa-o primeiro para o teu inventário."]);
  same("src/lib/menuModel.js gear", brief(entries("hat")), ["Equipar", "Dar…", "Largar…"]);
  same("src/lib/menuModel.js ground item", brief(entries("key", "secondary")), ["Dar…: Só podes dar itens do teu inventário.", "Largar…: Já está no chão."]);
  same("src/lib/menuModel.js open container", brief(entries("backpack", "player", { secondary: { key: "container:c1", kind: "container" } }, { metadata: { container: "c1" } }))[0], "Abrir: Já está aberta à direita.");
  same("src/lib/menuModel.js offline", entries("letter", "player", { offline: true }).filter(entry => !entry.separator && entry.reason !== "Sem ligação ao servidor.").length, 0);
  same("src/lib/menuModel.js using this", entries("potion", "player", { using: "p:2" })[0].reason, "Já o estás a usar. Cancela na barra em baixo.");
  same("src/lib/menuModel.js using another", entries("potion", "player", { using: "p:7" })[0].reason, "Já estás a usar outro item.");
  const many = { ...catalogMap.get("key"), actions: Array.from({ length: 8 }, (_, index) => ({ id: `a${index + 1}`, label: `Extra ${index + 1}` })) };
  const extras = menuEntries({ ref: { inv: "player", slot: 4 }, row: { name: "key", count: 1, metadata: {} }, def: many, secondary: null }).filter(entry => entry.id === "action");
  same("src/lib/menuModel.js only the first 6 extras", extras.map(entry => entry.actionId), ["a1", "a2", "a3", "a4", "a5", "a6"]);

  const labels = ["Usar", "Dividir…", "Dar…", "Largar…"];
  const key = (name, index, mods = {}) => menuKey(name, mods, { index, labels, openKey: "i" });
  same("src/lib/menuModel.js arrows wrap", [key("ArrowDown", 3).index, key("ArrowUp", 0).index], [0, 3]);
  same("src/lib/menuModel.js home and end", [key("Home", 2).index, key("End", 0).index], [0, 3]);
  same("src/lib/menuModel.js typeahead cycles", [key("d", 0).index, key("D", 1).index, key("d", 2).index, key("z", 0)], [1, 2, 1, null]);
  same("src/lib/menuModel.js open key is not typeahead", menuKey("i", {}, { index: 0, labels: ["Usar", "Inspecionar"], openKey: "i" }), null);
  same("src/lib/menuModel.js tab and escape", [key("Tab", 0).type, key("Escape", 0).type], ["tab", "close"]);
}

// ---- 3e. Use with a duration (STORY-07.07): request, one at a time, end texts, result hold, `closed` --------------------------------
{
  const { createItemUseFlow, endView, markUseSlot, progressAt, usingKey } = await import(pathToFileURL(join(src, "lib", "itemUseFlow.js")).href);
  const same = (where, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(where, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
  const where = "src/lib/itemUseFlow.js";
  const BUSY_TEXT = "Já estás a usar outro item. Espera que acabe ou cancela-o.";

  same(`${where} progress`, [progressAt(1000, 3000, 1000), progressAt(1000, 3000, 2500), progressAt(1000, 3000, 9000), progressAt(1000, 0, 1000)], [0, 0.5, 1, 1]);

  const sent = [];
  const notices = [];
  let timers = [];
  let sequence = 0;
  let clock = 1000;
  const flow = createItemUseFlow({
    send: (name, payload) => { sent.push({ name, payload }); flow.sent(name, payload); },
    newReqId: () => `u${++sequence}`,
    notify: notice => notices.push(notice),
    now: () => clock,
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer); },
  });
  const fire = ms => { for (const timer of timers.filter(entry => entry.ms === ms)) { timers = timers.filter(entry => entry !== timer); timer.fn(); } };
  const text = () => (notices.at(-1) ? reasons.messageText(notices.at(-1)) : null);
  const shown = () => endView(flow.getState()).text;
  const potion = { slot: 2, rev: 1, name: "potion", label: "Poção de Wiggenweld", image: "dev-potion.svg" };
  const start = (item = potion) => { flow.request(item); const reqId = sent.at(-1).payload.reqId; flow.result({ reqId, ok: true, data: { ms: 3000 } }); return reqId; };

  flow.request(potion);
  same(`${where} request`, sent.at(-1), { name: "use", payload: { reqId: "u1", slot: 2, rev: 1 } });
  same(`${where} pending slot`, markUseSlot({}, flow.getState()), { "p:2": { pending: true } });
  flow.result({ reqId: "u1", ok: true, data: { ms: 3000 } });
  same(`${where} running`, [flow.getState().phase, flow.getState().ms, markUseSlot({}, flow.getState())["p:2"], usingKey(flow.getState())], ["running", 3000, { using: true }, "p:2"]);
  const before = sent.length;
  same(`${where} second use refused locally`, [flow.request({ ...potion, slot: 5 }), sent.length, text()], [false, before, BUSY_TEXT]);
  flow.cancel();
  same(`${where} cancel payload`, sent.at(-1), { name: "use:cancel", payload: { reqId: "u1" } });
  same(`${where} cancel waits for the server`, flow.getState().phase, "running");
  clock += 1500;
  flow.ended({ reqId: "u1", state: "cancelled", code: "user" });
  same(`${where} cancelled by the user`, [shown(), flow.getState().progress, usingKey(flow.getState())], ["Cancelaste.", 0.5, null]);
  same(`${where} result hold`, timers.map(timer => timer.ms), [2500]);
  fire(2500);
  same(`${where} shortcuts return`, flow.getState(), null);

  const ENDS = [
    ["done", "OK", "done", "Bebeste Poção de Wiggenweld."],
    ["cancelled", "user", "cancelled", "Cancelaste."],
    ["cancelled", "MOVED", "cancelled", "Cancelado: moveste o item."],
    ["cancelled", "CHANGED", "cancelled", "Cancelado: o item mudou."],
    ["cancelled", "CLOSED", "cancelled", "Cancelado: fechaste o inventário."],
    ["cancelled", "DEAD", "failed", "Interrompido: morreste."],
    ["failed", null, "failed", reasons.messageText(reasons.useEndMessage(null))],
  ];
  for (const [state, code, tone, expected] of ENDS) {
    flow.ended({ reqId: start(), state, code });
    same(`${where} ${state} ${code}`, endView(flow.getState()), { tone, text: expected });
    flow.clear();
  }
  flow.ended({ reqId: start({ ...potion, name: "broom", label: "Vassoura" }), state: "done", code: "OK" });
  same(`${where} done, item without its own verb`, shown(), "Usaste Vassoura.");
  flow.clear();

  let reqId = start();
  flow.sent("give", { reqId: "g1", slot: 2 });
  flow.ended({ reqId, state: "cancelled", code: "MOVED" });
  same(`${where} give not yet answered`, shown(), "Cancelado: moveste o item.");
  flow.result({ reqId: "g1", ok: true });
  same(`${where} given`, shown(), "Cancelado: deste o item.");
  flow.clear();
  reqId = start();
  flow.sent("give", { reqId: "g2", slot: 2 });
  flow.ended({ reqId, state: "cancelled", code: "MOVED" });
  flow.result({ reqId: "g2", ok: false, code: "TARGET_CHANGED" });
  flow.sent("give", { reqId: "g3", slot: 2 });
  flow.result({ reqId: "g3", ok: true });
  same(`${where} given on the second try`, shown(), "Cancelado: deste o item.");
  flow.clear();

  flow.request(potion);
  flow.result({ reqId: sent.at(-1).payload.reqId, ok: false, code: "BUSY" });
  same(`${where} server BUSY`, [flow.getState(), text(), timers.length], [null, BUSY_TEXT, 0]);
  flow.request(potion);
  fire(5000);
  same(`${where} no answer`, [flow.getState(), text()], [null, reasons.messageText(reasons.TIMEOUT_MESSAGE)]);
  const lateId = sent.at(-1).payload.reqId;
  flow.result({ reqId: lateId, ok: true, data: { ms: 3000 } });
  same(`${where} late answer ignored`, flow.getState(), null);

  reqId = start();
  flow.clear(); // the `closed` message: use:ended DEAD / CLOSED never reaches the page after it
  same(`${where} closed clears the strip`, [flow.getState(), timers.length], [null, 0]);
  flow.ended({ reqId, state: "cancelled", code: "DEAD" });
  same(`${where} use:ended after closed`, flow.getState(), null);
  start();
  flow.sent("close", {});
  same(`${where} closing the page clears the strip`, flow.getState(), null);
}

// ---- 3f. Target side of a search (STORY-07.08): consent card flow and banner flow -------------------------------------------------
{
  const lib = await import(pathToFileURL(join(src, "lib", "searchOverlayFlow.js")).href);
  const same = (where, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(where, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
  const where = "src/lib/searchOverlayFlow.js";

  let timers = [];
  let clock = 1000;
  const sent = [];
  const fakes = {
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer); },
  };
  const fire = ms => { for (const timer of timers.filter(entry => entry.ms === ms)) { timers = timers.filter(entry => entry !== timer); timer.fn(); } };
  let broken = false;
  const consent = lib.createConsentFlow({ ...fakes, now: () => clock, send: (name, payload) => { if (broken) throw new Error("transport"); sent.push({ name, payload }); } });
  const view = () => { const s = consent.getState(); return s ? [s.phase, s.result ?? null] : null; };
  const ask = (requestId = "rq1") => { consent.clear(); consent.prompt({ requestId, ms: 15000 }); };

  ask();
  same(`${where} prompt`, [view(), sent.length, timers.map(timer => timer.ms)], [["open", null], 0, [15000]]);
  consent.answer(false);
  same(`${where} refuse payload`, sent.at(-1), { name: "search:answer", payload: { requestId: "rq1", accept: false } });
  same(`${where} refused`, view(), ["result", "refused"]);
  consent.answer(true);
  same(`${where} one answer only`, sent.length, 1);
  fire(2500);
  same(`${where} leaving`, consent.getState().leaving, true);
  fire(150);
  same(`${where} removed`, [consent.getState(), timers.length], [null, 0]);

  ask();
  fire(15000);
  same(`${where} expiry sends nothing`, [view(), sent.length], [["result", "expired"], 1]);

  ask();
  consent.answer(true);
  same(`${where} accept waits for the confirmation`, [view(), sent.at(-1).payload], [["answering", null], { requestId: "rq1", accept: true }]);
  consent.searched({ active: true });
  same(`${where} accepted`, view(), ["result", "accepted"]);

  ask();
  consent.answer(true);
  fire(5000);
  same(`${where} no confirmation`, view(), ["result", "error"]);
  consent.searched({ active: true });
  same(`${where} late confirmation`, view(), ["result", "accepted"]);

  ask();
  consent.searched({ active: true });
  same(`${where} a banner alone does not answer the card`, view(), ["open", null]);
  consent.cancel({ requestId: "other" });
  same(`${where} stale cancel ignored`, view(), ["open", null]);
  clock += 3000;
  consent.cancel({ requestId: "rq1" });
  same(`${where} withdrawn`, view(), ["result", "cancelled"]);

  ask();
  clock += 15000 - lib.EXPIRY_SLACK_MS;
  consent.cancel({ requestId: "rq1" });
  same(`${where} withdrawal at the end reads as expiry`, view(), ["result", "expired"]);

  broken = true;
  ask();
  consent.answer(false);
  same(`${where} transport failure`, view(), ["result", "error"]);
  broken = false;

  consent.clear();
  consent.prompt({ requestId: "rq1" });
  consent.prompt({ ms: 15000 });
  same(`${where} malformed prompt ignored`, [consent.getState(), timers.length], [null, 0]);

  const banner = lib.createBannerFlow(fakes);
  const shown = () => { const s = banner.getState(); return s ? [s.active, s.text] : null; };
  banner.searched({ active: false, reason: "ENDED" });
  same(`${where} end without a banner`, shown(), null);
  const endTexts = {
    ENDED: "A revista terminou.",
    TOO_FAR: "A revista terminou: ficaram longe um do outro.",
    DEAD: "A revista terminou.",
    LEFT: "A revista terminou: quem te revistava saiu do servidor.",
    STOPPED: "A revista terminou.",
    constructor: "A revista terminou.",
  };
  for (const [reason, expected] of Object.entries(endTexts)) {
    banner.searched({ active: true });
    same(`${where} banner`, shown(), [true, "Alguém está a revistar o teu inventário."]);
    banner.searched({ active: false, reason });
    same(`${where} banner end ${reason}`, shown(), [false, expected]);
    fire(2500);
    fire(150);
    same(`${where} banner gone ${reason}`, shown(), null);
  }
  banner.searched({ active: true });
  banner.searched({ active: false });
  banner.searched({ active: true });
  same(`${where} a new search replaces the ending`, [shown()[0], timers.length], [true, 0]);
  if (/\d/.test([lib.BANNER_TEXT, ...Object.values(endTexts)].join(""))) fail(where, "a banner text contains a number");
}

// ---- 3g. Hood toggle (STORY-07.12): visibility, shown state, pending, report, timeout, refusal, keys ------------------------------
{
  const { HOOD_TEXT, createHoodFlow, hoodState, isActivationKey } = await import(pathToFileURL(join(src, "lib", "hoodFlow.js")).href);
  const same = (where, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(where, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
  const where = "src/lib/hoodFlow.js";
  const catalogMap = new Map(mockData.MOCK_CATALOG.items.map(entry => [entry.name, entry]));
  const worn = (name, hoodUp) => ({ name, metadata: { gear: { hoodUp } } });

  same(`${where} only a hooded worn piece shows it`, [hoodState({ Head: worn("hat", true) }, catalogMap), hoodState({ Head: worn("hat", true), Back: worn("cloak", false) }, catalogMap)], [{ shown: false, up: false }, { shown: true, up: false }]);
  same(`${where} up from a worn hooded row`, [hoodState({ Back: worn("cloak", true) }, catalogMap), hoodState({ Extra1: worn("cloak", true) }, catalogMap), hoodState(null, catalogMap)], [{ shown: true, up: true }, { shown: false, up: false }, { shown: false, up: false }]);
  same(`${where} keys`, ["Enter", " ", "Space", "a", ""].map(isActivationKey), [true, true, false, false, false]);

  const sent = [];
  const notices = [];
  let timers = [];
  const flow = createHoodFlow({
    send: (name, payload) => sent.push({ name, payload }),
    notify: notice => notices.push(notice),
    now: () => 1000,
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer); },
  });
  const fire = () => { for (const timer of timers.splice(0)) timer.fn(); };
  const last = () => (notices.at(-1) ? [notices.at(-1).kind, reasons.messageText(notices.at(-1))] : null);

  flow.toggle();
  same(`${where} request`, [sent, flow.isPending(), timers.map(timer => timer.ms)], [[{ name: "hood", payload: { up: true } }], true, [5000]]);
  same(`${where} one request at a time`, [flow.toggle(), sent.length], [false, 1]);
  flow.result({ ok: true, up: true });
  same(`${where} accepted waits for the report`, [flow.isPending(), notices.length, timers.length], [true, 0, 1]);
  flow.observe(false);
  same(`${where} an unchanged report keeps it pending`, flow.isPending(), true);
  flow.observe(true);
  same(`${where} report settles`, [flow.isPending(), last(), timers.length], [false, ["ok", HOOD_TEXT.raised], 0]);

  flow.toggle();
  same(`${where} lowers when up`, sent.at(-1).payload, { up: false });
  flow.result({ ok: true, up: false });
  fire();
  same(`${where} no report`, [flow.isPending(), last()], [false, ["error", reasons.messageText(reasons.TIMEOUT_MESSAGE)]]);
  flow.toggle();
  same(`${where} the previous state stands`, sent.at(-1).payload, { up: false });
  flow.result({ ok: false, up: true });
  same(`${where} setHood false`, [flow.isPending(), last(), timers.length], [false, ["error", HOOD_TEXT.failed], 0]);

  flow.toggle();
  fire();
  const count = notices.length;
  flow.result({ ok: true, up: false });
  same(`${where} no answer, late one ignored`, [flow.isPending(), notices.length, timers.length], [false, count, 0]);
  flow.toggle();
  flow.observe(false);
  flow.result({ ok: true, up: false });
  same(`${where} report before the answer`, [flow.isPending(), last()], [false, ["ok", HOOD_TEXT.lowered]]);
  flow.toggle();
  flow.clear();
  same(`${where} clear is silent`, [flow.isPending(), notices.length, timers.length], [false, count + 1, 0]);
}

// ---- 3h. The page (STORY-07.09): state from the script messages, keys that close, failure report, the menu paths of the controller -----
{
  const { createPageStore, applyUpdate, EXIT_MS } = await import(pathToFileURL(join(src, "lib", "pageStore.js")).href);
  const { closeKeyAction, isOpenKey, isTextField } = await import(pathToFileURL(join(src, "lib", "pageKeys.js")).href);
  const { createFailureReport, watchFailures } = await import(pathToFileURL(join(src, "lib", "pageFailure.js")).href);
  const { createMoveController } = await import(pathToFileURL(join(src, "lib", "moveController.js")).href);
  const where = "src/lib/pageStore.js";
  const same = (label, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };

  let timers = [], seq = 0;
  const sent = [];
  const setTimer = (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; };
  const clearTimer = timer => { timers = timers.filter(entry => entry !== timer); };
  const fire = ms => { const due = timers.filter(timer => timer.ms === ms); timers = timers.filter(timer => timer.ms !== ms); for (const timer of due) timer.fn(); };
  const store = createPageStore({ send: (name, payload) => { sent.push([name, payload]); store.sent(name, payload); }, newReqId: () => `q${++seq}`, now: () => 1000, setTimer, clearTimer });
  const get = key => store.getState()[key];
  const text = () => (get("notice") ? [get("notice").kind, reasons.messageText(get("notice"))] : null);
  const opened = () => structuredClone({ player: mockData.MOCK_START.player, secondary: { key: "stash:vault", kind: "stash", label: "Cofre", slots: 10, maxWeight: 1000, items: [], rev: 3 } });

  store.catalog(mockData.MOCK_CATALOG);
  store.setNotice({ id: 1, kind: "ok", text: "x" });
  store.offline({ value: true });
  store.received({ name: "feather", count: 1 });
  same(`${where} closed inventory ignores`, [get("open"), get("offline"), get("notice"), store.request("action", {})], [false, false, null, null]);

  store.opened(opened());
  same(`${where} opening`, [get("open"), get("session"), get("closing")], [true, 1, false]);
  const feather = get("snapshot").player.items.find(row => row.name === "feather");
  store.update({ inv: "player", rev: 2, slots: [{ slot: feather.slot, item: null }] });
  same(`${where} update`, [get("snapshot").player.rev, get("snapshot").player.items.some(row => row.slot === feather.slot)], [2, false]);
  same(`${where} equipment update`, Object.keys(applyUpdate(get("snapshot"), { inv: "equipment", rev: 3, slots: [{ slot: "Back", item: null }] }).player.equipment).includes("Back"), false);

  store.received({ name: "feather", count: 3 });
  same(`${where} received`, text(), ["ok", "Recebeste 3 x Pena de fwooper de outro jogador."]);
  store.received({ name: "feather", count: 0 });
  store.received({ name: "nope", count: 2 });
  same(`${where} received unknown item`, text(), ["ok", "Recebeste 2 x Item desconhecido de outro jogador."]);

  // The secondary closed by the server: only a refused move that touched it.
  store.sent("move", { reqId: "a", from: { inv: "player", slot: 1 }, to: { inv: "player", slot: 2 } });
  store.result({ reqId: "a", ok: false, code: "CLOSED" });
  same(`${where} a move inside the bag`, get("secondaryClosed"), false);
  store.sent("move", { reqId: "b", from: { inv: "player", slot: 1 }, to: { inv: "secondary", slot: 2 } });
  store.result({ reqId: "b", ok: false, code: "STALE" });
  same(`${where} another refusal`, get("secondaryClosed"), false);
  store.sent("move", { reqId: "c", from: { inv: "secondary", slot: 1 }, to: { inv: "player", slot: 2 } });
  store.result({ reqId: "c", ok: false, code: "CLOSED" });
  same(`${where} secondary closed`, get("secondaryClosed"), true);
  store.opened(opened());
  same(`${where} a snapshot reopens it`, [get("secondaryClosed"), get("session"), get("notice") !== null], [false, 1, true]);

  // Offline and retry.
  store.retry();
  same(`${where} retry only while offline`, sent, []);
  store.offline({ value: true });
  store.offline({ value: "no" });
  store.retry();
  store.retry();
  same(`${where} retry`, [get("offline"), get("retrying"), sent], [true, true, [["open", {}]]]);
  store.opened(opened());
  same(`${where} refreshed while still offline`, [get("offline"), get("retrying"), timers.length], [true, false, 0]);
  store.retry();
  fire(5000);
  same(`${where} retry without answer`, [get("offline"), get("retrying")], [true, false]);
  store.offline({ value: false });
  same(`${where} back online`, get("offline"), false);

  // Extra actions.
  const reqId = store.request("action", { slot: 1, actionId: "read", rev: 2 });
  same(`${where} action sent`, sent.at(-1), ["action", { reqId, slot: 1, actionId: "read", rev: 2 }]);
  store.result({ reqId, ok: false, code: "VETOED" });
  same(`${where} action refused`, [text()[0], timers.length], ["error", 0]);
  store.request("action", {});
  fire(5000);
  same(`${where} action timeout`, text(), ["error", reasons.messageText(reasons.TIMEOUT_MESSAGE)]);

  // Every exit: `closed` and the page's own `close` leave nothing pending; the snapshot goes after the fade.
  for (const exit of [() => store.close(), () => store.sent("close", {})]) {
    store.opened(opened());
    store.offline({ value: true });
    store.retry();
    store.request("action", {});
    exit();
    same(`${where} exit`, [get("open"), get("closing"), get("offline"), get("retrying"), get("secondaryClosed"), get("notice"), timers.map(timer => timer.ms)],
      [false, true, false, false, false, null, [EXIT_MS]]);
    store.update({ inv: "player", rev: 9, slots: [] });
    exit(); // idempotent
    same(`${where} exit twice`, [timers.length, get("snapshot").player.rev !== 9], [1, true]);
    fire(EXIT_MS);
    same(`${where} faded`, [get("snapshot"), get("closing")], [null, false]);
  }
  const before = get("session");
  store.opened(opened());
  store.close();
  store.opened(opened()); // reopened during the fade
  same(`${where} reopen during the fade`, [get("session"), get("open"), get("closing"), timers.length], [before + 2, true, false, 0]);
  store.request("action", {});
  store.dispose();
  same(`${where} dispose`, timers.length, 0);

  const keys = "src/lib/pageKeys.js";
  const down = (key, extra = {}) => ({ key, code: "", target: { tagName: "DIV" }, ...extra });
  const field = { tagName: "INPUT", type: "text" };
  const act = (event, state = {}) => closeKeyAction(event, { openKey: "i", ...state });
  same(`${keys} open key`, [act(down("i")), act(down("I")), act(down("x"))], ["inventory", "inventory", null]);
  same(`${keys} open key in a text field`, [act(down("i", { target: field })), act(down("i", { target: { tagName: "INPUT", type: "range" } }))], [null, "inventory"]);
  same(`${keys} open key closes everything`, act(down("i"), { dialog: true, menu: true }), "inventory");
  same(`${keys} escape closes the top level`, [act(down("Escape"), { dialog: true, menu: true }), act(down("Escape"), { menu: true }), act(down("Escape", { target: field }))], ["dialog", "menu", "inventory"]);
  same(`${keys} ignored`, [{ repeat: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { defaultPrevented: true }].map(extra => act(down("i", extra))), [null, null, null, null, null]);
  same(`${keys} no catalog yet`, [closeKeyAction(down("i"), {}), closeKeyAction(down("Escape"), {})], [null, "inventory"]);
  same(`${keys} other keys of the allow-list`, [isOpenKey("F6", "f6"), isOpenKey("1", "numpad1"), isOpenKey("1", "num1"), isOpenKey("i", "numpad1")], [true, true, true, false]);
  same(`${keys} text fields`, [isTextField({ tagName: "TEXTAREA" }), isTextField({ isContentEditable: true }), isTextField(null)], [true, true, false]);

  const reports = [], listened = [];
  const report = createFailureReport(name => reports.push(name));
  watchFailures({ addEventListener: type => listened.push(type) }, report);
  report();
  report();
  same("src/lib/pageFailure.js", [listened, reports], [["error", "unhandledrejection"], ["failed"]]);

  // «Dividir…» and «Largar…» of the menu through the controller.
  const catalogMap = new Map(mockData.MOCK_CATALOG.items.map(entry => [entry.name, entry]));
  const snapshot = { player: mockData.MOCK_START.player, secondary: mockData.MOCK_START.secondaries.ground };
  const moves = [], splits = [], notices = [];
  let n = 0;
  const context = { snapshot, catalog: catalogMap, offline: false, secondaryReady: true };
  const controller = createMoveController({
    getContext: () => context, send: (name, payload) => moves.push([name, payload]), newReqId: () => `m${++n}`,
    notify: notice => notices.push(notice), onSplit: request => splits.push(request), setTimer: () => 1, clearTimer: () => {},
  });
  const stack = snapshot.player.items.find(row => row.name === "feather");
  const ref = { inv: "player", slot: stack.slot };
  controller.splitFrom(ref);
  const free = splits[0]?.to;
  same("moveController splitFrom", [splits.length, free?.inv, snapshot.player.items.some(row => row.slot === free?.slot)], [1, "player", false]);
  controller.dropToGround(ref, 2);
  const drop = moves.at(-1)?.[1];
  same("moveController dropToGround part", [moves.length, drop?.count, drop?.to.inv, drop?.toRev !== undefined], [1, 2, "secondary", true]);
  same("moveController dropToGround while pending", [controller.dropToGround(ref, 1), moves.length], [false, 1]);
  controller.clear();
  same("moveController dropToGround whole stack", [controller.dropToGround(ref, stack.count), moves.at(-1)[1].count], [true, stack.count]);
  controller.clear();
  same("moveController dropToGround more than held", [controller.dropToGround(ref, stack.count + 1), moves.length], [false, 2]);
  controller.reconcile();
  controller.dropToGround(ref, 1);
  const waited = moves.at(-1)[1].reqId;
  context.snapshot = { ...snapshot, secondary: { ...snapshot.secondary, key: "drop:new" } };
  controller.reconcile();
  same("moveController first drop on the empty Ground", [controller.result({ reqId: waited, ok: true }), notices.at(-1)?.kind], [true, "ok"]);
  controller.clear();
  moves.length = 2;
  context.snapshot = { ...snapshot, secondary: { ...snapshot.secondary, kind: "stash" } };
  same("moveController dropToGround without the Ground", [controller.dropToGround(ref, 1), moves.length], [false, 2]);
}

// ---- 3i. Icon build (STORY-07.11): the build step and iconFile agree on every file name. Names only: no source folder, no sharp -------
{
  const { planIcons } = await import(pathToFileURL(join(uiRoot, "tools", "build-icons.mjs")).href);
  const { iconFile, ICON_GENDERS, ICON_HOUSES } = await import(pathToFileURL(join(src, "iconFile.js")).href);
  const where = "tools/build-icons.mjs";
  const same = (what, actual, expected) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(`${where} ${what}`, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); };
  const variants = ICON_GENDERS.flatMap(gender => ICON_HOUSES.map(house => ({ gender, house })));
  const titled = word => word[0].toUpperCase() + word.slice(1);
  // Source names spelled like the user's files: UI_T_GA_Back_017_F_Gryffindor.png.
  const sourcesOf = design => variants.map(({ gender, house }) => `UI_T_GA_${design.split("_").slice(1).map(titled).join("_")}_${gender.toUpperCase()}_${titled(house)}.png`);
  const refused = run => { try { run(); return null; } catch (error) { return [error.code, error.files]; } };

  const definitions = [{ name: "a", image: "ga_back_017.webp" }, { name: "b", image: "ga_back_017.webp" }, { name: "galleon", image: "galleon.svg" }, { name: "cloak" }];
  const sources = [...sourcesOf("ga_back_017"), ...sourcesOf("ga_back_018"), "UI_T_Broom_Upgrade1.png"];
  const plan = planIcons(definitions, sources);
  const written = new Set(plan.map(icon => icon.output));
  same("only the referenced design, 8 files", [plan.length, written.size, plan.every(icon => icon.output.startsWith("ga_back_017_"))], [8, 8, true]);
  same("lowercase name without UI_T_", plan.find(icon => icon.source === "UI_T_GA_Back_017_F_Gryffindor.png")?.output, "ga_back_017_f_gryffindor.webp");
  same("image pattern", [...written].filter(name => !contract.IMAGE_PATTERN.test(name)), []);

  const slytherin = "UI_T_GA_Back_017_M_Slytherin.png";
  same("missing variant", refused(() => planIcons(definitions, sources.filter(name => name !== slytherin))), ["ICON_VARIANT_MISSING", [slytherin.toLowerCase()]]);
  same("name collision", refused(() => planIcons(definitions, [...sources, slytherin.toUpperCase()])), ["ICON_NAME_COLLISION", [slytherin, slytherin.toUpperCase()]]);
  same("png base of a gear design", refused(() => planIcons([{ name: "a", image: "ga_back_017.png" }], sources)), ["ICON_BASE_NOT_WEBP", ["ga_back_017.png"]]);

  // The real definitions, against a complete source set made up for every design they name.
  const items = require(join(resource, "data", "items.js"));
  const bases = [...new Set(items.map(item => item.image ?? `${item.name}.webp`).filter(image => iconFile(image, variants[0]) !== image))];
  const fromPage = new Set(bases.flatMap(base => variants.map(variant => iconFile(base, variant))));
  let real = [];
  try { real = planIcons(items, bases.flatMap(base => sourcesOf(base.replace(/\.\w+$/, "")))).map(icon => icon.output); }
  catch (error) { fail("data/items.js", error.message); }
  same("data/items.js agrees with iconFile", real.sort(), [...fromPage].sort());
  same("iconFile agrees on the fabricated design", variants.map(variant => iconFile("ga_back_017.webp", variant)).sort(), [...written].sort());

  // STORY-07.13: designs without house variants are normalised to the same 8 names.
  const one = { name: "a", image: "ga_back_014.webp" };
  const outputsOf = (names, definition = one) => planIcons([definition], names);
  const everyName = design => variants.map(variant => iconFile(`${design}.webp`, variant)).sort();
  const gendered = outputsOf(["UI_T_GA_Back_014_F.png", "UI_T_GA_Back_014_M.png", "UI_T_GA_Back_015_F.png"]);
  same("gender-only design: all 8 names", gendered.map(icon => icon.output).sort(), everyName("ga_back_014"));
  same("gender-only design: each gender keeps its own source", gendered.map(icon => [icon.output.split("_")[3], icon.source]).every(([gender, source]) => source === `UI_T_GA_Back_014_${gender.toUpperCase()}.png`), true);
  const words = outputsOf(["UI_T_GA_Back_014_Female.png", "UI_T_GA_Back_014_Male.png"]);
  same("Female / Male sources", [words.length, words.find(icon => icon.output === "ga_back_014_f_ravenclaw.webp")?.source, words.find(icon => icon.output === "ga_back_014_m_slytherin.webp")?.source], [8, "UI_T_GA_Back_014_Female.png", "UI_T_GA_Back_014_Male.png"]);
  const single = outputsOf(["UI_T_GA_Back_014.png"]);
  same("single unsuffixed source", [single.map(icon => icon.output).sort(), single.every(icon => icon.source === "UI_T_GA_Back_014.png")], [everyName("ga_back_014"), true]);
  const full = outputsOf([...sourcesOf("ga_back_014"), "UI_T_GA_Back_014_F.png", "UI_T_GA_Back_014_M.png", "UI_T_GA_Back_014.png"]);
  same("fully varied design keeps its own source for every name", full.every(icon => { const [, , , gender, house] = icon.output.replace(".webp", "").split("_"); return icon.source === `UI_T_GA_Back_014_${gender.toUpperCase()}_${titled(house)}.png`; }), true);
  const mixed = outputsOf(["UI_T_GA_Back_014_F_Gryffindor.png", "UI_T_GA_Back_014_F.png", "UI_T_GA_Back_014_M.png"]);
  same("house file wins over gender-only, gender-only fills the rest", [mixed.find(icon => icon.output === "ga_back_014_f_gryffindor.webp")?.source, mixed.find(icon => icon.output === "ga_back_014_f_slytherin.webp")?.source], ["UI_T_GA_Back_014_F_Gryffindor.png", "UI_T_GA_Back_014_F.png"]);
  same("gender-only design missing a gender", refused(() => outputsOf(["UI_T_GA_Back_014_F.png"])), ["ICON_VARIANT_MISSING", ICON_HOUSES.map(house => `ui_t_ga_back_014_m_${house}.png`)]);
  same("no source at all", refused(() => outputsOf(["UI_T_GA_Back_015_F.png"]))?.[0], "ICON_VARIANT_MISSING");
  same("two gender-only sources for one gender", refused(() => outputsOf(["UI_T_GA_Back_014_F.png", "UI_T_GA_Back_014_Female.png", "UI_T_GA_Back_014_M.png"])), ["ICON_SOURCE_AMBIGUOUS", ["UI_T_GA_Back_014_F.png", "UI_T_GA_Back_014_Female.png"]]);

  // The starter pieces: each names its own design (unambiguous mapping of the native id), and the dev stage shows the same designs.
  const imageOf = name => items.find(item => item.name === name)?.image;
  same("data/items.js starter designs", ["cloak", "starting_robes", "starting_uniform"].map(imageOf), ["ga_back_002.webp", "ga_back_014.webp", "ga_outfit_002.webp"]);
  same("data/items.js icon outputs", real.length, 24);
  const mocked = name => mockData.MOCK_CATALOG.items.find(item => item.name === name)?.image;
  same("dev stage cloak, outfit and starting robes use the designs", [mocked("cloak"), mocked("outfit"), mocked("starting_robes")], ["ga_back_002.webp", "ga_outfit_002.webp", "ga_back_014.webp"]);
}

// ---- 4. Build output (--dist)-------------------------------------------------------------------------------------------------------
if (process.argv.includes("--dist")) {
  const dist = join(resource, "client", "ui");
  if (!existsSync(join(dist, "index.html"))) fail("client/ui", "index.html missing: run `npm run build` first");
  else {
    const html = read(join(dist, "index.html"));
    if (!/<html lang="pt-PT"/.test(html)) fail("client/ui/index.html", 'lang="pt-PT" missing');
    if (!/<script defer src="\.\/assets\/[^"]+\.js"><\/script>/.test(html)) fail("client/ui/index.html", "the script must be a classic `<script defer src>`");
    if (/type="module"|crossorigin/.test(html)) fail("client/ui/index.html", 'type="module" or crossorigin present');
    if (!/Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'/.test(html)) fail("client/ui/index.html", "CSP meta missing");
    if (/<style[\s>]|\sstyle=/.test(html)) fail("client/ui/index.html", "inline style in the page");
    if ((html.match(/<script\b/g) ?? []).length !== 1) fail("client/ui/index.html", "exactly one script expected");
    if ((html.match(/<link rel="stylesheet"/g) ?? []).length !== 1) fail("client/ui/index.html", "exactly one stylesheet expected");
    const files = walk(dist).map(file => relative(dist, file).split(sep).join("/"));
    const js = files.filter(file => file.endsWith(".js"));
    const cssFiles = files.filter(file => file.endsWith(".css"));
    if (js.length !== 1) fail("client/ui", `exactly one JS file expected, found ${js.length} (${js.join(", ")})`);
    if (cssFiles.length !== 1) fail("client/ui", `exactly one CSS file expected, found ${cssFiles.length} (${cssFiles.join(", ")})`);
    const allowed = file => file === "index.html" || /^assets\/[^/]+\.(js|css|woff2)$/.test(file) || file.startsWith("items/");
    for (const file of files) if (!allowed(file)) fail("client/ui", `unexpected file ${file} (client/ui is emptied by every build; never hand-edit it)`);
    if (!files.includes("items/item-placeholder.svg")) fail("client/ui", "items/item-placeholder.svg missing");
    if (files.some(file => file.startsWith("items/dev-"))) fail("client/ui", "a dev-only item icon leaked into the build");
    for (const file of files.filter(name => name.startsWith("items/"))) { // STORY-07.11: sources never ship
      if (/^items\/ui_t_/i.test(file)) fail("client/ui", `a source icon leaked into the build: ${file}`);
      if (!existsSync(join(uiRoot, "public", file))) fail("client/ui", `${file} is not in ui-src/public/items`);
    }
    for (const file of [...js, ...cssFiles]) {
      const text = read(join(dist, file));
      if (/\bmockServer\b|interruptUse|MOCK_CATALOG|Aurelia Thornwood|dev-stage|dev-slot|dev-controls/.test(text)) fail(`client/ui/${file}`, "dev:ui harness code or CSS leaked into the game build");
      if (/import\.meta\.env/.test(text)) fail(`client/ui/${file}`, "unresolved import.meta.env");
      if (file.endsWith(".js") && /(^|[^\w.])(?:import\s*\(|export\s+(?:default|\{)|import\s+[\w{*])/.test(text.replace(/"[^"\n]*"|'[^'\n]*'|`[^`]*`/g, ""))) fail(`client/ui/${file}`, "ES module syntax in the bundle (must be a classic IIFE)");
    }
  }
}

for (const note of notes) console.log(`note: ${note}`);
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) console.error(`  FAIL ${failure}`);
  process.exit(1);
}
console.log(`ok: ${process.argv.includes("--dist") ? "sources, contracts and build output" : "sources and contracts"} pass the inventory page checks`);
