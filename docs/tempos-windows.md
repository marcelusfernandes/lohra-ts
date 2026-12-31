# Tempos de retomada, cron e migrações no Windows

Na [investigação #1151](https://github.com/marcelusfernandes/lohra-ts/issues/1151),
a mediana das três rodadas focais caiu de **21.522 para 9.817 ms**. Na suíte
completa, o arquivo de migrações também ficou mais rápido, de 14.252 para
2.659 ms. Já a retomada em JSON demorou mais na suíte, de 1.869 para 2.336 ms.
Nenhuma das duas revisões reproduziu os timeouts anteriores. A causa da
intermitência continua inconclusiva.

## Comparação no Windows nativo

Os dois jobs de 31/12/2026 usaram Windows Server 2025, imagem
`windows-2025-vs2026` versão `20261213.340.1`, e Node 22.24.0. A base comum da PR
foi `a7298dc72cfded06d09e38d54ba7ed5710422f79`. A revisão A manteve os testes
dessa base. A revisão B alterou apenas as duas fixtures descritas abaixo.
Ambas usaram o mesmo coletor e o mesmo código de produto.

| Job                                                                                                                    | Revisão da PR                              | Merge provisório executado                 | Suíte completa |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------ | -------------: |
| [A · base instrumentada](https://github.com/marcelusfernandes/lohra-ts/actions/runs/52966964354/job/163993336754)      | `6da26c514765dee7ab7f144974b92f6520350e33` | `10841d72e11c2aa368ea3230e3b86c2795559d29` |       504,09 s |
| [B · candidato instrumentado](https://github.com/marcelusfernandes/lohra-ts/actions/runs/52968612209/job/163998793415) | `23dc14c91cdfe8f75ad92b43093f53965b6e1d85` | `97fea47871a3c3331fd60cee66e3b941fc4fb235` |       546,75 s |

As seis rodadas focais passaram com **26/26** e saída 0 em cada uma. Cada
suíte completa registrou 6.579 aprovações, 42 testes já ignorados e zero
falhas. A revisão C removeu o coletor e o `pretest`. Os números abaixo
pertencem às revisões A e B.

| Duração em ms       |    A1 |    A2 |    A3 |    B1 |   B2 |   B3 | Suíte A | Suíte B |
| ------------------- | ----: | ----: | ----: | ----: | ---: | ---: | ------: | ------: |
| Processo focal      | 21522 | 21478 | 23836 | 10132 | 9786 | 9817 |       — |       — |
| Retomada, 2 casos   |  1849 |  2052 |  1914 |   646 |  645 |  625 |    2251 |    4133 |
| Cron, 7 casos       |  4143 |  5178 |  4084 |  4481 | 4233 | 4252 |    4633 |    7907 |
| Migrações, 17 casos | 12762 | 11277 | 14756 |  1661 | 1663 | 1735 |   14252 |    2659 |

## O que mudou nos testes

- [Retomada em JSON](../tests/chat-resume-notice.test.ts). O servidor de teste
  sugere `retry-after-ms: 1` nas respostas 503. O cliente usa esse intervalo
  nas duas novas tentativas, que antes somavam de 1.125 a 1.500 ms de espera
  aleatória. A asserção adicional exige as três requisições. Continuam
  obrigatórias a falha intermediária, a reentrega do mesmo aviso e a ausência
  dele após a confirmação. A mediana focal desse caso caiu de 1.646 para 311 ms.
- [Migrações](../tests/state-migrations.test.ts). Cada um dos 16 casos prepara
  seu próprio arquivo SQLite. Uma transação agrupa a criação do esquema e a
  remoção da coluna, quando necessária. Depois de fechar o banco, o teste
  reabre o arquivo e verifica a ausência da coluna antes da migração real por
  `openStateDatabase`. Preservamos a verificação do tipo e o controle de erro
  com uma view. A mediana focal do arquivo caiu de 12.762 para 1.663 ms.
- [Cron](../tests/cron-store-cross-process.test.ts) permaneceu intacto. O caso
  do detentor ativo exige dois processos e a espera de 2.000 ms por
  `SQLITE_BUSY`. A mediana focal desse caso foi de 2.609 ms em A e 2.594 ms em B.

## Método e limites

Em cada job, o coletor temporário iniciou o Vitest três vezes antes de
`npm test`. Cada processo executou os três arquivos em série. Para repetir a
medição, use `npm ci`, rode o comando abaixo três vezes e execute a suíte
completa com o paralelismo padrão. A prova funcional é
`npm run prova -- tempos-windows`.

```sh
node node_modules/vitest/vitest.mjs run tests/chat-resume-notice.test.ts tests/cron-store-cross-process.test.ts tests/state-migrations.test.ts --no-file-parallelism --reporter=json
```

Nos logs dos jobs A e B, cada linha `TEMPOS_1151` traz os SHAs, a rodada, o
código de saída, os totais e os tempos arredondados em ms. O tempo do processo
inclui inicialização e encerramento. O tempo focal de arquivo é o intervalo
entre `startTime` e `endTime` do relatório JSON. As colunas de suíte usam as
durações exibidas pelo Vitest na execução completa. O limite de 5 s se aplica
a cada caso investigado, não à soma do arquivo. Nenhum limite foi alterado.

A imagem comum não garante a mesma máquina ou carga. Até o cron, idêntico
nas duas revisões, levou mais tempo na suíte B. Três rodadas focais e uma
suíte por revisão não demonstram que a falha deixou de ocorrer. Para
distinguir contenção de uma regressão, faltam amostras com timeout no mesmo
SHA, carga de CPU e disco e tempos separados de inicialização dos processos,
preparo do banco, execução da operação e limpeza.

## Tempos por caso

As linhas seguem a ordem de declaração em cada arquivo. Nas migrações, é a
ordem de `addedColumns` em [schema.ts](../src/state/schema.ts), seguida do
controle negativo. Um travessão indica que o log da suíte não publicou
duração individual para um caso aprovado.

| Caso em ms                              |   A1 |   A2 |   A3 |   B1 |   B2 |   B3 | Suíte A | Suíte B |
| --------------------------------------- | ---: | ---: | ---: | ---: | ---: | ---: | ------: | ------: |
| Retomada em texto                       |  278 |  268 |  267 |  335 |  331 |  327 |     380 |    1795 |
| Retomada em JSON                        | 1571 | 1784 | 1646 |  311 |  315 |  297 |    1869 |    2336 |
| Cron · detentor ativo                   | 2745 | 2556 | 2609 | 2781 | 2586 | 2594 |    2603 |    3156 |
| Cron · morte antes da troca             |  184 |  583 |  187 |  227 |  233 |  220 |       — |     559 |
| Cron · morte após a troca               |  178 |  198 |  178 |  227 |  208 |  233 |       — |     659 |
| Cron · adições concorrentes             |  231 |  499 |  235 |  273 |  265 |  313 |     407 |     631 |
| Cron · disputa simultânea               |  290 |  232 |  225 |  345 |  290 |  271 |     324 |     808 |
| Cron · morte antes do commit            |  340 |  877 |  352 |  410 |  413 |  405 |     552 |    1522 |
| Cron · morte após o commit              |  174 |  232 |  296 |  217 |  237 |  216 |       — |     563 |
| `sessions.priced_call_count`            |  832 |  533 | 2566 |  103 |  107 |  111 |    1271 |       — |
| `workflow_run_state.progress_json`      |  997 |  766 |  851 |   95 |  100 |  104 |     674 |       — |
| `workflow_run_state.audit_segment_id`   |  715 |  846 |  522 |   98 |   98 |   97 |     905 |       — |
| `workflow_audit_events.attempt`         |  530 |  742 | 1065 |   96 |   96 |  101 |     926 |       — |
| `workflow_node_cost.cache_read_tokens`  | 1148 |  610 |  637 |   98 |  100 |   99 |     963 |       — |
| `workflow_node_cost.cache_write_tokens` |  878 |  636 |  616 |  120 |   92 |   97 |     958 |       — |
| `workflow_node_cost.reasoning_tokens`   |  830 |  575 | 1579 |   94 |   92 |   94 |    1093 |       — |
| `workflow_run_spend.cache_read_tokens`  |  489 |  636 |  774 |   99 |  123 |  120 |     795 |       — |
| `workflow_run_spend.cache_write_tokens` |  584 |  541 |  698 |  101 |   97 |   97 |     558 |       — |
| `workflow_run_spend.reasoning_tokens`   |  964 |  695 |  691 |  101 |   93 |   99 |     605 |       — |
| `workflow_node_cache.identity_version`  | 1436 |  982 |  803 |   97 |   98 |   93 |     648 |       — |
| `sessions.system_prompt_stable`         |  544 |  724 |  653 |   95 |   95 |  147 |    1007 |       — |
| `sessions.system_prompt_context`        |  893 |  654 |  754 |   93 |   93 |  101 |     695 |       — |
| `sessions.system_prompt_volatile`       |  741 | 1292 |  892 |   95 |   98 |   92 |    1047 |       — |
| `workflow_run_state.template_ref`       |  579 |  489 |  784 |   94 |   95 |   94 |     875 |       — |
| `workflow_run_state.template_hash`      |  509 |  492 |  746 |   92 |   92 |   97 |    1120 |       — |
| Migração · erro na view                 |   92 |   63 |  122 |   89 |   93 |   90 |       — |       — |
