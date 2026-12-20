"use strict";
// STORY-04.08: give to the nearest player. The real service, controller, hooks, codes and the real ms-core Utils (server side) over fake
// players; no database, no timers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGiveFlow, createNearestResolver, TOKEN_TTL_MS } = require("../server/give");
const { createController } = require("../server/controller");
const { createUtils } = require("../../ms-core/shared/utils");
const game = require("../server/game");
const { makeEnv, item } = require("./helpers/inventory-env");

const A = 4101, B = 4202, C = 4303;

// A stands at the origin; every other player is `x` cm away on one axis. `join` options go to the fake inventory of that player.
async function world({ distance = 300, players = { [A]: 0, [B]: 100 }, aItems = [item(1, "potion", 5), item(2, "letter", 1)] } = {}) {
  const sent = []; // every message of the server: [playerId, event, body]
  const toasts = [];
  const env = makeEnv({ send: (playerId, name, body) => sent.push([playerId, name, body]) });
  const live = new Map(); // playerId -> native-like player object
  const core = { Users: { get: id => (env.state.players.has(id) ? { sessionId: env.state.players.get(id).sessionId } : null), isReady: id => env.state.players.has(id) } };
  const characters = {
    isPlaying: id => env.state.players.has(id),
    getSelected: id => (env.state.players.has(id) ? { characterId: env.state.players.get(id).characterId } : null),
  };
  const utils = createUtils({ side: "server", worldObjects: () => [], players: () => [...live.values()] });
  const resolveNearest = createNearestResolver({ utils: () => utils, core, characters, whereabouts: id => game.whereabouts(live.get(id)) });
  const blocked = new Map(); // inventory key -> write refusal
  let seq = 0;
  const flow = createGiveFlow({
    service: env.service, getDefinition: name => env.catalog.get(name), hooks: env.hooks, resolveNearest, maxDistance: distance, clock: () => env.state.now,
    writable: key => blocked.get(key) ?? null, newToken: () => `tk-${++seq}`,
    getHud: () => ({ notify: (playerId, input) => { toasts.push([playerId, input.text]); return { ok: true }; } }),
  });
  const controller = createController({
    routes: flow.routes, limits: { burst: 100, refillMs: 1 }, core, characters, isReady: () => true,
    send: (player, name, body) => sent.push([player.id, name, body]), notify: () => {}, logger: { error: line => env.state.logs.push(line) },
  });

  const names = { [A]: ["900001", "Aldara"], [B]: ["900002", "Berenice"], [C]: ["900003", "Cassiopeia"] };
  async function enter(id, x, options = {}) {
    const joined = await env.join(id, names[id][0], options);
    const player = { id, connected: true, virtualWorld: 0, position: { x, y: 0, z: 0 }, area: "Overland", location() { return { areaId: this.area }; } };
    live.set(id, player);
    return { ...joined, player };
  }
  const who = {};
  for (const [id, x] of Object.entries(players)) who[id] = await enter(Number(id), x, Number(id) === A ? { items: aItems } : {});
  await env.service.open(A, who[A].sessionId);

  let reqSeq = 0;
  async function request(name, body) {
    const reqId = "r" + ++reqSeq;
    await controller.handle(name, live.get(A), { reqId, ...body });
    return sent.findLast(([playerId, event, payload]) => playerId === A && event === "ms-inventory:result" && payload.reqId === reqId)?.[2];
  }
  const rev = () => env.service.inspect(who[A].key).rev;
  const peek = body => request("ms-inventory:give:peek", body ?? {});
  const give = (token, { slot = 1, count = 2, rev: seen = rev() } = {}) => request("ms-inventory:give", { slot, count, token, rev: seen });
  const itemsOf = id => env.service.inspect(who[id].key).document.items.map(row => [row.slot, row.name, row.count]);
  const move = (id, x) => { live.get(id).position = { x, y: 0, z: 0 }; };
  return { env, flow, sent, toasts, live, who, blocked, enter, request, peek, give, itemsOf, move, rev };
}

const refused = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.code, code); };
const untouched = w => {
  assert.deepEqual(w.itemsOf(A), [[1, "potion", 5], [2, "letter", 1]]);
  for (const id of [B, C]) if (w.who[id]) assert.deepEqual(w.itemsOf(id), []);
};

