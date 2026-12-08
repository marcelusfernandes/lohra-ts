# Supervisão em voo: `workflow_steer`, `workflow_leaf_read`, pivô de rota

Épico #421 (M10 "Supervisão em voo"), dez sub-issues mergeadas em
`main` — três ferramentas/capacidades que deixam um operador (ou o próprio
agente que orquestra) intervir num `run_workflow` já em execução, sem
esperar ele falhar ou pausar sozinho. A M10 foi seguida pela milestone 14
de consertos pós-revisão (#440, #444–#452, #457), que corrigiu achados dos
revisores sem mudar a forma das três capacidades, e pela milestone 11 "Rotas,
cache e artefatos" (épico #458, #459-#464), que estendeu o pivô de rota com
um envelope pré-autorizado pelo operador e um canal automático, acrescentou
`workflow_preview` (dry-run de resume) e o manifesto de artefatos por run, e
ligou em produção o loader de templates que o pivô de sub-workflow (S6 do
M10) já preparava. Este documento é o resumo operacional; o comportamento
medido e a doutrina de cada decisão estão nas notas em `docs/decisions/`
linkadas abaixo, e o vocabulário do ledger (`leaf.steered`, o 5º
`pause_reason`, `node.rerouted`, `cache.missed`/`cache.replayed`) está em
[`docs/workflow-audit.md`](workflow-audit.md).

## Acompanhar uma execução

A primeira coluna de `lohra workflow list` e `lohra workflow watch` mostra o
`run_id` completo. Copie esse valor para `lohra workflow audit <run_id>` e
use o mesmo `--profile` da execução. A consulta exige o ID exato.

```bash
lohra workflow list --profile ensaio
lohra workflow watch RUN_ID --profile ensaio
lohra workflow audit RUN_ID --profile ensaio
```

Substitua `RUN_ID` pelo valor copiado. Em uma execução com três nós, o
plano já pode mostrar `0/3 nodes` antes do primeiro resultado. Se o plano
ainda estiver pendente, aparece `nodes pending`. O progresso pode avançar
antes da consolidação do gasto.

| Texto em `list` e `watch` | Interpretação                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `tokens pending`          | O trecho em execução ainda não tem total consolidado nem saldo positivo anterior.                   |
| `partial 120 tok`         | O trecho retomado traz 120 tokens de trechos anteriores. Aguarde a consolidação para saber o total. |
| `0 tok`                   | Há um registro de gasto com zero confirmado após o trecho.                                          |
| `tokens unavailable`      | Falta o registro de gasto após o trecho.                                                            |

O contador `tool_call_count` de cada sessão soma uma chamada por entrada
em `tool_calls` do assistente, inclusive chamadas pendentes ou que terminam
em erro. Respostas de ferramentas e compactação preservam o total. Sessões
antigas mantêm o valor gravado, sem recontagem retroativa. Cada agente tem
sua própria sessão. A auditoria também registra outros eventos, como o
início de um nó.

## `workflow_steer` — mensagem ao vivo para um leaf em execução (#424, M10-S3)

Entrega uma mensagem de operador ao próximo turno de um leaf que já está
rodando, sem esperar ele falhar ou fazer uma pergunta. Nomeia o leaf com
EXATAMENTE UM de `node_id` (resolvido contra os leaves vivos do run agora —
nunca um já terminado) ou `sub_id` (de um evento `leaf.started` em
`workflow_audit`, para desambiguar um fan-out com mais de um leaf vivo no
mesmo nó). `run_id` inexistente, `node_id` sem leaf vivo, `sub_id` que não é
leaf vivo deste run, `node_id` ambíguo (mais de um leaf vivo no mesmo nó),
**janela de resolução truncada** (resolver um `node_id` pagina o ledger até
`has_more: false`, com teto em `MAX_RESOLUTION_EVENTS = 2_000` — acima
disso, erro nomeado "window truncated" em vez de um falso "sem leaf vivo";
`sub_id` resolve por um filtro EXATO no ledger e nunca lê essa janela,
imune ao teto; #445), ou **o runtime do run não expor `steerOutcome`**
(todo `ChildRuntime` anterior a `OrchestrationChildRuntime`, ou um double
de teste que só implementa `steer`; #450) voltam como erro nomeado, nunca um
no-op silencioso (`src/workflow/steer-tool.ts:245-251,253-277,307-308,310`).
A janela de resolução (`pagedSubIds`) também falha fechado quando o próprio
repositório devolve uma página que se diz incompleta (`has_more: true`) mas
não avança `next_after_seq` — `truncated: true`, nunca "sem leaf vivo" para
uma leitura que não terminou (#477).

- **Teto por leaf**: `MAX_PENDING_STEERS_PER_LEAF = 10`
  (`src/orchestration/core.ts:26`) — acima disso, `core.steer` recusa com
  `refused: "steer_cap"` em vez de enfileirar mais um texto que o leaf talvez
  nunca leia (`core.ts:320-326`); `workflow_steer` traduz isso num erro
  nomeado citando o teto (`steer-tool.ts:63,313`).
- **A mensagem nunca vai ao ledger** — só o tamanho: `leaf.steered`
  (`docs/workflow-audit.md`) carrega `payload.message_chars`, nunca o texto
  (`audit-runtime.ts:344-353`, dentro de `deliverSteer`,
  `audit-runtime.ts:332-356`). `payload.source` é `"operator"` para todo
  steer que passa por esta tool (`steer-tool.ts:310`, 4º argumento de
  `runtime.steerOutcome`) — distinto de `"engine"`, o steer interno de
  retry de schema (`engine.ts:296-312`). **`leaf.steered` só é gravado
  quando o core aceita o steer** (#444) — `queued: true` (enfileirado) ou
  a ressurreição `{queued: false}` sem `refused` (novo turno, inclusive o
  retry de schema pós-terminal acima); nunca para `refused: "steer_cap"`
  nem para um `sub_id` terminal/desconhecido (`outcome === null`) —
  `audit-runtime.ts:344` (`outcome.refused === undefined`) é a guarda.
- Resolve a identidade causal do leaf com `runtime.causalSnapshot`
  (`orchestration-runtime.ts:226`, exposto por `AuditedChildRuntime` desde
  #422/M10-S1) — sem isso, não haveria como gravar `leaf.steered` com a
  identidade certa para um steer que chega de fora do engine.

## `workflow_leaf_read` — ler os turnos já assentados de um leaf vivo (#425, M10-S4)

Lê os turnos que um leaf ainda rodando já COMMITOU — nunca o turno em voo,
que só é gravado ao final (`src/conversation/runtime.ts:712-719`,
`commitTurn`; comentário em `src/workflow/leaf-read-tool.ts:8-11`). Ao
contrário de `workflow_audit`,
**não é metadata-only**: o conteúdo de um turno `tool` é a saída bruta e
não redigida que o leaf realmente viu.

- **Orçamento de caracteres compartilhado**: `max_chars` (padrão 4096,
  máximo 32768 — `DEFAULT_MAX_CHARS`/`MAX_MAX_CHARS`,
  `leaf-read-tool.ts:47-48`) é gasto do turno MAIS RECENTE para o mais
  antigo (`truncateTurns`, `leaf-read-tool.ts:110-142`) — a cauda da
  conversa nunca é cortada por causa de turnos antigos; são os turnos mais
  ANTIGOS que voltam com `content: ""` quando o orçamento acaba, e o turno
  mais recente ainda é fatiado se ele sozinho estourar o orçamento inteiro.
- **Só os 200 turnos mais recentes**: `MAX_TURNS = 200`
  (`leaf-read-tool.ts:57`) — um teto nomeado, não uma paginação; turnos
  mais antigos que isso nunca voltam, e `truncated_turns` avisa quando foi
  o caso.
- **Checagem de posse fail-closed**: `sub_id` precisa pertencer a `run_id` —
  verificado por um `leaf.started` na auditoria daquele run
  (`leaf-read-tool.ts:163-170`). Se a trilha de auditoria estiver desligada
  (`LOHRA_AUDIT=off`), a fila tiver descartado o evento, ou a retenção já
  tiver podado o run, esta tool devolve o MESMO erro nomeado de um `sub_id`
  de outro run — nunca confia numa alegação não verificável (invariante 2).
  **Consequência prática**: com a auditoria desligada, `workflow_leaf_read`
  fica inutilizável para qualquer leaf, mesmo real.

## Pivô de rota: `run_workflow(resume_run_id=..., route={provider?, model?})` (#426/#427, M10-S5/S6; #459/#460, M11-S1/S2)

Um run pausado com `pause_reason: "route_fault"` (5º valor — auth/roteamento/
modelo recusou um leaf, nunca quota; ver
[`docs/decisions/2026-09-12-pausa-por-recusa-de-rota.md`](decisions/2026-09-12-pausa-por-recusa-de-rota.md))
carrega uma lição estruturada (`lesson`) e pode ser retomado numa rota
DIFERENTE — por um `route` explícito ou, desde a M11, pela sugestão do
envelope do operador aplicada automaticamente:

- `route` só é aceito junto de `resume_run_id`; reescreve `provider`/`model`
  em todo nó (e stage de `pipeline`) da espec PERSISTIDA do run que já
  declara uma rota — um nó que nunca declarou rota nenhuma nunca é tocado.
  Um `provider`/`model` fornecido precisa ser não-vazio depois de `trim` —
  string vazia ou só espaço é recusada com erro nomeado ANTES de tocar o
  run (nenhuma escrita, nenhum pivô consumido; #447,
  `src/workflow/tool.ts:88-91`).
- **Chave de cache conservadora**: um nó PINADO (que declara rota) recomputa
  na rota nova; um nó sem pino continua replayando do cache
  (`cache.replayed`) — o pivô nunca invalida trabalho que não dependia de
  rota.
- **O pivô PERSISTE**: a espec reescrita é gravada de volta no `spec_json`
  a cada escrita terminal — um resume posterior sem `route` continua na
  rota nova.
- **`pivots` aparece nos dois envelopes** — no durável (`workflow_status`
  via `durableRollup`) e, desde o #448, também em `resultView`/
  `runningView` (`service-rollup.ts`, o run ainda vivo NESTE processo) —
  chave omitida (nunca lista vazia) para um run que nunca pivotou, nos
  dois caminhos.
- **Teto de 3 pivôs por run, COMPARTILHADO pelos dois canais** (abaixo)
  (`MAX_ROUTE_PIVOTS_PER_RUN`, `src/workflow/route-override.ts:25`) — cada
  resume que pivota, por qualquer canal, consome um, mesmo que a folha se
  recuse de novo na rota nova; o 4º `route` explícito é recusado com erro
  nomeado, um gate humano de facto — um resume SEM `route` no teto nunca é
  recusado, só fica na rota atual sem consumir pivô. O teto sobrevive a
  um crash do processo (#446) — as duas escritas que antes zeravam
  `pivots` num crash a meio do stretch agora carregam o valor prévio
  adiante (`registrationPayload`, `route-override.ts:366-372`).

### Envelope do operador: `workflow_routes.json` e o canal automático (#459/#460, M11-S1/S2)

Antes da M11, `lesson.suggested_route` era sempre `null` — pivotar exigia um
`route` explícito, sempre. Desde #459/#460, o operador pode PRÉ-AUTORIZAR
fallbacks para uma rota morta específica, e um resume sem `route` os
consome sozinho:

- **`workflow_routes.json`** (`<home>/workflow_routes.json`, molde
  `workflow_tiers.json`/`readTiers`, #234): `{"routes": {"<provider
morta>/<model morto>": [{"provider", "model"}, ...]}}`, uma lista ORDENADA
  de fallbacks por rota morta. `readRoutes` (`src/workflow/routes.ts`) é
  **fail-closed** — arquivo ausente é `{routes: {}}` legítimo; JSON
  inválido, raiz não-objeto, chave de topo diferente de `routes`, chave de
  rota sem exatamente um `/`, fallback sem `provider`/`model` não vazios,
  fallback com campo desconhecido, fallback igual à própria rota morta, ou
  lista vazia são um `RoutesError` nomeado — `WorkflowService.start` recusa
  o LANÇAMENTO nesse erro, exatamente como um `workflow_tiers.json`
  quebrado (`service.ts:494`). Sem `max_fallbacks_per_run`: o único teto
  continua o de 3 pivôs acima.
- **`lesson.suggested_route`** deixa de ser sempre `null`: `withSuggestedRoute`
  (`route-faults.ts`) preenche o primeiro fallback do envelope que este run
  ainda não tentou (`suggestRoute`, `routes.ts`, pura — nunca lê disco nem
  toca o engine), no `checkpoint`/`pause_payload_json.lesson` e na mensagem
  do notice (`suggested=<provider>/<model>` ou `suggested=none`). Continua
  um HINT, nunca uma escolha automática por si só — só preencher não pivota
  nada (decisão 1(a) do mapa do épico #458).
- **Canal automático**: um resume SEM `route` explícito de um run pausado
  `route_fault`, com `suggested_route` não-nulo e o teto de 3 ainda não
  atingido, aplica a sugestão sozinho — `pivots[i].channel: "route_envelope"`
  (`pivotResume`, `route-override.ts`). Um `route` explícito continua
  livre e **sempre vence**, mesmo quando difere da sugestão —
  `channel: "operator"` — porque o envelope restringe o que o HARNESS
  escolhe sozinho, nunca o que o operador (ou o agente por ele) pede
  explicitamente. `AutoResumeScheduler` **não** re-arma `route_fault` por
  nenhum canal — continua só para `quota_exhausted` (decisão 2 do épico
  #421, intacta).
- **`node.rerouted`** — um evento por nó que o pivô efetivamente reescreveu
  (`channel`, `pivot`, `from`/`to`), no segmento novo, depois de
  `workflow.plan`; vocabulário completo em
  [`docs/workflow-audit.md`](workflow-audit.md).
- Detalhe, doutrina e evidência em
  [`docs/decisions/2026-09-13-envelope-de-rotas.md`](decisions/2026-09-13-envelope-de-rotas.md)
  (S1) e
  [`docs/decisions/2026-09-13-canal-route-envelope.md`](decisions/2026-09-13-canal-route-envelope.md)
  (S2).
- **Sub-workflow por `ref` também recebe o pivô, desde o #452.**
  `runNested` (`src/workflow/engine.ts`) carrega o template do `ref` em
  runtime, depois que `pivotResume` já reescreveu a espec do run pai;
  `overrideNestedSpec` (`route-override.ts`) aplica o MESMO
  `routeOverride` do run pai dentro de `runNested`, threadado por
  `service.ts` (`launch`/`launchDurable`) via
  `WorkflowEngineOptions.routeOverride`. Profundidade continua limitada a
  `MAX_WORKFLOW_DEPTH = 1` — só o run pai carrega outro template. **Desde
  o #464 (M11-S6), o mecanismo é alcançável em produção**: `chat.ts`/
  `dashboard.ts` passam `loader: templateLoader(options.home)` a
  `WorkflowService` — a ressalva que valia até aqui (loader só injetado à
  mão em teste) não vale mais; `runNested` só lança `"workflow loader
unavailable"` (`engine.ts:837`) quando o composition root de fato não
  configurou um (nunca o caso de `chat`/`dashboard`).

Detalhe completo (o que cada pivô registra, o que fica de fora, a decisão
de não fazer re-key global) na nota de decisão linkada acima.

## `cache.missed`/`cache.replayed`: o que o operador lê num pivô (#461, M11-S3)

Duas leituras que `workflow_audit`/`lohra workflow watch --events` já
mostram e que um pivô de rota torna relevantes:

- **`cache.missed {reason}`** — por que um nó recomputou em vez de
  replayar: `never_completed` (este nó nunca teve célula, sob NENHUM hash —
  primeira execução real) ou `identity_changed` (já teve, sob um hash
  DIFERENTE — a identidade da célula mudou, tipicamente porque um pivô de
  rota reescreveu o nó). Omitido (nunca `null`) quando o chamador não
  nomeou um `nodeId`.
- **`cache.replayed {version_state}`** — proveniência do HIT, nunca um
  aviso de dado suspeito: `current` (o carimbo bate com a versão de hoje),
  `stale` (carimbo presente mas de uma versão ANTERIOR — a mecânica de hash
  mudou desde que a célula foi escrita) ou `unstamped` (célula de um banco
  anterior à coluna `identity_version` existir). O replay em si acontece
  IGUAL nos três casos — só a classificação muda; um `stale` depois de um
  pivô de rota é o estado ESPERADO, não uma corrupção. Detalhe completo em
  [`docs/decisions/2026-09-13-carimbo-da-celula.md`](decisions/2026-09-13-carimbo-da-celula.md)
  e em [`docs/workflow-audit.md`](workflow-audit.md).

## `workflow_preview {run_id, route?}` — dry-run de um resume (#462, M11-S4)

Responde "o que replayaria, o que recomputaria e por quê" de um resume
`run_workflow(resume_run_id=...)` (com ou sem `route`) SEM gastar um token,
SEM escrever uma linha, e SEM consumir um dos 3 pivôs do run — decisão 5 do
mapa do épico #458: leitura não viaja na tool de lançamento.

- **Zero re-derivação de hash**: um `WorkflowEngine` real (`engine.ts`) roda
  contra um `ChildRuntime` seco (toda folha reporta `"failed"` genérico,
  nunca um `error_kind` de rota/quota — uma preview nunca pausa por um
  fault que um resume de verdade ainda não bateu) e uma fachada só-leitura
  sobre o cache SQLite real do run (`get` passa direto; `put` é um
  no-op — nunca escreve, nunca chama `onWrite`).
- **Por nó, no topo do spec** (`src/workflow/cache-preview.ts`):
  `replay` (célula no cache), `recompute` com `reason` `never_completed`/
  `identity_changed` (mesmo vocabulário de `cache.missed`, acima),
  `checkpoint_pending`, `upstream_missing`, `token_budget_exhausted`,
  `nested` (um nó `workflow` que rodou de verdade, agregado —
  `cells_replayed`/`cells_to_recompute`/`leaves_to_spawn`, nunca os nós
  internos), `no_leaves` (#503, abaixo) ou `unknown` (um fault do engine, um
  nó nunca alcançado, ou um tipo que esta classificação não modela — nunca
  bloqueia a preview, só conta em `engine_faults` quando é de fato um
  fault).
- **Totais**: `cells_replayed`, `tokens_saved`, `leaves_to_spawn`,
  `estimated_tokens_to_repay` (`leaves_to_spawn` vezes a média medida de
  tokens por célula custada DESTE run; `null` com `estimate_basis: null`
  se o run nunca custou uma célula), `route_applied` (`true` só quando
  `route` foi passado — não indica se algum nó de fato mudou), e
  `pivots_used` — os pivôs que este run JÁ GASTOU (`view.pivots.length`),
  **não afetado por esta chamada**: `workflow_preview` nunca consome um
  pivô, mesmo com `route` preenchido.
- **`workflow_preview` usa o loader de produção desde o #484**:
  `session-tools.ts:177-181` passa o MESMO `templateLoader(options.home)`
  que `chat.ts`/`dashboard.ts` já passam ao `WorkflowService` real (#464)
  direto para `workflowPreviewHandler` — um nó `{type: "workflow", ref}` que a preview
  atinge agora roda o engine aninhado de verdade e classifica como
  `outcome: "nested"` (`classifyNode`, `cache-preview.ts:295-304`, dispara
  quando o nó é `workflow` e o preview registrou algum hit/spawn dentro
  dele), igual a um resume real; antes, sem `loader`, `runNested` lançava
  `"workflow loader unavailable"` e o nó caía em `outcome: "unknown"`
  com `engine_faults` incrementado.
- **`outcome: "no_leaves"` (#503, follow-up de #484 rodada 2; estreitado
  pelo #515, abaixo)**: um nó `parallel` cujo `branches` resolve para uma
  array literalmente VAZIA (`[]`) RODA na preview (o mesmo comportamento de
  produção, `engine.ts`'s `runParallel`, `[].every(...)` é vacuamente
  `true`) sem spawnar nenhuma folha e sem bater no cache —
  `classifyNode` (`cache-preview.ts`) nomeia esse caso `no_leaves` em vez
  de misturá-lo com `unknown`: o nó genuinamente rodou (seu `output` está
  em `RunResult.outputs`, e é um array), só que não sobrou nada a replayar
  nem a pagar. `unknown` continua reservado para um nó nunca alcançado
  (pausado por outro motivo antes dele), para um `parallel` que estourou o
  cap de fan-out (#515, abaixo), ou para um tipo que esta classificação
  deliberadamente não modela — `verify`/`checkpoint`/`pipeline` na mesma
  forma (zero spawns, zero hits, executou) ainda saem `unknown`
  (`tests/workflow-cache-preview-writes.test.ts`, describe de
  não-regressão). Esse caminho também alcança `PreviewCacheFacade.put()`
  — `cache.put(...)` é chamado incondicionalmente mesmo sem spawnar
  nenhuma folha — e por isso o `put` da fachada carrega DUAS barreiras
  independentes contra escrita, não uma: o próprio `return false` do
  método e, por trás dele, o `SqliteWorkflowCache` guardado com uma
  `dummyOwnership` de `fence: -1`, que `ownershipGuard` recusaria de
  qualquer forma (`cache-preview.ts:19-35`, cabeçalho do arquivo).
- **`parallel` bloqueado, não sem folhas (#515, follow-up de #503, veredito
  da PR #510)**: até aqui, `classifyNode` chegava a `no_leaves` checando
  `spawns === 0 && hits === 0` — mas os dois retornos anteriores da função
  (para `spawns > 0`/`hits > 0`) já garantem isso, sempre, nesse ponto: a
  condição era tautológica e misturava `[]` de verdade com dois casos
  bloqueados. Agora `no_leaves` exige também `Array.isArray(output) &&
output.length === 0`; os dois casos que produzem `output === null` saem
  diferente: (1) `branches` que nunca resolveu para array — um template
  como `${bad.value}` sobre um upstream que falhou (`runParallel` faz
  `return null;` em silêncio, `engine.ts:468`) — reporta `upstream_missing`,
  o MESMO outcome que `agent` já recebe para um `${...}` não resolvido,
  detectado por `output === null` sem NENHUM fault gravado com o prefixo
  do próprio id do nó (a maioria dos outros caminhos de `runParallel` que
  produz `null` — `all N branches failed`, um cap de fan-out, um fault
  genérico — grava um fault ASSIM, com o prefixo). Uma segunda exceção,
  alcançável e não coberta por este outcome: `gateTokens`
  (`engine.ts:204-209`) chama `pause()` (`engine.ts:192-203`), que GRAVA um
  fault (`token budget exhausted: spent X of Y tokens`) mas sem o prefixo
  do nó — `hasNodeFault` não o vê — e então lança `TokenBudgetExhausted`;
  o catch do laço principal (`engine.ts:401-402`) converte essa exceção em
  `output = null` sem gravar mais nada. Não é inalcançável nesta preview: a
  `Budget` do dry run é semeada com o gasto REAL do run (`seedSpend`,
  `cache-preview.ts:254-266`, usado em `cache-preview.ts:411-415`), então um
  run pausado por `token_budget_exhausted` já chega com `tokensSpent >=
tokenBudget`; se o `parallel` classificado for o primeiro nó do spec a
  tentar de fato spawnar uma folha (`collectLeaf` chama `gateTokens` em
  `engine.ts:254`), o gate
  dispara nele mesmo e ele sai `upstream_missing` por engano — indistinguível
  do caso de `branches` não resolvida. Um nó ANTERIOR que dispare o gate
  primeiro pausa o run ali (o laço principal quebra na pausa antes de chegar
  ao `parallel`), e este sai `unknown` (nó nunca alcançado), não
  `upstream_missing` — não há teste cobrindo o caso em que o próprio
  `parallel` é o primeiro a tentar spawnar. (2) um `parallel` que estourou o cap
  de fan-out (`budget.ts`'s `checkFanout`, `FanoutRejected`, sempre deixa
  um fault `exceeds max_fanout`/`exceeds lifetime remaining`) cai em
  `unknown` — a preview não tem como atribuir `RunResult.capTrips` (uma
  contagem do run inteiro) a este nó específico sem crescer `engine.ts`
  (congelado em 977 linhas — #540 reduziu de 978 ao mover o fold de
  `faults` aninhados de `runNested` para `foldNestedCounters`,
  `src/workflow/accounting.ts:432`), então não ganhou um outcome dedicado.
- Chamar ANTES de `run_workflow(resume_run_id=..., route=...)`, para saber
  o custo de uma rota candidata antes de gastar um dos 3 pivôs.

## `workflow_templates` e o loader do operador (#464, M11-S6)

Biblioteca de specs do operador: um arquivo JSON por template, em
`<home>/workflows/<ref>.json` (`OPERATOR_TEMPLATES_DIR`,
`src/workflow/templates.ts`) — `ref` é o nome do arquivo sem `.json`,
validado contra `TEMPLATE_REF` (`/^[a-z0-9][a-z0-9_-]{0,63}$/`, fail-closed:
sem separador de caminho, sem `..`, nunca escapa do diretório).

- **`workflow_templates` é real**, não mais o stub `failSafe` de antes do
  #464: sem `name`, lista todo `.json` do diretório (`listTemplates`) —
  cada entrada `{ref, name?, nodes?, origin?, description?, stats?, error?}`
  (os três do meio desde o #969, seção abaixo), um arquivo quebrado ou cujo
  nome de arquivo não é um `ref` válido vira `{ref, error}`, nunca cai
  silenciosamente da lista; com `name`, carrega e VALIDA esse template
  (`validateSpec`), citando os mesmos erros que `run_workflow` citaria.
  Diretório ausente é uma biblioteca vazia legítima (molde `readTiers`,
  #234), não um erro.
- **O MESMO loader liga o nó `{type: "workflow", ref}`**: `templateLoader(home)`
  (`templates.ts`) é passado a `WorkflowService` por `chat.ts`/
  `dashboard.ts` desde este issue — antes, nenhum composition root
  configurava `loader` nenhum, e `runNested` sempre lançava `"workflow
loader unavailable"` em produção; o #244 já validava um `ref` na CARGA da
  espec com um loader injetado à mão em teste, mas isso não mudava nada em
  produção sem este fio (`loader === undefined` devolvia `null` na
  validação, `schema.ts:771`). O critério de saída do milestone ("dois nós
  que chamam o mesmo template não colidem") só é verdade em produção a
  partir daqui.
- **`workflow_preview` recebe este MESMO loader desde o #484** — ver a
  seção acima (`session-tools.ts:177-181`).

## A biblioteca do orquestrador: guardar, rodar por nome e contar (#969)

O orquestrador sempre pôde montar um workflow inline no `run_workflow`. Desde
o épico #969 (PR #974) ele também guarda os que deram certo, roda um guardado
pelo nome e vê como cada um se sai. A biblioteca é a mesma
`<home>/workflows/`.

- **`workflow_save {run_id, ref, description}`** (#970,
  `src/workflow/template-save.ts`) salva o spec de um run **`complete`**,
  lido da própria linha durável, como `<ref>.json`. Grava também
  `meta.origin = {by: "agent", run_id, saved_at}` e `meta.description`, e
  revalida tudo com `validateSpec`/`validateNestedRefs`, como um launch faria.
  A criação é atômica e **nunca sobrescreve**: um temporário no mesmo
  diretório e um `link` exclusivo, que falha com `EEXIST` em vez de substituir.
  Uma versão nova é um `ref` novo.
  - Toda recusa é nomeada e não grava nada: run desconhecido ou não
    `complete`, `ref` inválido ou já existente, descrição vazia ou acima de
    1024 caracteres, template acima de 256 KB, 100 templates do agente
    (`MAX_AGENT_TEMPLATES`), ou uma entrada da biblioteca que não pode ser
    lida (o teto nunca subconta em silêncio).
  - Leaves não recebem a tool (`CHILD_EXCLUDED_TOOLS`).
- **`run_workflow {template: "<ref>", args}`** (#971,
  `src/workflow/template-run.ts`) carrega o template e segue exatamente o
  caminho de um spec inline: validação, tetos e `token_budget`.
  - É recusado junto com `spec` ou `resume_run_id`.
  - O run grava `template_ref` e `template_hash` (sha256 do template **como
    carregado**, então uma edição só de formatação não muda o hash) em
    `workflow_run_state`. As colunas novas vêm por `addedColumns`, nas duas
    escritas da linha: o launch sob fence e o cancel sem dono.
  - Um resume que replays o próprio spec, ou reenvia o mesmo template
    (mesmo hash), mantém a origem. Um resume com outro spec a limpa.
  - `workflow_status` mostra `template_ref`, e o campo fica omitido num spec
    inline.
- **Origem no protocolo de eventos** (#972): o evento live `plan` e o
  `workflow.plan` do ledger levam `template_ref`, sem tipo de evento novo. O
  ledger só guarda o valor em claro se ele tiver o formato exato de
  `TEMPLATE_REF`; qualquer outro valor nessa chave fica `excluded_by_policy`.
- **Placar** (#973, `src/workflow/template-stats.ts`): uma consulta sobre
  `workflow_run_state` e `workflow_run_spend`, sem tabela nova e com
  `LIMIT`, dá por template os runs por status, o último uso e os tokens
  médios.
  - `workflow_templates` traz `stats` em cada entrada (`runs: 0` para um
    template nunca usado). Se o placar não puder ser lido, a listagem
    continua e vem com `stats_error`. Se o `LIMIT` cortar o placar, vem com
    `stats_truncated: true`.
  - `lohra workflow templates [--json]` mostra o mesmo ao operador, uma linha
    por template e uma por revisão. Tanto o CLI quanto a ferramenta separam
    os estados de execução das entregas em `stats.delivery` e
    `revisions[].stats.delivery`. Execuções antigas sem veredito contam como
    `unverified`. Consulte o [guia de contratos de entrega](workflow-delivery.md)
    para exigir dados de entrada, retorno estruturado ou arquivo de texto.
- **Chamador com schema estrito** (Codex `strict: true`): ele preenche todo
  campo opcional, por isso `workflow_templates {name: ""}` lista e
  `run_workflow {template: ""}` é ausência. É o mesmo idioma de `""` como
  ausência do `workflow_audit` (#390), e foi achado no dogfooding real do
  #969.
- **[Escolha da revisão](workflow-lifecycle.md)** (#949). Consulte
  `lifecycle` no arquivo atual do perfil. Ao salvar uma adaptação, passe o
  par `{ref, hash}` da original em `revises`. Se a adaptação for rebaixada,
  `fallback` pode indicar um ancestral ativo verificado. O orquestrador
  confere a compatibilidade com o pedido e respeita a escolha do operador.

## Blocos de controle de fluxo: `call`, `switch`, `loop` e `escalate` (épico #976)

Até o épico #976 todo workflow era um grafo fixo em que cada nó era um leaf de
modelo. Desde ele (PRs #984, #985, #986, #988, #983, #990 e #989) o orquestrador
monta, sem template, um workflow que escolhe um caminho pelo valor do estado,
repete um passo até uma condição, pausa para uma pessoa só quando algo vale e lê
um arquivo ou uma página sem gastar modelo. Ele aprende os quatro blocos na skill
`workflow-flow-control` (`assets/skills/workflow-authoring/flow-control/SKILL.md`),
que o `workflow-authoring` aponta; um teste prende os limites dela ao código.

- **Predicados** (#984, `src/workflow/predicates.ts`): `loop.until` e `escalate.when`
  decidem sem modelo: `{"gte": {"path": "${last.score}", "n": 8}}`. São nove:
  `field_equals`, `field_true`, `in`, `gte`, `lt`, `count_gte`, `empty`, `field_type`
  e `not`. `path` é **um único** `${ref}`, sem expressão, e os operandos são literais.
  **Não há `and`/`or`**: para duas condições, o corpo calcula um campo e o predicado
  o testa. Campo ausente ou de tipo errado não vale.
- **`switch`** (#985): `value` (um `${ref}`), `cases` (2 a 16, cada um `null` ou um
  corpo de agent com `prompt`) e `otherwise`. **Só o caso escolhido roda**, com um
  leaf: os outros não existem em runtime (sem spawn, célula nem evento) e um `null`
  não gasta nada. Sem caso e sem `otherwise` é fault. Saída: `{case, matched, output}`.
- **`loop`** (#986): repete o `body` até o predicado `until` valer. `max_rounds` é
  obrigatório, de 1 a 16, e é conferido contra os limites do run antes da rodada 0.
  Saída: `{last, rounds, until_met}`. **O teto dá fault**: sem `until` valer em
  `max_rounds` rodadas, `until_met` é `false`, `faults` traz `reached max_rounds`, o
  run termina `degraded` e `last` é o melhor que saiu.
- **`escalate`** (#988): `when` (predicado), `kind` (etiqueta curta) e `summary` (1 a
  2000 caracteres, com `${ref}`); sem leaf e sem token. Se `when` vale, o run termina
  `paused` com `pause_reason: "escalated"` (`lohra workflow list` mostra
  `paused (escalated: <kind>)`), e a resposta vai por
  `run_workflow(resume_run_id=..., checkpoint_answers={"<node_id>": <resposta>})`.
  Não há `default`: uma retomada sem resposta é recusada. Os nós seguintes só esperam
  se tiverem `depends_on` no `escalate`.
  - **Falha fechado.** O run pausa, nunca segue, se o `when` não pode ser avaliado (o nó
    que ele lê morreu) ou se o `summary` não renderiza: um nó feito para pôr uma pessoa
    diante de uma decisão não a pula por causa de uma falha.
- **`call`** (#983 e #990): roda `read_file` ou `web_fetch` sem modelo, pelo mesmo
  sandbox do leaf. `args` tem até 16 chaves, `timeout` vai até 120 s (30 s sem ele) e
  `retries` de 0 a 3. A saída é o envelope da tool (`${ler.data}`, `${pagina.text}`);
  `data` é texto, e um `switch`, um predicado ou um `args` lê um campo dele se for JSON
  (`${ler.data.mode}`), mas o prompt de um `agent` só pega o `${ler.data}` inteiro.
  - **Custo de token é zero**: sem leaf. Cada tentativa gasta um lugar do limite de
    spawns do run. `error` e `timeout` são retentados; **`denied` nunca**: o sandbox
    respondeu antes de despachar, e perguntar de novo não muda a política. Esgotadas
    as tentativas, o nó fica `null` e `faults` traz a causa. Com a célula guardada, a
    retomada não chama a tool de novo.
  - Ficam de fora `web_search` (a política não limita o destino), `write_file` (uma
    retomada repetiria o efeito), `terminal` e `mcp_*`.
  - **O taint é da sessão, não do run.** Depois de um `web_fetch` (de um leaf ou de um
    `call`, em qualquer run da sessão), todo `read_file` e `web_fetch` seguinte é negado
    (`tainted run: ... is disabled for leaves`): ponha os `read_file` antes e conte
    com um `web_fetch` por sessão.

### Exemplo real: do pedido ao run (dogfooding do épico, `main` em `1ad0226`)

O pedido, resumido: na pasta atual há um `ticket.json`; monte um workflow sem template
que o leia sem gastar modelo, escolha o caminho pela severidade, refine a resposta até
nota 8 em no máximo 3 rodadas, pare para revisão se a severidade for alta e só então
responda. O orquestrador (`gpt-6.1-sol`) construiu o spec sozinho, e o run parou `paused`:

| Nó                  | Tipo                                         | O que aconteceu                              |
| ------------------- | -------------------------------------------- | -------------------------------------------- |
| `ler_ticket`        | `call` (`read_file`)                         | sem leaf e sem token                         |
| `rotear_severidade` | `switch` sobre `${ler_ticket.data.severity}` | caso `high`, um leaf                         |
| `refinar_resposta`  | `loop`, `until` nota ≥ 8, `max_rounds` 3     | `until` valeu na primeira rodada, com nota 9 |
| `revisao_humana`    | `escalate`, `when` severidade = `high`       | run `paused` com `escalated`                 |
| `resposta_final`    | `agent`, `depends_on` `revisao_humana`       | não rodou antes da revisão                   |

Aprovada a resposta na mesma sessão, o orquestrador chamou `run_workflow` com
`resume_run_id` e `checkpoint_answers: {revisao_humana: ...}`, e o run terminou
`complete`, com 0 falhas. Os leaves rodaram em `gpt-6-luna`, o tier `execution` (abaixo).

### Onde um workflow lê: a pasta de trabalho do run e `fs_allow`

As folhas e os nós `call` leem a pasta do run e as raízes autorizadas em
`workflow_policy.json`. A folha de workflow omite o terminal do catálogo e do
prompt. A sandbox recusa a chamada mesmo que o modelo a invente. Um subagente
comum mantém o terminal se o pai o oferece, sujeito às regras de comandos. Consulte a
[matriz de permissões e o exemplo de configuração](workflow-sandbox.md).

### Modelos por função no workflow

Confira a rota e o destino com `lohra tiers suggest --no-input`. Responda `y` a `lohra tiers suggest`
ou use `lohra tiers suggest --yes`. Só propostas completas criam `workflow_tiers.json` no perfil,
sem sobrescrever arquivos. `--no-input` sempre prevalece. Confira o resultado com `lohra tiers list`.

Exemplo da [OpenRouter](https://openrouter.ai/api/v1/models) verificado em 05/12/2026.
Acrescente `execution` manualmente para usar `small` nas tarefas leves (#989).

```json
{
  "small": { "provider": "openrouter", "model": "z-ai/glm-5.3-flash" },
  "medium": { "provider": "openrouter", "model": "google/gemini-3.8-flash" },
  "big": { "provider": "openrouter", "model": "openai/gpt-6.2-astra" },
  "execution": "small"
}
```

Use `"tier": "medium"` para redigir e `"tier": "big"` para revisar. Escolha o orquestrador à parte
com `--model openai/gpt-6.2-sol` na OpenRouter. Consulte alternativas com `lohra models --provider openrouter`.
Na rota direta, só use `gemini-3.8-flash` sem `google/` se `lohra models --provider gemini` listar esse ID.

- O `model` ou `tier` do nó e o `model` de `delegate_task` ou `spawn_session` prevalecem sobre `execution`. Sem rota explícita, vale `execution` ou, se ausente, o modelo do orquestrador na mesma rota.
- Cada lançamento ou criação de subagente relê o arquivo. Se `execution` apontar para um nível inexistente, a leitura falha com `TiersError`. Um pivô após `route_fault` não altera a rota de `execution`.
- Sem `execution`, a identidade de cache não muda. Trocar a rota desse nível refaz os nós sem rota explícita na retomada.

## Manifesto de artefatos: `artifacts`/`artifact_faults` por run (#463, M11-S5)

Todo `write_file` que uma folha de qualquer nó do run realmente executa com
`ok: true` vira um registro em `RunResult.artifacts` — nunca `terminal`,
nunca uma tool MCP.

- **Um registro por escrita**: `{node_id, sub_id, path, bytes}` — `path`
  exatamente como a tool recebeu (nunca normalizado), `bytes` do próprio
  envelope da tool. Vivo em `workflow_status`'s `resultView`/`runningView`
  e durável em `pause_payload_json`/`durableRollup` — acumula através de um
  resume (`priorView.artifacts` é prependido, nunca apendado, ao que a
  stretch nova produziu).
- **Teto de 256 por FOLHA** (`MAX_ARTIFACTS_PER_LEAF`,
  `src/workflow/orchestration-runtime.ts:20`) — acima disso, o registro
  CAI e é contado em vez de crescer sem limite (invariante 3); a contagem
  vira uma entrada em `artifactFaults`: `"<nodeId>: N artifact records
dropped past the cap"`.
- **Colisão de caminho é ADVISORY** (doutrina #248, decisão 6 do épico
  #458): duas folhas do MESMO run escrevendo o MESMO `path` — a segunda
  escritora distinta dispara `"<nodeId>: artifact path written by 2
leaves: <path>"` em `artifactFaults` exatamente uma vez; nunca muda
  `status` (`deriveStatus` lê só `RunResult.faults`, nunca
  `artifactFaults`) — a escrita em si continua sem árbitro nenhum (a
  última grava por cima, silenciosamente, no sistema de arquivos), só a
  VISIBILIDADE da colisão é nova. Os dois canais de leitura expõem essa
  lista de jeitos diferentes: **ao vivo**, `resultView` funde
  `artifactFaults` dentro do array `faults` que ele devolve
  (`service-rollup.ts:140-144`) — uma leitura de `workflow_status` no
  mesmo processo VÊ a colisão em `faults`, mesmo ela nunca tendo entrado
  no `RunResult.faults` que decide o `status`; **durável**, `durableRollup`
  (`service.ts:187-207`) expõe a mesma lista sob a chave própria
  `artifact_faults` (`:203`), nunca dobrada em `faults_total` —
  `pausePayloadOf` (`route-override.ts:392`) monta `prior_faults`/
  `faults_total` só de `carriedFaults`/`result.faults`/`sandboxFaults`,
  nunca de `artifactFaults`. Depois de um resume, a stretch anterior dobra
  em `result.artifacts` e `result.artifactFaults` (`service.ts:999-1000`)
  antes de publicar — então o `faults` ao vivo da stretch nova também
  carrega a colisão de uma stretch anterior, não só o `artifact_faults`
  durável. Apêndice com o comportamento medido em
  [`docs/decisions/2026-09-10-fanout-fs-compartilhado.md`](decisions/2026-09-10-fanout-fs-compartilhado.md).
- **Dedup por caminho e colisão entre stretches** (fechados pelo #495,
  achados do veredito da PR #483/issue #485): um lote `[p, p]` de uma
  folha B, depois de A já ter escrito `p`, dispara o advisory só UMA vez —
  `RunResult.artifactCollisionPaths` (`accounting.ts:110`), um `Set` de
  caminhos já reportados, dedupa dentro de `recordLeafSideChannels`
  (`accounting.ts:182-208`). O mesmo `Set` cobre colisão ENTRE stretches:
  `pausePayloadOf` (`route-override.ts:401`) chama
  `recordCrossStretchArtifactCollisions` (`accounting.ts:229-243`) uma vez
  por escrita terminal, comparando os artefatos DESTA stretch contra os
  acumulados de todas as anteriores (`priorView.artifacts`) — por caminho,
  nunca por `sub_id`: o limite entre stretches já prova que são duas
  execuções distintas, então até um nó `agent` simples reescrevendo seu
  PRÓPRIO caminho de uma stretch anterior conta (doutrina #248). Caminho é
  comparado via `normalizedArtifactPath` (`accounting.ts:13-15`,
  `path.posix.normalize`, nunca `resolve`) — `./x` e `x` colidem;
  `RunArtifact.path` gravado continua a string crua. Nenhuma dessas
  mudanças toca `status` nem `RunResult.faults` — seguem gaps do próprio
  advisory, não do runtime.
- **Um advisory por caminho, através de N resumes** (#501, follow-up do
  veredito non_blocking 3/4 da PR #495): o `Set` acima nasce vazio a cada
  `RunResult` novo — sem memória do que uma stretch ANTERIOR já reportou —
  então um caminho já flagado (duas folhas na stretch 1) que uma folha
  DIFERENTE reescreve na stretch 2 disparava um SEGUNDO advisory, com
  `node_id` distinto: `service.ts:1000`'s dobra terminal antepunha
  `priorView.artifact_faults` a `result.artifactFaults` sem checar se o
  caminho já constava. `dedupeArtifactFaultsByPath` (`accounting.ts:305-323`)
  e `foldArtifactFaults` (`accounting.ts:325-344`) fecham isso: mantêm a
  PRIMEIRA ocorrência de cada caminho colidido na lista MESCLADA
  (`[...prior, ...atual]`), nunca a mais recente — inclusive limpando uma
  duplicata que já tivesse ficado gravada num `pause_payload_json` de antes
  deste fix, já que a checagem
  roda de novo a cada fold. `pausePayloadOf`/`route-override.ts` não muda:
  o `pause_payload_json` persistido continua byte-idêntico (só a leitura AO
  VIVO — `resultView`, via `result.artifactFaults` — dedupa); uma leitura
  FRIA (`workflow_status` num run dormente, `durableRollup`,
  `service.ts:203`) ainda expõe a duplicata que já estava persistida — **até
  o #512, abaixo**, que fechou exatamente essa lacuna em `pausePayloadOf`.
  Na época deste fix (#501) não coube trocar isso também sem passar do teto
  de 1284 linhas de `service.ts`. As duas mensagens que geram o texto do advisory
  (`recordLeafSideChannels`, `recordCrossStretchArtifactCollisions`)
  compartilham `COLLISION_FAULT_MARKER` (`accounting.ts:21`) — o mesmo
  texto de antes, byte a byte — para que o parser de caminho de
  `dedupeArtifactFaultsByPath` nunca divirja do que as gera. Cenário "nó
  DIFERENTE na stretch 2 colidindo com um caminho já flagado na stretch 1"
  e "o MESMO caminho, já flagado, reescrito de novo numa stretch depois" —
  ambos vermelhos por asserção na base — vivem em
  `tests/workflow-artifacts-cross-stretch-dedup.test.ts`.
- **Limitação que sobrou, sem issue aberta cobrindo**: o custo O(N²) de
  `recordLeafSideChannels`/`recordCrossStretchArtifactCollisions` (um
  `.filter` por artefato já registrado) e o payload de `artifacts`/
  `artifact_faults` sem teto por run continuam sem solução — nenhum caso
  de uso hoje aproxima o custo quadrático de um problema real.
- **Dedup também na ESCRITA, não só na leitura ao vivo** (#512, follow-up
  do veredito non_blocking 1 da PR #508): o que este documento registrava
  aqui como fechado — "uma leitura FRIA de um run dormente ainda pode expor
  uma duplicata de advisory já gravada antes do #501" — estava errado: a
  duplicata gravada não era "de antes do #501", continuava sendo produzida
  DEPOIS dele também. O #501 corrigiu só a leitura AO VIVO
  (`foldArtifactFaults`, dobra terminal de `service.ts`); `pausePayloadOf`
  (`route-override.ts`) seguia montando o `artifact_faults` do payload
  PERSISTIDO por concatenação simples
  (`[...priorView.artifact_faults, ...result.artifactFaults]`), sem passar
  por `dedupeArtifactFaultsByPath` — cada resume que revisitasse um caminho
  já flagado gravava mais uma duplicata, permanentemente, para
  `durableRollup` (leitura fria) expor. `pausePayloadOf` agora aplica o
  mesmo dedup antes de persistir; leitura fria e leitura viva concordam,
  em qualquer número de resumes. De quebra, `collisionKeyOf`
  (`accounting.ts:318`, renomeada de `collisionPathOf`) passou a
  chavear por (escopo, caminho), não só caminho: um sub-workflow aninhado
  prefixa seus próprios faults com `sub[${reference}]: `
  (`foldNestedCounters` abaixo) — sem o escopo na chave, uma colisão DENTRO
  do sub-run e uma colisão do PAI que por coincidência escreve a MESMA
  string de caminho (working roots distintos) colapsavam na mesma
  advisory, perdendo uma das duas.
- **Duas formas do mesmo prefixo de escopo, uma delas nunca reconhecida**
  (#539, follow-up do veredito non_blocking 1 da PR #538): `foldNestedCounters`
  grava o `node_id` de um artefato aninhado SEM espaço
  (`sub[${reference}]:${node_id}`, contrato de `node_id` pinado por
  `tests/workflow-artifacts.test.ts:331`) mas prefixa faults COM espaço
  (`sub[${reference}]: `). `recordCrossStretchArtifactCollisions` cunhava seu
  fault direto do `node_id` — carregando a forma sem espaço para dentro do
  parser, que só reconhecia a forma com espaço e lia escopo `""`, o mesmo de
  um fault genuinamente top-level. Uma colisão aninhada cross-stretch ora
  colapsava com uma top-level do mesmo caminho (deveriam ficar separadas), ora
  sobrevivia separada de uma colisão interna já persistida do MESMO escopo
  (deveriam colapsar). `nestedScopePrefix` agora é a única função que escreve
  a forma com espaço; `recordCrossStretchArtifactCollisions` reescreve o
  prefixo do `node_id` para essa forma antes de cunhar o fault;
  `NESTED_SCOPE_PREFIX_RE`/`collisionKeyOf` aceitam as duas formas (dado já
  persistido antes deste fix) e normalizam para a mesma chave.
- **Fora do escopo original, limitação registrada no próprio código**: um
  sub-workflow por `ref` nunca tem seus artefatos checados contra os do run
  pai — `foldNestedCounters` (`accounting.ts:414-446`) só concatena as
  listas, sem re-checar colisão contra o `RunResult` do pai; o comentário
  da própria função nomeia isso.

## Abort de stream em voo (M16, épico #490)

ADR 0005 (`docs/adr/0005-abort-de-stream-em-voo.md`, aceita 2026-09-13):
antes desta milestone, um cancel/steer/timeout que chegava enquanto um
provedor estava respondendo esperava a resposta terminar, descartava o
resultado e cobrava o run por todo token que o provedor gerou — os checks
cooperativos (`signalAborted`, `runtime.ts:423,459`) só pegavam a folga
ENTRE chamadas, nunca uma chamada já em voo. Seis sub-issues (S1-S6)
fecharam essa lacuna para os três gatilhos que já tinham um `AbortSignal`
próprio; a doutrina completa, com o que ainda ficou aberto, está em
[`docs/decisions/2026-09-13-abort-em-voo-itens-a-definir.md`](decisions/2026-09-13-abort-em-voo-itens-a-definir.md).

**Os três gatilhos:**

- **cancel** (`workflow_cancel`, M16-S3/#518) — `OrchestrationChildRuntime.cancel`
  (`orchestration-runtime.ts:468-479`) aborta o controller do leaf e ESPERA
  o assentamento real, até `CANCEL_SETTLE_TIMEOUT_MS` (2 s,
  `orchestration-runtime.ts:31`) — passado esse teto, devolve mesmo assim
  (nunca trava o caller por um leaf que genuinamente não assenta a tempo).
  `AuditedChildRuntime.cancel` (`audit-runtime.ts:517-535`) sonda o
  resultado real logo depois; se a folha assentou dentro do teto, o
  `leaf.failed` carrega o `partial`/`usage` estimados de verdade; se não
  (sonda tarde demais — o próprio `collect(wait:false)` ainda devolve
  "running" —, ou nenhum `OrchestrationChildRuntime` de verdade por trás),
  cai no placeholder `{status: "cancelled", error_kind: "cancelled"}` que
  `cancel()` sempre escreveu, sem `partial`. Um erro real da sonda (issue
  #568: antes um `catch {}` nu, silencioso) é nomeado via `warn` — o mesmo
  canal fail-closed de `audit-producers.ts` — antes de cair no mesmo
  placeholder; nunca propagado, nunca engolido sem rastro.
- **steer** (M16-S5/#520, decisão D2 adotada por default) — TODO `workflow_steer`
  numa folha ocupada com uma chamada de provedor genuinamente em voo
  interrompe essa chamada, nunca opt-in: `OrchestrationCore`'s
  `entry.interrupt` (`core.ts:273`) é um hook armado só ENQUANTO essa
  chamada está genuinamente em voo (`core.ts:540-566`), nunca pelo leaf
  inteiro — um steer que chega enquanto o leaf roda uma tool nunca vê hook
  vivo e só enfileira. O hook é zerado no INSTANTE em que dispara (`fire`,
  `core.ts:556-558`), não só quando a chamada real assenta e o `finally` do
  `runTurn` desarma — um segundo `steer()` chegando na janela entre o
  disparo e esse `finally` encontra `entry.interrupt` já `null` e volta
  `{queued: true}` sem `interrupted: true`, nunca reportando uma segunda
  interrupção sobre uma chamada que já estava sendo derrubada. A chamada
  interrompida vira `SteerInterrupt` (`runtime.ts:472`), o loop absorve com
  `continue` e tenta de novo com o texto do steer já injetado — o turno pode
  terminar `complete` mesmo assim, carregando `partial: true`/
  `usage_uncertain: true` (D3, `child-runner.ts:367-371`) porque `usageTotal`
  já inclui a parcela estimada da chamada abortada. Um `MaxIterationsError`
  cujo turno se esgota exatamente numa dessas chamadas absorvidas carrega o
  mesmo par (`child-runner.ts:412-436`, via `error.partialCalls > 0`,
  substituindo um `stopReason === "interrupted"` sozinho: falso negativo
  quando o steer é absorvido numa iteração ANTERIOR à que bate o teto).
  `leaf.steered` ganha `interrupted: true` (`audit-runtime.ts:447`) — nunca
  `error_kind`, porque não há `leaf.failed` nenhum nesse caminho quando o
  turno completa.
- **timeout** (M16-S6/#521) — `OrchestrationChildRuntime.collect` corre o
  `ChildResult` real contra um teto próprio (`options.timeoutSeconds`,
  `orchestration-runtime.ts:357-378`), nunca contra
  `CANCEL_SETTLE_TIMEOUT_MS` (esse é só do `cancel()`); estourado o teto,
  devolve `{status: "running", output: null}` — a MESMA forma que o engine
  já tratava como timeout antes desta milestone
  (`engine.ts:274-275`, segue chamando `cancel()` a seguir). **Limite
  conhecido:** quando isso alcança `AuditedChildRuntime.collect` sob
  `wait: true`, o leaf fecha DIRETO como `leaf.failed {reason: "timeout"}`
  (`audit-runtime.ts:498-502`) — sem `error_kind`, sem `partial`, sem
  `usage` — "running sem usage": tokens que a folha genuinamente gastou
  antes do timeout não aparecem no ledger por este caminho, diferente de
  cancel/steer. Registrado como item ainda aberto na nota de decisão acima.

**`partial_leaves`** (`workflow_status`, `RunResult.partialLeaves`,
`accounting.ts:94,200,425`) conta toda folha cujo `ChildResult.partial` é
`true` — cancel/steer, nunca timeout (o gatilho acima que não marca
`partial`) — incluindo o dobramento de sub-runs aninhados
(`foldNestedCounters`). É o número que `workflow_status` expõe ao lado de
`usage_uncertain_leaves`; o ledger por trás é o `leaf.failed`/`leaf.completed
{partial: true}` de `docs/workflow-audit.md`.

**O summarizer de compactação NÃO ganha o tratamento de abort em voo desta
milestone.** `signal` chega até a chamada de resumo
(`buildSummaryRequest`, `compaction.ts:303-318`, encaminhado por
`runtime.ts:406-413`) — o pedido de rede É cancelado de verdade se o
`signal` disparar durante ele — mas `attemptCompaction`
(`compaction.ts:259-261`) embrulha QUALQUER erro do `summarize()`, abort
incluso, em `CompactionFailedError` — nunca em `ConversationCancelledError`
com `partialUsage` estimado. Um cancel/steer/timeout durante a compactação
vira uma falha de compactação genérica, não um turno parcial contabilizado.

**`fault_kinds`** (`RunResult.faultKinds`, `service-rollup.ts`) passa a
incluir `"cancelled"`: `pausesRun(kind)` (`route-faults.ts`) só exclui
`quota_exhausted` e os três kinds de rota — um `ChildResult.errorKind ===
"cancelled"` que alcança `recordFaultKind` (`engine-utils.ts:486`) é
contado como qualquer outro fault, nunca pausa o run sozinho.

## Sinal do processo e envelope de falha (contexto, não uma tool nova)

Duas peças menores do mesmo épico, sem superfície de tool própria:

- **SIGTERM/SIGINT no ledger**: `WorkflowService.shutdown("signal")` grava
  `segment.completed {status: "interrupted", reason: "signal"}`, distinto
  de `workflow_cancel` (`reason: "cancelled"`) — detalhe e o limite conhecido
  (o que uma SEGUNDA entrega de sinal durante o shutdown ainda pode
  interromper) em
  [`docs/decisions/2026-09-12-sinal-no-ledger.md`](decisions/2026-09-12-sinal-no-ledger.md).
- **`dead_turn`**: o 10º `ErrorKind` — um turno final vazio e sem tool call
  — e o envelope aditivo de `delegate_task` em
  [`docs/decisions/2026-09-12-envelope-delegate-aditivo.md`](decisions/2026-09-12-envelope-delegate-aditivo.md).

## `forcedTool` chega de fato à folha (#578)

Um nó `tool_less: true` com `schema` monta `SpawnConfig.forcedTool =
{name: "StructuredOutput", schema}` (`workflow/engine.ts`), mas até #578 o
campo era descartado numa fronteira de spread em
`OrchestrationChildRuntime.spawn` (`workflow/orchestration-runtime.ts`) —
a folha nunca via a tool, e a saída estruturada dependia só de instrução
textual corrigida a posteriori (`output-validation.ts`). Agora o campo
atravessa as três camadas até o pedido real do provedor:
`OrchestrationChildRuntime.spawn` repassa `forcedTool` a `SpawnConfig`
(`orchestration/core.ts`); `createChildRunner`
(`orchestration/child-runner.ts`) injeta a definição sintética da tool nas
`toolDefinitions` da folha e passa seu nome como `toolChoice` de
`ConversationRuntime.runTurn` — forçado só na PRIMEIRA chamada do turno
(`iteration === 1`), nunca nas seguintes, para não obrigar o modelo a
chamar a mesma tool de novo depois de já ter respondido por ela; o
dispatch da tool sintética é interceptado antes do sandbox/registro real
(nunca uma tool de verdade, nunca conta como recusa de sandbox). Os três
transportes (`chat-completions.ts`/`anthropic-messages.ts`/`responses.ts`)
já emitiam o `tool_choice` correto por provedor quando recebiam o campo —
o que faltava era `ModelRequest.toolChoice` chegar até eles, agora via
`ChatCompletionsModel`/`AnthropicMessagesModel`/`ResponsesModel`.
`forcing_fallbacks` (descrito em [`docs/workflow-audit.md`](workflow-audit.md))
passa a ser `0` sempre que a folha responde pela tool — só sobe quando o
provedor de fato ignora a forçagem e a folha volta com texto cru.

Issue #602 fechou uma lacuna que só se manifestava numa rodada de correção
(`WorkflowEngine.collectLeaf`'s próprio retry de schema, o `for` de
`parseAndValidate`/`steer` dentro do método): o `steer()` que abre essa
rodada resurrecta a folha com `entry.originalConfig`
(`orchestration/core.ts`), `forcedTool` incluído — a rodada de correção
também é forçada, mas o re-collect lia a prosa crua do turno em vez de
repetir a extração da tool call. Uma folha que respondia certo na correção
(schema válido, via `StructuredOutput`) ainda assim esgotava
`MAX_VALIDATION_RETRIES`, porque o motor validava o texto, não o argumento
da chamada. Agora o re-collect usa a mesma `extractForcedOutput` do primeiro
collect — mas só para reler `output`: `usedFallback` continua pinado na
leitura do primeiro collect, nunca recalculado (rodada 2 do veredito da PR
#609; mudar o contrato de `forcing_fallbacks` está fora do escopo de #602).
