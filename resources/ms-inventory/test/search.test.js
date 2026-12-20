"use strict";
// STORY-04.09: search of the nearest player, with consent or by the inventory.search permission. The real service, controller, routes, use
// flow, nearest-player resolver and ms-core Utils (server side) over fake players, a fake ms-core / ms-character, a fake clock and fake timers.
// No database, no real timers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createInventoryService } = require("../server/inventory");
const { createHandlers } = require("../server/handlers");
const { createHooks } = require("../server/hooks");
const { createController } = require("../server/controller");
const { createRoutes } = require("../server/routes");
const { createUseFlow } = require("../server/use");
const { createNearestResolver, createGiveFlow } = require("../server/give");
const { createSearchFlow, PROMPT_MS, WATCH_MS, UNLOCKED_ROUTES } = require("../server/search");
const { createUtils } = require("../../ms-core/shared/utils");
const game = require("../server/game");

const S = 4101, T = 4202, C = 4303, D = 4404; // searcher, target, two more players
const WHO = Object.freeze({ [S]: ["900001", "Aldara"], [T]: ["900002", "Berenice"], [C]: ["900003", "Cassiopeia"], [D]: ["900004", "Dalia"] });
const DEFS = Object.freeze({
  potion: { name: "potion", label: "Poção", kind: "item", stack: true, weight: 300, usable: true, consume: 1, useTimeMs: 3000 },
  letter: { name: "letter", label: "Carta", kind: "item", stack: false, weight: 20, usable: false, consume: 0 },
});
const ENDED_TEXT = "A revista terminou: o jogador afastou-se, morreu ou saiu do servidor.";
const tick = () => new Promise(resolve => setImmediate(resolve));
const item = (slot, name, count = 1) => ({ slot, name, count, metadata: {} });

