---
name: pr
description: Abre a pull request de uma branch do lohra-ts contra a `main`, já ligada à issue — `Closes #N` em texto puro, Acceptance Criteria copiados da issue como checklist, labels e milestone herdados (sem `state:*`/`epic`), e verificação pós-criação lendo a PR de volta. Tudo por `gh api` REST (o GraphQL é recusado nas sessões em nuvem, #1207). Use quando os gates locais e o dogfooding (ou o `N/A` declarado) estiverem feitos e o usuário pedir "abre a PR", "cria PR", "sobe isso pra review". NÃO use para mergear: quem implementa nunca mergeia; o orquestrador mergeia com CI verde + `review:approved` (ADR 0004).
argument-hint: '--issue N [--title "…"] [--dry-run]'
allowed-tools: Bash, Read, Grep
user-invocable: true
---

# /pr — pull request ligada à issue

## Pré-condições (gates, não passos)

1. Gates locais verdes e dogfooding feito (abaixo). Não há confirmação
   humana no caminho normal (ADR 0004): o revisor e o CI são os gates.
2. A branch traça de volta a uma issue (`--issue N`; o `<n>` do nome da
   branch `<type>/<n>-<slug>` é a mesma issue).
3. Gates locais verdes: os cinco listados em `CLAUDE.md` ("Gates") e
   `npm run prova -- <slug>`.
4. **Dogfooding real feito e positivo** quando o gatilho por substância do
   passo 4 de `.claude/rules/git-workflow.md` dispara (toca `src/`, ou chave
   de `package.json` que o runtime/tarball leem, ou entrada do lockfile fora
   do metadado da raiz): uma execução de verdade do runtime (Codex e/ou
   OpenRouter) com exit 0, `error: null` e `tool_calls` quando a tarefa
   exige tool. Vai no Test plan da PR; se o gatilho não dispara (só
   metadado, como `license`), o test plan diz `N/A` citando a chave tocada.

## Passos

1. `git push -u origin <branch>` se ainda não publicada.
2. Rodar o script — ele lê a issue, monta o body no template
   (`.github/PULL_REQUEST_TEMPLATE.md`), garante `Closes #N` em texto puro,
   copia os Acceptance Criteria como checklist e as seções `Proof` e `Files`
   da issue (aviso no stderr se a issue for anterior a esse padrão), cria por
   `gh api -X POST repos/<o>/<r>/pulls` com base `main`, aplica labels e
   milestone da issue, e **verifica**:

   ```bash
   .claude/skills/pr/scripts/open-pr.sh --issue <N> [--title "<título>"] [--dry-run]
   ```

   A verificação lê a PR de volta (`gh api repos/<o>/<r>/pulls/<n>`) e falha o
   script se o corpo não tiver a linha `Closes #N` em texto puro — é ela que
   fecha a issue no merge (`closingIssuesReferences` só existe no GraphQL).

3. Marcar no body os AC que foram atendidos; o que não foi fica explícito.
   Em `## Proof`, colar o `.prova/<slug>/resumo.json` da execução na branch
   (ou "N/A — …" e o que substitui a prova). Em `## Files`, conferir que
   `git diff --name-only main...HEAD` cabe nos globs.
4. Aplicar `state:in-review` na issue; reportar a URL e parar. **Quem
   implementa nunca mergeia** — o orquestrador mergeia quando CI verde e
   `review:approved` (`.claude/rules/orquestracao.md`).

## Regras

- `Closes #N` sempre em texto puro; `Closes **#N**` não fecha a issue.
- Base sempre `main`. Título em Conventional Commits, PT-BR.
- Labels e milestone iguais aos da issue.
- Uma PR por issue; se a branch resolve mais de uma, uma linha `Closes #N`
  por issue.
