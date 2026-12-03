# ms-hud

HUD resource (identity, health, world clock, money, toasts, per-account layout editor). Version 0.2.0. Depends on ms-sql, ms-core and
ms-character. Types: `types/hud.d.ts`; plan: `docs/architecture-plan-ms-hud.md`.

## Server API (`Exports.get("ms-hud", "Hud")`)

`notify`, `setMoney`, `getMoney`, `setWidgetHidden`, `setHidden`, `isReady`, `version`. Every call returns `{ ok: true, ... }` or
`{ ok: false, code }` and never throws.

- `getMoney(playerId, { sessionId }?)` (0.2.0): `{ ok: true, amount }` with the last value given to `setMoney` for the live session (`null`
  when none or hidden). `NO_HUD` without a session, `SESSION_MISMATCH` when `sessionId` differs. There is no economy table behind it.

## Menu integration (0.2.0)

ms-hud listens to the ms-core server events `ms:menuOpened` and `ms:menuClosed` (payload `{ playerId, sessionId, ... }`). On open it calls
`setHidden(playerId, "ms-core:menu", true, { sessionId })` (the page receives `ms-hud:suppress { hidden: true }`), on close the same with
`false`. Several owners of `setHidden` do not cancel each other: the HUD only comes back when the last one releases it. A close without an
open, or a malformed payload, is ignored.
