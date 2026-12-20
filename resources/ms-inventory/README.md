# ms-inventory

Inventário do MagicSchoolRP, autoritativo no servidor. Versão **0.1.0**. Slots e peso, stashes, mochilas, drops no chão, gear, ferramentas e montadas (espelhados no inventário nativo do jogo), dar, revistar, uso de itens, modos de morte e comandos de administração.

> **Estado: nada do cliente, da página nem do servidor foi verificado em jogo**, exceto o spike da STORY-01.01 (ver `docs/ms-inventory-runtime-findings.md`). O código tem testes automáticos com adaptadores falsos (PGlite em PostgreSQL) e o smoke runtime arranca-o no `ArcaneMPServer.exe` real, mas sem nenhum cliente ligado. A checklist do que falta ver em jogo está no fim de `docs/ms-inventory-runtime-findings.md`, com a coluna "Resultado" vazia. Ver também [O que NÃO está verificado](#o-que-não-está-verificado).

- Plano: `docs/architecture-plan-ms-inventory.md` (secções 4.12 e 4.13 prevalecem sobre o texto anterior). Backlog: `docs/tickets-ms-inventory.md`. Referência interna: `docs/claude-reference/ms-inventory.md`.
- Dependências, por ordem: `ms-sql` -> `ms-core` -> `ms-character` -> `ms-inventory` (`resourceDependencies` do manifesto). O `ms-hud` é **opcional** (sem ele não há toasts nem o valor dos galeões no HUD, e o HUD não é escondido).
- Sem configuração de base de dados: toda a persistência passa pelo `ms-sql` (`Exports.get("ms-sql", "Sql")`). Só existem variáveis `MS_INVENTORY_*`.
- Todo o texto que o jogador vê é pt-PT; código, comentários e logs são em inglês.

## Camadas

Tudo é puro e recebe as dependências por injeção; só `server/main.js` e `server/game.js` tocam nos globais do ArcaneMP.

| Ficheiro | Papel |
|---|---|
| `server/config.js` | `.env` estrita (falha fechado com um código) |
| `server/items.js`, `data/items.js`, `data/native-map.js`, `data/stashes.js` | Definições estáticas, validadas no arranque |
| `server/container.js`, `rules.js` | Grelha de slots, empilhar, peso, metadata, durabilidade |
| `server/inventory.js` | Serviço: memória autoritativa, mutações atómicas síncronas, `rev`, abrir e fechar |
| `server/flush.js`, `database/*` | Gravação coalescida, modo degradado, schema por motor |
| `server/lifecycle.js`, `startup.js`, `catalogPayload.js` | Ciclo de vida do jogador, portas de arranque, payload do catálogo |
| `server/api.js`, `catalog.js`, `hooks.js`, `handlers.js`, `resources.js` | Export `Inventory` e registos por recurso |
| `server/use.js`, `give.js`, `search.js`, `drops.js`, `stashes.js`, `death.js`, `loot.js`, `mirror.js`, `commands.js` | Funcionalidades |
| `server/codes.js`, `messages.js`, `controller.js`, `routes.js`, `payloads.js` | Códigos, avisos, guarda dos eventos do cliente |
| `client/main.js`, `ui-src/` -> `client/ui/` | Script do cliente e página (CEF) |

## Ciclo de vida de um jogador e `prepare`

Estados de cada inventário de jogador: `preparing -> staged -> active -> closing -> closed`.

1. **`Inventory.prepare({ playerId, sessionId, characterId })`**: chamado só pelo ms-character 0.10.0, enquanto o lobby está em `applying` e antes de `ms:characterReady`. Exige a sessão ms-core viva e `Characters.confirmApplying(playerId, sessionId, characterId)` verdadeiro (nessa altura `getSelected` devolve `null` e `isPlaying` é `false`, por isso não servem). Qualquer outra coisa é `SESSION_MISMATCH` e nada é carregado. Carrega, ou cria com o kit inicial, o inventário `char:<characterId>` e devolve `{ ok: true, rows }` com as linhas do espelho nativo. É idempotente para a mesma sessão e o mesmo personagem. O jogador só fica **ativo** em `ms:characterReady`, não aqui.
2. **Ativação** (`ms:characterReady`, ou a ativação tardia): reverifica tudo (sessão ms-core viva e pronta, `isPlaying`, personagem selecionado), liga o jogador, envia `ms-inventory:catalog` e `ms-inventory:points`, dá ao HUD os galeões e emite `ms:inventoryReady { playerId, sessionId, characterId }`. Um jogador nunca preparado (o ms-inventory não estava pronto quando entrou) é preparado e ativado na mesma chamada.
3. **Ativação tardia**: no fim do arranque do recurso (também num `ensure ms-inventory` com jogadores em jogo) e a cada `ms-sql:ready`, percorre os jogadores em jogo sem inventário ativo e ativa-os; um jogador apanhado assim recebe uma vez o aviso «O teu inventário já está disponível.».
4. **Saída** (`ms:playerLeftGame`, desconexão, `ms:sessionEnded`, outro personagem no mesmo `playerId`): fecha a página, termina a revista e o espelho desse jogador, grava de imediato e só descarrega o inventário quando está limpo. Uma gravação falhada (base de dados em baixo) mantém-no em memória e repete com recuo de 1 a 30 s; um conflito de versão deixa-o só de leitura e em memória (nunca recarrega sozinho).
5. **Reutilização de `playerId`**: cada registo guarda `sessionId` e `characterId` e todos os `await` os reverificam.

Sem ms-inventory pronto (`isReady()` falso), o ms-character entra como sempre, sem inventário gerido: presente mas não pronto = `[]`, ausente = comportamento da 0.9.1 (ver `resources/ms-character/README.md`).

### Portas de arranque

O recurso regista o export `Inventory` logo no início e só depois lê a configuração. Três portas, por esta ordem:

1. As definições carregam e validam contra o `InventoryCatalog` real do jogo (`data/items.js`, `data/native-map.js`, `data/stashes.js`).
2. O **kit inicial** existe nas definições e cabe num inventário de jogador vazio.
3. As tabelas existem (`createTables` sob o lock do ms-sql). Esta é a única porta que depende da base de dados: nunca lança, repete em cada `ms-sql:ready` e o recurso fica "não pronto" até passar (uma base de dados em baixo no arranque não pára o recurso; a espera inicial por `awaitConnection` é de 10 s).

As portas 1 e 2 são determinísticas: uma falha pára o recurso, regista o código no log e o ms-character cai no comportamento sem inventário.

## Kit inicial (`MS_INVENTORY_STARTER_KIT`)

- JSON: lista de `{ "name", "count" }`, no máximo 16 entradas, `name` como `galleon`, `count` 1..999 999 999. Exemplo: `[{"name":"galleon","count":50}]`. Vazio = nada.
- Cada `name` tem de existir nas definições, senão o arranque falha com `STARTER_KIT_ITEM_UNKNOWN`.
- **O kit tem de caber** nos slots e no peso configurados (`MS_INVENTORY_PLAYER_SLOTS`, `MS_INVENTORY_PLAYER_WEIGHT`). O arranque aplica-o a um inventário vazio com as regras reais do contentor (empilhar, uma linha por unidade de gear, slots, peso), exatamente a mesma função que um personagem novo recebe; se não couber, o recurso pára com **`STARTER_KIT_DOES_NOT_FIT`**.
- Semeado no mesmo passo síncrono em que o inventário de um personagem novo é criado, por isso cada personagem o recebe uma só vez. Ignora os hooks `create`, o modo degradado e o registo de auditoria.
- A roupa inicial do jogo (`Back_014_Basic`, `Outfit_002_Basic`) **não é uma linha** do inventário nativo: um personagem só a volta a vestir se o kit der peças próprias. Por isso `data/items.js` traz `starting_robes` e `starting_uniform`, mas o kit vem **vazio** e escolhê-lo é do operador (não se sabe se esses dois ids são iguais para todas as casas).

## Catálogo de itens

`data/items.js` define os itens base; outros recursos juntam os seus com `Inventory.registerItems`. Uma definição inválida pára o recurso (código `ITEM_*` no log, sem valores). Campos (chaves desconhecidas são recusadas):

| Campo | Regra |
|---|---|
| `name` | `^[a-z][a-z0-9_]{0,47}$`. Itens de outros recursos: nome do recurso com `-` trocado por `_` e um `_` (`ms-shop` -> `ms_shop_scarf`) |
| `label` | 1..48 caracteres |
| `description` | opcional, até 400 caracteres |
| `weight` | gramas, 0..1 000 000 |
| `stack` | omissão `true`; gear é sempre `false` (única); contentores e itens com metadata nunca empilham |
| `kind` | `item` (omissão), `currency` (só `galleon`), `gear`, `tool`, `mount`, `container` |
| `image` | `^[a-z0-9_-]{1,64}\.(webp\|png\|svg)$`, omissão `<name>.webp`. **SVG é uma `image` válida** (é um ficheiro estático sob a CSP `'self'`). Os ícones de produção são fornecidos pelo utilizador, não por este backlog; sem o ficheiro a página mostra o placeholder |
| `usable`, `consume` | `usable` omissão `false`; `consume` 0..999 999 999 (0..1 se não empilha) |
| `cooldownMs`, `useTimeMs` | 0..3 600 000 e 0..30 000 |
| `durability` | `{ degradePerUse 1..100, decayMinutes 1..525 600, removeWhenBroken }` |
| `keepOnDeath` | omissão `false` |
| `rarity` | `common`, `uncommon`, `rare`, `legendary` |
| `native` | obrigatório em `gear` (`{ itemId, slot }`), `tool` e `mount` (`{ itemId }`); verificado contra o `InventoryCatalog` e o `kind` tem de coincidir; proibido nos outros tipos |
| `container` | obrigatório em `container`: `{ slots 1..100, maxWeight 1..2 147 483 647, allow?, deny? }` (até 100 nomes cada) |
| `actions` | até 8 `{ id, label }` do menu de contexto, tratadas por `registerAction` |
| `hooded` | só gear, omissão `false`: o catálogo do jogo não tem flag de capuz, por isso a definição declara-o. **Nenhum item de `data/items.js` o declara** (quais as peças com capuz não foi isolado em jogo) |

O payload `ms-inventory:catalog` leva, por item, `name, label, description?, weight, stack, kind, image, usable, actions, gearSlot?, hooded?, rarity?`, mais `openKey`, `distances { interact, give, search }` (cm, todos iguais a `MS_INVENTORY_INTERACT_DISTANCE`), `hash` e, por jogador, `house?` (a casa do personagem, só se for uma `House` conhecida; `Unaffiliated` usa a variante Gryffindor dos ícones). **Não leva `openKeyLabel`**: o script do cliente deriva-o de `Key.getLabel(openKey)` (o `parseCatalog` do cliente rejeita chaves desconhecidas e ignoraria o catálogo todo). Nunca leva identidades. O limite é 2048 itens (o do cliente); o resto fica de fora com um aviso.

### Ícones (`build:icons`) e `sharp`

- `npm.cmd run build:ui --prefix resources/ms-inventory` regenera `client/ui/` (nunca editar à mão) e **não** chama `build:icons`.
- `npm.cmd run build:icons --prefix resources/ms-inventory [-- --source <pasta>]` converte para WebP minúsculo, em `ui-src/public/items/`, só os ícones de gear que `data/items.js` refere. A fonte é **opcional**: sem `--source` usa `UI_Refs/Gear` na raiz do repositório (só é lida; nenhum ficheiro de saída é apagado). Cada desenho precisa dos 8 PNG `UI_T_GA_<Slot>_<NNN>_<F|M>_<Casa>.png` e dá `ga_<slot>_<nnn>_<f|m>_<casa>.webp` em minúsculas.
- `sharp` é uma **dependência de desenvolvimento do `ui-src`**, instalada com `npm.cmd ci --prefix resources/ms-inventory/ui-src`, e só é carregada quando há algo para converter. **Hoje `build:icons` escreve 0 ícones**: nenhum item de `data/items.js` usa um desenho de gear (`ga_<slot>_<nnn>.webp`).
- A v1 usa a variante `m` para todos os personagens (o ms-character dá a casa mas não o género).

## Configuração (`.env`)

Copiar `.env.example` para `.env` (ignorado pelo git; carregado relativamente a `server/config.js`; as variáveis de ambiente do processo têm prioridade). Todas são opcionais: vazio ou em branco = valor por omissão. São inteiros decimais simples (sem sinal, decimais nem expoente). Um valor inválido pára o recurso com o código indicado e o log nunca mostra o valor.

| Variável | Omissão | Limites | Código de erro |
|---|---|---|---|
| `MS_INVENTORY_PLAYER_SLOTS` | 50 | 10..100 | `PLAYER_SLOTS_INVALID` |
| `MS_INVENTORY_PLAYER_WEIGHT` | 30000 | 1..2 147 483 647 (gramas) | `PLAYER_WEIGHT_INVALID` |
| `MS_INVENTORY_DROP_TTL_MINUTES` | 60 | 1..10080 | `DROP_TTL_INVALID` |
| `MS_INVENTORY_DROP_MAX` | 300 | 10..2000 | `DROP_MAX_INVALID` |
| `MS_INVENTORY_DROP_PLAYER_MAX` | 10 | 1..100 | `DROP_PLAYER_MAX_INVALID` |
| `MS_INVENTORY_DROP_MODEL` | mesh 52 (abaixo) | caminho de asset, até 256 caracteres, sem caracteres de controlo | `DROP_MODEL_INVALID` |
| `MS_INVENTORY_DEATH_MODE` | `none` | `none`, `galleons`, `all` | `DEATH_MODE_INVALID` |
| `MS_INVENTORY_STARTER_KIT` | vazio | ver acima | `STARTER_KIT_INVALID`, `STARTER_KIT_ITEM_UNKNOWN`, `STARTER_KIT_DOES_NOT_FIT` |
| `MS_INVENTORY_INTERACT_DISTANCE` | 300 | 100..1000 (cm) | `INTERACT_DISTANCE_INVALID` |
| `MS_INVENTORY_LOG_RETENTION_DAYS` | 90 | 7..3650 | `LOG_RETENTION_INVALID` |
| `MS_INVENTORY_OPEN_KEY` | `i` | `b c f g h i j k n o t u v x y z`, `f5` a `f8`, `numpad0` a `numpad9` | `KEY_INVALID`, `KEY_RESERVED` |

Outro código: `ENV_FILE_UNREADABLE` (o `.env` existe mas não se lê).

- **Tecla de abrir**: as letras são as que o spike mostrou livres (o jogo ignorou-as enquanto `Key.bind` disparava). `m` e `p` (o jogo reage), `1` a `4`, `f1` a `f4` e `f9` a `f12` são reservadas (`KEY_RESERVED`). `a d e l q r s w` e as teclas que o spike não premiu não são aceites até serem testadas. `f`, `g`, `c` e `v` têm função contextual perto de objetos: validar em jogo.
- **Mesh dos drops**: omissão `/Game/Environment/Hogwarts/Meshes/Props/SM_HW_DAO_JewelryBox_A.SM_HW_DAO_JewelryBox_A` (catálogo 52, 85 caracteres). O servidor só valida a forma do caminho; não sabe se o jogo o consegue carregar.
- **Limites do guarda de eventos** (`burst` 10, recarga 500 ms por jogador) são fixos no código, não são variáveis.
- A **base de dados** não se configura aqui: `resources/ms-sql/.env` (`docs/MS_SQL.md`). Sem `MS_SQL_URL` o ms-sql nunca fica pronto e o ms-inventory também não.

## `Inventory.isReady()`

`true` só quando o serviço está operacional (definições válidas, kit verificado, tabelas criadas, flush ligado) **e** `Sql.isReady()` é verdadeiro **neste momento**. Durante uma falha do ms-sql passa a `false`, o que faz o ms-character seguir o caminho "presente mas não pronto". As leituras e a página aberta continuam a funcionar nessa altura; as mutações respondem `DATABASE_UNAVAILABLE` (modo degradado, ninguém é expulso). Os registos (`registerItems`, `registerHook`, ...) funcionam mesmo antes de estar pronto.

## O export `Inventory`

`Exports.get("ms-inventory", "Inventory")`, só no servidor. Resolver de forma preguiçosa a cada uso (um `ensure ms-inventory` não deixa referências velhas). O objeto é congelado e **nenhum membro lança ou rejeita**: devolve `{ ok: true, ... }` ou `{ ok: false, code }` com um código de serviço. Tipos em `types/inventory.d.ts`.

| Membro | O que faz |
|---|---|
| `version`, `isReady()` | ver acima |
| `items()`, `getItem(name)` | definições congeladas (`UNKNOWN_ITEM` se faltar) |
| `registerItems(resource, definitions)` | 1..256 por chamada, 512 por recurso; nomes com o prefixo do recurso; uma má definição não regista nenhuma. Saem do catálogo quando o recurso pára (as linhas guardadas ficam como órfãs) |
| `registerUse(resource, name, handler)` | um handler de uso por item; assíncrono permitido. O custo (unidades ou desgaste) é pago antes de o handler correr e devolvido só se este responder que não teve efeito (resposta diferente de `true` ou falha); o slot fica bloqueado até o handler responder, com 10 s de limite para o jogador. O handler tem de ser idempotente e nunca aplicar o efeito e responder outra coisa que não `true` |
| `registerAction(resource, name, actionId, handler)` | um handler por item e ação |
| `registerHook(resource, event, handler, filter?)` | hooks síncronos de veto, até 64 por recurso; devolve `{ id }` |
| `registerStash(resource, definition)` | regista uma stash (ver abaixo); funciona também antes de estar pronto, como o catálogo |
| `openInventory(playerId, key)` | abre a stash `stash:<id>` ao jogador, sem verificar distância mas com as regras de acesso |
| `addItem`, `removeItem` | `target` é um `playerId` (personagem em jogo com o inventário carregado) ou a chave de uma stash, mochila ou drop; hook `create` / `remove`; `metadata` e `slot` opcionais |
| `setMetadata`, `setDurability` | metadata de uma unidade (regras do plano 3.4); durabilidade 0..100 |
| `canCarry`, `count`, `search`, `getSlot` | leituras (cópias; `canCarry` devolve a recusa `NO_SPACE`/`TOO_HEAVY` como `{ ok: false, code }`) |
| `getGalleons(playerId)` | síncrono, unidades do item `galleon` |
| `prepare(...)` | reservado ao ms-character (ver ciclo de vida) |

- **Hooks**: eventos `move`, `create`, `remove`, `use`, `give`, `drop`, `open`, `equip`; filtro `{ items?, inventories? }`. Só um `false` explícito veta (`VETOED`); uma exceção ou uma `Promise` também vetam (uma resposta assíncrona chegaria depois da mudança); o primeiro veto pára a cadeia; o contexto é uma cópia congelada sem metadata; uma mutação chamada de dentro de um hook responde `BUSY`.
- **Stashes**: `data/stashes.js` (vazio por omissão: pôr uma exige coordenadas reais do mundo) e `registerStash`. Campos: `id` (slug), `label`, `slots` 1..100, `maxWeight`, `personal`, `coords? { x, y, z, areaId, virtualWorld? }`, `radius?` (cm, omissão 200, só com `coords`), `roles?`, `houses?`. **Regra do prefixo do id**: em `registerStash`, o id começa com o nome do recurso (com `-` trocado por `_`) e um `_` (`ms-housing` -> `ms_housing_<algo>`); no máximo 256 por recurso, sem repetidos. A stash sai quando o recurso pára; o conteúdo fica na base de dados. Chaves: `stash:<id>`, ou `stash:<id>:char:<characterId>` se for `personal`. Sem `coords` só se abre por `openInventory`. Acesso: **qualquer um** de `roles` (os do ms-core), `houses` (a casa do personagem) ou a permissão `inventory.admin`; sem `roles` nem `houses` está aberta a todos no alcance.
- **Pontos**: `ms-inventory:points` leva os pontos dos drops **e das stashes** com `coords` (sem conteúdo). O cliente substitui a lista inteira de cada vez.
- **Varredura de inatividade**: uma stash, mochila ou drop sem espectadores nem bloqueios há 5 minutos e sem alterações por gravar sai da memória. Corre de **60 em 60 segundos** (antes de a STORY-04.12 nunca era agendada).
- **Remoção por recurso**: quando outro recurso pára, saem os seus itens, hooks, handlers de uso, ações e stashes.

### Códigos de serviço e códigos da página

`server/codes.js` é o único sítio que converte códigos de serviço (os do servidor e da API) nos códigos que a página recebe. Um código fora da tabela nunca chega ao cliente: vira `INTERNAL_ERROR`. O texto pt-PT dos códigos da página é da própria página; `server/messages.js` só tem os avisos que o servidor envia por si (chat ou toast).

| Código da página | Códigos de serviço |
|---|---|
| `OFFLINE` | `NOT_READY`, `DATABASE_UNAVAILABLE` |
| `STALE` | `SLOT_LOCKED`, `REVISION_CONFLICT` |
| `WEIGHT` | `TOO_HEAVY` |
| `CLOSED` | `ACCESS_DENIED`, `TOO_FAR` |
| `BROKEN` | `ITEM_BROKEN` |
| iguais ao de serviço | `INVALID_INPUT`, `UNKNOWN_ITEM`, `UNKNOWN_INVENTORY`, `NO_SPACE`, `INSUFFICIENT_COUNT`, `VETOED`, `ITEM_NOT_USABLE`, `COOLDOWN`, `CONTAINER_NESTING`, `RATE_LIMITED`, `SESSION_MISMATCH`, `INTERNAL_ERROR`, `WRONG_SLOT`, `BUSY`, `TARGET_GONE`, `NO_TARGET`, `AMBIGUOUS_TARGET`, `TARGET_CHANGED`, `ALREADY_SEARCHED`, `BEING_SEARCHED`, `DEAD` |

Fim de um uso com duração (`ms-inventory:use:ended { reqId, state, code }`): `OK` (feito), `user` (cancelado pelo jogador), `DEAD`, `MOVED`, `CHANGED`, `CLOSED`.

## Eventos

Cliente para servidor (`Events.emitServer`; todos passam pelo guarda: limite por jogador, sessão pronta com personagem em jogo, recurso pronto; `ms-inventory:close` nunca é limitado nem recusado, para a página fechada devolver sempre o HUD). Cada pedido leva `reqId` (texto, 1..24 caracteres) e o servidor responde com `ms-inventory:result`.

| Evento | Payload |
|---|---|
| `ms-inventory:open`, `:close`, `:secondary:close`, `:search:end` | `{}` |
| `ms-inventory:move` | `{ reqId, from: { inv, slot }, to: { inv, slot }, count, rev, toRev? }` (`inv` = `player`, `secondary` ou `equipment`; o equipamento usa os seis nomes de slot) |
| `ms-inventory:use` / `:use:cancel` | `{ reqId, slot, rev }` / `{ reqId }` |
| `ms-inventory:give:peek` / `:give` | `{ reqId }` / `{ reqId, slot, count, token, rev }` |
| `ms-inventory:action` | `{ reqId, slot, actionId, rev }` |
| `ms-inventory:container:open` | `{ reqId, slot, rev }`: «Abrir» numa mochila da própria grelha |
| `ms-inventory:drop` | `{ reqId, slot, count, rev }`: «Largar» da própria grelha enquanto o secundário **não** é o Chão (uma stash, uma mochila ou uma revista), porque o `move` não consegue nomear o destino; cria um drop novo e o painel fica como está |
| `ms-inventory:search:answer` | `{ requestId, accept }` |
| `ms-inventory:drop:spawnfailed` | `{ key }`, enviado pelo script do cliente uma vez por execução (sem `reqId`, nunca tem resposta). O servidor só o aceita de um jogador com inventário ativo, vivo e não revistado, para um drop vivo a menos de `MS_INVENTORY_INTERACT_DISTANCE` dele, no máximo um em 5 s por jogador; qualquer outra chave é ignorada sem resposta nem log. O único efeito é `drops.reportSpawnFailure`: uma linha de erro por drop e a marca em memória; o drop e os itens ficam como estão |

O cliente nunca nomeia itens, metadata, coordenadas nem identidades: cada campo é um id, um inteiro ou um slot.

Servidor para cliente (`player.emit`, sempre uma string JSON): `ms-inventory:catalog`, `:opened`, `:update`, `:result`, `:use:ended`, `:closed { reason }`, `:offline { value }`, `:received { name, count }`, `:points`, `:search:prompt { requestId, ms }`, `:search:cancel { requestId }`, `:search:searched { active, reason? }`, `:search:outcome { reason }` e `:hood { up }`. Nada do que vai para um cliente carrega o id, a sessão, o personagem ou o nome de outro jogador.

### Alterações ao contrato da página ratificadas pelo utilizador

Estas alterações à lista do plano 4.3 estão em `ui-src/src/contract.js`, em `client/main.js` e em `types/inventory.d.ts`:

- `offline { value }`: a base de dados está indisponível (só leitura) ou voltou. Enviado depois de `opened` quando está degradada e a cada mudança com a página aberta; `closed` repõe-no. A página mostra um banner.
- `received { name, count }`: unidades que outro jogador deu com o inventário aberto (o HUD está escondido, logo não há toast); o rodapé diz «Recebeste ...». Sem identidade.
- Mensagem da página `open {}`: o «Tentar de novo» do banner; o servidor responde a um inventário aberto com um `opened` novo (e `offline` outra vez enquanto estiver degradado).
- O fecho do secundário **não tem mensagem própria**: a página dá o secundário por fechado quando um `move` que lhe toca responde `result` com `CLOSED`, até ao `opened` seguinte.
- `search:cancel { requestId }` também no caso de um aceite falhado (o servidor retira o pedido de consentimento por expiração, saída do revistador, distância, morte, ou um aceite que falhou do lado dele); o cartão de consentimento fecha.
- Também fora da lista do plano 4.3: `container:open` e `drop` (rotas novas da STORY-04.12), `failed` (a página avisa o script de uma falha; só local), `hood { up }` e `hoodResult { ok, up }` (só locais, ver o capuz abaixo), `closed` enviado depois de **todos** os fechos, e o `objectId` opcional nos pontos de drops.

### Eventos do servidor para outros recursos (`Events.emit`)

`ms:inventoryReady { playerId, sessionId, characterId }`, `ms:inventoryOpened { playerId, sessionId, characterId, secondary }`, `ms:inventoryClosed { playerId, sessionId, characterId, secondary, reason }`, `ms:itemUsed { playerId, sessionId, characterId, name, slot, metadata }` e `ms:inventorySearch { searcherId, targetId, mode, phase }`. O ms-inventory escuta `ms:characterReady`, `ms:playerLeftGame`, `ms:hudReady`, `ms:sessionEnded`, `ms:playerDied`, `ms-sql:ready`, `ms-sql:down` e os eventos nativos `playerInventoryUpdated`, `playerInventoryChanged` e `playerInventoryNativeDelta`.

## Comandos (ms-core `Commands`)

Registados quando o recurso arranca e outra vez quando o ms-core reinicia. Sem o export `Commands` o inventário funciona na mesma, só faltam os comandos.

| Comando | Quem | O que faz |
|---|---|---|
| `/giveitem <playerId> <item> [count]` | `inventory.admin` | cria o item no inventário do alvo (log `admin_give`) |
| `/removeitem <playerId> <item> [count]` | `inventory.admin` | retira (um item órfão também se pode retirar; `admin_remove`) |
| `/clearinv <playerId>` | `inventory.admin` | esvazia a grelha do alvo num só passo atómico; o gear vestido não é tocado (`admin_clear`) |
| `/viewinv <playerId>` | `inventory.admin` | mostra o inventário do alvo como secundário editável do admin, sem verificar distância (`admin_view`) |
| `/revistar` | qualquer jogador | revista o jogador mais próximo |

Cada comando de administração volta a perguntar a permissão ao ms-core antes de agir; a linha de auditoria entra na mesma transação do estado que descreve. A revista tem duas vias, decididas no servidor a cada início: **consentimento** (pedido de 15 s ao alvo mais próximo) ou a permissão **`inventory.search`** (a role `moderator` do ms-core 0.11.1 tem-na): abre logo e o alvo só vê o banner. Termina quando o revistador fecha, a mais de 500 cm, ou por morte, saída ou fim de sessão; o alvo não a pode terminar. Enquanto está ativa, o jogador revistado fica bloqueado (`BEING_SEARCHED`), e um jogador morto também (`DEAD`).

## Regras derivadas do spike (plano 4.13)

- **Seis slots de gear**: `Back`, `Face`, `Hand`, `Head`, `Neck`, `Outfit`. Não existem slots Extra.
- **O gear é único** (cada `give` cria uma linha nova, nunca empilha) e **conduz-se por `player.gear`**, nunca por `inventory.remove`: remover uma linha vestida não despe a peça. Vestir = `gear.unequip` da peça antiga **primeiro** e só depois o `give` com `equipped: true` (dar para um slot ocupado falha o acerto com `NATIVE_APPLY_FAILED`). Despir = `gear.unequip`; a linha fica com `equipped: false` e o relato chega ~1 s depois. O `UNEQUIP_WAIT_MS` de 5000 ms em `mirror.js` é uma escolha não verificada.
- **Equipar só `player` -> `equipment`, desequipar só o inverso**; qualquer outra rota é `WRONG_SLOT`.
- **Capuz**: é um estado global do personagem (`LocalPlayer.setHood` alterna todas as peças vestidas), por isso é só do cliente: o botão da página chama `LocalPlayer.setHood` e o jogo relata o novo estado ao servidor. O campo `hooded` da definição diz que peças têm capuz e o botão só aparece com uma vestida. `give` com `hoodUp: true` não é fiável: o capuz guardado é reaplicado pedindo ao cliente (`ms-inventory:hood { up }`) depois de vestir.
- **`appearanceOverride`** é só guardado e restaurado (a linha leva o campo e sobrevive ao relogin); o efeito visual não foi confirmado e o servidor não o escolhe.
- **Loot nativo**: `adoptNative` só funciona de forma **síncrona dentro do handler** de `playerInventoryNativeDelta` (o jogo descarta o que não foi adotado em ~250 ms) e **sem allowlist o jogo adota tudo**, por isso a adoção **usa sempre uma allowlist** vinda de `data/native-map.js`. A chave de idempotência inclui jogador, sessão e `adoptionId` (que se repete entre sessões). Itens sem entrada no mapa (por exemplo `BroomDarkWizard1`) nunca são adotados. **`data/native-map.js` está vazio**, por isso **nenhum loot nativo é adotado** até o operador mapear itens (`{ nativeId, item, ratio?, maxPerDelta?, maxPerSession }`, verificados no arranque; `maxPerDelta` tem por omissão 1 e `maxPerSession` é **obrigatório**: uma quota por sessão e por item, sem valor por omissão, com um número inteiro entre `maxPerDelta` e 999999999. Uma entrada sem `maxPerSession` válido falha o arranque com `NATIVE_MAP_MAX_PER_SESSION_INVALID` e nunca é adotada). Cada adoção grava uma linha `loot_adopt`, e a passagem de loot para drop do sistema fica limitada a uma por personagem a cada 3 s.
- **Drops**: mesh `SM_HW_DAO_JewelryBox_A` (catálogo 52) criado a **`z` do jogador menos 90 cm** com `physics` e `gravity` ligados (sem o desvio flutua); a posição guardada é a assente quando se conhece. `streamRange` descarrega muito para lá do valor nominal, por isso não serve de limite: o objeto leva `drawDistance` 3000 e **`MS_INVENTORY_DROP_MAX` é o limite de carga**. O aviso de apanhar é o `promptText` do próprio objeto (`[<TECLA>] Pertences no chão`, construído com a tecla configurada); o cliente não mostra `Hud.showPrompt` para drops. Drops de sistema (morte, loot sem espaço, itens que não cabem) ficam isentos da cadência de 3 s por jogador e de `MS_INVENTORY_DROP_MAX`: nenhum item se perde em silêncio; só se recusam com a base de dados em baixo.
- **Tecla de abrir**: lista estreitada acima. O `Key.bind` só serve para **abrir**; com a página focada ele não dispara e é a página que fecha. **A página lê `event.key`** (o `code` chega vazio).
- **CEF**: CSP `'self'`; só CSSOM (`style.setProperty`, `translate`, `scale`); nunca `style=""`, `<style>` injetado nem `setAttribute("style")`.
- **Código de cliente que chame `mount()`** (de uma montada) **tem de verificar `mounted` depois**, nunca assumir que montou: o `mount()` repetido devolve `false` e o estado só assenta milissegundos depois.
- **Roupa inicial**: não é uma linha; o kit inicial tem de dar peças próprias se se quiser que o jogador a volte a vestir.

## Base de dados

Tabelas `ms_inventories` (todos os inventários: `char:<id>`, `stash:...`, `container:<uuid>`, `drop:<uuid>`; versão otimista por linha) e `ms_inventory_log` (auditoria, sem chaves estrangeiras de propósito). Esquema por motor em `server/database/schema.postgres.js` e `schema.mysql.js`, sob `Sql.withLock`, sem migrações. Requer a tabela `ms_characters` do ms-character no mesmo schema.

- **Flush**: coalescido (1 s), numa só transação com o log do mesmo instante. Falha = modo degradado (mutações recusadas, leituras e página aberta continuam). Conflito de versão = o inventário fica só de leitura (`REVISION_CONFLICT`, página `STALE`), sem recarregar. Gravação final ao sair e ao parar o recurso.
- **Registo de auditoria**: ações `admin_give`, `admin_remove`, `admin_clear`, `admin_view`, `admin_move`, `search_start`, `search_end`, `search_take`, `search_put`, `death_drop`, `drop_expired`, `loot_adopt` e `gear_stats`.

## Limitações conhecidas do código (ver os pontos em aberto)

- **Limpeza do log de auditoria (STORY-04.19)**: `server/retention.js` chama `repository.purgeLog(MS_INVENTORY_LOG_RETENTION_DAYS)` uma vez quando as tabelas ficam prontas e depois de 6 em 6 horas, só com a base de dados gravável; uma falha é registada (limitada a uma por hora) e tentada no tick seguinte. Só testada com falsos e PGlite: não verificada em MySQL/MariaDB nem no jogo.
- **`ms-inventory:drop:spawnfailed` (STORY-04.19)** tem agora rota no servidor (ver a tabela de eventos). Só testada com falsos: um mesh que não carrega no jogo ainda não foi visto a produzir a linha de erro.
- Os limites que a STORY-04.03 inventou (64 hooks por recurso, 256 itens por `registerItems`, 512 por recurso, 256 handlers) esperam ratificação.

## O que NÃO está verificado

**Verificado em jogo** (2026-12-20, um só jogador, relato sem log anexo): sair e voltar a entrar, `/giveitem me …`, abrir o inventário com `I`, mover e dividir pilhas, equipar e desequipar, largar no chão e apanhar, e os itens manterem-se depois de voltar a entrar.

**Não está verificado em jogo** tudo o resto. Em particular: **dar e `/revistar`** (precisam de um segundo jogador), os restantes caminhos do script do cliente e da página (não há runner de testes de UI), a ordem real de `ms:characterReady` / `ms:hudReady` / `ms:inventoryReady`, o tamanho máximo de `player.emit` com um catálogo grande, `Exports.get` entre recursos com funções, o formato real do `InventoryCatalog`, o espelho nativo (Loom real, `appearanceOverride`, dar para slot ocupado sem esperar, forma do callback de `give`, escrita de `identified`), a adoção de loot nativo (baú e planta reais, tempo e `result.item`, se um `remove` limpa a linha adotada, se o objeto do evento é o de `PlayerManager.getById`), os drops (física sem ninguém por perto, `-90` sem física, sobreviver a um reinício, `streamRange` contra `drawDistance`, `promptText`), as teclas não premidas no spike, `Escape` sem página aberta, o menu ESC do ms-core, os `Points` do cliente, os 24 estados de slot, a árvore de acessibilidade das linhas da grelha (`display: contents`) e `types/inventory.d.ts` (nunca compilado com `tsc`).

**Também não correram** as suites contra **MySQL e MariaDB** (precisam de `MS_SQL_TEST_MYSQL_URL` / `MS_SQL_TEST_MARIADB_URL` para bases descartáveis do perfil `sql-matrix`). O repositório, o flush e o resto só foram vistos em PostgreSQL (PGlite).

A lista completa, linha a linha e com o resultado (quase todo por preencher), está em `docs/ms-inventory-runtime-findings.md` (secção "Checklist em jogo do ms-inventory").

### Pontos em aberto (ninguém os decidiu; passam pelo Plan Change Protocol)

Hoje mantêm o comportamento descrito. Ver `docs/handoff-ms-inventory-dev.md`, secção 5:

- Uma violação de `allow`/`deny` de um contentor devia ter código próprio em vez de `VETOED`?
- Um item órfão pode reordenar-se dentro do próprio inventário (hoje não)?
- Itens com decaimento: empilhar apesar de `createdAt` diferente?
- Metadata numa pilha com mais de uma unidade: permitir separando uma unidade (hoje recusado)?
- Um movimento entre inventários só verifica o `rev` da origem (o `toRev` é opcional): um «mover para vazio» pode virar fusão ou troca.
- Transações de vários passos (mortes e drops): só um `move` é atómico, além de `transaction`, que é interna.
- Equipar ou desequipar para um secundário é recusado com `WRONG_SLOT`.
- Modo degradado contra adoção de loot: o ruling 4.13-13 diz que adota e grava depois, mas o gate degradado recusa o `add`.
- Conflito de versão: confirmar "só leitura sem recarregar", a política ao sair e se merece código e mensagem próprios (hoje mostra o texto de "sem ligação").
- `flush.log` e `markDeleted` para drops esvaziados; a API `Inventory` não tem remoção de hooks, o contexto de `create`/`remove` não leva `playerId` nem metadata, a reserva de prefixo não identifica o chamador (aceitável só se todos os recursos forem de confiança) e a API nunca carrega o inventário de um jogador.
- Retry de saída: um inventário a sair com espectador preso ou slot bloqueado repete a cada 30 s sem teto.

## Testes e verificações

```powershell
npm.cmd ci --prefix resources/ms-sql                 # o ms-inventory arranca e testa-se contra o ms-sql
npm.cmd test --prefix resources/ms-inventory         # node:test em série; PostgreSQL (PGlite) por omissão
npm.cmd run check:ui --prefix resources/ms-inventory       # fontes e contratos da página
npm.cmd run check:ui:dist --prefix resources/ms-inventory  # idem, mais o resultado de build
npm.cmd ci --prefix resources/ms-inventory/ui-src          # só para build:ui, dev:ui e build:icons (inclui o sharp)
npm.cmd run build:ui --prefix resources/ms-inventory       # regenera client/ui (nunca editar à mão)
node resources/ms-core/tools/smoke-runtime.js              # arranca o servidor real, também com o ms-inventory
```

Os testes não tocam na base de dados real: usam um PGlite em processo, ligado pelo `createSql` real do ms-sql. MySQL e MariaDB só correm com os URLs de teste descartáveis (ver o `CLAUDE.md` da raiz). O smoke runtime verifica que o ms-inventory arranca na ordem das dependências, regista o export `Inventory`, carrega as definições contra o `InventoryCatalog` real, cria as tabelas e responde `isReady() === true`; não liga nenhum jogador.
