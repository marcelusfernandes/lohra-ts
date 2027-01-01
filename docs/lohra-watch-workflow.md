# Atividade de workflows no monitor local

A [#1318](https://github.com/marcelusfernandes/lohra-ts/issues/1318) permite ao host observar o fluxo, seus agentes e as ferramentas de etapas sem agente.
O monitor compartilha o [contrato de atividade](lohra-watch.md) com as delegações diretas e o laço de conversa.
A integração ao perfil e aos comandos fica para a [#1321](https://github.com/marcelusfernandes/lohra-ts/issues/1321).

## Ligação pelo host

Use uma instância de [WorkflowActivity](../src/watch/workflow-activity.ts) por sessão do pai.
Compartilhe o produtor com o núcleo de orquestração e o laço de conversa para obter uma sequência por origem.

```ts
const host = { producer, parent: () => contextoAtual };
const activity = new WorkflowActivity(host);
const runtime = new OrchestrationChildRuntime(core, baseDispatch, capacity, activity);
const service = new WorkflowService({
  ...options,
  runtime,
  onEvent: activity.observe(options.onEvent),
});
```

O núcleo recebe `activity: host` para delegações avulsas.
Na entrada de `runChild`, use `activity.child(config, subId)` para obter a opção `activity` da conversa da folha.
Se o retorno for `undefined`, use a atividade da delegação direta recebida do núcleo, quando presente.
Mantenha o despacho original da folha com `config.wrapDispatch(childDispatch, subId)`.

A função criada por `observe` entrega o evento original ao callback já existente.
O produtor da auditoria reconhece essa função por identidade e sinaliza o início e o fim da aquisição mesmo sem um gravador de auditoria.
O monitor recebe as projeções seguras pelo produtor. O callback original, o histórico de auditoria e o cursor de `workflow watch --events` mantêm contratos próprios.

## Identidades e ordem

| Fato             | Vínculo                                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Aquisição        | O segmento fixa o perfil, o pai, a sessão e o turno da entrada. O contador do serviço começa em 1. Cada retomada ganha outro `segment` e outro `attemptId`.                                                                           |
| Posição          | O `step` considera o caminho completo da etapa, o papel, o item e o índice no pipeline. A mesma posição pode ter várias tentativas.                                                                                                   |
| Folha            | O host associa o `subId` à função de despacho daquele filho. `assigned` marca a atribuição. A entrada do executor ou a montagem do despacho confirma `started`. A folha ganha sessão, turno, agente e tarefa próprios.                |
| Tentativa        | `attempt` mantém a posição do motor, inclusive zero. Reabrir o mesmo filho preserva o agente e cria outro turno e outra tentativa. A posição é omitida se a reorientação não a informar. Uma orientação em fila conserva a tentativa. |
| Espera           | Uma coleta com espera marca o segmento com `waitingFor: child`. A espera por resposta do modelo pertence à chamada do provedor na conversa do filho.                                                                                  |
| Etapa sem agente | `agent` é nulo. A chamada conserva a sessão e o turno da aquisição e ganha referências próprias de tarefa, tentativa e chamada. O identificador sintético de auditoria permanece privado.                                             |
| Ferramenta       | Cada proposta ganha um `call`. Ordene os fatos de uma origem por `seq`, inclusive quando duas chamadas do mesmo filho começam no mesmo instante e terminam na ordem inversa.                                                          |

Na mesma instância de `WorkflowActivity`, retomar o mesmo `run_id` preserva as referências da execução, da tarefa do fluxo e de cada posição.
Isso vale também quando o serviço permite reabrir uma execução já concluída ou cancelada.
O observador deriva essas referências com HMAC-SHA256 e uma chave aleatória própria, usando o formato de UUID do protocolo.
O tipo da referência distingue execução, tarefa e posição. A posição inclui a execução e separa um índice ausente do índice zero.
Outro observador cria referências independentes. A chave e a correspondência entre os identificadores ficam fora da persistência.

Os IDs internos, o texto da etapa, o caminho no disco, o conteúdo, os argumentos, os erros e os nomes livres de ferramentas ficam fora da projeção.
A ligação de uma folha exige o despacho e o identificador correspondentes. Uma delegação direta mantém `relation: direct` mesmo durante a execução de um workflow.

## O que comprova a execução

O evento `tool.started` da auditoria pode anteceder a decisão da política.
O monitor usa o vínculo do [registro](../src/tools/registry.ts) com a função original ou a entrada no cliente MCP para emitir `started`.
Uma recusa do sandbox, da lista de ferramentas sem agente ou da verificação final de autorização encerra a proposta sem início.
Se a montagem do sandbox de uma etapa sem agente lançar uma exceção, a proposta passa por `evaluating`, `admitted` e `failed` uma vez, como numa exceção ao invocá-lo antes do efeito.
Nesse caso, a admissão indica que a ferramenta passou pela lista permitida da etapa. O erro original segue para o chamador.
Um despacho opaco que devolve uma resposta sem prova de execução gera `returned`, inclusive se a resposta parecer um sucesso.

O despacho usa a mesma atividade criada pelo parser do laço quando ela existe.
Sem laço, o adaptador liga a chamada a cada invocação síncrona do registro depois da espera por capacidade.
O registro captura o vínculo antes de aguardar a ferramenta. Os argumentos permanecem intactos.
Um intermediário que copia os argumentos ou adia a entrada no registro pode perder essa correlação.
A auditoria também pode perder a proposta de um executor que despacha imediatamente, antes do retorno assíncrono de `spawn`.
Nenhuma dessas lacunas autoriza deduzir uma execução ou repetir trabalho.

O cancelamento solicitado e o resultado real são fatos distintos. O prazo do pai pode terminar antes da operação e a auditoria pode encerrar sua própria espera.
A promessa física ainda determina o desfecho da ferramenta e a liberação da vaga.
Uma consulta sem espera após reabertura pode devolver o resultado anterior. O monitor aguarda a coleta bloqueante para encerrar a nova tentativa.

Cada mapa de execuções, segmentos, posições ou filhos admite até 4.096 entradas.
Ao terminar o segmento, o serviço libera seus vínculos de filhos.
Quando o último segmento sai, mesmo por pausa, o observador libera a execução e suas posições.
Uma nova aquisição recupera as mesmas referências públicas sem armazenar o histórico nem expulsar entradas ativas.
Sem o serviço, mantenha o observador restrito à sessão do pai.
O esgotamento de um mapa ou uma falha de contexto interrompe a observação e aparece em `producer.failure`.
Falhas de publicação também ficam nesse canal. A entrega do filho, a auditoria e a autorização de retomada são independentes desse diagnóstico.

## Prova

Execute `npm run prova -- lohra-watch-workflow`.
O teste usa SQLite local, uma leitura em disco, duas ferramentas com barreiras, uma recusa e uma delegação avulsa na mesma sessão.
Compara os efeitos, o uso, a entrega, a auditoria e o cursor com o produtor ausente, ativo e em falha.
Também verifica pausa e retomada, vínculos trocados, repetição da mesma entrada, cancelamento em fila e depois da entrada, revogação após o sandbox e término depois do prazo.
A prova ainda cobre retomadas após conclusão e cancelamento, falhas de montagem e invocação do sandbox, isolamento entre observadores e os limites dos mapas.
O provedor é controlado. A prova não mede a latência de um leitor em outro processo.
