# Tempos de retomada, cron e migrações no Windows

A investigação [#1151](https://github.com/marcelusfernandes/lohra-ts/issues/1151)
compara três rodadas focais com a suíte completa no Windows do GitHub Actions,
com Node 22. A coleta está em andamento. A revisão A mantém os testes da base
`a7298dc72cfded06d09e38d54ba7ed5710422f79`. A revisão B vai medir os ajustes das
fixtures com o mesmo coletor. A revisão C retira a instrumentação e registra os
resultados antes de repetir o CI normal.

## Protocolo

Em cada revisão instrumentada, o job informativo `windows-checks` chama o
`pretest` apenas na branch da investigação. O coletor executa o comando abaixo
três vezes, em processos separados e sem concorrência entre os arquivos.

```sh
node node_modules/vitest/vitest.mjs run tests/chat-resume-notice.test.ts tests/cron-store-cross-process.test.ts tests/state-migrations.test.ts --no-file-parallelism --reporter=json
```

As linhas `TEMPOS_1151` identificam a base da PR, o candidato e o merge
provisório executado. Cada linha traz a duração do processo em milissegundos,
o código de saída, o total, as falhas e os tempos por arquivo e por caso do
relatório do Vitest. O intervalo de cada arquivo vai de `startTime` a `endTime`.
O número do caso segue a ordem de declaração em cada arquivo.

- Os dois casos de retomada cobrem texto e JSON. No segundo, o provedor
  responde com 503 antes da reentrega e da confirmação do aviso.
- Os sete casos de cron começam com a proteção entre dois processos. A espera
  de 2.000 ms por `SQLITE_BUSY` faz parte do comportamento que o teste exige.
- As 16 migrações seguem a ordem de `addedColumns` em `src/state/schema.ts`.
  O caso 17 verifica que o erro de migração de uma view se propaga.

Uma falha focal fica registrada como `FAIL`. Se a execução ou o relatório
impedir a coleta, a linha registra `ERRO_COLETA` e a etapa. A suíte completa
roda em seguida em ambos os casos e determina o resultado do teste do job.
Os limites e as asserções permanecem os mesmos. A prova local dos três
arquivos é `npm run prova -- tempos-windows`.

Uma comparação entre jobs pode envolver máquinas e cargas diferentes. O tempo
total de um caso reúne a preparação e a ação exercitada. Sem medições por etapa,
um timeout isolado não identifica a origem da demora.
