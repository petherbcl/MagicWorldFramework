// Account role of the menu page (handoff 7.2). No DOM, no React, no runtime globals.
// The page knows `player`, `moderator` and `admin`; anything else is shown as a player (handoff 12.8).

export const ROLES = Object.freeze({
  player: Object.freeze({ id: "player", label: "Jogador", icon: "person" }),
  moderator: Object.freeze({ id: "moderator", label: "Moderador", icon: "shield" }),
  admin: Object.freeze({ id: "admin", label: "Administrador", icon: "shield-star" }),
});

/** Known role id, or "player" for anything else (unknown string, null, wrong type, inherited property names). */
export function role(raw) {
  return typeof raw === "string" && Object.prototype.hasOwnProperty.call(ROLES, raw) ? raw : "player";
}

/** `{ id, label, icon }` of the role (frozen), "player" for an unknown one. */
export function roleInfo(raw) {
  return ROLES[role(raw)];
}

export default role;
