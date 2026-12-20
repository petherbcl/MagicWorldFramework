"use strict";

// Config stashes of ms-inventory (STORY-02.03; plan 4.9), validated at startup by server/items.js (`validateStashes`):
//   { id (slug), label, slots 1..100, maxWeight (g), personal: bool, coords?: { x, y, z, areaId, virtualWorld? }, radius? (cm, default 200),
//     roles?: string[], houses?: House[] }
// `houses` takes ms-character House values with their exact spelling: Unaffiliated, Gryffindor, Hufflepuff, Ravenclaw, Slytherin.
// Stashes registered by other resources come through `Inventory.registerStash`. No stash is defined by default: placing one needs real world
// coordinates, which the operator supplies.

module.exports = [];
