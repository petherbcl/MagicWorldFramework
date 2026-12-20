"use strict";

// STORY-04.06: the native mirror (server/mirror.js) and the game adapter (server/game.js). The real service, the real catalog and the real mirror
// run over a fake repository, fake ms-core / ms-character views, a fake clock with fake timers and a FAKE GAME that delays its reports like the
// spike saw (the report of an unequipped row ~1 s later, the settle of a revision ~0.3 s later). Nothing here talks to ArcaneMP, a database or
// a real timer: it verifies the logic against the spike findings, not the game itself.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createInventoryService } = require("../server/inventory");
const { createCatalog } = require("../server/catalog");
const { validateItems } = require("../server/items");
const { createMirror, desiredSet, normalizeStats, mergeRows, giveOptions, judgeStats, statLimits, UNEQUIP_WAIT_MS, MAX_RETRIES } = require("../server/mirror");
const game = require("../server/game");

const SERVER = path.join(__dirname, "..", "server");
// The game's catalog for the ids the tests use: [kind, gear slot].
const NATIVE = {
  Back_001: ["gear", "Back"], Back_002: ["gear", "Back"], Outfit_001: ["gear", "Outfit"], Neck_1: ["gear", "Neck"], Head_1: ["gear", "Head"],
  CaptureDevice: ["tool"], BroomHouse: ["mount"], HippogriffMount: ["mount"], BroomDarkWizard1: ["mount"],
};
const DEFINITIONS = validateItems([
  { name: "galleon", label: "Galeao", weight: 0, kind: "currency" },
  { name: "potion", label: "Pocao", weight: 300 },
  { name: "cloak_a", label: "Capa A", weight: 100, kind: "gear", native: { itemId: "Back_001", slot: "Back" } },
  { name: "cloak_b", label: "Capa B", weight: 100, kind: "gear", native: { itemId: "Back_002", slot: "Back" } },
  { name: "tunic", label: "Tunica", weight: 100, kind: "gear", native: { itemId: "Outfit_001", slot: "Outfit" }, hooded: true },
  { name: "scarf", label: "Cachecol", weight: 100, kind: "gear", native: { itemId: "Neck_1", slot: "Neck" } },
  { name: "helm", label: "Elmo", weight: 100, kind: "gear", native: { itemId: "Head_1", slot: "Head" } },
  { name: "net", label: "Rede", weight: 200, kind: "tool", native: { itemId: "CaptureDevice" } },
  { name: "broom", label: "Vassoura", weight: 500, kind: "mount", native: { itemId: "BroomHouse" } },
  { name: "hippogriff", label: "Hipogrifo", weight: 500, kind: "mount", native: { itemId: "HippogriffMount" } },
], { catalog: { get: id => (NATIVE[id] ? { itemId: id, kind: NATIVE[id][0] } : null), has: id => Boolean(NATIVE[id]) } });
// The native ids the definitions manage; BroomDarkWizard1 is in the game's catalog but in no definition: foreign.
const MANAGED = new Set(["Back_001", "Back_002", "Outfit_001", "Neck_1", "Head_1", "CaptureDevice", "BroomHouse", "HippogriffMount"]);

const settleMicrotasks = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
const item = (slot, name, count = 1, metadata = {}) => ({ slot, name, count, metadata });
const clone = value => JSON.parse(JSON.stringify(value));

