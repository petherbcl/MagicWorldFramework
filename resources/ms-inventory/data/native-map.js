"use strict";

// Allowlist of native loot the game may hand to ms-inventory (STORY-02.03; plan 3.5 and 4.13 ruling 6):
// [{ nativeId, item, ratio?: 1, maxPerDelta?: 1, maxPerSession }].
// `nativeId` must exist in the game's InventoryCatalog and `item` must be defined in data/items.js, both checked at startup by server/items.js.
// This list is the adoption allowlist: a native item that is not listed here is never adopted (it vanishes natively). Empty means nothing is
// adopted. Entries are the operator's choice (for example the spike saw LeapingToadstool_Byproduct, HorklumpJuice, Moonstone and BroomDarkWizard1);
// none is claimed here because no matching item definition was specified.
//
// SEC-02 (STORY-04.21): the `change` of a native acquisition is a claim of the client, so every entry is bounded:
//   - `maxPerDelta` (whole number, default 1): the largest `change` one acquisition may carry; a bigger one is refused and nothing is adopted.
//   - `maxPerSession` (MANDATORY, whole number >= maxPerDelta, no default; SEC-16): the native units adopted per player session. An entry
//     without a valid one fails validation at startup (NATIVE_MAP_MAX_PER_SESSION_INVALID) and is never adopted.
// Raise `maxPerDelta` only for an item the game really hands out in stacks. A full inventory
// turns an adoption into a system drop that is exempt from the drop caps; that fallback is limited to one per character per drop window.
// Every credited adoption writes one `loot_adopt` audit row.

module.exports = [];