function fakeTimers(state) {
  const timers = new Set();
  const setTimer = (fn, ms) => { const timer = { fn, at: state.now + ms }; timers.add(timer); return timer; };
  const clearTimer = timer => { timers.delete(timer); };
  async function advance(ms) {
    const end = state.now + ms;
    for (;;) {
      const next = [...timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.delete(next);
      state.now = Math.max(state.now, next.at);
      next.fn();
      await tick();
    }
    state.now = end;
    await tick();
  }
  return { timers, setTimer, clearTimer, advance };
}

// S stands at x = 0; every other player at `x` cm on one axis. T carries `tItems`.
async function world({ players = { [S]: 0, [T]: 100 }, perms = [], distance = 300, tItems = [item(1, "potion", 4), item(2, "letter")] } = {}) {
  const state = { now: 1000000, players: new Map(), rows: new Map(), dead: new Set(), perms: new Set(perms), permissionCalls: [], sent: [], events: [], audit: [], toasts: [], logs: [], locks: [], hudOutcomes: [] };
  const timers = fakeTimers(state);
  const logger = { error: line => state.logs.push(line) };
  const core = {
    Users: {
      get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId, userId: "55" + id } : null),
      isReady: id => state.players.has(id),
      hasPermission: async (id, permission) => { state.permissionCalls.push([id, permission]); return state.perms.has(id) && permission === "inventory.search"; },
    },
    Players: { isDead: id => state.dead.has(id) },
  };
  const characters = {
    isPlaying: id => state.players.has(id),
    getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId, firstName: WHO[id][1], lastName: "Vale" } : null),
  };
  const hud = { setHidden: () => ({ ok: true }), notify: (playerId, toast) => { state.toasts.push([playerId, toast.text]); return { ok: true }; } };
  const send = (playerId, name, body) => state.sent.push([playerId, name, JSON.parse(JSON.stringify(body))]);
  const getDefinition = name => DEFS[name];
  const hooks = createHooks({ clock: () => state.now, logger });
  const handlers = createHandlers();
  let flow = null, useFlow = null;
  const service = createInventoryService({
    repository: { async loadByKey(key) { return state.rows.has(key) ? structuredClone(state.rows.get(key)) : null; } },
    core, characters, hud: () => hud, clock: () => state.now, send, getDefinition, hooks, logger,
    emit: (name, payload) => { state.events.push([name, payload]); if (useFlow) useFlow.serviceEvent(name, payload); if (flow) flow.serviceEvent(name, payload); },
    selectSecondary: ctx => (flow ? flow.selectSecondary(ctx) : null),
    onChange: changes => { if (useFlow) useFlow.inventoryChanged(changes); },
    persistence: { markDirty() {}, writable: () => null },
  });
  const live = new Map();
  const utils = createUtils({ side: "server", worldObjects: () => [], players: () => [...live.values()] });
  const whereabouts = id => game.whereabouts(live.get(id));
  const resolveNearest = createNearestResolver({
    utils: () => utils, core, whereabouts, characters: { isPlaying: id => characters.isPlaying(id) && !state.dead.has(id), getSelected: characters.getSelected },
  });
  let seq = 0;
  flow = createSearchFlow({
    service, resolveNearest, core, characters, whereabouts, maxDistance: distance, send,
    emit: (name, payload) => state.events.push([name, payload]), audit: entry => { state.audit.push(entry); return true; }, getHud: () => hud,
    clock: () => state.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer, logger, newRequestId: () => "rq-" + ++seq,
    onLock: party => { state.locks.push(party); if (useFlow) useFlow.cancelWaiting(party.playerId, party.sessionId); }, // as main.js (STORY-04.16)
    onOutcome: entry => state.hudOutcomes.push(entry),
  });
  useFlow = createUseFlow({
    service, handlers, getDefinition, hooks, core, characters, getHud: () => hud, send, emit: () => {}, logger,
    clock: () => state.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
  let tokenSeq = 0;
  const giveFlow = createGiveFlow({ service, getDefinition, hooks, resolveNearest, maxDistance: distance, clock: () => state.now, logger, newToken: () => "gt-" + ++tokenSeq });
  const controller = createController({
    routes: flow.guardRoutes({ ...createRoutes({ service, notify() {} }), ...useFlow.routes, ...giveFlow.routes, ...flow.routes }), limits: { burst: 1000, refillMs: 1 }, core, characters,
    isReady: () => true, send: (player, name, body) => send(player.id, name, body), notify() {}, clock: () => state.now, logger,
  });

  async function enter(id, x, items = []) {
    const [characterId] = WHO[id];
    const sessionId = "70" + id;
    state.players.set(id, { sessionId, characterId });
    const key = "char:" + characterId;
    state.rows.set(key, { id: "50", key, kind: "player", characterId, slots: 10, maxWeight: 100000, items, equipment: null, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1 });
    assert.equal((await service.loadInventory(key)).ok, true);
    assert.equal(service.attachPlayer({ playerId: id, sessionId, characterId, key }).ok, true);
    live.set(id, { id, connected: true, virtualWorld: 0, position: { x, y: 0, z: 0 }, area: "Overland", location() { return { areaId: this.area }; } });
    return { playerId: id, sessionId, characterId, key };
  }
  const who = {};
  for (const [id, x] of Object.entries(players)) who[id] = await enter(Number(id), x, Number(id) === T ? tItems : []);

  let reqSeq = 0;
  // A client event through the same path as main.js: the use flow sees it first, then the controller.
  async function client(id, name, body) {
    useFlow.requested("ms-inventory:" + name, id, body);
    await controller.handle("ms-inventory:" + name, { id, connected: true }, body);
    await tick();
  }
  const of = (id, event) => state.sent.filter(([to, name]) => to === id && name === "ms-inventory:" + event).map(([, , body]) => body);
  const outcomes = () => of(S, "search:outcome").map(body => body.reason);
  const start = async (id = S) => { const result = await flow.start(id, who[id].sessionId); await tick(); return result; };
  const answer = (id, requestId, accept = true) => client(id, "search:answer", { requestId, accept });
  async function move(from, to, { count = 1, rev, toRev } = {}) {
    const reqId = "m" + ++reqSeq;
    const fromKey = from.inv === "secondary" ? who[T].key : who[S].key;
    const body = { reqId, from, to, count, rev: rev ?? service.inspect(fromKey).rev };
    if (toRev !== undefined) body.toRev = toRev;
    await client(S, "move", body);
    return of(S, "result").find(result => result.reqId === reqId);
  }
  const itemsOf = id => service.inspect(who[id].key).document.items.map(row => [row.slot, row.name, row.count]);
  const place = (id, x) => { live.get(id).position = { x, y: 0, z: 0 }; };
  const searchEvents = () => state.events.filter(([name]) => name === "ms:inventorySearch").map(([, payload]) => payload);
  // Consent flow up to an accepted, shown search.
  async function accepted() {
    await start();
    await answer(T, "rq-1");
    assert.equal(flow.stats().searches, 1);
  }
  return { state, service, flow, useFlow, handlers, timers, live, who, client, of, outcomes, start, answer, move, itemsOf, place, searchEvents, accepted, enter };
}

const lastOpened = (w, id) => w.of(id, "opened").at(-1);

test("search with consent: prompt, accept, the target's inventory is the searcher's secondary and items can be taken", async () => {
  const w = await world();
  const started = await w.start();
  assert.deepEqual(started, { ok: true, reason: "SENT" });
  assert.deepEqual(w.of(T, "search:prompt"), [{ requestId: "rq-1", ms: PROMPT_MS }]);
  assert.equal(w.of(S, "opened").length, 0, "nothing opens before the answer");
  await w.answer(T, "rq-1");
  assert.deepEqual(w.outcomes(), ["SENT", "ACCEPTED"]);
  const opened = lastOpened(w, S);
  assert.deepEqual({ ...opened.secondary, items: undefined }, { key: "search", kind: "search", label: "Revista", slots: 10, maxWeight: 100000, items: undefined, rev: 1 });
  assert.deepEqual(opened.secondary.items.map(row => [row.slot, row.name, row.count]), [[1, "potion", 4], [2, "letter", 1]]);
  assert.deepEqual(w.of(T, "search:searched"), [{ active: true }]);
  assert.deepEqual(w.searchEvents(), [{ searcherId: S, targetId: T, mode: "consent", phase: "start" }]);
  assert.deepEqual(w.state.audit, [], "only a search by permission is audited");
  assert.deepEqual(await w.move({ inv: "secondary", slot: 1 }, { inv: "player", slot: 1 }, { count: 3 }), { reqId: "m1", ok: true });
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 1], [2, "letter", 1]]);
  assert.deepEqual(w.itemsOf(S), [[1, "potion", 3]]);
});

