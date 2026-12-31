# lohra-ts

Runtime de agente em TypeScript e **linha principal** do produto
(`typescript-mainline`, ver `docs/gate-decision-t22.md`).

Desde **2026-09-04**, por decisão do owner, o desenvolvimento é **independente
do Lohra Python** (`github.com/marcelusfernandes/lohra`). O Python é referência
histórica, não oracle: nada precisa ser confirmado contra ele antes de
implementar, e nenhuma saída deste runtime precisa reproduzir bytes dele
(`docs/adr/0003-native-wire-format.md`).

**IMPORTANTE:** não se implementa nada em `lohra/`. O checkout é gitignorado,
opcional e somente leitura.

## Meta de produto

Núcleo headless orientado a eventos → **TUI** (Ink) → **GUI Electron**
(Mac + Windows). TUI e GUI são renderers do mesmo protocolo de eventos.

- O protocolo em uso são os frames JSON-RPC do gateway:
  `src/gateway/ws/connection.ts` e `src/gateway/rpc/`. `src/events/protocol.ts`
  é um rascunho que nada em `src/` importa: não construa renderer sobre ele.
- Não há código de TUI. A base (framework, modo de render, transporte) espera
  decisão do owner na issue #619.
- Plataforma em foco: macOS, com CI também em Linux. Windows não é suportado e
  está fora do foco desde 2026-12-31 (#1202, #1203).

## Mapa do código

Onde mexer, e o que costuma passar despercebido:

- **Turno:** `src/conversation/runtime.ts` (`ConversationRuntime`) é o único
  laço de modelo e ferramentas. Chat, cron, gateway, `serve` e agentes filhos
  constroem um; não crie um segundo laço.
- **Entradas:** `src/cli.ts` despacha para `src/commands/`; as flags vivem em
  `src/cli/arg-spec.ts`. O gateway é `src/gateway/`; o servidor compatível com
  OpenAI é `src/server/`.
- **Provedores:** perfis, modelos padrão e janelas em
  `src/providers/registry.ts`; clientes HTTP e classificação de erro em
  `src/transports/`; credenciais em `src/auth/`.
- **Tools:** definições em `src/tools/builtin-definitions.ts`, com orçamento de
  tamanho e ordem presos por `tests/builtin-definitions-budget.test.ts` (tool
  nova entra no fim). O filho herda as tools do pai menos
  `CHILD_EXCLUDED_TOOLS` (`src/tools/child.ts`): **tool nova, inclusive MCP,
  chega ao filho se não for excluída ali.**
- **Filhos e workflow:** `src/orchestration/` executa agentes filhos;
  `src/workflow/` é o engine durável (`engine.ts`), o serviço (`service.ts`) e
  o sandbox das folhas (`sandbox.ts`, que recusa `terminal`).
- **Prompt:** `src/context/` monta as três faixas do system prompt
  (`docs/system-prompt.md`). Notas entre sessões em `src/learn/`; memória e
  perfil em `src/memory/`; skills em `src/skills/`.
- **Estado:** SQLite em `src/state/` (esquema em `schema.ts`, leases e fences
  em `locks.ts`; `docs/state-sqlite.md`). Caminhos sob `LOHRA_HOME` saem de
  `src/config/paths.ts`.
- **JSON com números de provedor ou do estado:** `src/serialization/json-numbers.ts`,
  que preserva inteiro grande e float; `JSON.parse` puro perde os dois.

## Decisões já tomadas

- `docs/gate-decision-t22.md` — lohra-ts é a mainline (2026-09-03).
- `docs/adr/` — decisões arquiteturais; a 0003 define o wire-format próprio,
  a 0004 o trabalho autônomo (orquestrador mergeia com CI + revisor).
- `docs/decisions/` — notas de decisão datadas (doutrina, comportamento
  observado; sem gate humano, ao contrário de uma ADR); formato e diferença
  em `docs/decisions/README.md`.
- Issues e milestones no GitHub registram o trabalho em andamento.

## Convenções

- TDD: teste primeiro, cobertura alta. Mutation testing (`npm run mutations:all`,
  fatias em `scripts/mutations/slices.json`; mecânicas, catálogo e contagem em
  `docs/mutation-testing.md`) é a evidência de que os testes prendem
  comportamento.
- TypeScript `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`.
- Arquivos pequenos (200–400 linhas típico, 800 max). O check `contratos`
  reprova arquivo novo acima de 800 e arquivo já acima que cresça. Vários
  módulos centrais (`cli.ts`, `commands/chat.ts`, `conversation/runtime.ts`,
  `workflow/service.ts`, `workflow/engine.ts`) estão no limite ou acima dele:
  confira com `wc -l` antes e ponha o código novo em outro módulo.
- Conventional commits.
- Fail-closed: exceção nunca é engolida silenciosamente (log ou propaga).
- Imutabilidade: nunca mutar estruturas compartilhadas; retornar cópias.
- Sem segredos no repo.
- `docs/reference/` é documentação histórica do Python — não editar; não é
  normativa.
- Gates (lista canônica; os outros documentos citam esta): `npm run build` →
  `typecheck` → `lint` → `format:check` → `test`, e `npm run prova -- <slug>`
  na branch de uma issue. O CI (`.github/workflows/ci.yml`) roda os mesmos em
  Node 22 no Linux, repete a suíte, o build e o `pack:check` no macOS
  (`checks-macos`) e verifica que todo SHA aprovado em `docs/provenance.json` é
  ancestral do HEAD (formato e script em `docs/provenance.md`). Em PR roda também
  `escopo`, `contratos`, `controle-negativo` e as fatias de mutação que o diff
  exige (`mutations.yml`). O hook de merge exige todos os checks verdes, inclusive
  os que a ruleset não exige (`pack-check`, `audit-production`).
- Em sessões de Claude Code, `.claude/settings.json` formata e aplica
  `eslint --fix` a cada arquivo editado.
- Fluxo de git (issue-first, branch por issue, PR para `main`, sem
  force-push): `.claude/rules/git-workflow.md`. Quem mergeia e quando:
  `.claude/rules/orquestracao.md` e `docs/adr/0004-trabalho-autonomo.md`.
- Agentes de projeto (`.claude/agents/`): `implementador` (sonnet, worktree,
  TDD → PR, nunca mergeia), `revisor` (opus, só leitura, JSON; o
  orquestrador aplica a label), `qa` (suíte inteira + mutação em merge de
  risco; só reporta), `documentador` (docs pós-merge). Skill
  `worktree-segura` para quem escreve em worktree.

## Invariantes do runtime

Propriedades de engenharia deste runtime — durabilidade, trabalho limitado,
falha explícita — independentes de qualquer outra implementação:

1. System prompt construído uma vez por sessão e congelado; memória/skills
   mudam disco, nunca o prompt vivo.
2. Falha nunca é silenciosa — fault com causa em todo caminho.
3. Budget/fan-out nunca unbounded.
4. Escrita de estado cross-process sempre sob lease/fence.

## Artefatos históricos

Existem porque o repositório nasceu como port com paridade obrigatória. O
harness bilateral (`scripts/parity/`, 475 arquivos, 70 scripts npm com
prefixo `parity`/`probe`) foi apagado em #167 (PR #212, 2026-09-08);
inventário completo da perda em `docs/regression-inventory.md`. Nenhum
artefato listado abaixo é requisito hoje:

- `lohra/` e o venv do Python pinado associado — gitignorados, opcionais,
  somente leitura no disco de quem trabalha; nome e procedimento (histórico)
  em `docs/parity-validation.md`.
- `docs/reference/` e `docs/parity-validation.md` — documentação e
  procedimento bilateral de aceite; históricos.

A definição executável do comportamento hoje é `tests/**` e
`tests/fixtures/**`.
