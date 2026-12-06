# ms-core

Framework base do MagicSchoolRP (versão 0.11.0). Gere contas (PostgreSQL, MySQL ou MariaDB através do [ms-sql](../ms-sql/README.md)) com ID numérico, admissão no ecrã de entrada, allowlist externa, chave local, roles e bans. A especificação completa (fluxo, esquema, SQL para a aplicação do formulário, recuperação de contas) está em [docs/MS_CORE.md](../../docs/MS_CORE.md).

**Fora do âmbito:** personagens. A criação, a seleção e a persistência (inventário, look e localização) ficam no recurso [ms-character](../ms-character/README.md), que depende do ms-core, abre o lobby de personagens no `ms:playerReady` e associa as personagens ao `userId`.

## Fluxo

1. **Ecrã de entrada (`playerConnecting`).** O core valida os identificadores obrigatórios e encontra a conta pelos IDs Steam, Epic, Discord ou de hardware. Se não existir conta, cria um registo `pending`. O resultado aparece no próprio ecrã "Joining":
   - **Pendente:** mostra `ID: 123 criado. Aguarda aprovação da allowlist. Formulário: …` e recusa a entrada.
   - **Recusado, banido ou já ligado:** mostra a recusa com o ID e o motivo.
   - **Aprovado:** deixa entrar.
2. **No jogo.** O jogador fica numa quarentena: mundo privado, invisível e preso ao spawn. O cliente apresenta a chave local guardada no storage CEF. Se ainda não tiver chave, recebe uma nova.
3. **Pronto.** Com a conta aprovada, a chave verificada e o mundo carregado, o core liberta a quarentena e emite `ms:playerReady`.

Identificadores na conta:
- Só são acrescentados tipos que a conta ainda não tinha. Um Discord, Steam, Epic ou hardware ID diferente do registado é ignorado.
- IP, nickname e nome Discord são atualizados para o valor mais recente.

## Configuração

Copiar [.env.example](.env.example) para `.env`. As variáveis definidas no ambiente do processo têm prioridade sobre o ficheiro. A base de dados **não** se configura aqui: `MS_SQL_URL` e o pool definem-se em `resources/ms-sql/.env`. Sem `MS_SQL_URL` no ms-sql, a admissão fica fechada.

| Variável | Default | Função |
| --- | --- | --- |
| `MS_SERVER_KEY` | MagicSchoolRP | Namespace do servidor e do storage local |
| `MS_ALLOWLIST_FORM_URL` | vazio | URL do formulário; recebe `?id=<ID>` |
| `MS_REQUIRED_IDENTIFIERS` | vazio | Identificadores obrigatórios; `,` = E, `\|` = OU |
| `MS_APPROVAL_TIMEOUT_SECONDS` | 1800 | Prazo das fases pendentes, 60–86400 |
| `MS_ACCESS_POLL_SECONDS` | 5 | Intervalo de revisão de acesso, 1–60 |
| `MS_RESPAWN_ENABLED` | true | (0.10.0, antes no ms-character) `true`: respawn nativo. `false`: ninguém renasce sozinho e `Core.Players.revive` levanta o jogador. Outro valor impede o arranque |

Exemplo: exigir Discord e Steam ou Epic.

```
MS_REQUIRED_IDENTIFIERS=discordId,steamId|epicId
```

Quando falta um identificador obrigatório, o jogador vê o que tem de fazer, por exemplo abrir a aplicação do Discord antes de ligar.

## Comandos

Executar a partir da pasta que contém `server.json`. Na PowerShell, usar `npm.cmd`.

```powershell
npm.cmd ci --prefix resources/ms-core           # dependências (inclui as de teste)
npm.cmd test --prefix resources/ms-core         # testes (PGlite embebido, não toca na BD real)
node resources/ms-core/tools/smoke-runtime.js   # arranca o ArcaneMPServer.exe real numa pasta isolada
node resources/ms-core/tools/admin.js --help    # administração local
```

Comandos de administração: `users`, `show`, `approve`, `deny`, `role-add`, `role-remove`, `ban`, `unban`, `recover <pendente> <original>` e `reset-key <id>`. O `reset-key` revoga as chaves da conta; o próximo cliente com os mesmos identificadores recebe uma chave nova. Todas as operações ficam na auditoria.

## Integração com outros recursos

Declarar `"resourceDependencies": ["ms-core"]` no manifesto `mafiahub` e confirmar a sessão antes de agir:

```javascript
const Core = Exports.get("ms-core", "Core");
Events.on("ms:playerReady", ({ playerId, sessionId, userId }) => {
  if (Core.Users.get(playerId)?.sessionId !== sessionId || !Core.Users.isReady(playerId)) return;
  // Carregar ou criar a personagem de userId.
});
```

