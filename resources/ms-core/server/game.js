"use strict";

const { check } = require("./validation");
const HOLD = "ms-core:authentication";

// Native quarantine while a session is not ready: private world, invisible, held at the spawn.
// Character restore (inventory, look, location) belongs to the character resource.
// Death and respawn belong here (0.10.0): the health rules, reviving and the death of a player who logs in dead.
function createGameAdapter(config, { logger = console } = {}) {
  const nativeLogged = new Set();
  // A native health call never stops the session flow; a failure is logged once per label.
  function attempt(label, fn) {
    try { return fn(); } catch (error) {
      if (!nativeLogged.has(label)) { nativeLogged.add(label); logger.error(`[ms-core] ${label} failed: ${error?.message || error}`); }
      return undefined;
    }
  }
  return {
    // Health survives map travel, never recovers on its own, and the game respawns a dead player only with
    // MS_RESPAWN_ENABLED (null = the game's own rule). Idempotent: applied at release and again on entering the game.
    applyHealthRules(player) {
      attempt("setKeepHealthOnTravel", () => player.setKeepHealthOnTravel(true));
      attempt("setHealthRecovery", () => player.setHealthRecovery(false));
      attempt("setAutoRespawn", () => player.setAutoRespawn(config.respawn ? null : false));
    },
    isDead(player) { return attempt("isDead", () => player.isDead()) === true; },
    // Stands up a dead player with an explicit health ("max" or a number). True only when the native call did.
    revive(player, health) { return attempt("revive", () => player.revive({ health })) === true; },
    // A character saved dead logs in with a fresh body: without respawn it goes back down.
    kill(player) { attempt("setHealth", () => player.setHealth(0)); },
    restrict(player, session) {
      if (!session.previous) session.previous = {
        visible: player.isVisible(), invulnerable: player.isInvulnerable(),
        fastTravel: player.getFastTravelEnabled(),
      };
      player.setVirtualWorld(session.world);
      player.setVisible(false);
      player.setInvulnerable(true);
      player.setFastTravelEnabled(false);
      const position = config.spawn.position;
      // Fixed anchors must not use rigid: that option requires an anchorId.
      check(player.hold({ owner: HOLD, ...position, mode: "clamp", radius: 0, radiusZ: 0, ttlMs: 0 }), "HOLD_FAILED");
    },
    // Effects requested by other resources through Core.Players. Visibility is server side; world collision exists only on
    // the client, so the player's own client applies it (without collision the player must not fall, hence gravity too).
    setVisible(player, visible, session) { player.setVisible(visible ? (session?.previous?.visible ?? true) : false); },
    setCollision(player, enabled) { player.emit("ms-core:collision", JSON.stringify({ enabled })); },
    send(player, eventName, payload) { player.emit(eventName, JSON.stringify(payload)); },
    kick(player, reason) { player.kick(reason); },
    release(player, session) {
      player.release(HOLD);
      player.setVirtualWorld(0);
      player.setVisible(session.previous.visible);
      player.setInvulnerable(session.previous.invulnerable);
      player.setFastTravelEnabled(session.previous.fastTravel);
    },
    cancel(session) { session.player.release(HOLD); },
  };
}

module.exports = { createGameAdapter };
