# SQLite: busy_timeout e detecção de contenção

Comportamento de `src/state/connection.ts` e `src/state/audit-repository.ts`
na conexão única aberta por `openStateDatabase`/`openStateForEnvironment`
(issue #235).

## `busy_timeout`

`openStateDatabase` pina `database.pragma("busy_timeout = ...")` na abertura
da conexão, antes de aplicar o schema. O padrão é **5000ms**.

`LOHRA_SQLITE_BUSY_TIMEOUT_MS` sobrepõe o padrão: precisa ser um inteiro
decimal `>= 0` (`0` é válido — desliga o busy handler do driver). Qualquer
outro valor — negativo, fracionário, notação científica (`1e3`), texto,
string vazia ou só espaços — levanta `StateError` com `code =
"SQLITE_BUSY_TIMEOUT_INVALID"` na abertura da conexão; o valor nunca é
ignorado em silêncio.

```
LOHRA_SQLITE_BUSY_TIMEOUT_MS=250   # válido: busy_timeout = 250
LOHRA_SQLITE_BUSY_TIMEOUT_MS=-1    # StateError: SQLITE_BUSY_TIMEOUT_INVALID
LOHRA_SQLITE_BUSY_TIMEOUT_MS=abc   # StateError: SQLITE_BUSY_TIMEOUT_INVALID
```

`openStateForEnvironment(environment, options)` lê a variável do mesmo
`environment` usado para resolver `stateDatabasePath` (ver `LOHRA_HOME` e
`LOHRA_PROFILE`), a menos que `options.environment` seja passado explicitamente
(uso de teste, para isolar do processo real). `openStateDatabase(path,
options)` sem `options.environment` cai para `process.env`.

## Diretório do estado no Windows

No Windows, `openStateDatabase` cria o diretório do `state.db` que ainda não
existe com acesso só do dono, sem herança, nível a nível, em vez do `mkdir`
comum (`src/state/connection.ts:124`). Vale também para quem importa
`openStateDatabase` do pacote (`src/index.ts:4`): abrir o estado num diretório
novo abre processos `powershell.exe`. Em caminho ou volume que não pode ser
protegido (componente 8.3, UNC, volume não fixo ou não NTFS) a criação cai no
`mkdir` comum e o estado abre como antes. Diretório que já existe não é
alterado. Fora do Windows segue `mkdirSync` recursivo
(`src/state/connection.ts:125`). Regras e limites em
[windows-home.md](windows-home.md).

## Detecção de BUSY

`AuditRepository` usa `isBusyError(error)` (chamado pelo retry de
`AuditTrail`, `src/workflow/audit-trail.ts:252-273`) para decidir se vale a
pena tentar de novo. A checagem prioriza o código que o driver
(`better-sqlite3`) anexa ao erro:

1. **`error.code` presente e é `SQLITE_BUSY`, `SQLITE_BUSY_RECOVERY` ou
   `SQLITE_BUSY_SNAPSHOT`** → contenção, `true`. São os três códigos que o
   SQLite deriva de `SQLITE_BUSY` (`deps/sqlite3/sqlite3.h` dentro de
   `node_modules/better-sqlite3`); o timeout expirando surge como
   `SQLITE_BUSY` puro.
2. **`error.code` presente mas fora desse conjunto** → decide sozinho,
   `false`. Um código "estranho" nunca cai para o texto — evita que uma
   mensagem que por acaso contenha "busy" mascare um erro de outra natureza
   (ex.: `SQLITE_CONSTRAINT`).
3. **Sem `error.code`** (erro genérico, sem driver por trás) → fallback para
   o texto histórico, `/database is (?:locked|busy)/i` contra
   `error.message`.

## Migrações aditivas (`addedColumns`)

`src/state/schema.ts` mantém `addedColumns` — uma lista `[tabela, coluna,
declaração]` aplicada por `addMissingColumns` (`src/state/connection.ts:68-76`)
a cada abertura: um `ALTER TABLE <tabela> ADD COLUMN <coluna> <declaração>`
por entrada, engolindo só o erro `duplicate column name` (banco que já tem a
coluna — idempotente); qualquer outro erro de `ALTER TABLE` propaga
(fail-closed), nunca é silenciado.

Algumas entradas de `addedColumns` já estão embutidas em `applicationSchema`
(a tabela nasce com a coluna desde a issue que a introduziu) — a entrada
sobrevive só para migrar um banco criado ANTES disso. Outras nunca entraram
na DDL crua e dependem só do `ALTER TABLE` para existir em qualquer banco.

`tests/state-migrations.test.ts` (issue #481) é o contrato durável dessa
migração: um `it` por entrada REAL de `addedColumns`, cada um abrindo um
banco criado SEM aquela coluna (a DDL completa, com a coluna removida via
`ALTER TABLE ... DROP COLUMN` quando ela já vier embutida) por
`openStateDatabase` do HEAD e afirmando a coluna e o tipo declarado via
`PRAGMA table_info` — nunca um banco que o próprio HEAD já cria completo, o
que mascararia uma migração quebrada. Um caso adicional cobre o fail-closed:
uma tabela substituída por uma view do mesmo nome faz o `ALTER TABLE` falhar
com um erro que não é `duplicate column name`, e o teste confere que ele
propaga em vez de ser engolido.

## Registro local de atividade

O [registro da #1319](lohra-watch.md#registro-local-por-perfil) usa quatro tabelas aditivas. A abertura normal de `state.db` as cria tanto em bases novas quanto nas anteriores.
O arquivo é o limite do perfil. O host resolve o caminho autorizado antes de criar o escritor. Os UUIDs públicos de perfil e sessão servem para correlação.

| Tabela             | Função                                                                                          | Padrão por arquivo              |
| ------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------- |
| `activity_clock`   | Geração da base, posição confirmada, maior posição descartada e contagem de estados descartados | Uma linha                       |
| `activity_events`  | Histórico por posição, com unicidade de origem e sequência                                      | 15 min, 4.096 itens, 2 MiB      |
| `activity_state`   | Última projeção e início confirmado por origem, sessão e tentativa de tarefa ou chamada         | 1 h, 512 itens, 512 KiB         |
| `activity_origins` | Última sequência, perfil, posse e sinal de cada origem                                          | 1 h sem sinal e até 512 origens |

Cada linha de histórico conta os bytes UTF-8 do JSON compacto mais 128 bytes de reserva para as demais colunas, incluindo o motivo opcional de lacuna. O estado usa 256 bytes de reserva por ação.
O aviso da #1394 usa o mesmo evento de lacuna v1 e grava o motivo `capacity` na coluna aditiva `activity_events.gap_reason`, na mesma linha. O limite da coluna admite apenas esse código ou `NULL`. O motivo segue a retenção do evento e o filtro por sessão omite ambos.
Leitores anteriores exibem a lacuna genérica e continuam lendo o histórico. Leitores atuais consultam a presença da coluna na mesma transação de leitura. Bancos sem a coluna e linhas anteriores sem motivo continuam legíveis, sem migração pelo leitor ou atribuição de causa.
Cada origem tem uma cota separada de metadados de tamanho fixo. Armazena três UUIDs, quatro inteiros e até uma linha de lock e outra de fence com a chave `watch:<uuid>`. O limite de origens acompanha o de itens do estado.
Os tetos são lógicos. Alocação por páginas, índices, espaço reutilizável e WAL do banco compartilhado variam. Uma leitura longa pode atrasar o checkpoint.
A prova confere somas e contagens nas tabelas e o crescimento do arquivo após checkpoint em uma base temporária.

[ActivityStore](../src/watch/store.ts) recebe `history` e `state` com `maxItems`, `maxBytes` e `maxAgeMs` inteiros positivos. Itens e bytes aceitam até o dobro dos padrões e a idade vai até 24 h.
A posse dura 15 s por padrão. `leaseMs` aceita até 5 min, limitado também pela idade máxima do estado. O escritor renova a cada terço desse intervalo.
O relógio local da gravação determina os vencimentos. O horário de origem só informa quando ocorreu o fato.
O sinal estende a validade das ações abertas daquela origem. Uma ação encerrada vence a partir do desfecho.
A leitura oculta registros vencidos mesmo sem nova escrita. A próxima gravação ou renovação remove os vencidos e corta o excesso.
O histórico descarta um prefixo. O estado prioriza ações abertas e, em cada grupo, as mais recentes.
Na troca de responsável, o sucessor pode conservar a posse da chave `watch:<uuid>` depois do vencimento do estado da ação.
A ação vence no prazo original. A linha interna da origem continua ocupando uma vaga enquanto a posse for válida.
Essa reserva permite que as outras origens renovem a posse e que novos escritores usem as vagas restantes.
Se todas as vagas têm posse válida, só a nova inscrição falha com `capacity`, sem avançar a posição.
A compactação compara a expiração da posse com o relógio local em segundos, preservando inclusive frações de milissegundo até o vencimento.
Ao descartar uma origem por idade ou cota, a transação confere o titular e o fence atuais. Remove a posse vencida, o fence e a linha de origem juntos.
Se o sucessor já liberou a posse, a mesma transação remove o fence restante junto com a origem.

Cada lote de 1 a 64 projeções verifica dono, fence e expiração dentro de uma transação imediata, inclusive antes do commit.
Um replay idêntico ainda retido preserva a posição. Repetição sem prova, conteúdo divergente ou salto de sequência recusam o lote inteiro.
A posse local só vale após o primeiro commit. Marcas fracas impedem reutilizar a referência da origem enquanto houver uma projeção ou referência viva, mesmo após a remoção dos metadados.
A fila escreve em conexão própria com `busy_timeout=0`. Uma disputa que impeça a escrita degrada a observação imediatamente. O custo de E/S síncrona do SQLite no laço de eventos continua existindo.

[readActivity](../src/state/activity.ts) consulta uma conexão já aberta, sem migrar ou adquirir posse.
Na mesma transação, `position` acompanha o estado atual e `events` traz a página depois de `after` (128 por padrão, até 512). Use `next` para avançar enquanto `more` for verdadeiro.
`gap` sinaliza posição acima do fim ou perda de histórico no perfil, inclusive quando a consulta filtra uma sessão. `stateDropped` conta os estados descartados ou já vencidos no perfil.

### Leitura do perfil

[readProfileActivity](../src/watch/reader.ts) resolve `state.db` pelo ambiente confiável do host. A raiz deve ser absoluta e o nome do perfil segue `resolvePaths`. O leitor verifica o proprietário e recusa links nos diretórios do perfil e no banco ou em seus auxiliares.
O host responde por autorizar a raiz. A leitura pressupõe diretórios locais sob controle do usuário. As verificações de identidade antes e depois da consulta não substituem o isolamento de contas do sistema.

O cursor vincula caminho, filtro de sessão, geração de `activity_clock` e posição de avanço. É uma verificação de consistência. Quem já lê o banco tem acesso à geração.
Quando prazos de origens diferentes deixam um evento vencido entre dois ainda válidos, a leitura corta todo o prefixo até o último vencido, como a compactação do escritor. Assim, cada página avança pelo trecho contíguo disponível.

Até um leitor SQLite pode remover o WAL ao encontrar uma base vazia. Antes de entregar o caminho ao driver, o leitor exige uma página completa e confere a assinatura e os campos de formato do [cabeçalho SQLite](https://www.sqlite.org/fileformat2.html#the_database_header).
O próprio Node lê os primeiros 100 bytes em um processo separado, com prazo de 2 s. Esse processo recebe o caminho pela entrada padrão, sem o ambiente do host.
O isolamento preserva [locks POSIX do produtor](https://www.sqlite.org/howtocorrupt.html#posix_advisory_locks_canceled_by_a_separate_thread_doing_close_) que se perderiam ao fechar um descritor aberto por outra biblioteca no mesmo processo.
Só a última verificação bem-sucedida fica em memória. Enquanto dispositivo, inode, tamanho e tempos de alteração dos dados e metadados do arquivo principal coincidirem, a próxima página reaproveita a verificação. Um checkpoint pode exigir outra leitura do cabeçalho.

Em WAL, o leitor confere os 32 bytes iniciais do [arquivo de transações](https://www.sqlite.org/fileformat2.html#wal_file_format) não vazio em cada consulta, mesmo com o arquivo principal completo. Verifica assinatura, versão, tamanho de página e os dois valores da [soma dos primeiros 24 bytes](https://www.sqlite.org/fileformat2.html#checksum_algorithm), na ordem de bytes indicada pela assinatura.
Uma soma inválida pode fazer o SQLite ignorar o WAL e ocultar um término já confirmado. Para um cabeçalho completo, não zerado e inválido, o leitor faz uma única nova leitura por caminho. Se os bytes e os metadados continuarem iguais, devolve `format` antes de abrir a conexão. Se mudarem durante essa verificação, devolve `busy`.
Com o arquivo principal completo, um WAL truncado a zero por checkpoint é válido. Cabeçalho parcial ou zerado devolve `busy`. O leitor permite que o produtor acrescente frames na mesma geração. Se o arquivo mudar durante a inspeção, confere o cabeçalho novamente antes de abrir. Após a consulta, compara a geração do WAL com a inicial e descarta a leitura em caso de troca detectada. O cursor anterior pode ser usado em nova tentativa.
Essa verificação não inicia outro processo. No sistema de arquivos Unix do SQLite, os locks ficam no arquivo principal e na memória compartilhada. O SQLite decide quais transações foram confirmadas, inclusive se a última gravação parou no meio. A soma do cabeçalho não atesta a integridade de todos os frames.

Um [checkpoint parcial](https://www.sqlite.org/fileformat2.html#checkpoint_algorithm) pode atualizar a página 1 enquanto outro leitor ainda usa uma fotografia antiga. As últimas páginas anunciadas pelo cabeçalho podem continuar somente no WAL, inclusive depois que esse leitor fecha.
Apenas quando a contagem válida do cabeçalho excede o tamanho físico, o leitor procura o [prefixo confirmado do WAL](../src/watch/read-wal.ts) que contém esse mesmo cabeçalho no frame da página 1. O prefixo deve cobrir todas as páginas ausentes até a contagem anunciada, exceto a página reservada aos locks do SQLite.
O leitor confere a geração pelos dois valores de salt e verifica as [somas cumulativas](https://www.sqlite.org/fileformat2.html#checksum_algorithm) até o commit correspondente. Sem cobertura, a leitura falha antes da abertura pelo driver. O SQLite escolhe a fotografia atual na transação de leitura. A verificação do prefixo não inspeciona os commits posteriores.

O leitor mantém uma única confirmação de cobertura. Para reutilizá-la, exige o mesmo arquivo principal já verificado, o mesmo cabeçalho do WAL e o mesmo dispositivo, inode, tamanho e tempos de alteração do WAL. Mesmo um crescimento exige nova verificação do prefixo quando o arquivo principal continua curto.
A busca para no primeiro commit que cobre o cabeçalho. Usa um frame por vez e até 128 KiB para marcar páginas. Acima de 64 MiB de prefixo, devolve `unsupported`. Verifica um prazo de 500 ms entre frames e devolve `busy` se ele expirar. Uma leitura individual de disco pode ultrapassar esse prazo. O produtor pode concluir o checkpoint sem intervenção do monitor.

- No modo DELETE e em WAL com `-wal` e `-shm` presentes, o leitor usa o mesmo driver do produtor, `better-sqlite3`, em modo somente leitura. O [SQLite](https://www.sqlite.org/wal.html#read_only_databases) pode atualizar marcas de leitura em `-shm`, inclusive antes de confirmar o esquema da aplicação. O cabeçalho físico não atesta a compatibilidade desse esquema.
- Em WAL sem auxiliares, uma abertura comum pode criar esses arquivos. O leitor usa [abertura imutável](https://www.sqlite.org/uri.html#uriimmutable) pelo módulo nativo `node:sqlite`, com [suporte a URI no Node 22.15](https://github.com/nodejs/node/blob/v22.15.0/src/node_sqlite.cc#L279). Em Node 22 anterior a 22.15, Node 23 anterior a 23.11 ou uma instalação sem o módulo nativo, essa operação devolve `unsupported`. O carregamento do módulo nativo pode gerar um aviso experimental em stderr. Não há mudança nas opções globais do Node.

O leitor consulta o relógio antes de abrir a conexão. Confere novamente o arquivo principal e a presença e identidade dos auxiliares antes de abrir, antes do primeiro SELECT e após a leitura. Uma troca detectada invalida a captura.
Ainda existe uma janela entre a última verificação e a operação do SQLite no sistema de arquivos. Se outro processo encerrar o último escritor nesse intervalo, o SQLite pode recriar auxiliares. Uma troca ou truncamento concorrente nessa janela também pode afetá-los antes da verificação final. As verificações por caminho não são atômicas com a abertura pelo driver.

`ActivityReadError.reason` informa uma causa fechada, sem caminho, SQL ou conteúdo do registro.
`busy` indica disputa, mudança durante a consulta ou auxiliares incompletos. Tente de novo sem avançar o cursor. Ao detectar um par incompleto de auxiliares, o leitor recusa a abertura e deixa a recuperação para o escritor.
`profile`, `session`, `cursor` e `query` indicam escopo ou opção inválida. `access` indica caminho ou permissão recusados, `format` indica formato incompatível, `unsupported` indica falta de suporte a URI ou limite de tamanho do prefixo e `storage` indica erro de E/S.

## `operator_notices`

Avisos ao operador com escopo (`run:<run_id>` ou `global`), dono e ack —
irmão de `workflow_audit_events`/`AuditRepository`, mas para "isto aconteceu
e alguém precisa ver", não para a trilha de execução (issue #400/M8-4).

Duas tabelas: `operator_notices` (`id` autoincrement, `scope`, `seq`
monotônico por escopo, `kind`, `message`, `created_at`, `acked_at`/
`acked_by` nulos até o ack, `fence` — nulo para `global`; `UNIQUE(scope,
seq)`) e `operator_notices_state` (`scope` como chave, `next_seq`,
`retention_dropped`, `dropped_before_seq`, `updated_at`) — o mesmo desenho
de `workflow_audit_state`.

`src/state/notices-repository.ts` (`NoticesRepository`):

- **`kind`** é validado contra `NOTICE_KINDS = [...ERROR_KINDS,
...STATE_NOTICE_KINDS]` (`notices-repository.ts:18-25`, issue #401/M8-5):
  os `ErrorKind` de `src/transports/error-kinds.ts` (issue #397) mais
  `stale_fence_write`, `audit_sink_failure`, `resume_attempts_exhausted`,
  `queue_overflow` — um vocabulário único em vez de duas listas que podiam
  divergir. Fora dele → recusa nomeada via `warning`, `append` devolve
  `null`, nunca grava, nunca lança.
- **Fence**: `append(scope, {kind, message}, ownership?)` com `scope =
"run:<id>"` exige `ownership` e aplica o MESMO predicado de dono de
  `audit-repository.ts:196-200` (JOIN `workflow_run_fence`/
  `workflow_run_locks` por `fence`/`holder`/`expires_at`) — sem `ownership`
  nesse escopo, recusa. Fence velho ou dono errado → `append` devolve
  `null`, um `refused_writes` a mais (contado por escopo, LRU até
  `maxScopes`) e um único `warning` (nunca dois logs pela mesma recusa,
  mesma decisão da #380 para `AuditRepository`). `scope = "global"` grava
  sem `ownership` — usado tanto para avisos de processo sem run associado
  quanto, desde #410 (bullet abaixo), como destino de fallback para um aviso
  `run:<id>` sem dono válido (a mensagem carrega o `run_id` em texto mesmo
  sob escopo `global`) — `fence` fica `null` na linha em ambos os casos.
- **Fallback sem dono** (issue #410/M8-8): `createNoticesSink.warnState`
  (`src/workflow/notices-sink.ts`) nunca descarta um `STALE_FENCE_WRITE` só
  porque este processo não tem `ownership` válida do run — sem lease, ou
  lease que outro processo já tomou — grava a mesma notice em `scope:
"global"` em vez de perder o aviso; `dropped` fica reservado para uma
  escrita em `global` que falhe por si.
- **`message`** truncada em 2 KiB (`Buffer.byteLength` em UTF-8, nunca corta
  no meio de um caractere multi-byte) com o marcador `…[truncated]`.
- **`list({scope?, afterSeq?, includeAcked?, limit?})`** → `{notices,
next_after_seq, has_more, refused_writes, dropped_before_seq?}`. Por
  padrão omite reconhecidos; `includeAcked: true` os mostra, com
  `acked_at`/`acked_by`. `afterSeq`/`next_after_seq` só fazem sentido POR
  ESCOPO (`seq` é monotônico por `scope`, não global) — sem `scope`, a
  listagem cruza escopos ordenada por `id`, `next_after_seq` vem `0` e
  `dropped_before_seq` fica ausente (a retenção é por escopo).
  `refused_writes` sem `scope` soma todos os escopos conhecidos.
- **`ack(id, actor, now?)`** é idempotente: `true` na primeira vez, `false`
  se já reconhecido ou se `id` não existe — nunca lança.
- **Retenção** (`maxPerScope`, padrão `NOTICES_SCOPE_CAP = 256`): acima do
  teto, os avisos RECONHECIDOS caem primeiro (mais antigos entre eles
  primeiro); um não-reconhecido só cai quando não sobra nenhum reconhecido
  para cair no lugar — `ORDER BY (acked_at IS NULL) ASC, seq ASC` no
  `DELETE`. `dropped_before_seq` registra o maior `seq` já descartado
  daquele escopo (avisos com `seq` menor ou igual podem estar faltando).

Esta seção é só a tabela e o repositório (`NoticesRepository`). O sink de
produção que grava aqui (`createNoticesSink`, um por processo), o mapa de
`kind` por substring, as duas tools (`workflow_notices`/
`workflow_notices_ack`) e `lohra workflow notices` — issues #401/#402
(M8-5/M8-6) — estão em `docs/operator-notices.md`.

## `workflow_node_cache.identity_version`: carimbo, nunca chave (#461, M11-S3)

`identity_version` é uma coluna `TEXT` adicionada a `workflow_node_cache`
por `addedColumns` (`src/state/schema.ts:149`, aplicada por
`addMissingColumns` em toda abertura de conexão — um `ALTER TABLE ... ADD
COLUMN` que ignora silenciosamente só o erro "duplicate column name",
`src/state/connection.ts:68-75`) — o mesmo mecanismo que já adicionou as
outras colunas da lista, nunca uma migração versionada à parte.

- **Nunca faz parte da chave de lookup** (`content_hash`/`run_id`) —
  `CELL_IDENTITY_VERSION` (`src/workflow/cache.ts`, onde está o valor atual) só
  CARIMBA a célula na escrita, na MESMA transação do INSERT da célula
  (`putCacheCellWithCost`, `src/state/workflow-repository.ts:256-319`,
  o carimbo em si `:274-283`),
  nunca entra no hash que decide se uma célula é a mesma.
  `CELL_IDENTITY_VERSION` só sobe quando as PARTES que uma célula hasheia
  mudam (`runAgent`/`runParallel`/... em `engine.ts`,
  `loopCellParts`/`replayOrCollectBranch`/... em `engine-utils.ts`) — nunca
  numa migração de schema nem num release de rotina; o bump vive na MESMA
  PR que a mudança, pinado por `tests/workflow-cache-stamp.test.ts`.
- **Marca, nunca invalida** — decisão 3 do épico #458 (comentário do
  orquestrador na issue #458, 2026-09-12): a alternativa "chave versionada"
  do enunciado do milestone (um bump invalidaria TODO cache durável) foi
  registrada como rejeitada; o carimbo é coerente com "custo, não
  corrupção" (`docs/decisions/2026-09-10-cache-escopo-irmaos.md`, seção
  "Consequência para bancos existentes") e com o precedente do Python #75
  ("marcar, nunca invalidar"), citados pelo próprio comentário da decisão.
  Detalhe completo em
  [`docs/decisions/2026-09-13-carimbo-da-celula.md`](decisions/2026-09-13-carimbo-da-celula.md).
- **Leitura** (`SqliteWorkflowCache.lookup`, `src/workflow/sqlite-cache.ts:48-99`,
  com `SELECT` próprio contra `workflow_node_cache`; a mesma coluna também
  volta por `WorkflowRepository.getCacheCell`,
  `src/state/workflow-repository.ts:199-212`, usado fora do caminho de
  cache) classifica um HIT em `versionState`: `current` (carimbo bate com
  `CELL_IDENTITY_VERSION`), `stale` (carimbo presente mas DIFERENTE — a
  célula foi gravada antes de a fórmula do hash mudar; um pivô de rota dá
  `cache.missed`, não `stale`) ou `unstamped` (`NULL` — célula gravada antes desta coluna
  existir). O replay acontece EXATAMENTE igual nos três casos — só a
  classificação muda; `version_state` chega ao ledger via
  `cache.replayed` (`docs/workflow-audit.md`). `MemoryWorkflowCache`
  (`src/workflow/cache.ts`) nunca reporta `unstamped` — só tem células da
  vida do processo, todas carimbadas — só `current`/`stale`.
- **`node_id` da célula passa a ESCOPADO** (`scopedCheckpointId`,
  `<workflowNodeId>.<innerNodeId>` dentro de um nó `workflow` aninhado):
  antes de #461 a coluna física guardava o id CRU do nó (`engine.ts`'s
  `cachePut`), enquanto `cacheGet`/`nodeCosts` já usavam a forma escopada
  desde #348 — a mesma inconsistência que fazia `hasCellForNode` (miss
  classification) e a coluna da célula divergirem para um nó dentro de um
  `workflow` aninhado. Hoje as duas leem/escrevem a MESMA forma escopada.

## Referências

- `src/state/connection.ts:93-154`
- `src/state/audit-repository.ts:136-148`
- `src/workflow/audit-trail.ts:252-273`
- `src/state/notices-repository.ts`
- `src/state/schema.ts` (`addedColumns`), `src/state/connection.ts:68-76`
  (`addMissingColumns`)
- `tests/state-migrations.test.ts`

## Reservas locais por perfil

A [#1327](https://github.com/marcelusfernandes/lohra-ts/issues/1327)
acrescenta duas tabelas por `CREATE TABLE IF NOT EXISTS` em
`applicationSchema`. Abrir um banco anterior cria as tabelas vazias. A
versão do esquema e as colunas, os locks e as leases de workflow são
preservados. A abertura comum não estabelece um teto.

- `capacity_profile` tem uma única linha quando o host estabelece o acordo.
  Guarda o teto (nulo representa desligado), a última geração emitida,
  o maior instante observado nas transações confirmadas e a rotação das
  origens. As duas listas usam identificadores hexadecimais separados por
  vírgula, até 1.024 origens somadas. `streak` vai de zero a dois.
- `capacity_operations` guarda até 1.024 pedidos e até 64 vagas. Cada linha
  registra os resumos SHA-256 do id e da origem, o tipo, a fase, o prazo em
  milissegundos, a geração e dois UUIDs aleatórios para titular e inscrição.
  Não há payload do pedido, credenciais do provedor ou histórico de ações
  concluídas. Os resumos permitem correlação e não protegem ids previsíveis
  de uma busca por dicionário. Use ids opacos.

O repositório usa `BEGIN IMMEDIATE` e recusa uma transação externa. Lê o
relógio depois de adquirir o lock, verifica o acordo em cada operação e
aplica a [política de seleção](capacidade-local.md) à fila compartilhada.
A mesma transação muda a fase do pedido e persiste a rotação. Cada baixa
ou mudança de fase compara titular, geração, inscrição e fase anterior. A
autorização só chega ao chamador depois do commit. Uma queda antes do
commit desfaz a transição. Uma queda depois pode deixar a vaga retida.

Cada operação examina o conjunto limitado de inscrições atuais. Não há
espera por vaga dentro da transação nem laço de renovação no repositório.
O `busy_timeout` da conexão se aplica à disputa pela escrita. Erros do
SQLite propagam e não autorizam início. A prova de reservas mede o tempo
de 256 ciclos completos e o tamanho do arquivo principal antes e depois
de checkpoints. O WAL e os custos do trabalho físico ficam fora dessa
medição.

### Presença dos produtores e mudança de acordo

A [#1348](https://github.com/marcelusfernandes/lohra-ts/issues/1348)
adiciona `revision` e `priority_origins` a `capacity_profile`. A revisão
zero e a lista vazia preservam os acordos da #1327. A revisão aumenta
em cada mudança explícita. O contador `generation` de inscrições permanece
independente e crescente. O maior instante confirmado também é preservado.

- `capacity_control` guarda uma única linha com o valor aleatório do perfil,
  o contador de posse de mudança e, durante o preparo, o UUID e PID do
  responsável. O host deriva a origem da raiz por HMAC-SHA256 com o valor
  aleatório do perfil. A lista de prioridades contém os mesmos resumos
  SHA-256 das origens usados na fila. A derivação separa perfis. Quem tem
  acesso ao banco ainda pode testar identificadores previsíveis.
- `capacity_producers` registra UUID, PID e revisão por instância aberta,
  inclusive com teto desligado. A entrada, a baixa e a mudança de acordo
  usam transações `IMMEDIATE`. O produtor confere a posse a cada operação.
  A transição só descarta registros de produtores com ausência confirmada
  por `ESRCH`. A mesma limpeza ocorre ao atingir 1.024 produtores, antes
  de recusar uma nova instância. Essa baixa não recupera operações.
- A preparação e a aplicação são transações distintas. A segunda confere
  novamente titular, PID, geração, revisão e política. Verifica as duas
  tabelas de produtores e operações antes de atualizar o teto. A troca e
  a baixa da posse do operador acontecem no mesmo commit.

A [consulta passiva](capacidade-local.md#consulta-passiva) usa uma transação
`DEFERRED` apenas com leituras. O limite de busca inclui uma linha adicional
para rejeitar excesso sobre os 1.024 produtores e as 1.088 inscrições
possíveis. O resultado tem tamanho independente do número de sessões.
A consulta e a aplicação recusam uma transação externa do chamador.

O contador de posse nunca pode ficar abaixo da revisão do acordo. Se há
uma mudança preparada, o contador precisa ser maior que a revisão. A
consulta valida a unicidade dos registros do perfil e de controle, a
classe das origens na rotação gerenciada e os dados de cada operação.
Quando ainda há registro do produtor, o PID deve conferir. A coleta de
produtores mortos pode deixar uma operação externa sem esse registro.
Nesse caso os dados de posse da própria operação continuam obrigatórios
após a primeira transição.

### Evidência de posse e de término

A [#1328](https://github.com/marcelusfernandes/lohra-ts/issues/1328) acrescenta
cinco colunas a `capacity_operations` via `addedColumns`. As linhas antigas
ficam com os quatro primeiros campos nulos e o contador zerado. Sem PID
ou escopo, a recuperação recusa a baixa. A abertura preserva a geração,
a rotação e todas as vagas existentes.

Na revisão zero, a consulta passiva aceita a ausência simultânea de
`owner_pid`, `executor_scope` e `receipt_hash` para inscrições legadas.
A primeira transição exige que todas essas operações tenham terminado.
Depois dela, toda fase exige PID e escopo. Em `queued` e `reserved` o
recibo ainda deve estar ausente. Em `active` e `uncertain` o resumo do
recibo é obrigatório. A falta de apenas uma parte da evidência exigida
pela fase invalida o retrato em qualquer revisão.

- `owner_pid` identifica o número a consultar no mesmo host. A identidade do
  titular continua sendo o UUID privado da instância. A referência pública
  inclui o resumo desse UUID, a inscrição e a geração.
- `executor_scope` fixa `process` ou `external` na inscrição.
- `receipt_hash` recebe no início o SHA-256 da serialização JSON de
  `[generation, tag, secret]`. Cada início gera um UUID aleatório novo
  para o segredo. O banco não armazena o recibo em claro.
- `uncertainty` limita a causa a `expired`, `owner-gone`,
  `cleanup-unconfirmed` ou `renewal-failed`. Uma dúvida explícita de
  limpeza prevalece sobre o vencimento.
- `renewals` registra de zero a 120 renovações aceitas na geração.

A consulta de recuperação pode registrar incerteza na execução externa
órfã. A baixa reavalia a presença sob `BEGIN IMMEDIATE`. Só a resposta
`ESRCH` à sonda POSIX de sinal zero autoriza tratar o titular como ausente.
A mesma transação compara a referência à inscrição vigente e, quando
necessário, confere o recibo antes da exclusão. Um rollback mantém a vaga.
Consulte o [procedimento do operador](capacidade-local.md#recuperação-pelo-operador)
para as condições exigidas do supervisor e os casos sem prova suficiente.