- Os IDs são strings decimais (`"123"`). A lista completa de funções e eventos, com exemplos, está nas secções seguintes.

## Utilitários partilhados (`Utils`, desde a 0.11.0)

Ao contrário do `Core`, o export `Utils` existe **no servidor e no cliente** com o mesmo nome (`shared/utils.js`, declarado em `sharedScripts`, corre antes dos scripts de cada lado). Tipos em [types/utils.d.ts](types/utils.d.ts). O código vai para os clientes: não serve para decisões de autoridade.

```javascript
const Utils = Exports.get("ms-core", "Utils");
const closest = Utils.getClosestObject({ x, y, z }, 500); // { handle, coords, distance } ou null
```

### `Utils.getClosestObject(coords, maxDistance)`

Devolve o objeto mais próximo de `coords` até `maxDistance` centímetros (inclusive), ou `null`. `coords` é uma cópia `{ x, y, z }` da posição do objeto. Lança `TypeError` se `coords` não tiver `x`, `y`, `z` finitos ou se `maxDistance` não for um número finito `>= 0`.

| Lado | O que procura | `handle` | `distance` |
| --- | --- | --- | --- |
| Servidor | Objetos criados com `WorldObject.create` (`WorldObjectManager.getAll()`), em **todos** os mundos virtuais | O `WorldObject` | Até à origem do objeto |
| Cliente | Objetos colocados nos níveis carregados neste cliente (`LevelObjects.near`); não inclui o que é criado em runtime | A chave do objeto (`"<nível>:<ator>"`, a que `LevelObjects.hide` recebe no servidor) | Até ao ponto mais próximo da caixa do objeto (0 dentro dela); `maxDistance` limitado a 20000 |

A API do ArcaneMP não deixa o servidor ver os objetos dos níveis nem o cliente listar os `WorldObject` do servidor, por isso cada lado procura o que conhece. **Não verificado em jogo do lado do cliente.**

### `Utils.getNearbyObjects(coords, maxDistance)`

Todos os objetos até `maxDistance` cm de `coords`, do mais próximo para o mais afastado: `[{ handle, coords, distance }]`. Mesmas fontes e regras do `getClosestObject`. No cliente devolve no máximo 100 (o limite que o `LevelObjects.near` usa por omissão).

### `Utils.getClosestPed(coords, maxDistance?)`

Devolve o ped mais próximo de `coords` até `maxDistance` centímetros (inclusive; por omissão **200**, ou seja 2,0 m), ou `null`. Os jogadores nunca contam como peds, nem as criaturas (`Beast`). Lança `TypeError` com argumentos inválidos.

```javascript
const near = Utils.getClosestPed(player.position);        // 2 m
const far = Utils.getClosestPed({ x, y, z }, 1000);       // 10 m
// servidor: { ped: 1234, coords, distance, kind: "npc" }  → new NPC(near.ped)
// cliente:  { ped: "GerboldOllivander", coords, distance, kind: "native", type: "Vendor" }
```

| Lado | O que procura | `ped` |
| --- | --- | --- |
| Servidor | `NPC` (`NPCManager`) e `Character` (`CharacterManager`) criados pelo servidor, em **todos** os mundos virtuais; `kind` é `"npc"` ou `"character"` | O id de rede (`number`) |
| Cliente | NPCs do próprio jogo que estão em jogo neste cliente (`World.scheduledEntities()`, só `spawned` e não excluídos por `setPopulationExclusions`): alunos, vendedores... | O nome no scheduler (`string`), porque estes NPCs não têm id numérico; `type` é o subtipo do jogo |

O cliente não consegue listar os NPC/Character do servidor; para esses, perguntar ao servidor. No cliente a posição é a que o scheduler do jogo indica. **Não verificado em jogo do lado do cliente.**

### `Utils.getNearbyPeds(coords, maxDistance?)`

Todos os peds até `maxDistance` cm (por omissão 200) de `coords`, do mais próximo para o mais afastado: `[{ ped, coords, distance, kind }]` (no cliente também `type`). Mesmas fontes e regras do `getClosestPed`; sem nenhum, devolve `[]`.

### `Utils.getClosestPlayer(coords, maxDistance?, includePlayer?)` e `Utils.getNearbyPlayers(coords, maxDistance?, includePlayer?)`

Só contam jogadores **em jogo** (com personagem, `Core.Players.isInGame`): quarentena, lobby e escolha de spawn ficam de fora. No ArcaneMP a entidade do jogador é o próprio jogador, por isso `ped` é sempre igual ao id de rede. `maxDistance` por omissão 200 cm.

