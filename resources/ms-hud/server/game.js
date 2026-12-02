"use strict";

// Native side of ms-hud. It only turns (playerId, name, payload) into `player.emit(name, <JSON string>)` and resolves the
// native player; it makes no world, hold, teleport or visibility call. Server -> client payloads are always JSON strings.
function createGameAdapter({ getPlayer }) {
  const alive = playerId => { const player = getPlayer(playerId); return player && player.connected !== false ? player : null; };
  return Object.freeze({
    // Both return false when the player does not exist (or is no longer connected), true once emitted.
    send(playerId, name, object) {
      const player = alive(playerId);
      if (!player) return false;
      player.emit(name, JSON.stringify(object));
      return true;
    },
    // Same route for an already serialised payload (one JSON.stringify shared by every session, e.g. the clock).
    sendJson(playerId, name, json) {
      const player = alive(playerId);
      if (!player) return false;
      player.emit(name, json);
      return true;
    },
    getPlayer: playerId => getPlayer(playerId) || null,
  });
}

module.exports = { createGameAdapter };