function makeWorld({ reportDelay = 1000, settleDelay = 300, rowDelay = 250, latency = 20, definitions = DEFINITIONS } = {}) {
  const state = { audit: [], now: 1000000, timers: [], timerSeq: 0, logs: [], players: new Map(), rows: new Map(), games: new Map(), gameSeq: 0, writable: null };
  const logger = { error: line => state.logs.push(line) };
  const clock = () => state.now;
  const setTimer = (fn, ms) => { const id = ++state.timerSeq; state.timers.push({ id, at: state.now + ms, fn }); return id; };
  const clearTimer = id => { state.timers = state.timers.filter(timer => timer.id !== id); };
  async function advance(ms) {
    await settleMicrotasks(); // what the last call started runs first, so its timers are scheduled at the current time
    const until = state.now + ms;
    for (;;) {
      const due = state.timers.filter(timer => timer.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      state.timers = state.timers.filter(timer => timer !== due);
      state.now = Math.max(state.now, due.at);
      due.fn();
      await settleMicrotasks();
    }
    state.now = until;
    await settleMicrotasks();
  }
  const catalog = createCatalog({});
  catalog.setBase(definitions);
  const repository = { async loadByKey(key) { const found = state.rows.get(key); return found ? structuredClone(found) : null; } };
  const core = { Users: { get: id => (state.players.has(id) ? { sessionId: state.players.get(id).sessionId } : null), isReady: id => state.players.has(id) } };
  const characters = {
    isPlaying: id => state.players.has(id),
    getSelected: id => (state.players.has(id) ? { characterId: state.players.get(id).characterId, firstName: "Aurelia", lastName: "Thornwood", house: "Slytherin" } : null),
  };
  let mirror = null;
  const service = createInventoryService({
    repository, core, characters, clock, send: () => {}, emit: () => {}, getDefinition: name => catalog.get(name), logger,
    persistence: { markDirty: () => {}, writable: () => state.writable, log: row => { state.audit.push(clone(row)); return true; } },
    onChange: changes => { if (mirror) mirror.inventoryChanged(changes); },
  });

  // ---- the fake game: one per connection ----
  function makeGame(playerId) {
    const player = { id: playerId };
    const g = {
      playerId, player, calls: [], server: [], native: [], revision: 0, hoods: [], isConnected: true, inflight: 0, maxInflight: 0, applyFailures: 0, removedWorn: [],
      conflicts: 0, failSettle: 0, dropEquipped: false, nativeNull: false, variationSeq: 0, pendingFailure: false, reportCount: 0, canMountRead: 0,
    };
    const slotOf = itemId => (NATIVE[itemId] && NATIVE[itemId][0] === "gear" ? NATIVE[itemId][1] : null);
    const after = (ms, fn) => setTimer(fn, ms);
    const fire = () => { g.reportCount += 1; if (mirror) mirror.nativeReported(player); };
    const record = (type, extra = {}) => g.calls.push({ type, at: state.now, ...extra });
    const tracked = async fn => {
      g.inflight += 1;
      g.maxInflight = Math.max(g.maxInflight, g.inflight);
      try { await new Promise(resolve => after(latency, resolve)); return fn(); } finally { g.inflight -= 1; }
    };
    // The game gains a row: the server model at once, the client's report after rowDelay.
    function create(itemId, options = {}) {
      const [kind, slot] = NATIVE[itemId];
      const equipped = kind === "gear" && options.equipped === true && !g.dropEquipped;
      if (equipped) {
        const occupant = g.server.find(row => row.kind === "gear" && row.equipped && slotOf(row.itemId) === slot);
        if (occupant) { g.applyFailures += 1; g.pendingFailure = true; occupant.equipped = false; after(rowDelay, () => { const mirrored = g.native.find(row => row.variation === occupant.variation); if (mirrored) mirrored.equipped = false; fire(); }); }
      }
      g.variationSeq += 1;
      const row = {
        itemId, holder: kind === "gear" ? "ActorBackpack" : kind === "tool" ? "Toolbox_Storage" : "ActiveBroom", variation: kind === "gear" ? g.variationSeq.toString(16).padStart(8, "0") : "", count: 1,
        kind, unique: true, identified: kind === "gear" && (options.identified === true || equipped), equipped, hoodUp: false, appearanceOverride: equipped && options.appearanceOverride ? options.appearanceOverride : "",
        stats: kind === "gear" ? { level: 1, offense: 0, defense: 0, cooldown: 0, upgrades: 0, traits: [], ...(options.stats || {}) } : null,
      };
      g.server.push(row);
      after(rowDelay, () => { g.native.push(clone(row)); if (itemId === "BroomHouse") { g.native.push({ itemId: "BroomDarkWizard1", holder: "BroomStorage", variation: "", count: 1, kind: "mount", unique: true, identified: false, equipped: false, hoodUp: false, appearanceOverride: "", stats: null }); after(rowDelay, () => { g.native = g.native.filter(r => r.itemId !== "BroomDarkWizard1"); fire(); }); } fire(); });
      return row;
    }
    function drop(row) {
      if (row.equipped) g.removedWorn.push(row.itemId); // inventory.remove of a worn row: the piece would stay on the body with no row
      g.server = g.server.filter(r => r !== row);
      after(rowDelay, () => { g.native = g.native.filter(r => !(r.itemId === row.itemId && r.variation === row.variation)); fire(); });
    }
    Object.assign(g, {
      rows: () => ({ server: clone(g.server), native: g.nativeNull ? null : clone(g.native) }),
      revisionNow: () => g.revision,
      handle: {
        playerId,
        isPlayer: other => other === player,
        connected: () => g.isConnected,
        rows: () => g.rows(),
        revision: () => g.revision,
        give: (itemId, count, options) => { record("give", { itemId, options: clone(options) }); return tracked(() => { const row = create(itemId, options); g.revision += 1; return { ok: true, revision: g.revision, item: clone(row) }; }); },
        unequip: slot => {
          record("unequip", { slot });
          return tracked(() => {
            const row = g.server.find(r => r.kind === "gear" && r.equipped && slotOf(r.itemId) === slot);
            if (!row) return { ok: false, code: "GEAR_SLOT_EMPTY" };
            after(reportDelay, () => { row.equipped = false; const mirrored = g.native.find(r => r.variation === row.variation); if (mirrored) mirrored.equipped = false; fire(); }); // the report ~1 s later
            return { ok: true };
          });
        },
        patch: (ops, expectedRevision) => {
          record("patch", { ops: clone(ops), expectedRevision, worn: ops.filter(op => op.op === "remove").map(op => { const row = g.server.find(r => r.itemId === op.itemId && (!op.variation || r.variation.toLowerCase() === op.variation.toLowerCase())); return row ? row.equipped : null; }) });
          return tracked(() => {
            if (g.conflicts > 0) { g.conflicts -= 1; g.revision += 1; return { ok: false, code: "REVISION_CONFLICT" }; }
            if (expectedRevision !== g.revision) return { ok: false, code: "REVISION_CONFLICT" };
            for (const op of ops) {
              if (op.op === "give") create(op.itemId, {});
              else { const row = g.server.find(r => r.itemId === op.itemId && (!op.variation || r.variation.toLowerCase() === op.variation.toLowerCase())); if (row) drop(row); }
            }
            g.revision += 1;
            return { ok: true, revision: g.revision };
          });
        },
        waitForRevision: revision => {
          record("wait", { revision });
          return new Promise(resolve => after(settleDelay, () => {
            if (g.failSettle > 0) { g.failSettle -= 1; resolve({ ok: false, code: "NATIVE_APPLY_FAILED" }); return; }
            if (g.pendingFailure) { g.pendingFailure = false; resolve({ ok: false, code: "NATIVE_APPLY_FAILED" }); return; }
            resolve({ ok: true });
          }));
        },
        hood: up => { g.hoods.push(up); return true; },
      },
      // What the client does on its own: setHood toggles every worn row at once, the report comes about a second later.
      setHood(up) { after(800, () => { for (const list of [g.server, g.native]) for (const row of list) if (row.kind === "gear" && row.equipped) row.hoodUp = up; fire(); }); },
      // A native stat write (the Loom): only the client's report changes, and only playerInventoryChanged fires.
      setNativeRow(itemId, patch) { const row = g.native.find(r => r.itemId === itemId); Object.assign(row, patch); fire(); },
      nativeOurs: () => g.native.filter(row => MANAGED.has(row.itemId)).map(row => ({ itemId: row.itemId, equipped: row.kind === "gear" ? row.equipped : undefined })).sort((a, b) => a.itemId.localeCompare(b.itemId)),
    });
    return g;
  }

  mirror = createMirror({
    service, getDefinition: name => catalog.get(name), listDefinitions: () => catalog.all(),
    bind: id => (state.games.has(id) ? state.games.get(id).handle : null),
    isCurrent: ({ playerId, sessionId, characterId }) => { const found = state.players.get(playerId); return Boolean(found) && found.sessionId === sessionId && found.characterId === characterId; },
    clock, setTimer, clearTimer, logger,
  });

  async function join(playerId, characterId, { items = [], equipment = null, native = true, prepare = null } = {}) {
    const sessionId = "70" + playerId + "0" + (++state.gameSeq);
    state.players.set(playerId, { sessionId, characterId });
    const key = "char:" + characterId;
    state.rows.set(key, { id: "50", key, kind: "player", characterId, slots: 10, maxWeight: 50000, items, equipment, areaId: null, virtualWorld: null, position: null, expiresAt: null, version: 1 });
    const loaded = await service.loadInventory(key);
    assert.equal(loaded.ok, true);
    assert.equal(service.attachPlayer({ playerId, sessionId, characterId, key }).ok, true);
    const g = makeGame(playerId);
    g.nativeNull = !native;
    state.games.set(playerId, g);
    const info = { playerId, sessionId, characterId, key };
    if (prepare) prepare(g); // the game's inventory as it is when the mirror meets the player
    mirror.attach(info);
    return { ...info, game: g };
  }
  // The same character on a brand new connection: the game's inventory starts empty (player.inventory is dropped with the connection).
  function relog(p) {
    mirror.detach(p);
    const g = makeGame(p.playerId);
    state.games.set(p.playerId, g);
    mirror.attach({ playerId: p.playerId, sessionId: p.sessionId, characterId: p.characterId, key: p.key });
    return g;
  }
  const doc = p => service.inspect(p.key).document;
  // The desired native set as [itemId, equipped] pairs of the authoritative inventory (worn pieces + one row per held tool / mount).
  const desired = p => {
    const set = desiredSet(doc(p), name => catalog.get(name));
    return [...set.worn.map(piece => ({ itemId: piece.itemId, equipped: true })), ...set.held.map(entry => ({ itemId: entry.itemId, equipped: undefined }))].sort((a, b) => a.itemId.localeCompare(b.itemId));
  };
  const worn = (p, slot) => service.getSlot(p.key, slot).item;
  return { state, audit: state.audit, service, catalog, mirror, advance, join, relog, desired, doc, worn, logs: state.logs, setTimer };
}

// ---- the desired set and the pure helpers ----

test("desiredSet: worn gear plus one row per distinct tool and mount; bag gear, consumables, orphans and a slot mismatch are not part of it", () => {
  const get = name => DEFINITIONS.find(definition => definition.name === name);
  const set = desiredSet({
    items: [item(1, "cloak_b"), item(2, "net", 1), item(3, "net", 1), item(4, "broom"), item(5, "potion", 3), item(6, "ghost")],
    equipment: { Back: { name: "cloak_a", metadata: { gear: { stats: { level: 2 } } } }, Neck: { name: "helm", metadata: {} }, Outfit: { name: "ghost", metadata: {} }, Head: null },
  }, get);
  assert.deepEqual(set.worn.map(piece => [piece.slot, piece.itemId]), [["Back", "Back_001"]], "a helm in Neck and an orphan are skipped");
  assert.deepEqual(set.held.map(entry => [entry.kind, entry.itemId]), [["tool", "CaptureDevice"], ["mount", "BroomHouse"]], "two nets are one native row");
  assert.deepEqual(desiredSet(null, get), { worn: [], held: [] });
});

test("normalizeStats and giveOptions: whole numbers in 0..1000000, at most three plain traits; the give never carries hoodUp", () => {
  assert.deepEqual(normalizeStats({ level: 3 }), { level: 3, offense: 0, defense: 0, cooldown: 0, upgrades: 0, traits: [] });
  for (const bad of [{ level: -1 }, { level: 1.5 }, { level: 1000001 }, { offense: "9" }, { traits: ["a", "b", "c", "d"] }, { traits: [3] }, { traits: ["has space"] }, null, [], "x"]) assert.equal(normalizeStats(bad), null, JSON.stringify(bad));
  const piece = { itemId: "Back_001", gear: { stats: { level: 4, traits: ["T1"] }, identified: true, hoodUp: true, appearanceOverride: "Back_001_Basic", variation: "ab12" } };
  assert.deepEqual(giveOptions(piece), { equipped: true, identified: true, stats: { level: 4, offense: 0, defense: 0, cooldown: 0, upgrades: 0, traits: ["T1"] }, appearanceOverride: "Back_001_Basic" });
  assert.equal("hoodUp" in giveOptions(piece), false);
  assert.deepEqual(giveOptions({ itemId: "x", gear: { stats: { level: 10 ** 9 }, appearanceOverride: "bad id!" } }), { equipped: true }, "invalid stored values are left out, not given");
});

test("mergeRows lays the client's report over the server rows and compares variations case-insensitively (ruling 4.13-5)", () => {
  const server = [{ itemId: "Neck_1", kind: "gear", variation: "48ee2f36", equipped: true, hoodUp: false }, { itemId: "Neck_1", kind: "gear", variation: "ffff0000", equipped: false, hoodUp: false }];
  const native = [{ itemId: "NECK_1", kind: "gear", variation: "48EE2F36", equipped: true, hoodUp: true, stats: { level: 7 } }];
  const rows = mergeRows(server, native);
  assert.equal(rows[0].reported, true);
  assert.equal(rows[0].hoodUp, true);
  assert.equal(rows[1].reported, false);
  assert.equal(rows[1].equipped, false);
});

// ---- scenarios of the story ----

test("Native set equals the desired set: equip, unequip, tool and mount changes each end with exactly the desired rows", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "scarf"), item(2, "net"), item(3, "broom")], equipment: { Back: { name: "cloak_a", metadata: { gear: { stats: { level: 5 } } } }, Outfit: { name: "tunic", metadata: {} } } });
  const check = async label => { await w.advance(8000); assert.deepEqual(p.game.nativeOurs(), w.desired(p), label); };
  await check("activation: two worn pieces, one tool and one mount");
  assert.deepEqual(p.game.nativeOurs().map(row => row.itemId), ["Back_001", "BroomHouse", "CaptureDevice", "Outfit_001"]);
  assert.equal(w.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Neck" }, 1).ok, true); // equip the scarf (empty slot)
  await check("scarf worn");
  assert.equal(w.service.move({ key: p.key, slot: "Back" }, { key: p.key, slot: 1 }, 1).ok, true); // unequip the cloak
  await check("cloak taken off");
  assert.equal(w.service.remove(p.key, "net", 1).ok, true);
  await check("tool lost");
  assert.equal(w.service.add(p.key, "hippogriff", 1).ok, true);
  await check("mount gained");
  assert.equal(w.service.remove(p.key, "broom", 1).ok, true);
  await check("mount lost");
  assert.equal(w.service.add(p.key, "net", 1).ok, true);
  await check("tool gained again");
  assert.deepEqual(w.logs, []);
  assert.deepEqual(p.game.removedWorn, [], "no worn row was ever removed without being unequipped first");
});