test("no payload to either client carries the other player's identity (prompt, banner, outcome, secondary, updates)", async () => {
  const w = await world();
  await w.service.open(T, w.who[T].sessionId);
  await w.accepted();
  await w.move({ inv: "secondary", slot: 2 }, { inv: "player", slot: 5 });
  await w.client(S, "search:end", {});
  const marks = id => [String(id), "70" + id, "55" + id, WHO[id][0], WHO[id][1]];
  assert.ok(w.state.sent.length > 6);
  for (const [to, event, body] of w.state.sent) {
    const text = JSON.stringify(body);
    for (const other of [S, T].filter(id => id !== to)) for (const mark of marks(other)) assert.ok(!text.includes(mark), `${event} to ${to} leaks ${mark}`);
    assert.ok(!/playerId|sessionId|characterId|userId|char:/.test(text), `${event} to ${to} carries an identity field`);
  }
  for (const [, text] of w.state.toasts) assert.ok(!/900|Aldara|Berenice|4101|4202/.test(text), text);
});

test("the searched player cannot end a search: their search:end and their own close change nothing (D23)", async () => {
  const w = await world();
  await w.accepted();
  await w.client(T, "search:end", {});
  await w.service.open(T, w.who[T].sessionId);
  await w.client(T, "close", {});
  assert.equal(w.flow.stats().searches, 1);
  assert.deepEqual(w.of(T, "search:searched"), [{ active: true }]);
  assert.deepEqual(await w.move({ inv: "secondary", slot: 2 }, { inv: "player", slot: 1 }), { reqId: "m1", ok: true });
});

test("the searcher's search:end goes back to the Ground and turns the banner off", async () => {
  const w = await world();
  await w.accepted();
  await w.client(S, "search:end", {});
  await tick();
  assert.equal(w.flow.stats().searches, 0);
  assert.equal(lastOpened(w, S).secondary, null);
  assert.deepEqual(w.of(T, "search:searched").at(-1), { active: false, reason: "ENDED" });
  assert.deepEqual(w.searchEvents().map(event => [event.mode, event.phase]), [["consent", "start"], ["consent", "end"]]);
  assert.equal((await w.move({ inv: "secondary", slot: 1 }, { inv: "player", slot: 1 })).code, "CLOSED");
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 4], [2, "letter", 1]]);
});

test("the searcher closing the inventory ends the search", async () => {
  const w = await world();
  await w.accepted();
  await w.client(S, "close", {});
  assert.equal(w.flow.stats().searches, 0);
  assert.deepEqual(w.of(T, "search:searched").at(-1), { active: false, reason: "ENDED" });
  await w.service.open(S, w.who[S].sessionId);
  assert.equal(lastOpened(w, S).secondary, null, "reopening does not show the searched inventory again");
});

test("refusal and expiry: REFUSED or EXPIRED and nothing opens; the target's card is withdrawn on expiry", async () => {
  const w = await world();
  await w.start();
  await w.answer(T, "rq-1", false);
  assert.deepEqual(w.outcomes(), ["SENT", "REFUSED"]);
  await w.start();
  await w.timers.advance(PROMPT_MS - 1);
  assert.deepEqual(w.outcomes(), ["SENT", "REFUSED", "SENT"]);
  await w.timers.advance(1);
  assert.deepEqual(w.outcomes(), ["SENT", "REFUSED", "SENT", "EXPIRED"]);
  assert.deepEqual(w.of(T, "search:cancel"), [{ requestId: "rq-2" }]);
  await w.answer(T, "rq-2");
  assert.equal(w.of(S, "opened").length, 0);
  assert.deepEqual(w.flow.stats(), { pending: 0, searches: 0, targets: 0, watching: false });
});