```javascript
// Servidor: síncrono, procura em todos os mundos virtuais, includePlayer ignorado.
const closest = Utils.getClosestPlayer(player.position, 300);   // { playerId, playerPed, playerCoords, distance } ou null
const around = Utils.getNearbyPlayers({ x, y, z }, 1000);       // [{ id, ped, coords, distance }]

// Cliente: o cliente não consegue listar os outros jogadores, por isso pergunta ao servidor e devolve uma Promise.
const target = await Utils.getClosestPlayer(LocalPlayer.getPosition());          // sem o próprio jogador
const all = await Utils.getNearbyPlayers(LocalPlayer.getPosition(), 500, true);  // com o próprio jogador
```

No cliente o servidor decide o que responde (`server/playerQuery.js`, limites em `config.playerQuery`):

- só jogadores em jogo, no **mesmo mundo virtual e mapa** de quem pergunta;
- quem pergunta tem de estar em jogo e `coords` tem de estar a **50 m** (5000 cm) da sua posição; `maxDistance` é limitado a 5000 e `getNearbyPlayers` devolve no máximo 32;
- até 10 pedidos seguidos por jogador, depois 1 a cada 200 ms;
- as posições são as do servidor no momento da resposta.

A Promise rejeita com um `Error` cujo `code` é `RATE_LIMITED`, `INVALID`, `NOT_IN_GAME`, `OUT_OF_RANGE` (do servidor), `TIMEOUT` (sem resposta em 5 s), `TOO_MANY_PENDING` (mais de 32 pedidos à espera) ou `STOPPED` (ms-core parou). Argumentos inválidos rejeitam com `TypeError` sem perguntar ao servidor. **Não verificado em jogo do lado do cliente.**

### `Utils.raycastFromCamera(maxDistance?, options?)` (só cliente)

Equivalente ao `lib.raycast.fromCamera`. Traça uma linha a partir da câmara do jogo (`Camera.capture()`), na direção para onde olha, com `World.lineTrace`. `maxDistance` é em cm, por omissão 1000 (10 m), com um máximo de 100000.

```javascript
const hit = Utils.raycastFromCamera(500);
if (hit && hit.entity) Events.emitServer("minha-res:inspecionar", { type: hit.entity.type, id: hit.entity.id });
if (hit && hit.levelObject) console.log("a olhar para", hit.levelObject, "a", hit.distance, "cm");
```

- **Resultado:** o primeiro obstáculo, `{ coords, normal, distance, entity, levelObject, surface, objectType, start, end }`.
  - `entity` é `{ type, id }` (id de rede) ou `null`.
  - `levelObject` é a chave do objeto do nível, a mesma que o `getClosestObject` devolve no cliente.
  - Os nomes de ator e componente ficam de fora, porque são diferentes em cada cliente.
- **Devolve `null`** quando não acerta em nada, num menu ou atrás de um ecrã de carregamento. Só as zonas já carregadas têm colisão.
- **`options`** passa para o `World.lineTrace`: `channel` (`"visibility"` ou `"camera"`), `objectTypes`, `complex`, `ignore` (ids de rede) e `ignoreSelf` (por omissão `true`). Uma chave desconhecida lança `TypeError`.
- **No servidor** lança um erro com `code` `CLIENT_ONLY`, porque o servidor não carrega o mundo.

O que um cliente envia a partir de um hit é input do cliente: o servidor tem de o validar. **Não verificado em jogo.**

### `Utils.getRelativeCoords(coords, rotation, offset)`

Equivalente ao `lib.getRelativeCoords`: o ponto a `offset` de `coords`, no referencial de `rotation`. Funciona nos dois lados.

- `rotation` é um yaw em graus (por exemplo, para onde o jogador está virado) ou `{ pitch?, yaw, roll? }`.
- `offset.x` é para a frente, `offset.y` para a direita e `offset.z` para cima, em cm (convenção do Unreal: yaw 0 aponta para +X e yaw 90 para +Y).

```javascript
const pos = LocalPlayer.getPosition(), yaw = LocalPlayer.getRotation().yaw;
const front = Utils.getRelativeCoords(pos, yaw, { x: 100, y: 0, z: 0 }); // 1 m à frente
```

**A convenção dos eixos não foi verificada em jogo.**

### `Utils.waitFor(check, message?, timeout?, interval?)`

Equivalente ao `lib.waitFor`. Funciona nos dois lados e devolve uma Promise.

