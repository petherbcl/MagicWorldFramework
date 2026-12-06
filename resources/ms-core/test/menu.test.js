"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createCore } = require("../server/core");
const { createMenu } = require("../server/menu");
const { loadConfig } = require("../server/config");

// Fakes only: no database. The repository is just enough to drive a session to ready and into the game.
function fixture(t, { env = {}, providers, repoRoles } = {}) {
  let now = 1000000, sessionSeq = 0;
  // "map" locked by default: the Map button exists (without it M is the game's own map key, see the ESC mode test).
  const config = loadConfig({ MS_LOCKED_MENU_PAGES: "map", ...env }, { logger: null });
  const sent = [], events = [], kicks = [], notices = [], errors = [];
  const roles = repoRoles || {};
  const repository = {
    async startSession() { return String(++sessionSeq); },
    async bindSession() {},
    async register(_cred, _fresh, observed) { return { userId: observed.nickname.replace(/\D/g, ""), allowlist: "approved", metadata: {} }; },
    async getUser(id) { return { userId: id, allowlist: "approved", metadata: {} }; },
    async activeBan() { return null; },
    async verifyCredential() { return true; },
    async characterRoles(id) { return roles[id] || ["player"]; },
    async endSession() {},
  };
  const game = { restrict() {}, release() {}, cancel() {}, applyHealthRules() {}, isDead: () => false, revive: () => false, kill() {}, kick(p, reason) { kicks.push({ playerId: p.id, reason }); },
    send(p, name, payload) { sent.push({ playerId: p.id, name, payload: JSON.parse(JSON.stringify(payload)) }); } };
  const fake = {
    character: () => ({ characterId: "55", firstName: "Harry", lastName: "Potter", house: "Gryffindor", year: null,
      playtime: { totalSeconds: 7260, sessionSeconds: 130 }, lastSessionAt: "2026-11-28T21:03:11.000Z" }),
    money: () => ({ ok: true, amount: 1200 }),
    clock: () => ({ h: 9, m: 5 }),
    notify: (playerId, input, meta) => { notices.push({ playerId, input, meta }); },
  };
  const core = createCore({ repository, config, game, clock: () => now, emit: (name, payload) => events.push({ name, payload }),
    logger: { error: message => errors.push(message) }, menu: { providers: { ...fake, ...providers } } });
  t.after(async () => { await core.stop(); });
  const player = id => ({ id, connected: true, nickname: "Player " + id, discordId: "d-" + id, hardwareId: "m-" + id });
  async function join(id = 1, characterId = "55") {
    await core.attach(player(id), true);
    const s = core.api.Users.get(id);
    await core.register(id, { sessionId: s.sessionId, credential: null });
    await core.credentialStored(id, { sessionId: s.sessionId });
    assert.equal(core.api.Users.isReady(id), true);
    return { sessionId: s.sessionId, enter: () => core.api.Players.enterGame(id, { characterId, sessionId: s.sessionId }) };
  }
  async function playing(id = 1, characterId = "55") { const p = await join(id, characterId); await p.enter(); return p; }
  const names = (name, playerId) => sent.filter(v => v.name === name && (playerId === undefined || v.playerId === playerId));
  const evs = name => events.filter(e => e.name === name);
  return { core, sent, events, kicks, notices, errors, join, playing, names, evs, advance(ms) { now += ms; } };
}

// Recursive key shape, arrays reduced to the shape of their first item.
const shape = value => Array.isArray(value) ? [value.length ? shape(value[0]) : null]
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, shape(value[k])])) : typeof value;