test("forged or replayed consent is rejected: unknown id, another player's answer, a reused id, another session", async () => {
  const w = await world({ players: { [S]: 0, [T]: 100, [C]: 400 } });
  await w.start();
  await w.answer(T, "rq-999");
  await w.answer(C, "rq-1");
  for (const body of [{ requestId: "rq-1", accept: "yes" }, { requestId: "rq-1", accept: true, searcher: S }, { requestId: 1, accept: true }]) await w.client(T, "search:answer", body);
  assert.equal(w.of(S, "opened").length, 0);
  assert.deepEqual(w.outcomes(), ["SENT"], "the request is still pending for the real target");
  await w.answer(T, "rq-1");
  assert.deepEqual(w.outcomes(), ["SENT", "ACCEPTED"]);
  await w.client(S, "search:end", {});
  await tick();
  const opened = w.of(S, "opened").length;
  await w.answer(T, "rq-1"); // replay
  assert.equal(w.of(S, "opened").length, opened);
  assert.equal(w.flow.stats().searches, 0);

  // A request is bound to both sessions: the same player id with another session cannot answer it.
  await w.start();
  w.state.players.get(T).sessionId = "999";
  await w.answer(T, "rq-2");
  assert.equal(w.flow.stats().searches, 0);
  assert.deepEqual(w.outcomes().at(-1), "SENT");
});

test("a request issued to one target cannot be answered by the target of another request", async () => {
  const w = await world({ players: { [S]: 0, [T]: 100, [C]: 700, [D]: 760 } });
  await w.start(); // S asks T: rq-1
  await w.start(D); // D asks C: rq-2
  assert.deepEqual([w.of(T, "search:prompt")[0].requestId, w.of(C, "search:prompt")[0].requestId], ["rq-1", "rq-2"]);
  await w.answer(T, "rq-2");
  await w.answer(C, "rq-1");
  assert.equal(w.flow.stats().searches, 0);
  assert.equal(w.flow.stats().pending, 2);
});

test("search by permission: no prompt, the target only sees the banner, BY_PERMISSION, audited start and end", async () => {
  const w = await world({ perms: [S] });
  assert.deepEqual(await w.start(), { ok: true, reason: "BY_PERMISSION" });
  assert.deepEqual(w.of(T, "search:prompt"), []);
  assert.deepEqual(w.of(T, "search:searched"), [{ active: true }]);
  assert.equal(lastOpened(w, S).secondary.kind, "search");
  await w.client(S, "search:end", {});
  assert.deepEqual(w.state.audit.map(row => [row.action, row.inventoryKey, row.actorUserId, row.actorCharacterId, row.details]), [
    ["search_start", "char:900002", "554101", "900001", { mode: "permission" }],
    ["search_end", "char:900002", "554101", "900001", { mode: "permission", reason: "ENDED" }],
  ]);
  assert.deepEqual(w.searchEvents(), [
    { searcherId: S, targetId: T, mode: "permission", phase: "start" }, { searcherId: S, targetId: T, mode: "permission", phase: "end" },
  ]);
});

test("the permission is asked of ms-core on every start, and a player without it never opens without consent", async () => {
  const w = await world({ perms: [S] });
  await w.start();
  await w.client(S, "search:end", {});
  w.state.perms.clear(); // revoked: the next start asks again and goes through consent
  assert.deepEqual(await w.start(), { ok: true, reason: "SENT" });
  assert.deepEqual(w.state.permissionCalls, [[S, "inventory.search"], [S, "inventory.search"]]);
  // Crafted payloads from a player without the permission: no client event starts a search, and the searcher cannot answer their own request.
  await w.client(S, "search:answer", { requestId: "rq-1", accept: true });
  await w.client(S, "search:end", { mode: "permission" });
  await w.client(S, "open", { search: true });
  assert.deepEqual(w.outcomes().at(-1), "SENT");
  assert.equal(w.flow.stats().searches, 0);
  assert.equal(w.state.audit.length, 2);
});

test("the permission check is awaited: a session that ended meanwhile gets nothing", async () => {
  const w = await world({ perms: [S] });
  const pending = w.flow.start(S, w.who[S].sessionId);
  w.state.players.get(S).sessionId = "999"; // the id now belongs to another session
  assert.deepEqual(await pending, { ok: false, reason: null });
  assert.deepEqual(w.of(T, "search:searched"), []);
  assert.equal(w.flow.stats().searches, 0);
});