- Chama `check` logo e depois a cada `interval` ms (por omissão 50) até devolver um valor diferente de `undefined`, `null` ou `false`, e resolve com esse valor. Se `check` devolver uma Promise, espera por ela.
- Ao fim de `timeout` ms (por omissão 1000) rejeita com um `Error` de `code` `TIMEOUT` e com a mensagem `message`, se a houver. Com `timeout` `false` espera para sempre.
- Se `check` lançar um erro, rejeita com esse erro.

```javascript
const pos = await Utils.waitFor(() => LocalPlayer.getPosition(), "Sem personagem.", 10000);
```

Ao contrário do `false` do Lua, aqui um `false` conta como "ainda não", para que condições como `() => !Camera.playing` funcionem.

### `Utils.math`

Equivalentes do `lib.math`, puros e iguais nos dois lados. Argumentos inválidos lançam `TypeError`.

| Função | Faz | Exemplo |
| --- | --- | --- |
| `round(value, places?)` | Arredonda a `places` casas (0 a 15, por omissão 0); o meio arredonda para longe do zero | `round(1.005, 2)` → `1.01`; `round(-2.5)` → `-3` |
| `clamp(value, min, max)` | Mantém `value` entre `min` e `max` (lança se `min > max`) | `clamp(150, 0, 100)` → `100` |
| `lerp(start, finish, t)` | Interpolação linear, com números ou `{ x, y, z }`; `t` não é limitado. Ao contrário do ox_lib, não devolve um iterador ao longo do tempo | `lerp(0, 100, 0.25)` → `25` |
| `groupdigits(value, separator?, decimal?)` | Agrupa os dígitos de 3 em 3, à portuguesa por omissão. Aceita números ou strings decimais (os BIGINT vêm como strings) | `groupdigits(1234567.5)` → `"1 234 567,5"` |

## Callbacks (`Callback`, desde a 0.11.0)

Pedido e resposta entre um cliente e o servidor, ao estilo do `lib.callback` do ox_lib. `Exports.get("ms-core", "Callback")` existe nos dois lados. Tipos em [types/callback.d.ts](types/callback.d.ts).

```javascript
// Servidor: responde aos clientes. O handler recebe primeiro o playerId de quem pede.
const Callback = Exports.get("ms-core", "Callback");
const off = Callback.register("ms-loja:preco", (playerId, itemId) => precoDe(itemId));

// Cliente: pergunta ao servidor.
const preco = await Exports.get("ms-core", "Callback").await("ms-loja:preco", "varinha_01");

// Ao contrário: o servidor pergunta a um cliente, que registou o handler do seu lado.
const pose = await Callback.await("ms-admin:camera", playerId);
```

- **Nomes** `"<resource>:<nome>"`: o prefixo é o resource dono, e os handlers dele saem quando esse resource pára. `register` lança `ALREADY_REGISTERED` para um nome ocupado e devolve uma função que remove o registo.
- **Quem pode chamar um handler do servidor** (`register(name, handler, { access })`): `"inGame"` (por omissão, jogador com personagem em jogo), `"ready"` (sessão pronta) ou `"any"` (qualquer jogador ligado).
- **O que um cliente envia é só um pedido:** o handler valida os seus argumentos. O que um cliente responde ao servidor também não é de confiança.
- **Limites** (`config.callbacks`): argumentos e resultados em JSON com até 16 384 caracteres; até 20 pedidos seguidos por jogador, depois 1 a cada 100 ms; timeout de 10 s; até 32 pedidos do servidor à espera por jogador e 64 no cliente.
- **Respostas a tempo e à pessoa certa:** a resposta só vai para a mesma ligação e sessão que perguntou. Se o jogador sair ou a sessão mudar enquanto o handler corre, não há resposta.
- **Erros:** o `await` rejeita com `Error.code`: `RATE_LIMITED`, `INVALID`, `NOT_FOUND`, `NOT_ALLOWED`, `HANDLER_ERROR` (o erro fica no log com o nome do callback), `INVALID_RESPONSE`, `TIMEOUT`, `TOO_MANY_PENDING`, `STOPPED`, e do lado do servidor também `PLAYER_NOT_FOUND` e `PLAYER_LEFT`.

**Não verificado em jogo do lado do cliente.**

## Comandos (`Commands`, desde a 0.11.0)

Comandos de chat com parâmetros, acesso e permissões, ao estilo do `lib.addCommand`. Só no servidor: `Exports.get("ms-core", "Commands")`. Tipos em [types/commands.d.ts](types/commands.d.ts).