test("Equip into an occupied slot unequips first, waits for the report of the old row, and only then gives (ruling 4.13-2, finding (a))", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "cloak_b")], equipment: { Back: { name: "cloak_a", metadata: { gear: { stats: { level: 5 } } } } } });
  await w.advance(5000);
  const g = p.game;
  g.calls.length = 0;
  g.applyFailures = 0;
  assert.equal(w.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Back" }, 1).ok, true); // cloak_b in, cloak_a out
  await w.advance(500);
  assert.deepEqual(g.calls.map(call => call.type), ["unequip"], "half a second later the old row has not reported: nothing was given yet");
  assert.equal(g.calls[0].slot, "Back");
  await w.advance(8000);
  const types = g.calls.map(call => call.type);
  assert.deepEqual(types.filter(type => type !== "wait"), ["unequip", "give", "patch"], "unequip, give, then the old row is removed");
  const unequip = g.calls.find(call => call.type === "unequip");
  const give = g.calls.find(call => call.type === "give");
  assert.ok(give.at - unequip.at >= 1000, "the give waited for the report that arrived 1 s after the unequip");
  assert.equal(give.itemId, "Back_002");
  assert.equal(give.options.equipped, true);
  assert.equal(g.applyFailures, 0, "no NATIVE_APPLY_FAILED / ROW_MISMATCH is produced by the sequence");
  assert.deepEqual(g.nativeOurs(), [{ itemId: "Back_002", equipped: true }]);
  assert.deepEqual(g.removedWorn, []);
  assert.deepEqual(w.logs, []);
});

test("Equip into an empty slot needs no unequip", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "tunic")], equipment: null });
  await w.advance(3000);
  assert.deepEqual(p.game.calls.map(call => call.type), []);
  assert.equal(w.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Outfit" }, 1).ok, true);
  await w.advance(3000);
  assert.deepEqual(p.game.calls.map(call => call.type), ["give", "wait"]);
  assert.equal(p.game.calls[0].options.equipped, true);
  assert.equal(p.game.calls.some(call => call.type === "unequip"), false);
});

test("Unequip keeps the native row until the report, removes it only afterwards, and the authoritative item stays in the bag (ruling 4.13-2)", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [], equipment: { Neck: { name: "scarf", metadata: {} } } });
  await w.advance(5000);
  const g = p.game;
  g.calls.length = 0;
  assert.equal(w.service.move({ key: p.key, slot: "Neck" }, { key: p.key, slot: 4 }, 1).ok, true);
  await w.advance(600);
  assert.deepEqual(g.calls.map(call => call.type), ["unequip"]);
  assert.equal(g.native.length, 1, "the native row is still there");
  assert.equal(g.native[0].equipped, true, "and has not reported being unworn yet");
  await w.advance(8000);
  const patch = g.calls.find(call => call.type === "patch");
  assert.ok(patch, "the row is removed once the report arrived");
  assert.deepEqual(patch.worn, [false], "at the moment of the removal the row read equipped false");
  assert.deepEqual(g.native, []);
  assert.deepEqual(w.worn(p, 4) === null, false);
  assert.equal(w.service.getSlot(p.key, 4).item.name, "scarf", "the authoritative item is still in the player's slots");
});

test("Removing a worn piece (API, admin command, theft) unequips before the native remove, never inventory.remove alone", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [], equipment: { Head: { name: "helm", metadata: {} } } });
  await w.advance(5000);
  const g = p.game;
  g.calls.length = 0;
  // The authoritative removal of a worn piece: it leaves the body slot and the inventory in one go (a move out, then a remove).
  assert.equal(w.service.move({ key: p.key, slot: "Head" }, { key: p.key, slot: 1 }, 1).ok, true);
  assert.equal(w.service.remove(p.key, "helm", 1).ok, true);
  await w.advance(9000);
  assert.deepEqual(g.calls.filter(call => call.type !== "wait").map(call => call.type), ["unequip", "patch"]);
  assert.equal(g.calls.find(call => call.type === "unequip").slot, "Head");
  assert.deepEqual(g.removedWorn, [], "inventory.remove never hit a row that was still worn");
  assert.deepEqual(g.native, []);
});

