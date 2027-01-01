# Delegações e falhas do executor

A sessão do filho mantém um prompt de sistema congelado. Cada chamada de
`spawn` inicia uma sessão. Uma orientação explícita (`steer`) pode abrir outra
tentativa na mesma sessão. Enquanto a tentativa está na fila ou em execução,
as orientações entram na caixa do filho, sujeitas ao limite por caixa.

## Coleta

`collect(id, true)` acompanha a tentativa vigente no momento da chamada.
`collect(id, false)` consulta o último desfecho disponível (contrato L7).

| Estado                                                      | Consulta imediata                    | Coleta com espera             |
| ----------------------------------------------------------- | ------------------------------------ | ----------------------------- |
| Primeira tentativa em andamento                             | `pending`                            | Aguarda a primeira tentativa  |
| Reabertura em andamento                                     | Último resultado ou exceção anterior | Aguarda a nova tentativa      |
| Resultado normal, inclusive erro de provedor ou interrupção | `settled` com o resultado            | Mesmo resultado               |
| Exceção do executor                                         | Rejeita com o motivo original        | Rejeita com o motivo original |
| Entrada removida ou desconhecida                            | `not-found`                          | `not-found`                   |

Um lançamento síncrono ou a rejeição da promessa de `runChild` indica defeito
interno. O núcleo guarda a causa mesmo que a primeira coleta aconteça muito
depois, inclusive quando o motivo é `null` ou `undefined`. O chamador deve tratar
a rejeição da coleta. A exceção não gera saída de modelo, classificação de
provedor ou estimativa de gasto.

## Depois da exceção

A tentativa termina antes que o próximo filho ocupe a vaga. O núcleo descarta
orientações pendentes e desarma a interrupção daquela tentativa. Um pedido de
cancelamento posterior retorna `false`. A entrada volta a ser elegível para
remoção no próximo `spawn`.

Enquanto a sessão estiver no registro, `steer(id, texto)` pode iniciar nova
tentativa. A resposta `{ queued: false }` confirma a reabertura. Verifique
eventuais efeitos da tarefa anterior antes de orientar o filho novamente.
O núcleo envia só a nova instrução. Não há repetição automática, compensação
de efeitos ou recuperação entre processos. O próximo resultado soma uma vez
o uso já medido nos turnos anteriores. A exceção não informa se o executor
chegou a consumir recursos antes da falha.

Com o monitor ativo, a tentativa emite um único `failed`, sem a mensagem de
erro. As coletas rejeitadas não emitem `collected`. Uma reabertura conserva
agente, sessão e tarefa e recebe identificadores novos de turno e tentativa.

## Lotes e encerramento

`delegate` espera todos os filhos aceitos. `shutdown` pede cancelamento aos
filhos ativos, aguarda o grupo e registra as interrupções e os erros normais
em `logs/orchestration.log`. Ambos propagam uma causa excepcional única
diretamente. Várias causas produzem um `AggregateError` com os motivos em
`errors`. O encerramento inclui os defeitos das últimas tentativas ainda no
registro, mesmo quando a coleta já informou o erro.

Uma remoção ou reabertura antes da coleta preserva a causa em memória para
`shutdown`. Essa reserva comporta até `maxSubsessions` causas. Se outra remoção
ou reabertura precisar exceder o limite, a operação lança a causa mais antiga
e não admite a nova tentativa. Consultar a exceção durante a reabertura
também libera sua posição na reserva. A reserva não conserva a sessão removida.

Execute `npm run prova -- delegacao-executor-rejeitado` para verificar o
contrato, inclusive a coleta tardia com `node --unhandled-rejections=strict`.
