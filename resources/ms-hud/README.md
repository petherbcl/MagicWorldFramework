# ms-hud

HUD resource (identity, health, world clock, money, toasts, per-account layout editor). Version 0.3.0. Depends on ms-sql, ms-core and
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

## Comando /hud (0.3.0)

O jogador esconde ou mostra o próprio HUD com o comando de chat `/hud` (substitui a tecla F7). O comando é registado no `Commands` do
ms-core (só com uma personagem em jogo, sem permissão especial) e o servidor envia `ms-hud:toggle {}` ao cliente, que continua a ser o
dono do estado oculto (não é guardado e é independente de `setHidden`). Ao esconder, a página mostra durante 3 s "HUD oculto. Escreve
/hud para o mostrar.". Sem HUD ativo o jogador recebe "O HUD não está disponível de momento.". F6 continua a abrir o editor e, com o HUD
oculto, mostra-o primeiro. Com `MS_HUD_NATIVE_HIDE=*`, o `/hud` esconde também os grupos nativos de `MS_HUD_NATIVE_KEEP` (por
exemplo o minimapa) e volta a mostrar exatamente os que escondeu quando o HUD reaparece (ou quando o HUD fecha). Os menus e o `setHidden`
não mexem nesses grupos. `MS_HUD_TOGGLE_KEY` deixou de ser lida (um valor antigo no `.env` é ignorado). Sem o export `Commands`
(ms-core anterior a 0.11.0) o HUD funciona, mas não há `/hud`.