test("A late or failed settle is not a hard failure: accepted when the report equals the desired set, one throttled error and a retry when it does not", async () => {
  // (1) NATIVE_APPLY_FAILED but the native set equals the desired one: accepted, nothing logged, nobody kicked.
  const a = makeWorld();
  const p = await a.join(1, "11", { items: [item(1, "scarf")], equipment: null });
  await a.advance(2000);
  p.game.failSettle = 1;
  a.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Neck" }, 1);
  await a.advance(20000);
  assert.deepEqual(p.game.nativeOurs(), [{ itemId: "Neck_1", equipped: true }]);
  assert.deepEqual(a.logs, [], "nothing is logged as an error");
  assert.equal(p.game.calls.filter(call => call.type === "give").length, 1, "and the piece is not given twice");

  // (2) the settle fails and the report does NOT equal the desired set: one throttled error, and the next attempt gets it right.
  const b = makeWorld();
  const q = await b.join(1, "11", { items: [item(1, "scarf")], equipment: null });
  await b.advance(2000);
  q.game.dropEquipped = true; // the game did not wear it
  q.game.failSettle = 1;
  b.service.move({ key: q.key, slot: 1 }, { key: q.key, slot: "Neck" }, 1);
  await b.advance(1500);
  assert.equal(b.logs.length, 1, "one error line for the unsettled step");
  assert.match(b.logs[0], /did not settle/);
  q.game.dropEquipped = false;
  await b.advance(30000);
  assert.equal(b.logs.length, 1, "throttled: the retries do not repeat the line");
  assert.deepEqual(q.game.nativeOurs(), [{ itemId: "Neck_1", equipped: true }], "the retry equipped it and the unworn row was cleaned up");
  assert.deepEqual(q.game.removedWorn, []);
});

test("Native operations of one player never interleave: a second equip into the same slot starts after the first finished and the last request wins", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "cloak_a"), item(2, "cloak_b")], equipment: null });
  await w.advance(2000);
  const g = p.game;
  w.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Back" }, 1); // first equip: cloak_a
  await w.advance(50);
  assert.deepEqual(g.calls.map(call => call.type), ["give", "wait"], "the first equip is under way, waiting for its settle");
  w.service.move({ key: p.key, slot: 2 }, { key: p.key, slot: "Back" }, 1); // second equip arrives before the first settles: cloak_b (cloak_a back to the bag)
  await w.advance(100);
  assert.deepEqual(g.calls.map(call => call.type), ["give", "wait"], "nothing new started while the first one waits for its settle");
  await w.advance(15000);
  assert.deepEqual(g.calls.filter(call => call.type !== "wait" && call.type !== "patch").map(call => call.type + (call.itemId ? ":" + call.itemId : "")), ["give:Back_001", "unequip", "give:Back_002"]);
  const firstWait = g.calls.find(call => call.type === "wait");
  assert.ok(g.calls.find(call => call.type === "unequip").at >= firstWait.at + 300, "the unequip began only after the first settle ended");
  assert.equal(g.maxInflight, 1, "never two native calls of the same player at once");
  assert.deepEqual(g.nativeOurs(), [{ itemId: "Back_002", equipped: true }]);
  assert.equal(g.applyFailures, 0);
});

test("Hood: give carries no hoodUp, the server asks the client for the stored hood (OP-11), and a report that changes every worn row is written into each row", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [], equipment: { Outfit: { name: "tunic", metadata: { gear: { hoodUp: true } } }, Neck: { name: "scarf", metadata: {} } } });
  await w.advance(8000);
  const g = p.game;
  const gives = g.calls.filter(call => call.type === "give");
  assert.equal(gives.length, 2);
  for (const call of gives) assert.equal("hoodUp" in call.options, false, "give never carries hoodUp (finding (b))");
  assert.deepEqual(g.hoods, [true], "the stored hoodUp of the worn hooded piece is asked of the client once");
  assert.equal(w.worn(p, "Outfit").metadata.gear.hoodUp, true, "the stored value was not overwritten by the row the game created hood-down");
  g.setHood(true); // the client applied it: every worn row reports hoodUp true about a second later
  await w.advance(3000);
  assert.equal(w.worn(p, "Outfit").metadata.gear.hoodUp, true);
  assert.equal(w.worn(p, "Neck").metadata.gear.hoodUp, true, "the report is written into every worn row");
  g.setHood(false); // the player lowers the hood
  await w.advance(3000);
  assert.equal(w.worn(p, "Outfit").metadata.gear.hoodUp, false);
  assert.equal(w.worn(p, "Neck").metadata.gear.hoodUp, false);
  assert.deepEqual(g.hoods, [true], "the hood is not asked again");
  assert.deepEqual(w.logs, []);
});

test("Game-reported gear changes are written back: a changed hoodUp of one worn item updates its metadata.gear.hoodUp", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [], equipment: { Back: { name: "cloak_a", metadata: { label: "Minha capa", gear: { stats: { level: 5 } } } } } });
  await w.advance(5000);
  p.game.setNativeRow("Back_001", { hoodUp: true });
  await w.advance(2000);
  const stored = w.worn(p, "Back").metadata;
  assert.equal(stored.gear.hoodUp, true);
  assert.equal(stored.label, "Minha capa", "the rest of the metadata is kept");
  assert.equal(stored.gear.stats.level, 5);
});

test("appearanceOverride is carried on the give, restored after a relog, and never written back from the game", async () => {
  const w = makeWorld();
  const metadata = { gear: { appearanceOverride: "Back_001_Basic", stats: { level: 3 } } };
  const p = await w.join(1, "11", { items: [], equipment: { Back: { name: "cloak_b", metadata: clone(metadata) } } });
  await w.advance(5000);
  assert.equal(p.game.calls.find(call => call.type === "give").options.appearanceOverride, "Back_001_Basic");
  p.game.setNativeRow("Back_002", { appearanceOverride: "Back_009_Basic" }); // the game reports another look: it is not ours to adopt
  await w.advance(3000);
  assert.deepEqual(w.worn(p, "Back").metadata.gear.appearanceOverride, "Back_001_Basic", "stored value unchanged");
  const g2 = w.relog(p);
  await w.advance(5000);
  assert.equal(g2.calls.find(call => call.type === "give").options.appearanceOverride, "Back_001_Basic", "restored after the relog");
  assert.equal(w.worn(p, "Back").metadata.gear.appearanceOverride, "Back_001_Basic");
  assert.deepEqual(w.worn(p, "Back").metadata.gear.stats, { level: 3 }, "an unchanged roll is not rewritten (no churn)");
});

