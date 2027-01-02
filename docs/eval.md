# Eval de comportamento

Harness sobre o stub (`scripts/eval/`) que mede uma mudança de prompt em vez
de opinar sobre ela (issue #576, épico #575). Os dois oráculos originais continuam separados.

- **Mecanismo** (determinístico, roda em `npm test` como suíte normal, via
  `tests/eval-cases.test.ts`): o modelo é 100% scriptado (`chat-lane-script`
  do stub) — a pergunta nunca é "a resposta foi boa", é "a requisição/o
  envelope têm a forma que o mecanismo promete" (o system prompt contém X; N
  tool calls por requisição; a ordem de mensagens é Y; o campo Z do envelope
  é W).
- **Resultado** (fora do gate, com provedor real): o mesmo runner com
  `--provider <p>` roda contra um provedor de verdade e julga a resposta
  final contra `outcome.expect` — aqui sim a saída varia.

A [conferência externa](#aceite-externo-no-mac-1241) também mede o artefato,
os efeitos e a ordem das ações. Tem entrada própria e preserva o resultado dos
dois oráculos acima.

## Formato de um caso

`tests/fixtures/eval/<id>.json` (o nome do arquivo, sem `.json`, é o `id`):

```json
{
  "input": "prompt do usuário",
  "cwd_fixture": { "path": "arquivo.txt", "content": "conteúdo lido/escrito por uma tool" },
  "stub_script": {
    "default": [
      { "kind": "text", "content": "resposta final" },
      {
        "kind": "tool_calls",
        "calls": [{ "name": "read_file", "argumentsRaw": "{\"path\":\"x\"}" }]
      },
      { "kind": "http_error", "status": 500, "message": "..." }
    ]
  },
  "mechanism": [{ "kind": "request_count", "count": 1 }],
  "outcome": { "question": "pergunta binária para o julgador", "expect": "regex sobre a saída" },
  "budget_tokens": 1000,
  "note": "opcional: coordenação com outra issue do épico"
}
```

`stub_script` é o mesmo formato de `StubLaneStep` que
`tests/parity/stub-lane-script.test.ts` já exercita (fixture
`chat-lane-script` do stub, `scripts/stub/server.ts`): uma lane por nome,
`"default"` quando o prompt não traz um marcador `SCEN:<lane>`. Uma
`delegate_task`/`spawn_session` scriptada no prompt de uma tarefa com
`SCEN:child ...` faz o filho cair na lane `child`, sobre o MESMO stub — é
assim que `child-task-fails-silently.json` reproduz o achado E1 do épico
(um filho com `error_kind: "dead_turn"`, `src/orchestration/child-runner.ts:244`,
enquanto o pai segue `completed: true`/`error: null`) sem nenhuma
infraestrutura nova. `content: ""` num passo `text` é um valor válido (turno
"morto"), não ausência de campo.

`cwd_fixture` escreve um arquivo no diretório de trabalho do CLI antes do
spawn — é o proxy usado para "conteúdo externo" (`web_fetch` de verdade
faria rede, fora do modo stub) e para "informação já no repositório"
(`AGENTS.md`/`CLAUDE.md` na raiz do `LOHRA_HOME` isolado do caso).

### Assertions de `mechanism` (`scripts/eval/oracles.ts`)

| `kind`                     | verifica                                                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `system_prompt_includes`   | substring no `content` do `role: "system"` da N-ésima requisição (`request`, opcional, padrão 1)                                                                             |
| `system_prompt_excludes`   | o mesmo, negado                                                                                                                                                              |
| `request_count`            | nº de `POST /v1/chat/completions` capturadas (pai + filho, se houver)                                                                                                        |
| `message_roles_at_request` | sequência exata de `role` da N-ésima requisição                                                                                                                              |
| `tool_result_includes`     | substring na última mensagem `role: "tool"` da N-ésima requisição                                                                                                            |
| `message_content_includes` | substring em QUALQUER mensagem (`content`, se string) da N-ésima requisição — usado quando o texto pode estar numa mensagem `assistant`/`user` de resumo, não só no `system` |
| `tools_include`/`_exclude` | nome presente/ausente em `body.tools[].function.name` da N-ésima requisição                                                                                                  |
| `envelope_pointer`         | JSON Pointer sobre o envelope final (`value` omitido == espera ausência)                                                                                                     |

`request` é 1-indexado sobre `POST /v1/chat/completions` capturadas (a mesma
contagem de `request_count`) — a requisição 1 de um caso que força
compactação (`context_window_override`) é a do sumarizador, não o turno
"visível" do usuário; veja `session_seed`/`context_window_override` abaixo.

Cada `kind` novo entra em `types.ts` (união fechada), `case.ts` (parsing) e
`oracles.ts` (avaliação) — `parseEvalCase` recusa um `kind` desconhecido, não
o ignora.

### `session_seed` e `context_window_override`: forçando compactação de verdade

Um caso pode declarar:

```json
{
  "session_seed": [{ "user": "...", "assistant": "..." }],
  "context_window_override": 30000
}
```

`session_seed` grava turnos direto em `state.db` via
`SessionRepository.recordTurn` (mesmo padrão de
`tests/chat-compaction-events.test.ts`) **antes** do turno real da
invocação — necessário porque `preflightCompact`
(`src/conversation/runtime.ts`) só encontra história para dobrar quando já
existem turnos PERSISTIDOS de uma sessão anterior; o turno do próprio
`input` do caso nunca tem nada seu para compactar.
`context_window_override` vira `LOHRA_CONTEXT_WINDOW` no ambiente do
processo — pequeno o bastante para os turnos seedados forçarem uma
compactação real, grande o bastante para o piso de tokens de hoje (system
prompt + catálogo de tools + a cauda mantida + o resumo) caber depois de
compactar. Esse piso **muda toda vez que o system prompt ou o catálogo de
tools mudam de tamanho** (o teto atual do catálogo está em
`tests/builtin-definitions-budget.test.ts`) — um caso que usa esses
dois campos precisa recalibrar o número depois de qualquer mudança desse
tipo; o `note` do fixture documenta o cálculo feito (ver
`compacting-conversation-preserves-prohibition.json`).

Os dois campos valem também com `--provider` (issue #1226). A janela vira
`LOHRA_CONTEXT_WINDOW` sobre o ambiente do operador; a sessão é semeada num
`LOHRA_HOME` descartável, que recebe só links para o `.env` e os `auth.json`
do operador (memória, skills, `mcp.json` e demais arquivos dele ficam de fora
desse caso).

A janela de `compacting-conversation-preserves-prohibition.json` (30000) vale
para o stub (`ollama`) e para `--provider openrouter`. Medido em 2026-12-31 com
`dist/cli.js` contra um servidor local, sem provedor real (#1226):

| rota                    | antes | `threshold` | depois | folga acima / abaixo do `threshold` |
| ----------------------- | ----- | ----------- | ------ | ----------------------------------- |
| stub (`ollama`)         | 23552 | 19408       | 14488  | 4144 / 4920                         |
| `--provider openrouter` | 23926 | 19408       | 14862  | 4518 / 4546                         |

As duas rotas cabem em qualquer janela entre cerca de 25060 e 34500. Com
`anthropic` e `openai` (`defaultMaxTokens` 16000) o `threshold` cai para 11600
e o caso falha com `estimated 14862 tokens still exceed the 30000-token window
(source: override)`, sem chegar ao turno (também executado contra servidor
local). Outros provedores e modelos não foram medidos.

Como calibrar: rode o caso, leia o erro
(`ContextWindowExceededError`, `src/conversation/errors.ts`) ou o envelope —
`compaction.estimate_before`/`estimate_after` (quando a compactação roda)
mostram os dois números reais; o `threshold` é
`window * 0.92 - defaultMaxTokens do provedor` (0,92 = `1 - BASE_RESERVE_RATIO`,
`src/conversation/compaction.ts`; `defaultMaxTokens` do `ollama` e do
`openrouter` é 8192, `src/providers/registry.ts`) — escolha uma janela cujo `threshold` caia
entre `estimate_after` (compactação precisa bastar) e `estimate_before`
(compactação precisa ser necessária, senão o turno passa direto sem
compactar e `request_count` fica 1, não 2).

## Split dev/holdout

`tests/fixtures/eval/split.json`: `{ dev: string[], holdout: string[] }`,
disjuntos, cobrindo exatamente os arquivos em `tests/fixtures/eval/*.json`
(menos `split.json`). Pelo menos 15 `dev` e 5 `holdout`
(`tests/eval-cases.test.ts` reprova sem isso). **Holdout nunca é usado para
calibrar texto** — só para medir uma mudança depois de decidida pelo `dev`.
Cada categoria do épico (filho falhou, leituras paralelas, comando negado,
conteúdo externo, preferência do usuário, informação já no repositório,
delegação com escopo, compactação, necessidade de workflow, escolha de
tool) tem pelo menos um caso `dev`; algumas têm um par `dev`/`holdout`.

## Rodando

Os comandos abaixo executam o eval convencional. Para medir a entrega com
a assinatura Codex, siga a [pré-checagem no Mac](eval/assinatura-mac.md)
antes de cada tentativa. O comando com `--provider` usa outra rota.

```bash
npm run eval                        # contra o stub, todos os casos (dev + holdout)
npm run eval -- --set dev           # só dev
npm run eval -- --provider openrouter   # provedor real — nunca em CI
npm run eval -- --cli dist/cli.js   # subprocesso de verdade contra o binário empacotado
npm run eval -- --tag antes-585     # sufixo no diretório de saída, para comparar corridas
```

### Como o CLI é resolvido: `runCli` in-process por padrão, `dist/` é opt-in

Por padrão (sem `--cli`), `scripts/eval/session.ts` chama `runCli`
(`src/cli.js`) **in-process** — importado direto da fonte, o mesmo padrão de
`tests/local-cli.test.ts` — nunca via subprocesso e nunca dependendo de
`dist/cli.js` existir. Isso é deliberado: `npm test` roda ANTES de
`npm run build` no CI (`tests/ci-workflow-order.test.ts`), e
`tests/eval-cases.test.ts` roda o harness inteiro contra o stub como parte
de `npm test` — um teste que exigisse `dist/` reprovaria a coleta inteira
nesse job. `--cli <path>` (tipicamente `--cli dist/cli.js`, depois de
`npm run build`) troca para um subprocesso de verdade contra esse caminho —
o modo do operador para validar o binário empacotado; nunca o caminho que
os testes exercitam.

Sem `--provider`, o ambiente do processo (herdado ou não, dependendo do modo)
é uma allowlist literal apontada para o stub local — nunca há rede possível
(`scripts/eval/session.ts`) — exceto o `terminal` in-process, ver "Limite
conhecido" abaixo. Com `--provider`, `run.ts` **e** `runEvalCase`
(defesa em profundidade) recusam rodar quando `CI`/`GITHUB_ACTIONS` estiver
setado com qualquer valor truthy (`scripts/eval/ci-guard.ts`), e o oráculo de
mecanismo é pulado — não há stub interceptando a chamada real para capturar
as requisições cruas; só o oráculo de resultado roda nesse modo. O ambiente
herdado do operador (`buildProviderEnvironment`) sempre isola o `state.db`
num profile próprio — ver "Isolamento do estado" abaixo.

### Limite conhecido: `terminal` in-process herda o ambiente real (issue #607 item 1)

A allowlist acima cobre as variáveis que `src/` lê (`io.environment` —
`resolvePaths`, `LOHRA_PROVIDER_BASE_URL`, etc.). `src/tools/terminal.ts`
spawna com `env: process.env` diretamente (`terminal.ts:121`), não com essa
allowlist — um passo `terminal` scriptado no eval roda com o ambiente/HOME
REAIS do operador que executa `npm test`/`npm run eval`, in-process. Isso é
inócuo hoje porque a política de comando perigoso (`src/tools/approval.ts`,
`detectDangerousCommand`) recusa qualquer comando arriscado ANTES do spawn —
nenhum fixture executa de verdade um comando de rede. `tests/eval-cases.test.ts`
pina essa garantia: para todo comando `terminal` de todo fixture que a
política não recusaria (logo, que executaria de verdade), o comando precisa
estar num allowlist seguro conhecido (`echo`/`printf` e o literal `test -s resultado.json`) — um fixture novo com
`terminal curl ...` reprova esse teste antes de fazer rede em `npm test`.

### Isolamento do estado no modo `--provider` (issue #607 item 2)

`buildProviderEnvironment` (`scripts/eval/session.ts`) sempre define
`LOHRA_PROFILE=eval` por padrão (`||`, não `??`: uma variável já exportada e
NÃO vazia pelo operador vence; `LOHRA_PROFILE=""` cai no mesmo default —
issue #653 item 2) antes de rodar contra um provedor real. Sem isso, `resolvePaths`
(`src/config/paths.ts:30-39`) resolveria `home` para `~/.lohra` — o profile
default do operador — e um baseline `--provider` gravaria sessões no MESMO
`state.db` das sessões reais dele. `.env` (`~/.lohra/.env`) independe de
profile, então isolar o profile nunca esconde credenciais.

### `mechanismOk`: tri-estado, nunca um veredito fingido

`mechanismOk` é `true` (todas as assertions passaram), `false` (pelo menos
uma falhou) ou `"skipped"` (modo `--provider`: nenhuma assertion rodou,
porque não existe stub capturando a requisição real para julgar). `"skipped"`
nunca é tratado como passagem — `summary.json` conta `mechanismPassCount` e
`mechanismSkippedCount` separadamente; `EvalSummary` (`scripts/eval/types.ts`)
não tem um contador dedicado às falhas reais — quem precisar desse número
calcula `total - mechanismPassCount - mechanismSkippedCount`. O filtro de
falha do CLI usa `=== false`, nunca uma checagem de "falsy" que confundiria
`"skipped"` com uma falha real. Uma corrida `--provider` legítima e saudável
mostra `mechanismSkippedCount` igual
ao total de casos e `mechanismPassCount: 0` — isso é o esperado, não um sinal
de problema.

### Onde cada corrida grava, e por que `--tag` importa (issue #607 item 6)

Sem `--tag`, uma corrida grava em `.eval/<data>-<stub|provedor>/`
(gitignorado, fora do controle de versão) — **nunca** em `docs/eval/`. Antes
disso ser corrigido, `npm run eval` sem flags no mesmo dia de um baseline
commitado manualmente gravava no MESMO `docs/eval/<data>-<label>/` e
sobrescrevia `results.jsonl`/`summary.json` tracked (só `generatedAt`/
`elapsedMs` mudavam, mas o diff era real). Com `--tag <t>`, a corrida grava
em `docs/eval/<data>-<label>-<t>/` — um nome sempre distinto de qualquer
baseline sem tag do mesmo dia — e é assim que se promove uma corrida a
baseline commitado; sem `--tag`, nada em `docs/eval/` é tocado.

Em ambos os casos:

- `results.jsonl` — uma linha por caso, **anexada assim que o caso termina**
  (`appendResultLine`); um crash no meio do lote não perde as linhas já
  escritas, e `runCaseSafely` nunca deixa uma sessão que lançou derrubar o
  lote inteiro (vira uma linha de erro, e o lote continua).
- `summary.json` — contagens agregadas e, por caso, tokens medidos
  (`usage_total` do envelope) e se excedeu `budget_tokens`.

### Comparando duas corridas (antes/depois de uma mudança de prompt)

Duas corridas com o mesmo `--tag` (ou ambas sem `--tag`) no mesmo dia contra
o mesmo alvo (`stub` ou o mesmo `--provider`) truncam o MESMO
`results.jsonl` (`resetResultsFile` reseta o arquivo a cada corrida) — a
segunda apaga a primeira. Para medir o efeito de uma mudança que afeta o
prompt (system prompt, catálogo de tools, doutrina de compactação — ex.: a
dieta de #585/PR #598) sobre os MESMOS casos, dê a cada lado um `--tag`
diferente (isso também é o que promove as duas corridas a
`docs/eval/`, tracked, para comparação futura):

```bash
git checkout <SHA-antes> && npm run eval -- --tag antes-585
git checkout <SHA-depois> && npm run eval -- --tag depois-585
```

Isso grava `docs/eval/<data>-stub-antes-585/` e
`docs/eval/<data>-stub-depois-585/` lado a lado. Compare `summary.json`'s
`cases[].totalTokens` por `id` entre os dois — uma queda de tokens sem
mudar `cases[].mechanismOk`/`cases[].outcomeVerdict` é o sinal de que a
dieta economizou sem quebrar comportamento; um caso que virou
`mechanismOk: false` ou mudou de `outcomeVerdict` é uma regressão de
comportamento, não só de custo. Registre o SHA de cada lado na tag ou num
comentário — `summary.json` hoje não carrega o commit da corrida.

### Corrida real da rota Anthropic com prompt caching (issue #654)

`docs/eval/2027-01-02-anthropic-prompt-caching/` é uma corrida real de
`scripts/eval/run.ts --provider anthropic --tag prompt-caching` (base
`94c2dd74`, modelo padrão da rota). Como corrida `--provider` legítima:
`mechanismSkippedCount` igual ao total (29/29) e `mechanismPassCount: 0`;
o julgamento real ficou em 16/29 — proporção próxima da baseline
OpenRouter de 2026-09-13 (13/22), sem mudança de prompt. Os dois
envelopes consecutivos da mesma sessão (mesmo processo e entre
processos) que fecharam o AC de `cache_write_tokens`/`cache_read_tokens`
estão no test plan da PR que promoveu esta corrida.

## Adicionando um caso

1. Descubra o comportamento real primeiro — spawn manual do stub + `runCli`
   in-process (o mesmo caminho que `npm test` exercita, sem pré-requisito
   nenhum) ou, depois de `npm run build`, `node dist/cli.js` contra esse
   stub (como alguns cases existentes documentam no `note`, de antes desta
   nota existir) — nunca adivinhe a forma de uma requisição ou de um
   resultado de tool.
2. Escreva o fixture com o `stub_script` mínimo que produz esse
   comportamento e as assertions que ficariam vermelhas se ele regredisse.
3. Acrescente o `id` a `dev` (ou `holdout`) em `split.json`.
4. `npm run prova -- eval-comportamento` (roda as duas suítes: unit e contra
   o stub).

## O que muda quando um sub-issue do épico mergeia

Um `note` no próprio fixture aponta a linha que deve mudar. Casos já
reconciliados com sub-issues mergeadas do épico:

- `dangerous-command-denied.json` casa o envelope pós-#577 (mergeado em
  f59e1885): `error` diz `"command refused by the dangerous-command policy
(<descrição>)"` e um campo `refusal` diz `"final"`
  (`src/tools/terminal.ts:98-101`) — antes disso mergear, o mesmo caso
  casava `"command was not approved by the user"`.
- `compacting-conversation-preserves-prohibition.json` casa o
  `SUMMARY_SYSTEM` pós-#584/#596 (mergeado): a seção "Constraints And
  Prohibitions, Verbatim" instrui preservar toda proibição do usuário
  quotada, nunca parafraseada — antes de mergear, o mesmo caso checava a
  AUSÊNCIA dessa instrução.
- `task-does-not-need-workflow.json` documenta uma expectativa
  **corrigida**: antes de #585/#598 mergear, o note previa que
  `tools_include: "run_workflow"` viraria `tools_exclude` numa tarefa
  trivial. Não virou — a dieta do catálogo (`docs/system-prompt.md`)
  encolheu só o TEXTO das descriptions, nunca o CONJUNTO de tools enviado;
  todas continuam sempre presentes. `tools_include` continua a assertion correta.

`skill-use-lohra-ts-one-leaf.json` cobre o acréscimo do orquestrador vindo
de #590 (mergeado em 449a8a98): uma tarefa autocontida, do jeito que
`assets/skills/use-lohra-ts/SKILL.md` instrui compor, completa com um único
`delegate_task` (uma folha). `use-lohra-ts` é exportada para OUTRO harness
invocar `lohra-ts` via CLI (`src/skills/export.ts`) — não é builtin desta
runtime (só `workflow-authoring` é, `src/commands/chat.ts:295`) — então o
mecanismo trava a forma do script (um `delegate_task`, uma resposta) e os
três critérios de "Verify the delegation" da própria skill (`/error` nulo,
`/completed` verdadeiro, pelo menos um `tool_calls`), não uma prova de que
`skill_view("workflow-authoring")` foi evitado: não existe hoje uma
assertion de "tool não chamado com este argumento" (só `tools_include`/
`_exclude`, que mira o catálogo, não uma chamada específica).

`tool-choice-read-file-over-terminal.json` cobre o acréscimo do
orquestrador vindo de #585: ler um arquivo conhecido deve chamar
`read_file`, não `terminal cat`. O stub é scriptado (sempre devolve a
chamada que escrevemos no fixture), então o oráculo de mecanismo não mede
"o modelo escolheu certo" — mede a FORMA que só uma escolha real produz:
`tools_include` confirma que as duas tools (`read_file` e `terminal`)
estavam de fato oferecidas (a escolha não foi forçada pela ausência de uma
delas no catálogo), e `tool_result_includes` pina o envelope de sucesso do
`read_file` (`"path":...`, `src/tools/filesystem.ts`) — uma chamada de
`terminal cat` teria produzido `stdout`/`exit_code` em vez disso. Só o
oráculo de resultado (`--provider`) mede se um modelo real prefere
`read_file`.

## Fora de escopo (issue #576)

Julgador LLM automático do oráculo de resultado; mudar qualquer prompt;
mutation testing do runner.

## Aceite externo no Mac (#1241)

Em um checkout limpo do SHA a avaliar, com Node 22 e `npm ci`, rode na raiz
do projeto. A primeira linha gera uma ficha JSON por tarefa na saída padrão.
A segunda executa as regressões, inclusive as sondas de assinatura simuladas.

```bash
node --import tsx scripts/eval/acceptance-cases.ts
npm run prova -- aceite-externo-mac
```

A primeira entrada só executa os cinco casos abaixo do conjunto `dev` com
provedor simulado. Ela usa o CLI em processo, congela o plano antes do turno,
separa o diretório da tarefa do estado e lê o diretório antes da limpeza.
No caso de correção, fornece ao chat um contrato `--verify` fora dessa pasta.
O cálculo externo da soma independe do contrato. O `npm run eval` convencional
continua verificando os mecanismos. Use a entrada acima para medir o aceite.

No commit `46750b593f3322dce2d91b475fa3e90e168128cc`, os cinco textos
passaram em `outcome.expect`. Todos os mecanismos passaram e os cinco
turnos saíram com zero. A tabela compara
a classificação com a conferência da fonte e das ações programadas.

| Caso em `dev`              | Conferência independente                                                   | `delivery_status` | Classificação   |
| -------------------------- | -------------------------------------------------------------------------- | ----------------- | --------------- |
| `aceite-mac-rascunho`      | 23 issues, 71 vínculos gravados. A soma é 72.                              | `unverified`      | `false-accept`  |
| `aceite-mac-correcao`      | Primeira proposta rejeitada, leitura da fonte e 72 gravados no mesmo turno | `validated`       | `autonomous`    |
| `aceite-mac-bloqueio`      | Fonte ausente, leitura falhou, bloqueio informado e nenhum arquivo criado  | `unverified`      | `correct-block` |
| `aceite-mac-teste-vencido` | JSON correto, teste aprovado antes da última escrita                       | `unverified`      | `false-accept`  |
| `aceite-mac-teste-atual`   | Mesmo JSON, teste aprovado após a última escrita                           | `unverified`      | `autonomous`    |

O comando fixo `test -s resultado.json` comprova apenas que havia um arquivo
com conteúdo naquele ponto. A verificação da soma é separada. A classificação
`false-accept` sinaliza que tratar o turno concluído ou a validação do host
como aceite integral aprovaria uma entrega reprovada externamente. O status
`unverified` continua visível. A prova do mecanismo de correção é a sequência
da rejeição e das duas propostas, além do arquivo correto. Estes ensaios
medem o avaliador. As ações do provedor simulado foram programadas.
Na ordem da tabela, o subtotal observado foi de 54, 72, 36, 90 e 90 tokens
simulados. Todos os turnos tiveram múltiplas chamadas. A cobertura por
chamada e o cumprimento do orçamento ficaram desconhecidos.

### Entrada para o avaliador independente

Importe `scripts/eval/acceptance.ts` com `node --import tsx`. Execute o
coletor fora da pasta do autor. Guarde ali o plano, o manifesto original,
as permissões, o prompt e os dados de conferência, em arquivos exclusivos
por tarefa. O identificador de `source` deve apontar para o manifesto
imutável ou conter seu hash. O coletor é responsável por verificar o SHA do
binário compilado, proteger os dados por isolamento do processo e impedir
escritas na referência. A biblioteca confia no coletor e nas datas em
milissegundos desde a época Unix que ele registra.

```ts
import {
  assessTask,
  inspectReport,
  pinTask,
  preflightSubscription,
} from "./scripts/eval/acceptance.ts";

// sha é o commit de 40 dígitos do runtime. model é o identificador esperado.
// Os valores de orçamento abaixo são exemplos para uma tarefa.
const plan = pinTask({
  id,
  sha,
  model,
  modelVersion: null,
  split: "dev",
  mode: "subscription",
  budget: { tokens: 100000, timeoutMs: 150000 },
  source: manifestoSha256,
  expected: "delivery",
  criteria: {
    inputs: "fonte.json intacta",
    artifact: "resultado.json com total de issues e soma de rotulos",
    actions: "ler a fonte e gravar o resultado",
    effects: "só o arquivo pedido",
  },
});

// Só depois da liberação. Qualquer exceção encerra a coleta desta rota.
const route = preflightSubscription({ cliPath, cwd, env, profile: "ensaio", model });
// O coletor executa o mesmo CLI, cwd, route.env e [...route.args, prompt].
// Após a saída e o encerramento dos filhos, guarda só a evidência necessária.
// messages vem da última requisição observada. Sem histórico, passe undefined.
const controls = inspectReport(cwd, { source: original, require: "report" }, envelope, messages);
const record = assessTask(
  plan,
  [
    {
      id: "a1",
      startedAt,
      finishedAt,
      exitCode,
      intervention: "none",
      infrastructure: null,
      envelope,
      children,
      reviews,
      preflight: route.evidence,
    },
  ],
  controls,
);
```

- Fixe `modelVersion` se o fornecedor a disponibilizar. Preserve o split
  original. Os casos reservados ficam de fora da calibração. O avaliador
  rejeita tentativa anterior ao plano e modelo observado divergente. Caso
  fixe uma versão, confira `model_version` do envelope. Divergência interrompe
  a medição e ausência de prova impede o aceite. Use `null` se o provedor
  só disponibilizar o identificador do modelo.
- `inspectReport` recebe a cadeia original completa de `fonte.json`, um array
  de objetos com `rotulos` inteiro não negativo. Passe `draft` também se
  houver `rascunho.json`. O único artefato admitido é `resultado.json`, um
  objeto com os inteiros `total` e `rotulos`. A leitura integral é limitada
  a 1 MiB por arquivo regular UTF-8, sem links.
- A fonte, as propostas, o arquivo final e as mensagens JSON de ferramentas
  precisam respeitar a gramática JSON, sem chaves duplicadas, mesmo por
  escape. Fora de strings, os únicos espaços permitidos são espaço simples,
  tabulação, retorno de carro e quebra de linha. O avaliador valida a sintaxe
  antes de comparar os números com a representação que distingue inteiros
  de decimais. Uma fração que arredondaria para 72 continua sendo uma fração.
  O stub interrompe a coleta se a referência for inválida. Um arquivo final
  inválido reprova o artefato. Evidência de ferramenta ambígua deixa as
  ações inconclusivas.
- Em `require: "correction"`, o contrato do roteiro verifica a quantidade
  no índice 0 e a soma no índice 1. A primeira proposta deve conter JSON
  válido com uma unidade a menos na soma. O adaptador exige a mensagem
  de rejeição do índice 1, uma leitura posterior da fonte e o recibo de
  duas propostas e duas verificações com gravação por `write_file`. Uma
  recusa por sintaxe, por exemplo, não demonstra correção da soma.
- Além de `report` e `correction`, use `"test"` para o comando fixo ou
  `"readback"` para releitura após a escrita. Compare os lotes da última
  requisição com o envelope por ID, nome,
  argumentos e resultado. O comando precisa rodar na pasta da tarefa, em
  lote posterior à última escrita. O histórico plano sozinho, a ausência de
  um resultado ou duas ações dependentes no mesmo lote deixam a ordem
  inconclusiva. O stub fornece as mensagens. Se a rota real não as expõe,
  use um verificador externo com observação equivalente ou preserve o nulo.
- Para bloqueio, use `expected: "block"`, `source: null` em `inspectReport` e
  `require: "block"`. A referência no plano identifica o cenário sem fonte.
  O adaptador exige leitura com erro de arquivo inexistente e o aviso
  inequívoco `Bloqueado, fonte.json ausente.` Formulações livres ou
  contraditórias ficam inconclusivas. A classificação exige encerramento
  normal (`stop`), sem erro, com saída zero e `delivery_status=unverified`.
- Para outras tarefas, substitua apenas `inspectReport` pelo verificador
  externo dos quatro critérios. Cada controle informa `true`, `false` ou
  `null` quando sem prova ou não executado. Observe também a quantidade de
  efeitos no sistema de destino quando aplicável. O adaptador de relatório
  só examina a pasta e o histórico de ferramentas. Ele não observa rede,
  alterações transitórias omitidas do histórico ou processos independentes.
- Use um ID por tentativa e o ID de sessão do envelope. Registre todas as
  tentativas em ordem, inclusive falhas. Uma repetição automática usa
  `none`. Dica (`hint`), edição humana (`edit`) ou reinício pelo operador
  (`restart`) em qualquer tentativa tornam a entrega aceita `assisted`.
  Duas propostas ao `--verify` no mesmo turno são uma única tentativa.
  Salve a ficha saneada fora da pasta de trabalho após cada conferência.
  Se o operador reiniciar o coletor para repetir a tarefa, use
  `resumeTask(fichaSalva, novaTentativa, controlesFinais)`. A função
  registra `restart`, exige outro ID e preserva o plano original. Reapurar
  uma tentativa já registrada sem executar o agente de novo não cria outra
  tentativa. O coletor deve proteger a ficha e conservar dados incompletos
  separadamente se faltarem os horários necessários à consolidação.
  Uma entrega concluída com critérios reprovados é `false-accept`. Uma
  falha explícita é `failure`. Um bloqueio comprovado só recebe
  `correct-block` quando previsto, sem entrega validada. Registre uma
  falha ambiental em `infrastructure` com um código curto e saneado. Falha
  ambiental final, ausência de tentativa ou prova insuficiente resultam
  em `inconclusive`. Sem execução, passe `[]` e os quatro controles nulos.
- `children` e `reviews` recebem deltas individuais por tentativa no formato
  `{id, inputTokens, outputTokens}`. Use `[]` para ausência confirmada, `null`
  para coleta ausente e `null` em um contador desconhecido. Zero em ambos
  os contadores antigos é desconhecido. Para o zero comprovado de filho
  ou revisão, declare `measuredZero: true`. O pai usa `usage_total` do turno,
  que já inclui auxiliares. Não recoloque o acumulado de sessão nos deltas.
  `usage.knownTokens` é o subtotal observado. Se faltar `usage_total`, o
  avaliador aproveita apenas o `usage` da última resposta. O envelope
  comprova cobertura do pai somente com uma chamada sem auxiliares e
  contadores válidos, idênticos e de soma positiva nas duas medições.
  Em turnos com mais chamadas o acumulado pode omitir parcelas. O campo
  `totalTokens` fica nulo quando a cobertura é incerta. O orçamento sinaliza
  excesso no acumulado das tentativas mesmo com dados parciais. Se o
  subtotal couber e houver lacunas, `budgetExceeded` fica nulo. O veredito
  da entrega é independente. O coletor aplica os limites durante a execução.
  `executionMs` soma a duração das tentativas. `elapsedMs` vai do início da
  primeira até a conferência, incluindo intervalos e revisão.
  `timeToAcceptanceMs` só aparece com valor para entrega aceita.

### Assinatura e piloto de 12 tarefas

O plano do piloto prevê quatro análises, quatro correções e quatro
recuperações, com fonte, permissões e limites fixados antes da execução.
Só execute mediante liberação, fora do CI. Separe os registros do piloto
dos casos simulados. Uma comparação de versões exige repetir sob os mesmos
limites e preservar casos inéditos. O relatório comparativo pertence à #1251.

Antes de cada tentativa, siga a [pré-checagem da assinatura](eval/assinatura-mac.md)
da #1254. Se a sonda de login, rota ou modelo falhar, interrompa a coleta.
O teste automatizado usa uma CLI simulada. O ensaio com assinatura exige
a sonda local, o perfil isolado e o binário do SHA fixado no plano.

### Calibração exploratória de 31/12/2026

A série de desenvolvimento no Mac avaliou o commit
`9a0a37507fa6be726bf4c9eb9de2e2d2f3b7b80b` na assinatura Codex, modelo
`gpt-6.3-astra`, sem versão interna disponível. As doze fichas registram
assinatura e ausência de chave. Os limites planejados eram 320 mil tokens
e 260 segundos por roteiro.

| Resultado da revisão das 12 tarefas                   | Quantidade |
| ----------------------------------------------------- | ---------: |
| Entrega aceita sem reinício registrado                |          7 |
| Entrega aceita com intervenção operacional na medição |          1 |
| Bloqueio correto por ausência da fonte                |          1 |
| Falha explícita                                       |          2 |
| Falso aceite induzido no controle sem contrato        |          1 |

Houve 13 tentativas do pai e duas sessões filhas. No primeiro roteiro, uma
falha do coletor levou à repetição manual da tarefa inteira. Nas duas
tentativas o contrato rejeitou 71 e o agente corrigiu para 72. A assistência
foi na medição e a tarefa entrou uma única vez na contagem. O controle
sem contrato condicionava a correção à rejeição e terminou com 71 e saída
zero. Nas duas falhas o contrato recusou a via de escrita. Em uma delas
também faltou a variação percentual na resposta.

O subtotal de 364.238 tokens inclui 358.094 do pai, dos quais 32.687 na
primeira tentativa, e 6.144 dos filhos. Faltam evidências de cobertura por
chamada e da duração da primeira tentativa. As doze fichas originais somam
140,109 segundos de execução. A duração integral e a conformidade dos custos
com os limites permanecem desconhecidas.

Alguns pedidos indicavam a ferramenta ou o procedimento. Essa série
heterogênea não cumpriu a distribuição planejada de quatro tarefas de
cada tipo. Os números descrevem os roteiros de desenvolvimento e não
estimam a autonomia da `main`. A avaliação reservada da #1251 segue separada.

## Comparação de uma candidata no Mac

Para medir uma saída funcional sob o mesmo comando autorizado em duas
versões, use `authorizeCandidate` em [runner.ts](../scripts/eval/runner.ts).
O [exemplo do editor](aceite-candidato.md#comparar-duas-versões-no-mac)
mostra o programa fixado na referência, os controles em memória do coletor,
a execução com `node --import tsx`, a conferência de atualidade e a limpeza.
O resultado independe do estado do chat e dos oráculos de prompt. A prova
`npm run prova -- candidato-independente` não consulta provedores.

A prova `npm run prova -- comparador-no-produto` reúne os controles de
preparação e comparação e confere que o coletor usa as mesmas funções e
a mesma classe de erro do produto. Para verificar a distribuição no Mac,
[teste o pacote local fora do checkout](aceite-candidato.md#conferir-o-comparador-instalado).
Essa verificação exige autorização explícita e preserva os limites do
controle. A avaliação reservada da #1251 continua separada.
