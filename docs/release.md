# Release

Como cortar uma versão publicável de `lohra-ts` (issue #531, D2 do épico
#529 — "Distribuição pública"). `scripts/release.ts` (`npm run release --
<patch|minor|major|x.y.z>`) faz o bump e o commit; a tag e a publicação são
passos separados, feitos por outra pessoa/processo.

## O que o script faz

O script roda em duas fases. A fase **COMPUTE** só lê e valida — nada em
disco nem no git muda ainda, e qualquer recusa aqui é limpa (nenhum arquivo
tocado, nenhum commit criado):

1. Valida a árvore de trabalho limpa (`git status --porcelain` vazio) —
   recusa com `RELEASE_TREE_DIRTY` senão.
2. Valida o argumento: `patch`, `minor`, `major` ou um `x.y.z` explícito —
   qualquer outra coisa recusa com `RELEASE_INVALID_VERSION`.
3. Lê `version` de `package.json`, computa a versão-alvo (bump ou o
   `x.y.z` explícito), e confirma que ela é estritamente maior que a atual
   — senão `RELEASE_VERSION_NOT_GREATER` (só se aplica ao `x.y.z`
   explícito; um bump sempre soma 1 em algum componente). Se a versão atual
   em `package.json` não casar `x.y.z` (ex.: `1.0.0-beta`), recusa com
   `RELEASE_INVALID_CURRENT_VERSION` antes de comparar (`computeNextVersion` e
   `assertVersionIsGreater`).
4. Valida a branch atual: precisa ser exatamente `release/<versão-alvo>`.
   `main` recusa com a causa própria `RELEASE_BRANCH_MAIN`; qualquer outra
   branch (inclusive `release/<versão errada>`) recusa com
   `RELEASE_BRANCH_MISMATCH`.
5. Lê o `CHANGELOG.md` existente (se houver) e monta o conteúdo novo —
   sem gravar nada ainda. Se o arquivo existe e não começa EXATAMENTE por
   `# Changelog\n`, recusa com `RELEASE_CHANGELOG_HEADER_UNEXPECTED` em vez
   de descartar o que já está lá (ver "O que o script recusa" abaixo). Se há
   um `## [Unreleased]` que não dá para incorporar (ver "`[Unreleased]`"
   abaixo), recusa com `RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED`.

Só depois da fase COMPUTE inteira ter sucesso é que a fase **WRITE** roda:

6. Bump em `package.json` (`version`) e, se `package-lock.json` existir,
   nas duas ocorrências do pacote raiz do lockfile (`version` de topo e
   `packages[""].version`) — nunca nas `version` das dependências
   (`node_modules/**` dentro de `packages`), que ficam intactas.
7. Grava a seção nova do `CHANGELOG.md` (gerada a partir dos merges de PR
   — `git log --first-parent --merges`, ver abaixo) no topo do arquivo,
   acima das versões anteriores e no lugar do `[Unreleased]`, se houver.
8. `git add package.json CHANGELOG.md [package-lock.json]` +
   `git commit -m "chore(release): v<versão>"`.

**Nunca cria tag.** Isso é do owner (ou de um workflow futuro de D7), sobre
o merge commit da PR de release em `main` — nunca sobre o commit da branch
`release/<versão>` isolada, que não está em `main` até o merge.

## Sem rede

O script nunca chama `gh`/`gh api` nem qualquer outro serviço de rede. O
histórico de PRs vem inteiramente de `git log --first-parent --merges`
deste repositório: `--first-parent` restringe aos merge commits que
compõem a cadeia principal da branch (exatamente os merges de PR em `main`
— nunca os merges de `origin/main` DENTRO de uma feature branch, que o
passo 10c do fluxo de git produz para resolver conflito, e que não fazem
parte da cadeia principal de `main`). O título de cada entrada é a primeira
linha não-vazia do corpo do merge commit (o corpo que o GitHub grava como
o título da PR ao mergear) — ignorando linhas que começam com `#` (o bloco
`# Conflicts: ...` que o próprio `git merge` anexa quando o merge teve
conflito resolvido manualmente nunca é o título de verdade); sem corpo
utilizável, cai para o assunto do commit. O número da PR vem de `#<n>` no
assunto ou no corpo.

## Agrupamento do CHANGELOG

Sem `gh api`, não há como agrupar por milestone sem rede — o agrupamento é
pelo tipo do conventional commit no título (`feat` → Added, `fix` → Fixed,
`perf`/`refactor` → Changed, `docs` → Docs, `test` → Tests, `chore` →
Chore, `ci` → CI; qualquer outro prefixo, ou nenhum, cai em Other). Nada é
inventado: cada linha é o título real de um merge, com o número da PR entre
parênteses quando encontrado.

## `[Unreleased]`

Os itens escritos à mão em `## [Unreleased]` entram na seção da versão nova e
o título some do arquivo: não sobra um vazio. Os cortes anteriores não o
deixaram, e quem precisar anotar algo antes da próxima release o recria logo
abaixo de `# Changelog`.

- Cada item vai para o grupo de mesmo nome (`### Fixed` com `### Fixed`,
  escrito exatamente assim), antes dos itens gerados, com o texto e as linhas
  de continuação indentadas.
- A seção nova passa pelo prettier antes de ser escrita, com a config do
  repositório: o texto se mantém, e o espaçamento e os marcadores podem mudar
  (um item com linha em branco no meio faz a lista inteira ganhar linha em
  branco entre os itens). A recusa `RELEASE_CHANGELOG_FORMAT_FAILED` informa
  por que a formatação falhou, como prettier ausente, erro de execução, saída
  acima do limite, encerramento por sinal, código de saída com a mensagem de
  erro quando disponível ou saída vazia (inclusive só espaços).
- Os grupos saem na ordem de "Agrupamento do CHANGELOG". Grupo que só a mão
  escreve (`### Security`, por exemplo) vem depois, na ordem em que apareceu.
  Grupo sem item é omitido.
- Item manual que cita a mesma PR ou issue de um item gerado **não** é
  removido: os dois ficam. Para deixar um só, edite o `CHANGELOG.md` num
  commit na branch de release.
- O conteúdo antes de `[Unreleased]` e as versões anteriores não mudam.

O script recusa, com o número da linha e antes de escrever, o que não sabe
onde pôr: texto ou item fora de um grupo `###`, parágrafo ou linha quebrada
sem indentação, outro nível de título, um título `##` ou `###` indentado com 1
a 3 espaços (mesmo dentro de um item), um segundo título Unreleased, um título
com outra grafia (`## Unreleased`, com data ou link, inclusive
`## [x.y.z] - Unreleased` numa versão antiga) e `[Unreleased]` abaixo de uma
versão. As linhas `##` e `###` em um bloco de código ou comentário HTML
são parte do exemplo quando a abertura, o conteúdo e o fechamento ficam no
mesmo item da lista. O leitor Markdown do prettier reconhece os limites do
item, inclusive em subitens e citações. O exemplo pode ser o único conteúdo
do item e começar logo abaixo do marcador sozinho, com ou sem espaço depois
do marcador.
Um título com recuo insuficiente para permanecer no item é recusado na
linha original. Corrija o arquivo na branch de release, commite e rode de novo.

Para proteger títulos indentados, uma cerca precisa fechar explicitamente
com o mesmo delimitador. Espaços comuns e tabulações podem seguir o
fechamento. Um espaço não separável depois do delimitador faz a linha
continuar como conteúdo do código. Na informação após uma cerca de
crases, outra crase invalida a abertura.
O script confere se a seção formatada mantém cada exemplo no mesmo item e
conserva seu texto literal. O prettier pode acrescentar o fechamento a uma
cerca incompleta se preservar o texto e a posição do exemplo. Também
pode normalizar Markdown dentro de uma cerca, trocar tis por crases ou
decodificar uma entidade na informação após a abertura. Se mudar o conteúdo
do exemplo ou quebrar sua estrutura, o script recusa com
`RELEASE_CHANGELOG_FORMAT_FAILED` e informa a causa antes de gravar. Corrija
o exemplo na branch de release, commite e rode de novo.

## Histórico de versões

O [changelog da raiz](../CHANGELOG.md) reúne as versões recentes e aponta
para o [histórico de versões](historico-versoes.md). Antes de cortar uma
versão, confira se a nova seção cabe no limite de 800 linhas. Se precisar
abrir espaço, mova as seções mais antigas para o histórico em uma PR de
documentação antes do corte. Mantenha pelo menos as duas versões mais
recentes na raiz.

Mova cada seção inteira, do título da versão à linha anterior ao próximo
título de nível 2, e preserve a ordem, os bytes e as referências. Insira as
seções movidas acima das que já estão no histórico. Se precisar de mais
espaço, mova as seções mais antigas para páginas
`docs/historico-versoes-<sufixo>.md`. Liste os links relativos em
`docs/historico-versoes.md` da página mais recente para a mais antiga e
inclua em cada página um link de volta ao changelog da raiz.

Antes de abrir a PR de documentação, concatene as seções de versões da
raiz e do histórico, na ordem original, e compare byte a byte com o
changelog anterior. Exclua da comparação os cabeçalhos de página, a
navegação e `[Unreleased]`. Confira se cada versão publicada aparece uma
vez, se os links relativos abrem e se cada arquivo fica abaixo de 800
linhas após a mudança. Deixe margem na raiz para o próximo lançamento.

Mantenha `# Changelog` na primeira linha, `[Unreleased]` acima da primeira
versão e o link para o histórico abaixo das versões recentes. Valide a
inserção da próxima versão e a incorporação das notas pendentes em uma
cópia local descartável sem remoto e registre os resultados na PR.

## Pacotes de desenvolvimento da main

Uma instalação de desenvolvimento mostra `lohra <base>-dev.<contador>+<sha-curto>`.
A base planejada até a 0.9.0 é `0.9.0`. Assim que o manifesto oficial de
uma revisão da main passa a declarar 0.9.0, seus pacotes de desenvolvimento
passam a usar `0.9.1`. A regra usa o próximo patch da versão oficial gravada
no próprio commit a partir de 0.9.0. O lançamento de 0.10.0, por exemplo,
faz a base de desenvolvimento passar a 0.10.1. A base é determinada pela
revisão da origem. Publicar uma tag depois do corte preserva a identificação
de uma revisão que já foi empacotada.

O contador é a quantidade de commits na cadeia de primeiros pais desde a
raiz até a revisão, incluindo a revisão. Cada merge na main acrescenta uma
posição. Commits que entraram pelo segundo pai ficam fora da contagem e são
recusados como origem de um pacote da main. O sufixo final usa os primeiros
oito caracteres do SHA. O empacotamento recusa clones rasos para que o
contador seja estável.

Em um clone completo, atualize `origin/main` e exporte para uma pasta nova.
Ao omitir a revisão, o comando usa a ponta da `origin/main` local. Também é
possível passar um SHA da cadeia de primeiros pais para repetir um pacote anterior.

```bash
git fetch origin main
stage="$(mktemp -d)"
npm run export:main -- "$stage/source" <sha-da-main>
npm run pack:main -- "$stage/source" "$stage"
npm install -g --prefix "$stage/install" "$stage"/lohra-ts-*.tgz
"$stage/install/bin/lohra" --version
```

A exportação inclui `source.tar`, `origin.json` e o empacotador
`main-package.mjs`. É possível transportar os três juntos e rodar o
empacotador no destino sem histórico Git. Use uma pasta de saída existente.

```bash
node /caminho/da/exportacao/main-package.mjs pack /caminho/da/exportacao /pasta/de/saida
```

Por padrão, o empacotador pode buscar dependências para o build. Acrescente
`--offline` se o cache do npm já contiver as dependências da revisão. O
empacotador valida a correspondência entre a origem e os bytes exportados
antes de instalar dependências. Origem ausente ou inconsistente interrompe
a geração com uma causa explícita. O manifesto com a versão de desenvolvimento
é escrito só na cópia descartável do empacotamento. No comando
`lohra --version`, a identidade vem do manifesto instalado e funciona sem Git.

O fluxo oficial usa `npm pack` e a versão limpa do manifesto, como
`lohra 0.9.0`. Em um pacote de desenvolvimento instalado, `lohra update`
continua consultando a versão pública. Uma versão pública anterior à base é
ignorada. A versão pública igual à base ou superior pode ser oferecida como
atualização, com as confirmações usuais. Para avançar a uma revisão da main,
gere e instale o pacote dessa revisão.

## Fluxo completo

A PR de release **não é especial** — segue o mesmo fluxo issue-first de
qualquer outra mudança (`.claude/rules/git-workflow.md`), com uma issue de
tracking, revisor e merge pelo orquestrador:

```
owner:        cria a issue "chore(release): v0.0.12" (skill issue)
owner/agente: gh issue develop <N> --base main --name release/0.0.12
              (o push da ref nova é o lock da issue, como qualquer branch)
agente:       git fetch --tags origin           # o corte do CHANGELOG é a maior tag v*
agente:       npm run release -- patch          # ou minor/major/x.y.z
agente:       edita README.md à mão: a versão na linha "Current version: `x.y.z`.
              Changes since …" (`tests/t22-docs.test.ts` prende a frase inteira
              contra package.json; `scripts/release.ts` ainda não a atualiza)
agente:       dogfooding real: mudar `version` dispara o gatilho do passo 4 de
              git-workflow.md; registra o resultado no test plan
agente:       git push -u origin release/0.0.12
agente:       abre PR (Closes #N, AC copiados) — skill pr, state:in-review
CI:           checks + provenance + escopo + contratos + controle-negativo
              (obrigatórios), checks-macos + pack-check + auditorias (o hook de
              merge também os exige verdes) e mutations (`.github/workflows/mutations.yml`, `on: pull_request`
              sem filtro de paths — required desde #225; o diff é só
              package.json/package-lock.json/CHANGELOG.md/README.md, então
              `plan` decide count 0, `mutate` é pulado e o resumo passa em
              segundos; contratos não tem o que reprovar; controle-negativo
              faz SKIP por regra própria (`lib.ts#ehPrDeRelease`, #694)
              quando a branch é `release/<x.y.z>` e o diff é só
              manifesto/lockfile/CHANGELOG/README)