test("Native stat writes are reconciled from inventory.native() on the changed event; an out-of-range row changes nothing", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "potion", 2)], equipment: { Back: { name: "cloak_a", metadata: { gear: { stats: { level: 5 } } } } } });
  await w.advance(5000);
  const revBefore = w.service.inspect(p.key).rev;
  assert.deepEqual(w.worn(p, "Back").metadata.gear.stats, { level: 5 }, "equal after normalization: nothing was written");
  // The Loom changes the roll in the client; only playerInventoryChanged is reported (the fake fires the same wake-up for both events).
  p.game.setNativeRow("Back_001", { stats: { level: 9, offense: 40, defense: 0, cooldown: 2, upgrades: 1, traits: ["Trait_One"] }, identified: false });
  await w.advance(2000);
  assert.deepEqual(w.worn(p, "Back").metadata.gear.stats, { level: 9, offense: 40, defense: 0, cooldown: 2, upgrades: 1, traits: ["Trait_One"] });
  assert.equal(w.worn(p, "Back").metadata.gear.identified, false);
  assert.ok(w.service.inspect(p.key).rev > revBefore);
  const calls = p.game.calls.length;
  // Out of range: a native row with a stat above the bound changes nothing, in the item, the bag or the native set.
  const snapshot = clone(w.doc(p));
  const rev = w.service.inspect(p.key).rev;
  p.game.setNativeRow("Back_001", { stats: { level: 9, offense: 5000000000, defense: 0, cooldown: 2, upgrades: 1, traits: [] } });
  await w.advance(3000);
  assert.deepEqual(w.doc(p), snapshot, "no authoritative item was created, moved, removed or rewritten");
  assert.equal(w.service.inspect(p.key).rev, rev);
  assert.equal(p.game.calls.length, calls, "and the native set was left alone");
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0], /out-of-range/);
});

// ---- SEC-03: the reported roll is bounded, monotonic and audited ----

const ROLL = { level: 5, offense: 10, defense: 0, cooldown: 1, upgrades: 0, traits: [] };
const step = (over = {}) => ({ ...ROLL, level: 6, offense: 30, upgrades: 1, ...over });
async function wornWith(stats, options) {
  const w = makeWorld(options);
  const p = await w.join(1, "11", { items: [], equipment: { Back: { name: "cloak_a", metadata: { gear: stats === undefined ? {} : { stats: clone(stats) } } } } });
  await w.advance(5000);
  return { w, p };
}
const gearOf = (w, p) => w.worn(p, "Back").metadata.gear;

test("SEC-03: a report above the ceiling, or a jump of more than one upgrade step, changes nothing, writes no audit row and logs once", async () => {
  const { w, p } = await wornWith(ROLL);
  assert.equal(w.audit.length, 0, "the initial equip is not a stat change");
  const snapshot = clone(w.doc(p));
  const rev = w.service.inspect(p.key).rev;
  const calls = p.game.calls.length;
  const refused = {
    "above the ceiling": step({ offense: 10001 }),
    "upgrades above its ceiling": step({ upgrades: 101 }),
    "two upgrade steps at once": step({ upgrades: 2 }),
    "a stat rises by more than one step allows": step({ offense: 10 + 101 }),
    "a stat falls": step({ offense: 9 }),
    "upgrades go down": { ...ROLL, upgrades: 0, level: 4 },
    "a stat changes without an upgrade": { ...ROLL, offense: 11 },
    "a trait changes without an upgrade": { ...ROLL, traits: ["Trait_One"] },
  };
  for (const [label, stats] of Object.entries(refused)) {
    p.game.setNativeRow("Back_001", { stats: clone(stats) });
    await w.advance(2000);
    assert.deepEqual(w.doc(p), snapshot, label + ": no authoritative item was rewritten");
    assert.equal(w.service.inspect(p.key).rev, rev, label);
    assert.equal(w.audit.length, 0, label);
  }
  assert.equal(p.game.calls.length, calls, "the refusals started no native operation (idempotent, no loop)");
  assert.equal(w.logs.filter(line => /bounded upgrade step/.test(line)).length, 1, "the log line is throttled per slot");
  assert.equal(w.logs.every(line => /^\[ms-inventory\] /.test(line) && !/SEGREDO|char:11/.test(line)), true);
});

test("SEC-03: the same refused report repeated logs once and never loops", async () => {
  const { w, p } = await wornWith(ROLL);
  const bad = step({ offense: 20000 });
  p.game.setNativeRow("Back_001", { stats: clone(bad) });
  await w.advance(1000);
  const rev = w.service.inspect(p.key).rev;
  const calls = p.game.calls.length;
  for (let i = 0; i < 4; i++) { p.game.setNativeRow("Back_001", { stats: clone(bad) }); await w.advance(61000); }
  assert.equal(w.logs.filter(line => /bounded upgrade step/.test(line)).length, 1, "even after the log throttle window passed");
  assert.equal(w.service.inspect(p.key).rev, rev);
  assert.equal(p.game.calls.length, calls);
  assert.equal(w.audit.length, 0);
});

test("SEC-03: an accepted Loom step is written once with exactly one gear_stats audit row; the same report again adds none", async () => {
  const { w, p } = await wornWith(ROLL);
  p.game.setNativeRow("Back_001", { stats: step({ traits: ["Trait_One"] }) });
  await w.advance(2000);
  assert.deepEqual(gearOf(w, p).stats, step({ traits: ["Trait_One"] }));
  assert.equal(w.audit.length, 1);
  assert.deepEqual(w.audit[0], {
    action: "gear_stats", inventoryKey: p.key, actorCharacterId: "11", itemName: "cloak_a", itemCount: 1,
    details: { slot: "Back", from: ROLL, to: step({ traits: ["Trait_One"] }) },
  });
  const rev = w.service.inspect(p.key).rev;
  p.game.setNativeRow("Back_001", { stats: step({ traits: ["Trait_One"] }) });
  await w.advance(2000);
  assert.equal(w.audit.length, 1);
  assert.equal(w.service.inspect(p.key).rev, rev);
  // The next step is judged from the stored roll: one more upgrade is fine, a second jump past the step bound is not.
  p.game.setNativeRow("Back_001", { stats: { ...step({ traits: ["Trait_One"] }), upgrades: 2, offense: 130 } });
  await w.advance(2000);
  assert.equal(gearOf(w, p).stats.upgrades, 2);
  assert.equal(w.audit.length, 2);
  assert.equal(w.logs.length, 0, "an accepted change logs nothing to the console");
});

test("SEC-03: a piece stored without a roll takes the game's first roll within the ceilings; above them it is refused", async () => {
  // The game's row already carries its roll when the mirror meets the piece (a restored row): the stored piece has none.
  const meet = stats => async w => {
    const row = { itemId: "Back_001", holder: "ActorBackpack", variation: "00000099", count: 1, kind: "gear", unique: true, identified: true, equipped: true, hoodUp: false, appearanceOverride: "", stats };
    const p = await w.join(1, "11", { items: [], equipment: { Back: { name: "cloak_a", metadata: {} } }, prepare: g => { g.server.push(clone(row)); g.native.push(clone(row)); } });
    await w.advance(5000);
    return p;
  };
  const roll = { level: 23, offense: 187, defense: 42, cooldown: 3, upgrades: 0, traits: [] };
  const first = makeWorld();
  const p1 = await meet(roll)(first);
  assert.deepEqual(gearOf(first, p1).stats, roll);
  assert.equal(first.audit.length, 1);
  assert.equal(first.audit[0].details.from, null);
  assert.deepEqual(first.audit[0].details.to, roll);
  const forged = makeWorld();
  const p2 = await meet({ ...roll, offense: 1000000 })(forged);
  assert.equal(forged.worn(p2, "Back").metadata.gear, undefined, "nothing was persisted");
  assert.equal(forged.audit.length, 0);
  assert.equal(forged.logs.filter(line => /bounded upgrade step \(CEILING\)/.test(line)).length, 1);
});

test("SEC-03: a refused roll does not stop the identified state from being written back", async () => {
  const { w, p } = await wornWith(ROLL);
  p.game.setNativeRow("Back_001", { stats: step({ offense: 20000 }), identified: false });
  await w.advance(2000);
  assert.deepEqual(gearOf(w, p).stats, ROLL, "the roll stays");
  assert.equal(gearOf(w, p).identified, false);
  assert.equal(w.audit.length, 0);
});