```javascript
const Commands = Exports.get("ms-core", "Commands");
Commands.add(["darouro", "dg"], {
  resource: "ms-loja",                  // obrigatório: os comandos saem quando este resource pára
  help: "Dá galeões a um jogador",
  permission: "money.give",             // opcional, verificado com Core.Users.hasPermission
  params: [
    { name: "alvo", type: "playerId" },
    { name: "quantia", type: "integer" },
    { name: "motivo", type: "longString", optional: true },
  ],
}, (playerId, args, linha) => {
  // args = { alvo: 12, quantia: 50, motivo: "recompensa" | null }
});
```

- **Nomes e aliases:** 1 a 8 nomes `[a-z0-9_-]` (maiúsculas ignoradas). `id` e `registo` são do ms-core.
- **Tipos de parâmetro:**
  - `string`: uma palavra (por omissão).
  - `number` e `integer`.
  - `playerId`: o id de um jogador ligado, ou `me` para quem escreve.
  - `userId`: um ID de registo, `"123"`.
  - `longString`: o resto da linha (só no último parâmetro).
  - Os opcionais vêm depois dos obrigatórios; um opcional em falta chega como `null`.
- **Respostas no chat (pt-PT):**
  - argumentos errados: `Uso: /darouro <alvo> <quantia> [motivo]`;
  - fora de jogo: "Tens de estar em jogo com uma personagem para usar este comando.";
  - um erro no handler fica no log e responde "Não foi possível executar o comando.".
- **Comandos com `permission` ficam em silêncio** para quem não a tem (nem uso, nem rate limit, nem "fora de jogo"), como no ms-admin, para não revelar comandos de staff. Se a verificação de permissão falhar (BD em baixo), conta como recusa.
- **Acesso** (`access`): `"inGame"` (por omissão), `"ready"` ou `"any"`, como nos callbacks.
- **Limite:** até 5 comandos seguidos por jogador, depois 1 por segundo.
- **Comandos desconhecidos são ignorados**, para os resources que ouvem `chatCommand` diretamente (como o ms-admin).
- **Outras funções:** `Commands.remove(nome)`, `has(nome)` e `list()` (nomes, ajuda, parâmetros e linha de uso).

## Pontos de proximidade (`Points`, desde a 0.11.0)

Pontos à volta do jogador local, ao estilo do `lib.points`. Só no cliente: `Exports.get("ms-core", "Points")`. Tipos em [types/points.d.ts](types/points.d.ts).

```javascript
const Points = Exports.get("ms-core", "Points");
const balcao = Points.add({
  resource: "ms-loja",                  // obrigatório: os pontos saem quando este resource pára
  coords: { x: 385400, y: -480400, z: -77138 },
  distance: 250,                        // cm, até 20 000
  data: { loja: "ollivanders" },
  onEnter: point => Hud.showPrompt("F", "Falar com o Ollivander", point.coords),
  onExit: () => Hud.hidePrompt(),
});
balcao.remove();
```

- **Verificação a cada 250 ms** da distância do jogador a cada ponto, só enquanto houver pontos. `onEnter` e `onExit` correm quando o jogador cruza o raio.
- **`nearby` corre a cada verificação** enquanto o jogador está dentro. Não corre a cada frame como no ox_lib: o ArcaneMP não tem evento de frame no cliente, e os marcadores (`Shapes`) e prompts (`Hud.showPrompt`) ficam desenhados sem ser preciso repeti-los.
- **Cada ponto tem** `inside`, `currentDistance`, `isClosest` (o mais próximo dos pontos onde o jogador está), `data` e `remove()`. `Points.getClosest()` devolve esse ponto.
- **`level`** (opcional) só ativa o ponto nesse nível (`World.currentLevelName()`), para um ponto de uma masmorra não disparar noutro mapa com as mesmas coordenadas.
- **Sem posição do jogador** (a carregar, em viagem) nada muda até à verificação seguinte.
- **Callbacks com erro** ficam no log uma vez por ponto, e os outros pontos continuam.
- **Máximo de 2048 pontos.**
- **Só interface:** um ponto nunca autoriza nada. A ação que ele oferece (comprar, abrir) é pedida ao servidor, por exemplo com um callback, e decidida lá.

**Não verificado em jogo.**

## API (`Core`)

Só existe no servidor (`Exports.get("ms-core", "Core")`). Os IDs de conta, sessão, ban e personagem são **strings decimais** (`"123"`); `playerId` é o número temporário do jogo. As funções `get*`, `is*` e `getAll` são síncronas e devolvem cópias. As restantes devolvem uma `Promise`. Os tipos completos estão em [types/core.d.ts](types/core.d.ts).