test("ties within 50 cm and nobody in range: AMBIGUOUS_TARGET / NO_TARGET and nothing opens", async () => {
  const tie = await world({ players: { [S]: 0, [T]: 100, [C]: -140 } });
  assert.deepEqual(await tie.start(), { ok: false, reason: "AMBIGUOUS_TARGET" });
  const none = await world({ players: { [S]: 0, [T]: 301 } });
  assert.deepEqual(await none.start(), { ok: false, reason: "NO_TARGET" });
  const deadOnly = await world();
  deadOnly.state.dead.add(T);
  assert.deepEqual(await deadOnly.start(), { ok: false, reason: "NO_TARGET" });
  for (const w of [tie, none, deadOnly]) {
    assert.equal(w.of(S, "opened").length, 0);
    assert.equal(w.state.sent.filter(([to, name]) => to !== S && name.startsWith("ms-inventory:search:")).length, 0);
  }
});

test("a player already being searched (or asked) answers ALREADY_SEARCHED to another searcher", async () => {
  const w = await world({ players: { [S]: 0, [T]: 100, [C]: 160 } });
  await w.start();
  assert.deepEqual(await w.start(C), { ok: false, reason: "ALREADY_SEARCHED" });
  await w.answer(T, "rq-1");
  assert.deepEqual(await w.start(C), { ok: false, reason: "ALREADY_SEARCHED" });
  assert.deepEqual(w.of(C, "search:outcome").map(body => body.reason), ["ALREADY_SEARCHED", "ALREADY_SEARCHED"]);
  assert.deepEqual(w.of(T, "search:prompt").length, 1);
});

test("the same searcher asking again: the same target is not prompted twice", async () => {
  const w = await world();
  await w.start();
  await w.start();
  assert.deepEqual(w.of(T, "search:prompt").length, 1);
  assert.deepEqual(w.outcomes(), ["SENT", "SENT"]);
});

test("distance is re-checked on every move: farther than 500 cm, the move is CLOSED and the search ends", async () => {
  const w = await world();
  await w.accepted();
  w.place(T, 501);
  const result = await w.move({ inv: "secondary", slot: 1 }, { inv: "player", slot: 1 });
  assert.equal(result.code, "CLOSED");
  await tick();
  assert.equal(w.flow.stats().searches, 0);
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 4], [2, "letter", 1]]);
  assert.deepEqual(w.of(S, "closed").at(-1), { reason: "CLOSED" });
  assert.deepEqual(w.of(T, "search:searched").at(-1), { active: false, reason: "TOO_FAR" });
  assert.deepEqual(w.state.toasts, [[S, ENDED_TEXT]]);
});

test("the search also ends on its own: distance (watcher), death of either side, disconnect, session end, leaving the game", async () => {
  const cases = {
    distance: async w => { w.place(S, -600); await w.timers.advance(WATCH_MS); },
    targetDied: async w => { w.state.dead.add(T); w.flow.died({ playerId: T, sessionId: w.who[T].sessionId }); },
    searcherDied: async w => { w.state.dead.add(S); w.service.close(S, w.who[S].sessionId, "DEAD"); },
    disconnect: async w => { w.state.players.delete(T); w.flow.release(T); },
    sessionEnd: async w => { w.flow.sessionEnded(w.who[S].sessionId); },
    leftGame: async w => { w.flow.left({ playerId: T, sessionId: w.who[T].sessionId }); },
  };
  for (const [label, act] of Object.entries(cases)) {
    const w = await world();
    await w.accepted();
    await act(w);
    await tick();
    assert.equal(w.flow.stats().searches, 0, label);
    assert.equal(w.flow.stats().watching, false, label);
    assert.deepEqual(w.searchEvents().map(event => event.phase), ["start", "end"], label);
    assert.equal(w.service.viewOf(S, w.who[S].sessionId)?.open ?? false, false, label + ": the searcher no longer sees the target's inventory");
  }
});

test("a pending request is withdrawn when the target walks away or dies, and when the searcher leaves", async () => {
  const away = await world();
  await away.start();
  away.place(T, 900);
  await away.timers.advance(WATCH_MS);
  assert.deepEqual(away.of(T, "search:cancel"), [{ requestId: "rq-1" }]);
  assert.deepEqual(away.outcomes(), ["SENT", "NO_TARGET"]);

  const gone = await world();
  await gone.start();
  gone.flow.release(S);
  assert.deepEqual(gone.of(T, "search:cancel"), [{ requestId: "rq-1" }]);
  await gone.answer(T, "rq-1");
  assert.equal(gone.flow.stats().searches, 0);
});

test("07.09: an accept that fails on the server withdraws the target's card (search:cancel); a refusal does not", async () => {
  const away = await world();
  await away.start();
  away.place(T, 900);
  await away.answer(T, "rq-1");
  assert.deepEqual(away.of(T, "search:cancel"), [{ requestId: "rq-1" }]);
  assert.deepEqual(away.of(T, "search:searched"), []);

  const gone = await world();
  await gone.start();
  gone.service.detachPlayer(S);
  await gone.answer(T, "rq-1");
  assert.deepEqual(gone.of(T, "search:cancel"), [{ requestId: "rq-1" }]);

  const refused = await world();
  await refused.start();
  await refused.answer(T, "rq-1", false);
  const accepted = await world();
  await accepted.accepted();
  assert.deepEqual(refused.of(T, "search:cancel"), []);
  assert.deepEqual(accepted.of(T, "search:cancel"), []);
});

