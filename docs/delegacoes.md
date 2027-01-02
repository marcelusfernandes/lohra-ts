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

## Encerramento do chat e do dashboard

O encerramento acompanha os recursos adquiridos pelo comando, mesmo quando
a inicialização falha ao mostrar uma mensagem ou montar um transporte.
No dashboard, o sinal interrompe o turno ativo de cada WebSocket, inclusive
se o cliente já se desconectou. O servidor recusa novas conexões e descarta
as submissões ainda na fila. O agendador preserva as ocorrências pendentes
para a próxima execução, inclusive as que já estavam na lista do ciclo atual.
Só a ocorrência já iniciada continua consumida. Uma segunda entrega do sinal
não inicia outra limpeza.

O chat, o WebSocket e o agendador esperam as ferramentas que já admitiram.
Se uma chamada falhar e o turno terminar, as demais chamadas do lote ainda
podem usar o banco e os clientes. O dashboard também registra falhas dessas
chamadas e do fechamento do transporte durante o desligamento, mesmo se o
cliente não estiver mais conectado para receber o diagnóstico.

Ambos os comandos aguardam os filhos e encerram o serviço de workflow
enquanto as ferramentas e o banco ainda estão disponíveis. Assim o serviço
pode registrar o resultado e liberar a posse do fluxo. A limpeza tenta fechar
MCP, visão e geração de imagens mesmo se uma etapa anterior falhar.
O chat preserva o cancelamento durante a limpeza de uma entrega verificada.
A conferência final só ocorre se a limpeza dessas etapas terminar sem falhas.
A sessão continua sob posse até a liberação e o banco fecha por último.

Uma falha no encerramento impede o sucesso. Para chamadas programáticas
que propagam exceções, uma causa única chega intacta. Com várias falhas,
`AggregateError.errors` preserva as causas e `cause` indica a primeira,
incluindo a falha da operação quando houver. A CLI identifica as etapas
que falharam sem imprimir o texto das exceções de limpeza. As proteções
da retomada e da verificação continuam em vigor.

O chamador espera até 30 segundos pela limpeza. Se um consumidor demorar
mais, o comando informa `deadline`. A chamada programática recebe também as
causas observadas até aquele instante. Se uma ferramenta falhou, seu
transporte falhou ao fechar e outra ferramenta ainda está em execução, o
`AggregateError` inclui as duas falhas e o prazo excedido. O primeiro erro
permanece em `cause`. A CLI informa as etapas sem exibir essas causas.

Enquanto o processo continuar vivo, a limpeza prossegue quando o consumidor
terminar. Uma falha posterior ao prazo não muda o erro já entregue. O prazo
não transfere a posse da sessão e não garante que o recurso foi fechado.

A prova `npm run prova -- encerramento-apos-falha` usa SQLite temporário,
WebSocket local e clientes controlados. Verifica falhas individuais e
combinadas, ordem dos fechamentos, interrupção e limite de espera.