As funções que alteram dados recebem o `playerId` de quem as executa (`actorPlayerId`). A cada chamada o core confirma na BD que essa sessão está `ready` e tem a permissão necessária; senão rejeita com `FORBIDDEN`. Permissões por role (`server/config.js`): `player` → `users.metadata.self`; `moderator` → `users.read`, `allowlist.manage`, `bans.manage`; `admin` → tudo (`*`).

### `Core.version`

```javascript
Core.version; // "0.11.0"
```

### `Core.Users`

| Função | Descrição |
| --- | --- |
| `get(playerId)` | Sessão do jogador ou `null`. Não inclui a chave local. |
| `getOnlineById(userId)` | Igual a `get`, mas pelo ID da conta (só contas ligadas). |
| `isReady(playerId)` | `true` quando a conta está aprovada, a chave verificada e o mundo carregado (`status: "ready"`). |
| `hasPermission(playerId, permission)` | `true` se algum role da conta concede a permissão. Reverifica a conta na BD. |
| `load(userId, actorPlayerId)` | Lê a conta na BD. Exige `users.read`. |
| `setMetadata(userId, key, value, actorPlayerId)` | Grava um valor nos metadados da conta e devolve todos os metadados. A própria conta pode alterar os seus (`users.metadata.self`); as outras exigem `users.metadata.write`. |

```javascript
Core.Users.get(3);
// {
//   sessionId: "57", playerId: 3, userId: "12",
//   status: "ready", authenticated: true, credentialConfirmed: true,
//   allowlist: "approved", roles: ["player", "moderator"], // da personagem em jogo; ["player"] fora de jogo
//   metadata: { discordTag: "ana#0001" },
//   identifiers: { observed: { discordId: "123456789", steamId: "7656119..." } },
//   inGame: true, characterId: "8"   // ver Core.Players
// }
Core.Users.isReady(3);                            // true
Core.Users.getOnlineById("12")?.playerId;         // 3
await Core.Users.hasPermission(3, "bans.manage"); // true
await Core.Users.load("12", 3);
// { userId: "12", allowlist: "approved", metadata: { discordTag: "ana#0001" },
//   createdAt: "2026-11-17T10:02:11.000Z", lastSeenAt: "2026-11-19T16:30:02.000Z" }
await Core.Users.setMetadata("12", "language", "pt-PT", 3);
// { discordTag: "ana#0001", language: "pt-PT" }
```

Estados da sessão (`status`): `connecting` → `identifying` → `registering` → (`awaitingCredentialStorage`) → `checkingAccess` → `awaitingApproval` → `waitingForWorld` → `ready` → `closed`.

### `Core.Players` (desde a 0.7.0)

Jogadores que já escolheram uma personagem e estão em jogo. Quem chama `enterGame` é o recurso de personagens (ms-character), logo depois de libertar o jogador no mundo.

| Função | Descrição |
| --- | --- |
| `enterGame(playerId, { sessionId, characterId, dead? })` | Regista que o jogador entra em jogo com a personagem. Exige sessão `ready` e o `sessionId` certo, volta a validar a conta na BD (chave, allowlist, ban) e guarda o registo em memória. Emite `ms:playerEnteredGame`. Repetir com a mesma personagem devolve o mesmo registo; outra personagem na mesma sessão falha com `ALREADY_IN_GAME`. A partir daqui a morte e o respawn são do ms-core (ver abaixo). `dead` (0.10.0, booleano opcional): a personagem foi guardada morta. `deferDeath` (0.11.0, booleano opcional): quem chama ainda está a apresentar a entrada (corpo escondido, sem colisão); a morte de `dead` fica à espera de `finishEntry`. |
| `get(playerId)` | Registo em memória ou `null`. |
| `getByUserId(userId)` | Igual, pelo ID da conta. |
| `isInGame(playerId)` | `true` se o jogador está em jogo. |
| `getAll()` | Lista de todos os jogadores em jogo. |
| `setInvisible(playerId, owner, enabled)` | (0.8.0) Torna o jogador invisível ou visível. Devolve se o efeito ficou ativo. |
| `setNoCollision(playerId, owner, enabled)` | (0.8.0) `true` tira a colisão ao jogador, `false` devolve-a. O cliente suspende também a gravidade, para o jogador não cair do mundo. |
| `isInvisible(playerId)` / `hasNoCollision(playerId)` | (0.8.0) Estado atual. |
| `respawn` | (0.10.0) O valor validado de `MS_RESPAWN_ENABLED`. |
| `isDead(playerId)` | (0.10.0) `true` se o jogador está em jogo e morto. Nunca lança. |
| `finishEntry(playerId, sessionId)` | (0.11.0) A apresentação da entrada terminou: uma morte adiada por `enterGame(..., { deferDeath: true })` acontece agora. Devolve `true` se havia uma pendente para essa sessão. Nunca lança. |
| `revive(playerId, health)` | (0.10.0) Levanta um jogador morto em jogo com essa vida (`"max"` ou 1 a 1 000 000) e emite `ms:playerRevived`. Devolve `false` se não estiver morto. Lança `NOT_IN_GAME`, `INVALID_HEALTH` ou `SESSION_EXPIRED`. |