test("give to the nearest player moves the units atomically and tells both", async () => {
  const w = await world({ players: { [A]: 0, [B]: 140, [C]: 280 } });
  const peeked = await w.peek();
  assert.deepEqual(peeked.data, { token: "tk-1", distanceM: 1 });
  const nudges = w.env.state.nudges.length;
  assert.deepEqual(await w.give("tk-1"), { reqId: "r2", ok: true });
  assert.deepEqual(w.itemsOf(A), [[1, "potion", 3], [2, "letter", 1]]);
  assert.deepEqual(w.itemsOf(B), [[1, "potion", 2]]);
  assert.deepEqual(w.itemsOf(C), []);
  assert.equal(w.env.state.nudges.length, nudges + 2, "both inventories are marked dirty");
  assert.deepEqual(w.toasts, [[A, "Deste 2 x Pocao ao jogador mais próximo."], [B, "Recebeste 2 x Pocao de outro jogador."]]);
});

test("no payload to either player carries an identity of the other (D27)", async () => {
  const w = await world({ players: { [A]: 0, [B]: 100, [C]: 250 } });
  await w.env.service.open(B, w.who[B].sessionId);
  const first = await w.peek();
  w.move(C, 40);
  const changed = await w.give(first.data.token);
  assert.equal(changed.code, "TARGET_CHANGED");
  w.move(C, 250);
  const again = await w.give(changed.data.token); // the nearest changed back
  assert.equal((await w.give(again.data.token)).ok, true);
  assert.ok(w.sent.some(([playerId, event]) => playerId === B && event === "ms-inventory:update"));
  const marks = id => [String(id), "70" + id, { [A]: "900001", [B]: "900002", [C]: "900003" }[id]];
  for (const [playerId, event, body] of w.sent) {
    const text = JSON.stringify(body);
    for (const other of [A, B, C].filter(id => id !== playerId)) for (const mark of marks(other)) assert.ok(!text.includes(mark), `${event} to ${playerId} leaks ${mark}`);
    assert.ok(!/playerId|sessionId|characterId|accountId/.test(text), `${event} carries an identity field`);
  }
  for (const [, , body] of w.sent.filter(([, event]) => event === "ms-inventory:result")) {
    if (body.data) assert.deepEqual(Object.keys(body.data).sort(), ["distanceM", "token"]);
  }
  for (const [, text] of w.toasts) assert.ok(!/900|Aldara|Berenice|Cassiopeia|4101|4202|4303/.test(text), text);
});

test("the nearest changed between peek and confirm: TARGET_CHANGED with a new token, nothing moved", async () => {
  const w = await world({ players: { [A]: 0, [B]: 200, [C]: 290 } });
  const first = await w.peek();
  w.move(C, 50);
  const result = await w.give(first.data.token);
  refused(result, "TARGET_CHANGED");
  assert.equal(result.data.token, "tk-2");
  untouched(w);
  assert.equal(w.toasts.length, 0);
  assert.equal((await w.give("tk-2")).ok, true);
  assert.deepEqual(w.itemsOf(C), [[1, "potion", 2]]);
});

test("a tie within 50 cm is AMBIGUOUS_TARGET at peek and at give; 51 cm is not a tie", async () => {
  const w = await world({ players: { [A]: 0, [B]: 100, [C]: 250 } });
  const first = await w.peek();
  w.move(C, -150);
  refused(await w.peek(), "AMBIGUOUS_TARGET");
  refused(await w.give(first.data.token), "AMBIGUOUS_TARGET");
  untouched(w);
  w.move(C, -151);
  assert.equal((await w.peek()).ok, true);
});

test("a second player just beyond the range still ties with the nearest", async () => {
  const w = await world({ players: { [A]: 0, [B]: 290, [C]: -320 } });
  refused(await w.peek(), "AMBIGUOUS_TARGET");
});

test("nobody in range, in another world or in another map: NO_TARGET; the distance is the configured one", async () => {
  const w = await world({ players: { [A]: 0, [B]: 301 } });
  refused(await w.peek(), "NO_TARGET");
  w.move(B, 300);
  assert.equal((await w.peek()).ok, true);
  w.live.get(B).virtualWorld = 7;
  refused(await w.peek(), "NO_TARGET");
  w.live.get(B).virtualWorld = 0;
  w.live.get(B).area = "Azkaban_Dungeon";
  refused(await w.peek(), "NO_TARGET");
  w.live.get(B).area = "Overland";
  w.live.get(A).location = () => null;
  refused(await w.peek(), "NO_TARGET");

  const near = await world({ distance: 150, players: { [A]: 0, [B]: 200 } });
  refused(await near.peek(), "NO_TARGET");
});