test("moves through the search carry toRev: a stale destination is STALE and moves nothing", async () => {
  const w = await world();
  await w.accepted();
  await w.move({ inv: "secondary", slot: 2 }, { inv: "player", slot: 1 });
  const targetRev = w.service.inspect(w.who[T].key).rev;
  const refused = await w.move({ inv: "player", slot: 1 }, { inv: "secondary", slot: 5 }, { toRev: targetRev - 1 });
  assert.equal(refused.code, "STALE");
  assert.deepEqual(w.itemsOf(S), [[1, "letter", 1]]);
  assert.deepEqual(await w.move({ inv: "player", slot: 1 }, { inv: "secondary", slot: 5 }, { toRev: targetRev }), { reqId: "m3", ok: true });
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 4], [5, "letter", 1]]);
});

test("a use still waiting on its timer when the search becomes active ends with CHANGED and nothing is consumed (STORY-04.16)", async () => {
  const w = await world();
  let calls = 0;
  assert.equal(w.handlers.registerUse("shop", "potion", () => { calls++; return true; }).ok, true);
  await w.service.open(T, w.who[T].sessionId);
  await w.client(T, "use", { reqId: "u1", slot: 1, rev: w.service.inspect(w.who[T].key).rev });
  await w.start();
  assert.deepEqual(w.of(T, "use:ended"), [], "a pending request cancels nothing");
  await w.answer(T, "rq-1");
  assert.deepEqual(w.of(T, "use:ended"), [{ reqId: "u1", state: "cancelled", code: "CHANGED" }]);
  await w.timers.advance(3000);
  assert.equal(calls, 0, "the handler never runs");
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 4], [2, "letter", 1]]);
});

test("a use whose handler is already running finishes; its slot is SLOT_LOCKED (wire STALE) for the searcher", async () => {
  const w = await world();
  let settle;
  assert.equal(w.handlers.registerUse("shop", "potion", () => new Promise(resolve => { settle = resolve; })).ok, true);
  await w.service.open(T, w.who[T].sessionId);
  await w.client(T, "use", { reqId: "u1", slot: 1, rev: w.service.inspect(w.who[T].key).rev });
  await w.timers.advance(3000);
  assert.equal(typeof settle, "function", "the handler is running");
  await w.accepted();
  assert.deepEqual(w.of(T, "use:ended"), [], "the running use is not cancelled by the search");
  assert.equal((await w.move({ inv: "secondary", slot: 1 }, { inv: "player", slot: 1 })).code, "STALE");
  settle(true);
  await tick();
  assert.deepEqual(w.of(T, "use:ended"), [{ reqId: "u1", state: "done", code: "OK" }]);
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 3], [2, "letter", 1]]);
});

// ---- STORY-04.16: the searched player's lock ----

// The target's own requests (the harness `move` is the searcher's): every inventory-changing route plus give:peek.
async function targetRequests(w) {
  const rev = () => w.service.inspect(w.who[T].key).rev;
  const answers = {};
  const send = async (name, body) => { await w.client(T, name, body); answers[name] = w.of(T, "result").find(result => result.reqId === body.reqId); };
  await send("move", { reqId: "t1", from: { inv: "player", slot: 2 }, to: { inv: "player", slot: 7 }, count: 1, rev: rev() });
  await send("use", { reqId: "t2", slot: 1, rev: rev() });
  await send("action", { reqId: "t3", slot: 1, actionId: "inspect", rev: rev() });
  await send("give:peek", { reqId: "t4", slot: 2 });
  await send("give", { reqId: "t5", slot: 2, count: 1, token: "gt-1", rev: rev() });
  return answers;
}

test("locked after accepting: the target's move, use, action and give are refused with BEING_SEARCHED and nothing changes", async () => {
  const w = await world();
  assert.equal(w.handlers.registerUse("shop", "potion", () => true).ok, true);
  await w.service.open(T, w.who[T].sessionId);
  await w.accepted();
  assert.equal(w.flow.isLocked(T, w.who[T].sessionId), true);
  assert.deepEqual(w.state.locks, [{ playerId: T, sessionId: w.who[T].sessionId, characterId: w.who[T].characterId }]);
  const revBefore = w.service.inspect(w.who[T].key).rev;
  const answers = await targetRequests(w);
  for (const [name, body] of Object.entries(answers)) assert.deepEqual(body, { reqId: body.reqId, ok: false, code: "BEING_SEARCHED" }, name);
  assert.equal(Object.keys(answers).length, 5);
  await w.timers.advance(5000);
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 4], [2, "letter", 1]]);
  assert.deepEqual(w.itemsOf(S), []);
  assert.equal(w.service.inspect(w.who[T].key).rev, revBefore);
  assert.deepEqual(w.of(T, "use:ended"), []);
  // Closing stays possible; the searcher's own moves are not blocked.
  await w.client(T, "close", {});
  assert.equal(w.service.viewOf(T, w.who[T].sessionId)?.open ?? false, false);
  assert.deepEqual(await w.move({ inv: "secondary", slot: 2 }, { inv: "player", slot: 1 }), { reqId: "m1", ok: true });
  assert.equal(w.flow.isLocked(S, w.who[S].sessionId), false);
});