**Morte e respawn (0.10.0):** o recurso de personagens (ms-character) só trata do spawn: restaura a vida guardada e chama `enterGame`. A partir daí o ms-core é o dono da morte e do respawn:

- **Regras de vida:** ao libertar a quarentena (antes de `ms:playerReady`) e outra vez no `enterGame`, liga `setKeepHealthOnTravel(true)` (a vida sobrevive a mapas e dungeons), `setHealthRecovery(false)` (**a vida não sobe sozinha**; só por `setHealth` ou `revive`) e `setAutoRespawn` (regra do jogo com `MS_RESPAWN_ENABLED=true`, desligado com `false`).
- **Morte:** o evento nativo `playerDied` de um jogador em jogo passa a `ms:playerDied`. No lobby e na quarentena o jogador está invulnerável, por isso não conta.
- **Levantar:** `Players.revive(playerId, health)` ou o respawn do jogo (`playerDownedEnded`, ignorado enquanto o jogador ainda estiver morto). Os dois emitem `ms:playerRevived`.
- **Personagem guardada morta:** com `enterGame(..., { dead: true })` e sem respawn, o ms-core deita-a outra vez (`setHealth(0)`). Com respawn, o corpo novo já conta como respawn.
- **Morte adiada (0.11.0):** com `deferDeath: true` (o ms-character usa-o quando o local foi escolhido no ms-spawn), o `setHealth(0)` só acontece em `Players.finishEntry(playerId, sessionId)`, depois de o cliente do ms-spawn devolver o corpo, a colisão e a gravidade. Morrer debaixo da cobertura do ms-spawn deixava o corpo morto invisível. Se `finishEntry` nunca chegar, o `tick()` aplica a morte ao fim de 90 s (`deferredDeathMs`, fixo em `server/config.js`). Se o jogador já estiver morto nessa altura, não volta a ser morto.
- Quem guarda a vida (ms-character) escuta `ms:playerDied` e `ms:playerRevived`.

**Estado gravado ao sair (0.10.0):** quando um jogador em jogo sai, por qualquer motivo (desligar, kick, ban, allowlist revogada, sessão substituída ou paragem do ms-core), o ms-core garante que o estado atual da personagem é gravado na BD antes de fechar a sessão:

- Chama `Characters.saveOnLeave` do ms-character de forma síncrona, ainda com o jogador nativo válido e antes de qualquer limpeza ou kick. O snapshot é tirado nesse momento.
- Espera que a gravação termine, no máximo 15 s (`leaveSaveTimeoutMs` em [server/config.js](server/config.js)), e só depois fecha a sessão em `ms_sessions` e emite `ms:sessionEnded`. Ao parar o recurso, o `stop()` espera por estas gravações.
- Uma gravação falhada, lenta ou um ms-character indisponível ficam no log (`[ms-core] state not saved on leave: ...` com `SAVE_TIMEOUT`, `PERSISTENCE_UNAVAILABLE` ou o código do erro). A sessão é fechada na mesma; a gravação lenta continua em curso.

**Efeitos partilhados (0.8.0):** cada recurso passa o seu `owner` (por exemplo `"ms-spawn:preview"`). O efeito está ativo enquanto houver pelo menos um owner, por isso dois recursos não se anulam. Exigem sessão `ready` (`INVALID_EFFECT` caso contrário) e são repostos quando a sessão termina. Quem pede tem de os desligar com o mesmo `owner`.

Os `roles` são os da personagem (tabela `ms_character_roles`; `player` é implícito) e o core relê-os a cada `MS_ACCESS_POLL_SECONDS`, por isso uma alteração de roles aparece com esse atraso. O registo desaparece quando a sessão termina.

```javascript
await Core.Players.enterGame(3, { sessionId: "57", characterId: "8" });
// { playerId: 3, userId: "12", sessionId: "57", characterId: "8",
//   roles: ["player", "moderator"], enteredAt: "2026-11-19T16:40:12.331Z" }
Core.Players.isInGame(3);   // true
Core.Players.get(3)?.roles; // ["player", "moderator"]
Core.Players.getAll();      // [ { playerId: 3, userId: "12", ... } ]
Core.Players.get(99);       // null
```

### `Core.Allowlist`