test("SEC-03: the definition's own ceilings and step win over the defaults", async () => {
  const custom = validateItems([
    ...DEFINITIONS.filter(definition => definition.name !== "cloak_a").map(definition => ({ ...definition })),
    { name: "cloak_a", label: "Capa A", weight: 100, kind: "gear", native: { itemId: "Back_001", slot: "Back", maxStats: { offense: 50 }, maxStatStep: 10 } },
  ], { catalog: { get: id => (NATIVE[id] ? { itemId: id, kind: NATIVE[id][0] } : null), has: id => Boolean(NATIVE[id]) } });
  const tight = await wornWith(ROLL, { definitions: custom });
  tight.p.game.setNativeRow("Back_001", { stats: step({ offense: 40 }) }); // +30 > the step of 10
  await tight.w.advance(2000);
  assert.deepEqual(gearOf(tight.w, tight.p).stats, ROLL);
  tight.p.game.setNativeRow("Back_001", { stats: step({ offense: 20 }) }); // +10, under the ceiling of 50
  await tight.w.advance(2000);
  assert.equal(gearOf(tight.w, tight.p).stats.offense, 20);
  assert.equal(tight.w.audit.length, 1);
  const edge = await wornWith({ ...ROLL, offense: 45 }, { definitions: custom });
  edge.p.game.setNativeRow("Back_001", { stats: { ...ROLL, offense: 55, upgrades: 1 } }); // +10 but above the ceiling of 50
  await edge.w.advance(2000);
  assert.equal(gearOf(edge.w, edge.p).stats.offense, 45);
});

test("SEC-03: judgeStats and statLimits", () => {
  const limits = statLimits(null);
  assert.deepEqual(limits, { ceilings: { level: 1000, offense: 10000, defense: 10000, cooldown: 1000, upgrades: 100 }, step: 100 });
  assert.deepEqual(statLimits({ native: { maxStats: { level: 7 }, maxStatStep: 3 } }), { ceilings: { ...limits.ceilings, level: 7 }, step: 3 });
  const stored = normalizeStats(ROLL);
  assert.equal(judgeStats(stored, normalizeStats(ROLL), limits), null);
  assert.equal(judgeStats(stored, normalizeStats(step()), limits), null);
  assert.equal(judgeStats(null, normalizeStats(step()), limits), null, "no stored roll: only the ceilings");
  assert.equal(judgeStats(null, normalizeStats({ level: 1001 }), limits), "CEILING");
  assert.equal(judgeStats(stored, normalizeStats(step({ upgrades: 3 })), limits), "STEP");
  assert.equal(judgeStats(stored, normalizeStats(step({ level: 4 })), limits), "DECREASE");
  assert.equal(judgeStats(stored, normalizeStats(step({ cooldown: 500 })), limits), "JUMP");
  assert.equal(judgeStats(stored, normalizeStats({ ...ROLL, defense: 1 }), limits), "NO_UPGRADE");
});

test("Tools and mounts follow the held items; canMount is never read and the row of a foreign mount is not touched (ruling 4.13-5, finding (c))", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "net"), item(2, "broom")], equipment: null });
  await w.advance(400);
  const g = p.game;
  assert.equal(g.native.some(row => row.itemId === "BroomDarkWizard1"), true, "the game added its own mount when the broom was given");
  await w.advance(6000);
  assert.deepEqual(g.nativeOurs(), [{ itemId: "BroomHouse", equipped: undefined }, { itemId: "CaptureDevice", equipped: undefined }]);
  assert.equal(w.service.remove(p.key, "net", 1).ok, true);
  await w.advance(4000);
  assert.deepEqual(g.nativeOurs().map(row => row.itemId), ["BroomHouse"], "exactly the tool row is gone");
  assert.equal(w.service.add(p.key, "hippogriff", 1).ok, true);
  await w.advance(4000);
  assert.deepEqual(g.nativeOurs().map(row => row.itemId), ["BroomHouse", "HippogriffMount"]);
  assert.equal(g.canMountRead, 0);
  assert.equal(/canMount/.test(fs.readFileSync(path.join(SERVER, "mirror.js"), "utf8").replace(/\/\/.*$/gm, "")), false, "mirror.js never reads canMount as ownership");
});

test("Foreign native rows are ignored: not adopted, not copied into an item, and no remove or replace is issued for them", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "broom")], equipment: null });
  await w.advance(1);
  const before = clone(w.doc(p));
  await w.advance(8000);
  const g = p.game;
  assert.deepEqual(w.doc(p), before, "the authoritative inventory did not change (the foreign row became no item)");
  const ops = g.calls.filter(call => call.type === "patch").flatMap(call => call.ops);
  assert.equal(ops.some(op => /BroomDarkWizard1/i.test(op.itemId)), false);
  assert.deepEqual(ops, [{ op: "give", itemId: "BroomHouse", count: 1 }], "the broom is the only operation");
  // A consumable and a gear row the game reports on its own are foreign as well.
  g.native.push({ itemId: "LacewingFlies", holder: "ResourceInventory", variation: "", count: 4, kind: "item", unique: false, identified: false, equipped: false, hoodUp: false, appearanceOverride: "", stats: null });
  g.native.push({ itemId: "Outfit_009_Basic", holder: "ActorBackpack", variation: "ABCDEF01", count: 1, kind: "gear", unique: true, identified: true, equipped: true, hoodUp: false, appearanceOverride: "", stats: { level: 1, offense: 0, defense: 0, cooldown: 0, upgrades: 0, traits: [] } });
  const calls = g.calls.length;
  w.mirror.nativeReported(g.player);
  await w.advance(3000);
  assert.equal(g.calls.length, calls, "no unequip, remove or replace for rows that are none of ours");
  assert.deepEqual(w.doc(p), before);
});

// STORY-04.14: the native row of credited loot leaves through retire(), one more remove in the player's queue; nothing else changes.
const lootRow = (count = 2) => ({ itemId: "LeapingToadstool_Byproduct", holder: "ResourceInventory", variation: "", count, kind: "item", unique: false, identified: false, equipped: false, hoodUp: false, appearanceOverride: "", stats: null });
test("retire: a queued foreign row is removed by the next patch, by at most what the server model holds, and other foreign rows stay", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "broom")], equipment: null });
  await w.advance(3000);
  const g = p.game;
  g.server.push(lootRow(2), { ...lootRow(1), itemId: "Moonstone" }); // in the server model, as an adoption leaves it
  g.native.push(lootRow(2));
  const before = clone(w.doc(p));
  const patches = () => g.calls.filter(call => call.type === "patch");
  const already = patches().length;
  assert.equal(w.mirror.retire({ playerId: 1, sessionId: p.sessionId }, { itemId: "LeapingToadstool_Byproduct", variation: "", count: 5 }), true);
  await w.advance(3000);
  const added = patches().slice(already);
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].ops, [{ op: "remove", itemId: "LeapingToadstool_Byproduct", count: 2 }], "trimmed to the 2 the server model holds");
  assert.equal(g.server.some(row => row.itemId === "LeapingToadstool_Byproduct"), false);
  assert.equal(g.server.some(row => row.itemId === "Moonstone"), true, "a foreign row nobody queued is never removed");
  assert.deepEqual(w.doc(p), before, "the authoritative inventory is untouched");
  await w.advance(5000);
  assert.equal(patches().length, already + 1, "a done removal is not repeated");
});