test("locked by a permission search too, from the start (no consent)", async () => {
  const w = await world({ perms: [S] });
  await w.service.open(T, w.who[T].sessionId);
  assert.deepEqual(await w.start(), { ok: true, reason: "BY_PERMISSION" });
  const answers = await targetRequests(w);
  assert.equal(answers.move.code, "BEING_SEARCHED");
  assert.deepEqual(w.itemsOf(T), [[1, "potion", 4], [2, "letter", 1]]);
});

test("a pending consent request locks nothing: the target's move succeeds", async () => {
  const w = await world();
  await w.service.open(T, w.who[T].sessionId);
  await w.start();
  assert.equal(w.flow.stats().pending, 1);
  assert.equal(w.flow.isLocked(T, w.who[T].sessionId), false);
  const answers = await targetRequests(w);
  assert.deepEqual(answers.move, { reqId: "t1", ok: true });
  assert.deepEqual(w.itemsOf(T).sort((a, b) => a[0] - b[0]), [[1, "potion", 4], [7, "letter", 1]], "the letter moved");
  assert.deepEqual(w.state.locks, []);
});

test("every end path releases the lock: searcher's end, close, distance, death, disconnect, session end, leaving the game, resource stop", async () => {
  const cases = {
    searcherEnds: async w => { await w.client(S, "search:end", {}); },
    searcherCloses: async w => { await w.client(S, "close", {}); },
    distance: async w => { w.place(T, 900); await w.timers.advance(WATCH_MS); },
    targetDied: async w => { w.state.dead.add(T); w.flow.died({ playerId: T, sessionId: w.who[T].sessionId }); },
    searcherDied: async w => { w.state.dead.add(S); w.service.close(S, w.who[S].sessionId, "DEAD"); },
    searcherDisconnect: async w => { w.state.players.delete(S); w.flow.release(S); },
    searcherSessionEnd: async w => { w.flow.sessionEnded(w.who[S].sessionId); },
    searcherLeftGame: async w => { w.flow.left({ playerId: S, sessionId: w.who[S].sessionId }); },
    resourceStop: async w => { w.flow.shutdown(); },
  };
  for (const [label, act] of Object.entries(cases)) {
    const w = await world();
    await w.service.open(T, w.who[T].sessionId);
    await w.accepted();
    assert.equal(w.flow.isLocked(T, w.who[T].sessionId), true, label);
    await act(w);
    await tick();
    assert.equal(w.flow.isLocked(T, w.who[T].sessionId), false, label);
    if (label === "targetDied") w.state.dead.delete(T);
    const answers = await targetRequests(w);
    assert.deepEqual(answers.move, { reqId: "t1", ok: true }, label + ": the target can move items again");
  }
});

test("the lock follows the session, not the player id: a reused id is never locked and the stale search ends", async () => {
  const w = await world();
  await w.accepted();
  assert.equal(w.flow.isLocked(T, w.who[T].sessionId), true);
  assert.equal(w.flow.isLocked(T, "another-session"), false);
  // T leaves (the disconnect handler runs) and the native id is reused by a new session.
  w.state.players.delete(T);
  w.flow.release(T);
  w.state.players.set(T, { sessionId: "reused-" + T, characterId: WHO[T][0] });
  assert.equal(w.flow.isLocked(T, "reused-" + T), false);
  assert.equal(w.flow.stats().targets, 0);
});

