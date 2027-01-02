---
name: worktree-segura
description: Como trabalhar num worktree isolado do lohra-ts sem perder trabalho nem quebrar o gate compartilhado — provas antes da primeira linha, git não destrutivo, checkpoint a cada verde, rodada 2 na mesma branch, conflito com main por merge. Use no início de toda implementação em worktree (agentes `implementador`, `qa`, `documentador`) e sempre que um hook de Stop ou de escrita reclamar. NÃO use fora de worktree.
---

# Worktree segura

Adaptada do Apollo (`worktree-segura`), que a adaptou do Marvinz: quase toda
turbulência vem de vários escritores numa árvore só; isolar primeiro resolve a maioria.

## A. Antes da primeira linha

1. **`node_modules` e `dist/` existem?** Worktree nasce só com arquivos versionados.
   `.claude/settings.json` declara `worktree.symlinkDirectories: ["node_modules"]`, então o
   Claude Code linka o do checkout principal. Se `test -d node_modules` falhar, rode
   `CI=1 LOHRA_SKIP_PREPARE=1 npm ci` dentro do worktree. Os scripts das dependências
   rodam normalmente, inclusive a preparação dos binários nativos. `CI=1` evita que o
   pós-instalação do Lefthook reinstale os hooks compartilhados e `LOHRA_SKIP_PREPARE=1`
   faz o mesmo no [prepare do Lohra](../../../scripts/prepare.mjs).
   Se o ambiente habilitar explicitamente `LEFTHOOK`, instale as dependências da mesma
   revisão em um checkout descartável com Git independente e copie o `node_modules`
   para o worktree sem dependências.
   Aplique as variáveis só ao comando de instalação isolada. Para a preparação inicial do
   checkout de desenvolvimento, use `npm ci`. Execute normalmente as verificações de
   commit, push, prova e integração. Depois **`npm run build`**: é o gate nº 1 da lista
   canônica do CLAUDE.md, e o dogfooding do código **deste** worktree é
   `node dist/cli.js` depois de buildar aqui (item 4).
2. **A base é a certa?** `git fetch origin && git merge-base --is-ancestor origin/main HEAD`.
   Se a issue depende de outra, `grep -rn "<símbolo do pré-requisito>" src` tem de achar —
   worktree velho não vê o que a outra issue entregou.
3. **Consigo escrever?** `printf x > .scratch && rm .scratch`. O hook `protege-escrita`
   reclama agora, não na terceira edição — e nega `docs/reference/` e `lohra/` sempre.
4. **Vai fazer dogfooding?** As chaves vivem em `~/.lohra/.env` (`LOHRA_HOME`), fora do
   repo — nada precisa ser copiado para o worktree.
   `node dist/cli.js doctor --json | jq .environment.usable`, depois de `npm run build`,
   tem que ser `true`. Não use um `lohra` ou `lohra-ts` do PATH: ele roda outro `dist/`,
   não o deste worktree. Sem provider utilizável (o caso comum em sessão de nuvem), peça
   o dogfooding ao orquestrador.

## B. Enquanto trabalha

5. **Nunca git destrutivo:** `reset --hard`, `checkout <arquivo>`, `clean` apagam trabalho
   não commitado (`stash` é permitido, mas só sobre o seu próprio trabalho). Para comparar
   use `git diff <ref>` e `git show <ref>:<path>`. Perdeu algo? `git reflog` primeiro.
6. **Checkpoint a cada verde.** Um teste que passou, um `tsc` limpo: commit. A única cópia
   do trabalho não commitado é a árvore.
7. **Teste vermelho compila.** Um teste que importa símbolo inexistente é erro de
   compilação e trava o Stop hook (`tsc --noEmit`). Exporte um stub que lança
   (`throw new Error("not implemented")`) e faça o vermelho ser de runtime. Commit como
   `test(red): …` **com os testes e os stubs juntos**: o check `controle-negativo` só
   aceita base vermelha por erro estrutural se existir um `test(red):` no range que toca
   os testes do diff e adiciona `throw new Error(` em arquivo não-teste.
8. **Confira com o comando exato do gate**, não com uma versão parcial: os cinco gates
   listados em `CLAUDE.md` ("Gates") e `npm run prova -- <slug>`. Um `tsc -p` parcial
   ou um `vitest` num arquivo só dá verde falso.
9. **Desconfie de erro velho.** O Stop pode reportar um estado que a última edição já
   corrigiu. Rode de novo antes de "consertar" o que já passou.
10. **Falha fora do seu diff pode ser do ambiente.** Rode o mesmo arquivo de teste na
    `main` intocada, no mesmo ambiente
    (`git worktree add --detach <dir> origin/main`, com `node_modules`). Falhou lá também:
    não é sua. Registre no test plan e não "conserte" o teste nem o produto; o CI é a
    referência. Em sessão de nuvem (root, sem IPv6 de loopback) falham sempre, medido em
    2026-12-31: `auth-core` (2), `cron-store` ("unreadable"), `tools-local` (arquivo só
    de leitura), `dashboard-host` (`::1`) e `dashboard-token` (2).

## C. Rodada 2 ou mais da mesma issue

Você nasceu num worktree novo; o da rodada anterior não é seu. Parta da própria branch:
`git fetch origin && git checkout <branch> && git merge --ff-only origin/<branch>`.
Manter o nome importa: o Stop hook tira dele o slug da prova.

Se o git recusar porque outro worktree está com a branch, use
`git checkout -b <branch>-rN origin/<branch>`. Nesse caso o Stop hook procura
`prova/<slug>-rN.ts`, não acha e **não roda a prova**: rode você
`npm run prova -- <slug>`, com o slug original, antes de cada push.

No fim, `git push origin HEAD:<branch>` — fast-forward, nunca force (o hook e o `pre-push`
negam).
Se o push não for fast-forward, alguém tocou a branch: `git merge origin/<branch>` e tente
de novo.

## D. Conflito com `main`

**Branch ainda não publicada:** `git fetch origin && git rebase origin/main`.
**Branch já publicada (PR aberta):** `git fetch origin && git merge origin/main`, resolva,
commit de merge, push normal. Rebase aqui exigiria push forçado, negado em qualquer
branch. O merge final é por merge commit (ADR 0004), então o histórico da branch fica
como está. Depois de resolver, rode os gates de novo antes de atualizar a PR.