describe("custom menu", () => {
  test("flag off: nothing is sent or emitted and Core.Menu is inert", async t => {
    const f = fixture(t, { env: { MS_CUSTOM_MENU: "false" } });
    await f.playing();
    assert.equal(f.core.api.Menu.enabled, false);
    assert.deepEqual(f.core.menuRequest(1), { ok: false, reason: "NOT_AVAILABLE" });
    f.core.menuAction(1, { id: "map" }); f.core.menuClosed(1, { reason: "USER" }); f.core.menuTick(); f.core.sync(1);
    assert.equal(f.core.api.Menu.isOpen(1), false);
    assert.equal(f.sent.filter(v => v.name.startsWith("ms-core:menu:")).length, 0);
    assert.equal(f.evs("ms:menuOpened").length + f.evs("ms:menuClosed").length, 0);
    assert.equal(f.sent.find(v => v.name === "ms-core:session").payload.customMenu, false);
  });

  test("session payload carries the validated MS_HIDE_NATIVE_MAP_ICONS flag (default false)", async t => {
    const off = fixture(t);
    await off.join(1);
    const offPayloads = off.sent.filter(v => v.name === "ms-core:session");
    assert.ok(offPayloads.length > 0 && offPayloads.every(v => v.payload.hideNativeMapIcons === false));
    const on = fixture(t, { env: { MS_HIDE_NATIVE_MAP_ICONS: "true" } });
    await on.join(1);
    const payloads = on.sent.filter(v => v.name === "ms-core:session");
    assert.ok(payloads.length > 0 && payloads.every(v => v.payload.hideNativeMapIcons === true));
  });

  test("refused requests answer denied NOT_AVAILABLE and never emit ms:menuOpened", async t => {
    const f = fixture(t);
    assert.deepEqual(f.core.menuRequest(9), { ok: false, reason: "NOT_AVAILABLE" }); // no session
    const p = await f.join(1);
    assert.equal(f.core.menuRequest(1).ok, false); // ready, not in game
    assert.deepEqual(f.names("ms-core:menu:denied", 1).map(v => v.payload), [{ reason: "NOT_AVAILABLE" }]);
    await p.enter(); f.advance(1000);
    assert.equal(f.core.menuRequest(1, "999").ok, false); // another sessionId
    f.advance(1000);
    // Reused playerId: the old session ends, a new one with no character takes id 1.
    await f.core.disconnect(1); await f.join(1);
    assert.equal(f.core.menuRequest(1).ok, false);
    assert.equal(f.evs("ms:menuOpened").length, 0);
    assert.equal(f.core.api.Menu.isOpen(1), false);
  });

  test("a valid request sends the state and emits ms:menuOpened once; a second one only resends; RATE_LIMITED inside 300 ms", async t => {
    const f = fixture(t); const p = await f.playing();
    assert.deepEqual(f.core.menuRequest(1, p.sessionId), { ok: true });
    assert.equal(f.core.api.Menu.isOpen(1), true);
    assert.equal(f.names("ms-core:menu:state").length, 1);
    assert.deepEqual(f.evs("ms:menuOpened").map(e => e.payload), [{ playerId: 1, sessionId: p.sessionId, userId: "1", characterId: "55" }]);
    f.advance(100);
    assert.deepEqual(f.core.menuRequest(1), { ok: false, reason: "RATE_LIMITED" });
    assert.deepEqual(f.names("ms-core:menu:denied").at(-1).payload, { reason: "RATE_LIMITED" });
    f.advance(300);
    assert.equal(f.core.menuRequest(1).ok, true);
    assert.equal(f.names("ms-core:menu:state").length, 2);
    assert.equal(f.evs("ms:menuOpened").length, 1);
  });

  test("closing emits ms:menuClosed exactly once with the right reason", async t => {
    const reasons = async (label, act) => {
      const f = fixture(t); await f.playing(); f.core.menuRequest(1); await act(f);
      const closed = f.evs("ms:menuClosed");
      assert.equal(closed.length, 1, label);
      assert.equal(f.core.api.Menu.isOpen(1), false, label);
      return closed[0].payload;
    };
    assert.equal((await reasons("user", f => f.core.menuClosed(1, { reason: "USER" }))).reason, "USER");
    const downgraded = await reasons("action without pending", f => f.core.menuClosed(1, { reason: "ACTION" }));
    assert.deepEqual([downgraded.reason, downgraded.action], ["USER", null]);
    const done = await reasons("action", f => { f.core.menuAction(1, { id: "map", keyLabel: "M" }); f.core.menuClosed(1, { reason: "ACTION" }); });
    assert.deepEqual([done.reason, done.action], ["ACTION", "map"]);
    assert.equal((await reasons("page", f => f.core.menuClosed(1, { reason: "PAGE_FAILED" }))).reason, "PAGE_FAILED");
    assert.equal((await reasons("server reason from client ignored", f => { f.core.menuClosed(1, { reason: "TIMEOUT" }); return f.core.menuClosed(1, { reason: "USER" }); })).reason, "USER");
    assert.equal((await reasons("detach", f => f.core.disconnect(1))).reason, "SESSION_ENDED");
    const stopped = fixture(t); await stopped.playing(); stopped.core.menuRequest(1);
    await stopped.core.stop();
    assert.deepEqual(stopped.evs("ms:menuClosed").map(e => e.payload.reason), ["STOPPED"]);
    assert.deepEqual(stopped.names("ms-core:menu:close").map(v => v.payload), [{ reason: "STOPPED" }]);
    // Twice closed: still one event.
    const twice = fixture(t); await twice.playing(); twice.core.menuRequest(1);
    twice.core.menuClosed(1, { reason: "USER" }); twice.core.menuClosed(1, { reason: "USER" });
    assert.equal(twice.evs("ms:menuClosed").length, 1);
  });

  test("tick closes with TIMEOUT after 10 minutes", async t => {
    const slow = fixture(t); await slow.playing(); slow.core.menuRequest(1);
    slow.advance(599999); slow.core.menuTick();
    assert.equal(slow.core.api.Menu.isOpen(1), true);
    slow.advance(1); slow.core.menuTick();
    assert.equal(slow.core.api.Menu.isOpen(1), false);
    assert.deepEqual(slow.evs("ms:menuClosed").map(e => e.payload.reason), ["TIMEOUT"]);
    assert.deepEqual(slow.names("ms-core:menu:close").map(v => v.payload), [{ reason: "TIMEOUT" }]);
  });

  test("tick forces SESSION_LOST when s.game disappears, or the session object is replaced (pure createMenu)", () => {
    const config = loadConfig({}, { logger: null }), sessions = new Map(), sent = [], events = [];
    const mk = id => ({ playerId: id, player: { id }, sessionId: "1", userId: "7", status: "ready", game: { characterId: "55", roles: ["player"] } });
    const menu = createMenu({ enabled: true, settings: config.menu, sessions, current: s => sessions.get(s.playerId) === s,
      send: (s, name, payload) => sent.push({ playerId: s.playerId, name, payload }), emit: (name, payload) => events.push({ name, payload }), clock: () => 0 });
    const a = mk(1); sessions.set(1, a);
    assert.equal(menu.request(1).ok, true);
    a.game = null; menu.tick();
    assert.deepEqual(events.map(e => e.payload.reason ?? "open"), ["open", "SESSION_LOST"]);
    assert.deepEqual(sent.filter(v => v.name === "ms-core:menu:close").map(v => v.payload), [{ reason: "SESSION_LOST" }]);
    // Reused playerId: the replacement session never receives the old menu's close message.
    const b = mk(2); sessions.set(2, b); assert.equal(menu.request(2).ok, true);
    const c = mk(2); sessions.set(2, c); sent.length = 0; menu.tick();
    assert.equal(sent.length, 0);
    assert.equal(events.at(-1).payload.reason, "SESSION_LOST");
    assert.equal(menu.api.isOpen(2), false);
  });

  test("state keys follow contract 4.4 and never leak ids, platform identifiers or roles", async t => {
    const f = fixture(t); await f.playing(); f.core.menuRequest(1);
    const state = f.names("ms-core:menu:state")[0].payload;
    assert.deepEqual(shape(state), {
      account: { id: "string", role: "string" }, character: { house: "string", name: "string", year: "object" },
      clock: { h: "number", m: "number" }, money: "number",
      playtime: { sessionMinutes: "number", totalMinutes: "number" },
      stats: [{ id: "string", value: "string" }], v: "number",
    });
    assert.deepEqual(state.playtime, { totalMinutes: 121, sessionMinutes: 2 });
    assert.equal(state.account.id, "1");
    const text = JSON.stringify(state);
    for (const secret of ["sessionId", "characterId", "discord", "hardware", "roles", "55\""]) assert.ok(!text.includes(secret), secret);
  });

  test("field validation: role, unknown house, money and clock", async t => {
    const bad = { character: () => ({ characterId: "55", firstName: "A", lastName: "B", house: "Durmstrang", playtime: { totalSeconds: -1, sessionSeconds: 1 }, lastSessionAt: "nope" }),
      money: () => ({ ok: true, amount: 1.5 }), clock: () => ({ h: 24, m: 0 }) };
    const f = fixture(t, { providers: bad, repoRoles: { 55: ["Gryffindor", "moderator"] } });
    await f.playing(); f.core.menuRequest(1);
    const state = f.names("ms-core:menu:state")[0].payload;
    assert.equal(state.account.role, "moderator");
    assert.deepEqual(state.character, { name: "A B", house: "Unaffiliated", year: null });
    assert.equal(state.money, null); assert.equal(state.clock, null); assert.equal(state.playtime, null);
    assert.deepEqual(state.stats, [{ id: "lastSession", value: null }]);
    for (const amount of [-1, 1000000000, "5", NaN, null]) {
      const g = fixture(t, { providers: { money: () => ({ ok: true, amount }) } }); await g.playing(); g.core.menuRequest(1);
      assert.equal(g.names("ms-core:menu:state")[0].payload.money, null);
    }
    const edge = fixture(t, { providers: { money: () => ({ ok: true, amount: 999999999 }) } }); await edge.playing(); edge.core.menuRequest(1);
    assert.equal(edge.names("ms-core:menu:state")[0].payload.money, 999999999);
  });

  test("the tick resends the state only when its serialization changes", async t => {
    let amount = 10;
    const f = fixture(t, { providers: { money: () => ({ ok: true, amount }) } });
    await f.playing(); f.core.menuRequest(1);
    f.core.menuTick(); f.core.menuTick();
    assert.equal(f.names("ms-core:menu:state").length, 1);
    amount = 11; f.core.menuTick();
    assert.equal(f.names("ms-core:menu:state").length, 2);
    assert.equal(f.names("ms-core:menu:state")[1].payload.money, 11);
    f.core.menuTick(); assert.equal(f.names("ms-core:menu:state").length, 2);
  });

  test("a missing or failing character provider opens with character null, never throws or kicks", async t => {
    for (const providers of [{ character: undefined }, { character: () => { throw new Error("boom"); } }, { character: () => null },
      { character: () => ({ characterId: "other", firstName: "X", lastName: "Y" }) }]) {
      const f = fixture(t, { providers }); await f.playing();
      assert.doesNotThrow(() => f.core.menuRequest(1));
      const state = f.names("ms-core:menu:state")[0].payload;
      assert.equal(state.character, null); assert.equal(state.playtime, null); assert.deepEqual(state.stats, []);
      assert.equal(f.kicks.length, 0); assert.equal(f.core.api.Menu.isOpen(1), true);
    }
  });

  test("a character without a string characterId fails closed (SEC-03)", async t => {
    for (const characterId of [undefined, 55, null, ["55"]]) {
      const f = fixture(t, { providers: { character: () => ({ characterId, firstName: "Harry", lastName: "Potter", house: "Gryffindor" }) } }); await f.playing();
      assert.doesNotThrow(() => f.core.menuRequest(1));
      const state = f.names("ms-core:menu:state")[0].payload;
      assert.equal(state.character, null); assert.deepEqual(state.stats, []);
    }
  });

  test("a throwing provider never kicks; a failing send closes only that player's menu", async t => {
    const f = fixture(t, { providers: { money: () => { throw new Error("secret detail"); }, clock: () => { throw new Error("x"); } } });
    await f.playing(1); await f.playing(2);
    f.core.menuRequest(1); f.core.menuRequest(2);
    assert.equal(f.kicks.length, 0);
    assert.ok(f.errors.every(e => !e.includes("secret detail")));
    // Unexpected failure in one player's refresh closes only that menu.
    let amount = 1;
    const g = fixture(t, { providers: { money: () => ({ ok: true, amount }) } }); await g.playing(1); await g.playing(2);
    g.core.menuRequest(1); g.core.menuRequest(2);
    const original = g.sent.push.bind(g.sent);
    g.sent.push = item => { if (item.playerId === 1 && item.name === "ms-core:menu:state") throw new Error("send failed"); return original(item); };
    amount = 2; g.core.menuTick();
    assert.equal(g.kicks.length, 0);
    assert.equal(g.core.api.Menu.isOpen(1), false);
    assert.equal(g.core.api.Menu.isOpen(2), true);
    assert.equal(g.evs("ms:menuClosed").filter(e => e.payload.playerId === 1).length, 1);
  });

  test("the database being down changes nothing in the menu", async t => {
    const f = fixture(t); const p = await f.playing();
    const down = createCore({ repository: { async startSession() { return "1"; }, async bindSession() {}, async register() { return { userId: "1", allowlist: "approved", metadata: {} }; },
      async getUser() { return { userId: "1", allowlist: "approved", metadata: {} }; }, async activeBan() { return null; }, async verifyCredential() { return true; },
      async characterRoles() { return ["player"]; }, async endSession() {} }, config: loadConfig({}, { logger: null }),
      game: { restrict() {}, release() {}, cancel() {}, kick() {}, send() {} }, databaseReady: () => false, logger: { error() {} } });
    assert.equal(down.api.Menu.isOpen(1), false);
    assert.equal(f.core.menuRequest(1, p.sessionId).ok, true); // databaseReady is not consulted by the menu
    await down.stop();
  });

  test("post-action notice 700 ms later with the label, plain text without, never for a reused or ended session", async t => {
    const f = fixture(t); const p = await f.playing();
    f.core.menuRequest(1); f.core.menuAction(1, { id: "map", keyLabel: "M" }); f.core.menuClosed(1, { reason: "ACTION" });
    f.advance(699); f.core.menuTick(); assert.equal(f.notices.length, 0);
    f.advance(1); f.core.menuTick();
    assert.deepEqual(f.notices, [{ playerId: 1, input: { type: "info", title: "Menu fechado", text: "Prime **M** para abrir o mapa do jogo.", durationMs: 6000 }, meta: { sessionId: p.sessionId } }]);
    f.core.menuTick(); assert.equal(f.notices.length, 1);
    // No valid label.
    f.advance(1000); f.core.menuRequest(1); f.core.menuAction(1, { id: "settings", keyLabel: "‮" }); f.core.menuClosed(1, { reason: "ACTION" });
    f.advance(700); f.core.menuTick();
    assert.deepEqual(f.notices[1].input, { type: "info", text: "Menu fechado." });
    // Session ends before the notice: dropped, and a reused playerId never receives it.
    f.advance(1000); f.core.menuRequest(1); f.core.menuAction(1, { id: "map", keyLabel: "M" }); f.core.menuClosed(1, { reason: "ACTION" });
    await f.core.disconnect(1); await f.playing(1);
    f.advance(2000); f.core.menuTick();
    assert.equal(f.notices.length, 2);
  });

  test("Core.Menu and the core api are frozen; session payload carries customMenu and availability follows enterGame and sync", async t => {
    const f = fixture(t, { env: { MS_DISABLED_GAME_MENUS: "pauseMenu" }, logger: null });
    assert.ok(Object.isFrozen(f.core.api)); assert.ok(Object.isFrozen(f.core.api.Menu));
    const p = await f.join(1);
    assert.equal(f.sent.find(v => v.name === "ms-core:session").payload.customMenu, true);
    assert.equal(f.names("ms-core:menu:availability").length, 0); // before enterGame
    f.core.sync(1); assert.equal(f.names("ms-core:menu:availability").length, 0);
    await p.enter();
    assert.deepEqual(f.names("ms-core:menu:availability").map(v => v.payload),
      [{ sessionId: p.sessionId, enabled: true, actions: { map: false, settings: false } }]);
    f.core.sync(1); assert.equal(f.names("ms-core:menu:availability").length, 2);
    // Actions disabled: an informational action is ignored, so ACTION downgrades to USER.
    f.core.menuRequest(1); f.core.menuAction(1, { id: "map", keyLabel: "M" }); f.core.menuClosed(1, { reason: "ACTION" });
    assert.equal(f.evs("ms:menuClosed")[0].payload.reason, "USER");
    const open = fixture(t); const q = await open.playing();
    assert.deepEqual(open.names("ms-core:menu:availability")[0].payload.actions, { map: true, settings: true });
    assert.equal(q.sessionId, open.names("ms-core:menu:availability")[0].payload.sessionId);
  });

  test("map not in MS_LOCKED_MENU_PAGES: availability has no Map action and a map action is ignored; Settings still works", async t => {
    for (const pages of ["", "quests,inventory"]) {
      const f = fixture(t, { env: { MS_LOCKED_MENU_PAGES: pages } });
      const p = await f.playing();
      assert.deepEqual(f.names("ms-core:menu:availability").map(v => v.payload),
        [{ sessionId: p.sessionId, enabled: true, actions: { map: false, settings: true } }], pages);
      f.core.menuRequest(1); f.core.menuAction(1, { id: "map", keyLabel: "M" }); f.core.menuClosed(1, { reason: "ACTION" });
      assert.deepEqual(f.evs("ms:menuClosed").map(e => [e.payload.reason, e.payload.action]), [["USER", null]], pages);
      f.advance(1000); f.core.menuRequest(1); f.core.menuAction(1, { id: "settings", keyLabel: "Escape" }); f.core.menuClosed(1, { reason: "ACTION" });
      assert.deepEqual(f.evs("ms:menuClosed").at(-1).payload.action, "settings", pages);
    }
  });
});