test("a token is single use: a replay moves nothing", async () => {
  const w = await world();
  const { data } = await w.peek();
  assert.equal((await w.give(data.token)).ok, true);
  const replay = await w.give(data.token);
  refused(replay, "TARGET_CHANGED");
  assert.deepEqual(w.itemsOf(B), [[1, "potion", 2]]);
});

test("a token expires after 30 s, is bound to its slot and session, and a forged one is rejected", async () => {
  const w = await world();
  let { data } = await w.peek();
  w.env.state.now += TOKEN_TTL_MS;
  refused(await w.give(data.token), "TARGET_CHANGED");

  ({ data } = await w.peek({ slot: 2 }));
  refused(await w.give(data.token, { slot: 1 }), "TARGET_CHANGED");

  await w.peek();
  refused(await w.give("forged"), "TARGET_CHANGED");

  ({ data } = await w.peek());
  w.flow.sessionEnded(w.who[A].sessionId);
  refused(await w.give(data.token), "TARGET_CHANGED");
  untouched(w);

  ({ data } = await w.peek());
  w.env.state.now += TOKEN_TTL_MS - 1;
  assert.equal((await w.give(data.token)).ok, true);
});

test("the token names a session: a reused player id is not the player it was issued for", async () => {
  const w = await world();
  const { data } = await w.peek();
  w.env.state.players.get(B).sessionId = "999999";
  refused(await w.give(data.token), "TARGET_CHANGED");
  untouched(w);
});

test("receiver without space, over weight, gone or unable to be written: the same TARGET_GONE, nothing moved", async () => {
  const cases = {
    space: async w => { for (let slot = 1; slot <= 10; slot += 1) w.env.service.add(w.who[B].key, "letter", 1); },
    weight: async w => { w.env.service.add(w.who[B].key, "scroll", 450); },
    away: async w => { w.move(B, 900); },
    left: async w => { w.live.delete(B); },
    blocked: async w => { w.blocked.set(w.who[B].key, "DATABASE_UNAVAILABLE"); },
    inventory: async w => { w.env.service.detachPlayer(B); },
  };
  const answers = [];
  for (const [label, arrange] of Object.entries(cases)) {
    const w = await world();
    const { data } = await w.peek();
    await arrange(w);
    const before = label === "inventory" ? null : w.itemsOf(B);
    const result = await w.give(data.token);
    refused(result, "TARGET_GONE");
    assert.deepEqual(w.itemsOf(A), [[1, "potion", 5], [2, "letter", 1]], label);
    if (before) assert.deepEqual(w.itemsOf(B), before, label);
    assert.equal(w.toasts.length, 0, label);
    answers.push(JSON.stringify({ ...result, reqId: undefined }));
  }
  assert.equal(new Set(answers).size, 1, "the answer must not tell the reasons apart");
});

test("a receiver with the inventory open gets an update and no HUD toast", async () => {
  const w = await world();
  await w.env.service.open(B, w.who[B].sessionId);
  const { data } = await w.peek();
  w.sent.length = 0;
  assert.equal((await w.give(data.token)).ok, true);
  const update = w.sent.find(([playerId, event]) => playerId === B && event === "ms-inventory:update");
  assert.deepEqual(update[2].slots, [{ slot: 1, item: { name: "potion", count: 2, metadata: {} } }]);
  assert.deepEqual(w.toasts.map(([playerId]) => playerId), [A]);
});

test("stacks are topped up, a locked stack is skipped, and an occupied slot is never swapped", async () => {
  const w = await world();
  w.env.service.add(w.who[B].key, "letter", 1, undefined, 1);
  w.env.service.add(w.who[B].key, "potion", 1, undefined, 3);
  let { data } = await w.peek();
  assert.equal((await w.give(data.token)).ok, true);
  assert.deepEqual(w.itemsOf(B), [[1, "letter", 1], [3, "potion", 3]]);

  const lock = w.env.service.lockSlot(w.who[B].key, 3);
  ({ data } = await w.peek());
  assert.equal((await w.give(data.token, { count: 3 })).ok, true);
  lock.release();
  assert.deepEqual(w.itemsOf(B), [[1, "letter", 1], [2, "potion", 3], [3, "potion", 3]]);
});