revisor:      avalia como qualquer PR — AC, escopo, invariantes
orquestrador: merge commit só com checks verdes + review:approved
              (gh pr merge --merge; Closes #N fecha a issue de tracking)
qa:           merge tocou package.json → merge de risco (orquestracao.md
              passo 11): roda a suíte inteira + `npm run mutations:all` em
              worktree pinado; só reporta, nunca corrige
owner:        git tag -a v0.0.12 <merge-commit> && git push origin v0.0.12
release.yml:  publica no npm com provenance e cria a GitHub Release (D7, abaixo)
```

## Publicação (D7, `.github/workflows/release.yml`)

O push de uma tag `v*` dispara `release.yml` (#536). O mesmo job também
aceita `workflow_dispatch` com input `tag`, para republicar uma tag que já
existe sem movê-la (ver abaixo). O job, num só runner Ubuntu com Node 22:

1. confere que a tag aponta para um commit de `main` (`git merge-base
--is-ancestor HEAD`) e que `v<versão>` bate com `package.json#version` —
   qualquer divergência falha antes de instalar;
2. instala `npm@11.21.2` e então `npm ci` → `npm run build` →
   `npm run pack:check` (o mesmo gate do CI);
3. `npm pack` e `npm publish --provenance --access public` com
   `LOHRA_SKIP_PREPARE=1` — a autenticação é OIDC (`id-token: write`) via
   **trusted publisher** configurado pelo owner na página do pacote no npm
   (repositório `marcelusfernandes/lohra-ts`, workflow `release.yml`);
   nenhum token vive no repo nem em `secrets`;
4. `gh release create v<versão>` anexando o `.tgz` e a seção
   `## [<versão>]` do `CHANGELOG.md` como notas.

Trusted publishing exige npm >= 11.5.1; o npm que vem com o Node 22 é 10.x.
O pin é `11.21.2`, não o dist-tag latest: no
[run 42035117059](https://github.com/marcelusfernandes/lohra-ts/actions/runs/42035117059)
esse dist-tag instalou o npm 12.2.2, e `npm pack --json` passou a ser um
objeto indexado pelo nome do pacote (`{ "lohra-ts": { "filename": "…" } }`).
`scripts/pack-check.ts` lê `[0].filename`; com o objeto o campo vem
`undefined` e o script lança `PACK_TARBALL_MISSING` (linha 546). A linha 11
ainda emite `[{ "filename": "lohra-ts-<versão>.tgz" }]`. O conserto fica no
workflow para o tarball da tag não precisar de outro `pack-check.ts`.

### Republicar uma tag que já existe

`workflow_dispatch` roda o `release.yml` da ref em que o dispatch é
disparado (depois do merge, `main`) e faz checkout da tag. O `.tgz` é a
árvore da tag. A tag não é movida nem recriada.

Só vale para uma tag cuja versão ainda não está no npm (`npm view lohra-ts versions`);
o registry recusa republicar uma versão existente.

```bash
gh workflow run release.yml --ref main -f tag=v<x.y.z>
```

Não usar `--ref v<x.y.z>`: isso seleciona o `release.yml` congelado na tag, que pode
ser anterior ao pin do npm. Pelo mesmo motivo, não usar "Re-run" de um run antigo.

A procedência SLSA grava `GITHUB_SHA` e `GITHUB_REF` do run do Actions
(`libnpmpublish`). Num dispatch a partir de `main`, esse SHA é o do
workflow em `main`, não o commit da tag. O `.tgz` sai do checkout da tag.

`tests/ci-release-workflow.test.ts` pina essa forma (gatilho, permissões,
ordem dos steps, ausência de `NODE_AUTH_TOKEN`/`secrets.`). O primeiro
`npm publish` de um nome novo não pode ser por trusted publisher (o
pacote precisa existir para receber a configuração): a primeira versão é
publicada à mão pelo owner com `npm login` + `npm publish --access
public`, e daí em diante é a tag.

Nada de "owner mergeia" ou "sem revisor": merge só pelo orquestrador
(`.claude/rules/git-workflow.md` — regras invioláveis), sobre checks verdes
e `review:approved`, exatamente como qualquer outra PR. A única etapa
exclusiva do owner é criar a tag depois do merge — isso sim é intencional
(D7/gate humano de publicação, `docs/adr/0004-trabalho-autonomo.md` item 9),
porque o script nunca cria tag.

## O corte do CHANGELOG depende das tags

`lastReleaseTag` usa a maior tag `v*` que o clone enxerga. Num clone sem as tags (raso
ou sem `git fetch --tags`), `mergesSince` varre o histórico inteiro e o CHANGELOG da
versão nova repete entradas já publicadas.

## O que o script recusa (e por quê)

| Causa                                            | Fase    | Quando                                                                               |
| ------------------------------------------------ | ------- | ------------------------------------------------------------------------------------ |
| `RELEASE_TREE_DIRTY`                             | COMPUTE | `git status --porcelain` não vazio                                                   |
| `RELEASE_INVALID_VERSION`                        | COMPUTE | argumento não é `patch`/`minor`/`major` nem `x.y.z`                                  |
| `RELEASE_PACKAGE_JSON_VERSION_MISSING`           | COMPUTE | `package.json` sem `version` string                                                  |
| `RELEASE_VERSION_NOT_GREATER`                    | COMPUTE | `x.y.z` explícito ≤ à versão atual (regressão de versão)                             |
| `RELEASE_INVALID_CURRENT_VERSION`                | COMPUTE | `version` de `package.json` é string mas não casa `x.y.z` (ex.: `1.0.0-beta`)        |
| `RELEASE_BRANCH_MAIN`                            | COMPUTE | branch atual é `main`                                                                |
| `RELEASE_BRANCH_MISMATCH`                        | COMPUTE | branch atual não é `release/<versão-alvo>`                                           |
| `RELEASE_CHANGELOG_HEADER_UNEXPECTED`            | COMPUTE | `CHANGELOG.md` existe e não começa exatamente por `# Changelog\n`                    |
| `RELEASE_CHANGELOG_UNRELEASED_UNEXPECTED`        | COMPUTE | `[Unreleased]` que não dá para incorporar (ver "`[Unreleased]`" acima)               |
| `RELEASE_CHANGELOG_FORMAT_FAILED`                | COMPUTE | falha do prettier, seção vazia ou alteração de conteúdo ou estrutura de um exemplo   |
| `RELEASE_GIT_ADD_FAILED`/`RELEASE_COMMIT_FAILED` | WRITE   | `git add`/`git commit` falharam (stderr no erro) — depois que os arquivos já mudaram |

Toda causa de fase **COMPUTE** roda antes de qualquer escrita — a garantia
vem da estrutura do script: `planRelease` (só leitura) termina inteiro antes
de qualquer `writeJson`/`writeFileSync`, então
uma exceção em `planRelease` nunca deixa arquivo alterado nem commit criado.
Os testes de `tests/release-script.test.ts` conferem essa garantia de forma
desigual por causa: só o teste de `RELEASE_CHANGELOG_HEADER_UNEXPECTED`
(`tests/release-script.test.ts:223-245`) checa as três coisas juntas —
`package.json` e `CHANGELOG.md` bit a bit como estavam, `git status
--porcelain` vazio e o `git log -1` inalterado; os testes de
`RELEASE_BRANCH_MAIN` (:184-192), `RELEASE_INVALID_VERSION` (:209-218) e
`RELEASE_VERSION_NOT_GREATER` (:266-275) checam só a `version` de
`package.json`; os de `RELEASE_BRANCH_MISMATCH` e da versão-alvo explícita
igual à atual checam só o `throw`.

As duas causas de fase **WRITE** (`RELEASE_GIT_ADD_FAILED`,
`RELEASE_COMMIT_FAILED`) são a exceção: nelas os arquivos JÁ foram escritos
em disco quando o `git add`/`git commit` falha — não há atomicidade
possível ali (o Node não tem transação sobre dois processos `git`
separados). Se isso acontecer, **não** rode `git checkout -- .`, `git
reset --hard` nem qualquer comando destrutivo, e **não** rode `npm run
release` de novo sem antes resolver a árvore — a validação
`RELEASE_TREE_DIRTY` da fase COMPUTE recusaria de imediato, porque o bump
anterior ficou modificado e sem commit. O operador inspeciona `git
status`/`git diff` e decide:

- se o conteúdo está correto (a causa mais provável é `git commit`
  recusado por um hook local): termina o commit manualmente — só com os
  arquivos que `touchedPaths` já lista (`runRelease`, em `scripts/release.ts`:
  `package.json`, `CHANGELOG.md` e `package-lock.json` quando existir),
  nunca `git add -A`, que também adicionaria ao stage qualquer outra coisa
  não relacionada que porventura já esteja na árvore
  (`git commit -m "chore(release): v<versão>"`);
- se não está (escrita parcial, disco cheio, etc.): descarta só essas
  mudanças com `git stash` — nunca `git checkout -- .`/`git reset --hard`,
  que também apagariam qualquer outra coisa não commitada que porventura
  exista na árvore — e roda `npm run release` de novo a partir de uma
  árvore limpa.

## Referências

- `scripts/release.ts` — implementação (`parseVersionArg`,
  `computeNextVersion`, `mergesSince`, `buildChangelogSection`, `runRelease`).
- `tests/release-script.test.ts` — bancada com repositórios git temporários
  (`mkdtemp` + `git init`), sem rede.
- `tests/release-unreleased.test.ts` — o destino de `[Unreleased]`.
- `docs/provenance.md` — o invariante de ancestralidade que a tag precisa
  respeitar (a tag fica sobre um commit de `main`, nunca sobre um commit
  isolado da branch de release).
- `docs/parity-validation.md:18` — de onde `version: 0.0.11` veio
  originalmente (herdada do Python pinado).