test("retire refuses another session, an unknown player and malformed rows; a row that is gone or managed is forgotten without a patch", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "net")], equipment: null });
  await w.advance(3000);
  const g = p.game;
  const calls = g.calls.length;
  const ok = { itemId: "LeapingToadstool_Byproduct", count: 1 };
  assert.equal(w.mirror.retire({ playerId: 1, sessionId: "other" }, ok), false);
  assert.equal(w.mirror.retire({ playerId: 2, sessionId: p.sessionId }, ok), false);
  for (const row of [{ ...ok, count: 0 }, { ...ok, count: 1.5 }, { ...ok, itemId: "a b" }, { ...ok, variation: "zz" }, null]) {
    assert.equal(w.mirror.retire({ playerId: 1, sessionId: p.sessionId }, row), false, JSON.stringify(row));
  }
  assert.equal(w.mirror.retire({ playerId: 1, sessionId: p.sessionId }, ok), true, "no such row in the server model");
  assert.equal(w.mirror.retire({ playerId: 1, sessionId: p.sessionId }, { itemId: "CaptureDevice", count: 1 }), true, "a managed row: the plan's business");
  await w.advance(5000);
  assert.equal(g.calls.length, calls, "nothing was removed");
  assert.equal(g.server.some(row => row.itemId === "CaptureDevice"), true, "the held tool keeps its row");
});

test("Variations compare case-insensitively: a native row 48EE2F36 and a stored variation 48ee2f36 are the same row and nothing is given twice", async () => {
  const w = makeWorld();
  const row = { itemId: "Neck_1", holder: "ActorBackpack", variation: "48ee2f36", count: 1, kind: "gear", unique: true, identified: true, equipped: true, hoodUp: false, appearanceOverride: "", stats: { level: 2, offense: 0, defense: 0, cooldown: 0, upgrades: 0, traits: [] } };
  // The row exists already (restored by ms-character): the server model holds the lowercase variation, the client reports it uppercase.
  const p = await w.join(1, "11", { items: [], equipment: { Neck: { name: "scarf", metadata: { gear: { variation: "48ee2f36", stats: { level: 2 } } } } }, prepare: game => { game.server.push(clone(row)); game.native.push({ ...clone(row), variation: "48EE2F36" }); } });
  const g = p.game;
  w.mirror.nativeReported(g.player);
  await w.advance(8000);
  assert.deepEqual(g.calls.filter(call => call.type === "give" || call.type === "patch" || call.type === "unequip"), [], "no second give, no removal");
  assert.equal(g.server.length, 1);
  // The match is real: the report that arrives under the uppercase variation reaches the item.
  g.setNativeRow("Neck_1", { hoodUp: true });
  await w.advance(2000);
  assert.equal(w.worn(p, "Neck").metadata.gear.hoodUp, true);
});

test("Revision conflict: the patch is retried once with the new revision, and a second failure is logged without throwing", async () => {
  const a = makeWorld();
  const p = await a.join(1, "11", { items: [], equipment: null });
  await a.advance(100);
  p.game.conflicts = 1;
  a.service.add(p.key, "net", 1);
  await a.advance(5000);
  const patches = p.game.calls.filter(call => call.type === "patch");
  assert.equal(patches.length, 2, "one conflict, one retry");
  assert.notEqual(patches[0].expectedRevision, patches[1].expectedRevision, "the retry carries the new revision");
  assert.deepEqual(p.game.nativeOurs(), [{ itemId: "CaptureDevice", equipped: undefined }]);
  assert.deepEqual(a.logs, []);

  const b = makeWorld();
  const q = await b.join(1, "11", { items: [], equipment: null });
  await b.advance(100);
  q.game.conflicts = 100; // every attempt conflicts
  b.service.add(q.key, "net", 1);
  await b.advance(5000);
  assert.equal(q.game.calls.filter(call => call.type === "patch").length >= 2, true);
  assert.equal(b.logs.length, 1);
  assert.match(b.logs[0], /inventory\.patch failed \(REVISION_CONFLICT\)/);
  await b.advance(120000);
  assert.ok(q.game.calls.filter(call => call.type === "patch").length <= 2 * (MAX_RETRIES + 1), "the retries are bounded");
});

// STORY-04.14 moved the single adoptNative call site into game.js (its allowlist is checked by test/loot.test.js); the mirror still never adopts.
test("Native loot is not the mirror's business: mirror.js never mentions adoptNative or playerInventoryNativeDelta; neither file uses use() or a clean-up replace", () => {
  for (const file of ["mirror.js", "game.js"]) {
    const source = fs.readFileSync(path.join(SERVER, file), "utf8").replace(/\/\/.*$/gm, "");
    if (file === "mirror.js") assert.equal(/adoptNative|playerInventoryNativeDelta/.test(source), false, file);
    assert.equal(/playerInventoryNativeDelta/.test(source), false, `${file}: the listener lives in main.js`);
    assert.equal(/inventory\.use|\.use\(/.test(source), false, `${file}: native consumables have no native effect (D12)`);
    assert.equal(/\.replace\(\s*\[|inventory\.replace|inventory\.clear/.test(source), false, `${file}: no clean-up replace / clear of foreign rows`);
  }
  assert.equal(/adoptNative|playerInventoryNativeDelta/.test(fs.readFileSync(path.join(SERVER, "mirror.js"), "utf8")), false, "not even in a comment of mirror.js");
});

test("Only game.js touches the native globals: no other server file calls player.inventory, player.gear or player.emit", () => {
  for (const file of fs.readdirSync(SERVER).filter(name => name.endsWith(".js") && name !== "game.js")) {
    const source = fs.readFileSync(path.join(SERVER, file), "utf8").replace(/\/\/.*$/gm, "");
    assert.equal(/\bplayer\.(inventory|gear|emit)\b/.test(source), false, file);
  }
  assert.equal(/player\.inventory\.remove|inventory\.remove\(/.test(fs.readFileSync(path.join(SERVER, "mirror.js"), "utf8").replace(/\/\/.*$/gm, "")), false, "a worn row is never removed with inventory.remove alone");
});

// ---- robustness ----

test("A session that ends while the mirror waits for a report never produces another native call, and detach / shutdown stop everything", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [item(1, "cloak_b")], equipment: { Back: { name: "cloak_a", metadata: {} } } });
  await w.advance(5000);
  const g = p.game;
  g.calls.length = 0;
  w.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Back" }, 1);
  await w.advance(300);
  assert.deepEqual(g.calls.map(call => call.type), ["unequip"]);
  w.state.players.delete(1); // the session ends (the player id may be reused)
  await w.advance(20000);
  assert.deepEqual(g.calls.map(call => call.type), ["unequip"], "the give never came");

  const x = makeWorld();
  const q = await x.join(2, "22", { items: [item(1, "cloak_b")], equipment: { Back: { name: "cloak_a", metadata: {} } } });
  await x.advance(5000);
  q.game.calls.length = 0;
  x.service.move({ key: q.key, slot: 1 }, { key: q.key, slot: "Back" }, 1);
  await x.advance(300);
  assert.equal(x.mirror.detach({ playerId: 2, sessionId: q.sessionId }), true);
  assert.equal(x.mirror.detach({ playerId: 2, sessionId: q.sessionId }), false);
  await x.advance(20000);
  assert.deepEqual(q.game.calls.map(call => call.type), ["unequip"]);
  x.mirror.shutdown();
  assert.equal(x.mirror.stats().players, 0);
  assert.equal(x.mirror.attach({ playerId: 2, sessionId: q.sessionId, characterId: "22", key: q.key }), false, "nothing attaches after the shutdown");
});

test("The old row never reports: the wait is bounded (UNEQUIP_WAIT_MS), the give is not made into an occupied slot, one error is logged", async () => {
  const w = makeWorld({ reportDelay: 10 * 60 * 1000 }); // the report of the unequip never comes in time
  const p = await w.join(1, "11", { items: [item(1, "cloak_b")], equipment: { Back: { name: "cloak_a", metadata: {} } } });
  await w.advance(2000);
  // Seed the worn row directly (the fake game's own gives report only after the long delay as well).
  const g = p.game;
  assert.ok(UNEQUIP_WAIT_MS > 1300, "longer than the 1.3 s of the spike");
  g.server.length = 0; g.native.length = 0;
  g.server.push({ itemId: "Back_001", holder: "ActorBackpack", variation: "00000099", count: 1, kind: "gear", unique: true, identified: true, equipped: true, hoodUp: false, appearanceOverride: "", stats: { level: 1, offense: 0, defense: 0, cooldown: 0, upgrades: 0, traits: [] } });
  g.native.push(clone(g.server[0]));
  g.calls.length = 0;
  w.service.move({ key: p.key, slot: 1 }, { key: p.key, slot: "Back" }, 1);
  await w.advance(UNEQUIP_WAIT_MS + 500);
  assert.deepEqual(g.calls.map(call => call.type), ["unequip"], "no give into the occupied slot");
  assert.equal(w.logs.some(line => /did not arrive in time/.test(line)), true);
});

test("Without a first native report the mirror still equips from the server model", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [], equipment: { Neck: { name: "scarf", metadata: {} } }, native: false });
  await w.advance(5000);
  assert.deepEqual(p.game.calls.filter(call => call.type === "give").map(call => call.itemId), ["Neck_1"]);
  assert.equal(p.game.calls.filter(call => call.type === "give").length, 1, "and only once");
});