test("a searched player cannot start their own /revistar (BEING_SEARCHED to the HUD seam only, nothing sent on the wire)", async () => {
  const w = await world();
  await w.accepted();
  const sentBefore = w.state.sent.length;
  assert.deepEqual(await w.start(T), { ok: false, reason: "BEING_SEARCHED" });
  assert.equal(w.state.sent.length, sentBefore, "no search:outcome and no prompt to anyone");
  assert.deepEqual(w.state.hudOutcomes.at(-1), { playerId: T, sessionId: w.who[T].sessionId, reason: "BEING_SEARCHED" });
  assert.deepEqual(w.flow.stats(), { pending: 0, searches: 1, targets: 1, watching: true });
  // A search that becomes active while the target waits for their own permission check is caught after the await.
  const late = await world({ perms: [T] });
  await late.start(S);
  const pendingStart = late.flow.start(T, late.who[T].sessionId); // a pending request: not locked yet, the permission check is awaited
  const answering = late.answer(T, "rq-1"); // registers the search synchronously, before that await resumes
  assert.deepEqual(await pendingStart, { ok: false, reason: "BEING_SEARCHED" });
  await answering;
  assert.equal(late.flow.stats().searches, 1);
  assert.deepEqual(late.of(S, "search:searched"), [], "the searched player searched nobody");
  assert.deepEqual(late.state.permissionCalls.map(([id]) => id), [S, T], "the lock was caught after the searched player's permission check");
});

test("guardRoutes: deny by default, the unlocked routes pass, non-function entries are kept", async () => {
  const w = await world();
  await w.accepted();
  const ctx = { playerId: T, sessionId: w.who[T].sessionId };
  const calls = [];
  const routes = { "ms-inventory:future": async () => { calls.push("future"); return { ok: true }; } };
  for (const name of UNLOCKED_ROUTES) routes[name] = async () => { calls.push(name); return { ok: true }; };
  const guarded = w.flow.guardRoutes(routes);
  assert.equal(Object.isFrozen(guarded), true);
  assert.deepEqual(await guarded["ms-inventory:future"](ctx, {}), { ok: false, code: "BEING_SEARCHED" });
  for (const name of UNLOCKED_ROUTES) assert.deepEqual(await guarded[name](ctx, {}), { ok: true }, name);
  assert.deepEqual(calls, [...UNLOCKED_ROUTES]);
  assert.deepEqual(await guarded["ms-inventory:future"]({ playerId: S, sessionId: w.who[S].sessionId }, {}), { ok: true }, "the searcher is not locked");
  assert.throws(() => w.flow.guardRoutes(null), TypeError);
  // STORY-04.12: the new routes are not listed as unlocked, so a searched player cannot drop or open a backpack.
  const added = w.flow.guardRoutes({ "ms-inventory:drop": async () => ({ ok: true }), "ms-inventory:container:open": async () => ({ ok: true }) });
  for (const name of ["ms-inventory:drop", "ms-inventory:container:open"]) assert.deepEqual(await added[name](ctx, {}), { ok: false, code: "BEING_SEARCHED" }, name);
  assert.deepEqual(UNLOCKED_ROUTES.filter(name => /move|:use$|action|give/.test(name)), []);
});

test("a new /revistar replaces the searcher's current search; resource stop ends everything", async () => {
  const w = await world({ perms: [S], players: { [S]: 0, [T]: 100, [C]: 900 } });
  await w.start();
  await w.start();
  assert.equal(w.flow.stats().searches, 1);
  assert.deepEqual(w.of(T, "search:searched"), [{ active: true }, { active: false, reason: "ENDED" }, { active: true }]);
  w.flow.shutdown();
  assert.deepEqual(w.of(T, "search:searched").at(-1), { active: false, reason: "STOPPED" });
  assert.deepEqual(w.state.audit.map(row => row.action), ["search_start", "search_end", "search_start", "search_end"]);
  assert.deepEqual(await w.start(), { ok: false, reason: "OFFLINE" });
  assert.deepEqual(w.flow.stats(), { pending: 0, searches: 0, targets: 0, watching: false });
});

test("a dead searcher or a target without an active inventory: nothing opens", async () => {
  const dead = await world();
  dead.state.dead.add(S);
  assert.deepEqual(await dead.start(), { ok: false, reason: "DEAD" }); // STORY-04.18: to the HUD seam only
  assert.deepEqual(dead.state.hudOutcomes.at(-1), { playerId: S, sessionId: dead.who[S].sessionId, reason: "DEAD" });
  assert.deepEqual(dead.state.sent.filter(([, name]) => name.startsWith("ms-inventory:search:")), []);
  const offline = await world();
  offline.service.detachPlayer(T);
  assert.deepEqual(await offline.start(), { ok: false, reason: "OFFLINE" });
  assert.equal(offline.of(T, "search:prompt").length, 0);
});

test("main.js puts every client route behind the lock and cancels the target's waiting use when a search becomes active (STORY-04.16)", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "server", "main.js"), "utf8");
  assert.match(source, /routes: createdDeath\.guardRoutes\(createdSearchFlow\.guardRoutes\(\{ \.\.\.createRoutes\(/); // STORY-04.10 wraps it
  assert.match(source, /onLock: party => \{ if \(useFlow\) useFlow\.cancelWaiting\(party\.playerId, party\.sessionId\); \}/);
});

test("constructor checks", () => {
  assert.throws(() => createSearchFlow({}), TypeError);
});