test("a give hook veto and a move hook veto answer VETOED and move nothing", async () => {
  for (const event of ["give", "move"]) {
    const w = await world();
    const seen = [];
    assert.equal(w.env.hooks.register("ms-shop", event, context => { seen.push(context); return false; }).ok, true);
    const { data } = await w.peek();
    refused(await w.give(data.token), "VETOED");
    untouched(w);
    assert.equal(seen[0].name, "potion");
    assert.equal(seen[0].playerId, A);
  }
});

test("the giver's own checks: revision, count, empty slot, locked slot, write gate, closed inventory", async () => {
  const w = await world();
  const tokenFor = async () => (await w.peek()).data.token;
  refused(await w.give(await tokenFor(), { rev: 99 }), "STALE");
  refused(await w.give(await tokenFor(), { count: 6 }), "INSUFFICIENT_COUNT");
  refused(await w.give(await tokenFor(), { slot: 9 }), "INSUFFICIENT_COUNT");
  const lock = w.env.service.lockSlot(w.who[A].key, 1);
  refused(await w.give(await tokenFor()), "STALE");
  lock.release();
  w.blocked.set(w.who[A].key, "DATABASE_UNAVAILABLE");
  refused(await w.give(await tokenFor()), "OFFLINE");
  w.blocked.clear();
  const token = await tokenFor();
  w.env.service.close(A, w.who[A].sessionId);
  refused(await w.give(token), "CLOSED");
  refused(await w.peek(), "CLOSED");
  untouched(w);
});

test("malformed payloads are INVALID_INPUT and extra fields are refused", async () => {
  const w = await world();
  const good = { slot: 1, count: 1, token: "tk", rev: 1 };
  for (const body of [{ ...good, target: B }, { ...good, slot: "1" }, { ...good, count: 0 }, { ...good, token: "a b" }, { slot: 1, count: 1, rev: 1 }]) {
    refused(await w.request("ms-inventory:give", body), "INVALID_INPUT");
  }
  for (const body of [{ playerId: B }, { slot: 0 }, { slot: 1, extra: 1 }]) refused(await w.peek(body), "INVALID_INPUT");
  untouched(w);
});

test("a stopped flow and a missing ms-core Utils answer OFFLINE", async () => {
  const w = await world();
  w.flow.shutdown();
  refused(await w.peek(), "OFFLINE");
  const resolve = createNearestResolver({
    utils: () => null, whereabouts: () => ({ position: { x: 0, y: 0, z: 0 }, space: "0" }),
    core: { Users: { get: () => null, isReady: () => false } }, characters: { isPlaying: () => false, getSelected: () => null },
  });
  assert.deepEqual(resolve(A, 300), { ok: false, code: "NOT_READY" });
});

test("game.whereabouts answers null instead of throwing or guessing", () => {
  const player = { connected: true, virtualWorld: 0, position: { x: 1, y: 2, z: 3 }, location: () => ({ areaId: "Overland" }) };
  assert.deepEqual(game.whereabouts(player), { position: { x: 1, y: 2, z: 3 }, space: "0\u0000Overland" });
  for (const bad of [null, { ...player, connected: false }, { ...player, location: () => null }, { ...player, location: () => ({ areaId: "" }) },
    { ...player, position: { x: NaN, y: 0, z: 0 } }, { ...player, location: () => { throw new Error("x"); } }]) assert.equal(game.whereabouts(bad), null);
});

test("07.09: a receiver with the inventory open gets `received` { name, count } for the footer, one with it closed does not", async () => {
  const w = await world();
  const sent = [];
  const flow = createGiveFlow({
    service: w.env.service, getDefinition: name => w.env.catalog.get(name), resolveNearest: () => ({ ok: true, playerId: B, sessionId: w.who[B].sessionId, characterId: "900002", distance: 100 }),
    maxDistance: 300, clock: () => w.env.state.now, newToken: () => "tk-x", send: (...args) => sent.push(args),
  });
  const ctx = { playerId: A, sessionId: w.who[A].sessionId };
  const give = async () => {
    await flow.routes["ms-inventory:give:peek"](ctx, { reqId: "p" });
    return flow.routes["ms-inventory:give"](ctx, { reqId: "g", slot: 1, count: 1, token: "tk-x", rev: w.rev() });
  };
  assert.equal((await give()).ok, true);
  assert.deepEqual(sent, [], "closed inventory: the HUD toast, no page message");
  await w.env.service.open(B, w.who[B].sessionId);
  assert.equal((await give()).ok, true);
  assert.deepEqual(sent, [[B, "ms-inventory:received", { name: "potion", count: 1 }]]);
});