test("A game handle that cannot be bound is logged once and nothing crashes; attach validates its input", async () => {
  const w = makeWorld();
  assert.equal(w.mirror.attach(null), false);
  assert.equal(w.mirror.attach({ playerId: -1, sessionId: "s", characterId: "1", key: "char:1" }), false);
  assert.equal(w.mirror.attach({ playerId: 9, sessionId: "s", characterId: "1", key: "char:1" }), false, "no game for player 9");
  assert.equal(w.mirror.attach({ playerId: 9, sessionId: "s", characterId: "1", key: "char:1" }), false);
  assert.equal(w.logs.length, 1);
  assert.equal(w.mirror.inventoryChanged(null), undefined);
  assert.equal(w.mirror.nativeReported({}), undefined);
  assert.equal(w.mirror.detach(null), false);
  assert.throws(() => createMirror({}), TypeError);
  assert.throws(() => createMirror({ service: {}, getDefinition: () => null, listDefinitions: () => [], bind: () => null, isCurrent: () => true, clock: () => 0, setTimer: () => 0 }), /clearTimer/);
});

test("Nothing logged by the mirror carries a metadata value or a player identity", async () => {
  const w = makeWorld();
  const p = await w.join(1, "11", { items: [], equipment: { Back: { name: "cloak_a", metadata: { label: "SEGREDO", gear: { stats: { level: 5 } } } } } });
  await w.advance(2000);
  p.game.setNativeRow("Back_001", { stats: { level: 9, offense: 5000000000, defense: 0, cooldown: 0, upgrades: 0, traits: [] } });
  p.game.failSettle = 0;
  await w.advance(2000);
  for (const line of w.logs) { assert.equal(/SEGREDO|char:11|"11"|70/.test(line), false, line); assert.match(line, /^\[ms-inventory\] /); }
});

// ---- the game adapter ----

function fakePlayer(overrides = {}) {
  const calls = [];
  const emitted = [];
  const player = {
    id: 3, connected: true, emitted,
    emit: (name, payload) => emitted.push([name, payload]),
    inventory: {
      revision: 4,
      list: () => [{ itemId: "Neck_1", kind: "gear", variation: "ab", equipped: true }],
      native: () => ({ items: [{ itemId: "Neck_1", kind: "gear", variation: "AB", equipped: true }], sequence: 1, appliedRevision: 4, applyErrors: [] }),
      give: (itemId, count, options, done) => { calls.push(["give", itemId, count, options]); done(null, { revision: 5, rows: 1, item: { itemId, variation: "cd" } }); },
      patch: (ops, options, done) => { calls.push(["patch", ops, options]); done(null, { revision: 6, rows: 1 }); },
      waitForRevision: async revision => { calls.push(["wait", revision]); return { items: [] }; },
    },
    gear: { unequip: (slot, done) => { calls.push(["unequip", slot]); done(null, { slot, changes: [], appliedRevision: 1 }); } },
    ...overrides,
  };
  return { player, calls, emitted };
}

test("game.bind wraps the callbacks into results and never throws; the handle is bound to the Player object", async () => {
  assert.equal(game.bind(null), null);
  assert.equal(game.bind({ id: 1 }), null, "a player without inventory / gear");
  assert.equal(game.bind({ id: "x", inventory: {}, gear: {} }), null);
  const { player, calls, emitted } = fakePlayer();
  const handle = game.bind(player);
  assert.equal(handle.playerId, 3);
  assert.equal(handle.isPlayer(player), true);
  assert.equal(handle.isPlayer({ id: 3 }), false, "another object with the same id is not this connection");
  assert.equal(handle.connected(), true);
  assert.equal(handle.revision(), 4);
  const rows = handle.rows();
  assert.equal(rows.server.length, 1);
  assert.equal(rows.native[0].variation, "AB");
  assert.deepEqual(await handle.give("Neck_1", 1, { equipped: true }), { ok: true, revision: 5, item: { itemId: "Neck_1", variation: "cd" } });
  assert.deepEqual(await handle.patch([{ op: "give", itemId: "CaptureDevice", count: 1 }], 4), { ok: true, revision: 6 });
  assert.deepEqual(await handle.patch([], null), { ok: true, revision: 6 });
  assert.deepEqual(await handle.unequip("Neck"), { ok: true });
  assert.deepEqual(await handle.waitForRevision(5), { ok: true });
  assert.deepEqual(calls.map(call => call[0]), ["give", "patch", "patch", "unequip", "wait"]);
  assert.deepEqual(calls[1][2], { expectedRevision: 4 });
  assert.deepEqual(calls[2][2], {}, "an unknown revision sends no expectedRevision");
  assert.equal(handle.hood(true), true);
  assert.deepEqual(emitted, [["ms-inventory:hood", '{"up":true}']], "server to client is a JSON string");
  player.connected = false;
  assert.equal(handle.connected(), false);
});

test("game.bind maps every failure to { ok: false, code } with a pattern-checked code", async () => {
  const failing = fakePlayer();
  failing.player.inventory.give = (itemId, count, options, done) => done({ code: "INVALID_ITEM", message: "secret text" }, null);
  failing.player.inventory.patch = () => { throw new TypeError("bad"); };
  failing.player.inventory.waitForRevision = async () => { throw Object.assign(new Error("x"), { code: "NATIVE_APPLY_FAILED" }); };
  failing.player.gear.unequip = (slot, done) => done({ code: "GEAR_SLOT_EMPTY<script>", message: "m" }, null);
  failing.player.inventory.list = () => { throw new Error("gone"); };
  const handle = game.bind(failing.player);
  assert.deepEqual(await handle.give("x", 1, {}), { ok: false, code: "INVALID_ITEM" });
  assert.deepEqual(await handle.patch([], 1), { ok: false, code: "TypeError" });
  assert.deepEqual(await handle.waitForRevision(1), { ok: false, code: "NATIVE_APPLY_FAILED" });
  assert.deepEqual(await handle.unequip("Back"), { ok: false, code: "UNKNOWN" }, "a code that is not an identifier never travels");
  assert.equal(handle.rows(), null);
  failing.player.emit = () => { throw new Error("gone"); };
  assert.equal(handle.hood(false), false);
});