| Função | Descrição |
| --- | --- |
| `approve(userId, actorPlayerId)` | Aprova a conta (`allowlist.manage`). Se o jogador está ligado, o core revê o acesso de imediato e liberta-o. |
| `deny(userId, reason, actorPlayerId)` | Recusa a conta e regista o motivo (`allowlist.manage`). Se estiver ligado, é desligado. |

```javascript
await Core.Allowlist.approve("15", 3);
// { userId: "15", allowlist: "approved", metadata: {}, createdAt: "...", lastSeenAt: "..." }
await Core.Allowlist.deny("16", "Formulário incompleto", 3); // igual, com allowlist: "denied"
```

### `Core.Roles`

| Função | Descrição |
| --- | --- |
| `set(characterId, role, enabled, actorPlayerId)` | Liga (`true`) ou desliga (`false`) um role da personagem (`roles.manage`; devolve os roles da personagem). O role tem de existir em `rolePermissions` e não pode ser `player` (implícito), senão `INVALID_ROLE`. |

```javascript
await Core.Roles.set("8", "moderator", true, 3); // ["player", "moderator"]
```

### `Core.Bans`

| Função | Descrição |
| --- | --- |
| `add(userId, reason, expiresAt, actorPlayerId)` | Bloqueia a conta (`bans.manage`). `expiresAt` é um timestamp em ms no futuro, ou `null` para um ban permanente. Se estiver ligada, a conta é desligada. Devolve o ID do ban. |
| `revoke(userId, actorPlayerId)` | Levanta os bans ativos da conta (`bans.manage`). Não devolve nada. |

```javascript
await Core.Bans.add("15", "Insultos no chat", Date.now() + 7 * 24 * 3600 * 1000, 3); // "4"
await Core.Bans.add("16", "Cheats", null, 3);                                          // "5" (permanente)
await Core.Bans.revoke("15", 3);                                                       // undefined
```

### Erros

As funções rejeitam com um erro que tem `code`. Os mais comuns: `SESSION_EXPIRED` (a sessão já não existe), `FORBIDDEN` (falta a permissão), `INVALID_SESSION_STATE` (a sessão não está `ready`), `USER_NOT_FOUND`, `INVALID_ROLE`, `INVALID_GAME_ENTRY`, `ALREADY_IN_GAME`, `ACCOUNT_BANNED`, `ALLOWLIST_REQUIRED`, `NOT_IN_GAME` e `INVALID_HEALTH` (estes dois de `Players.revive`).

```javascript
try { await Core.Bans.add("15", "x", null, 99); }
catch (error) { error.code; } // "SESSION_EXPIRED"
```

## Eventos de servidor

Os payloads são cópias. Confirma sempre a sessão (`Core.Users.get(playerId)?.sessionId === sessionId`) antes de agir, porque o `playerId` é reutilizado.

| Evento | Quando | Payload de exemplo |
| --- | --- | --- |
| `ms:sessionStarted` | Sessão criada, ainda sem conta. | `{ sessionId: "57", playerId: 3 }` |
| `ms:userAuthenticated` | Conta aprovada, à espera do mundo. | Sessão (como `Users.get`) |
| `ms:playerReady` | Conta aprovada, chave verificada, mundo carregado, quarentena libertada. | `{ playerId: 3, sessionId: "57", userId: "12" }` |
| `ms:playerEnteredGame` | `Players.enterGame` concluído (personagem escolhida). | `{ playerId: 3, userId: "12", sessionId: "57", characterId: "8", roles: ["player"], enteredAt: "2026-11-19T16:40:12.331Z" }` |
| `ms:playerLeftGame` | A sessão de um jogador em jogo terminou. | O mesmo que `ms:playerEnteredGame`, mais `reason: "disconnect"` |
| `ms:playerDied` | (0.10.0) Um jogador em jogo morreu. | O mesmo que `ms:playerEnteredGame` |
| `ms:playerRevived` | (0.10.0) Um jogador em jogo levantou-se: por `Players.revive` (`source: "revive"`, `health` dado) ou pelo respawn do jogo (`source: "game"`, `health: null`). | O mesmo que `ms:playerEnteredGame`, mais `health: 50, source: "revive"` |
| `ms:sessionEnded` | Sessão terminada (desligar, kick, ban, timeout, reinício). | `{ sessionId: "57", userId: "12", reason: "disconnect" }` |

```javascript
Events.on("ms:playerEnteredGame", ({ playerId, userId, characterId, roles }) => {
  if (!Core.Players.isInGame(playerId)) return;
  console.log(`jogador ${playerId} (conta ${userId}, personagem ${characterId}) entrou com os roles ${roles.join(", ")}`);
});
```
