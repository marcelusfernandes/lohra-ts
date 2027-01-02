# Respostas interrompidas da Anthropic

No modo texto, o Lohra exige um `stop_reason` e um `message_stop` para
aceitar a resposta da Anthropic. Uma linha vazia encerra cada evento SSE.
Um evento de término que chegou sem esse delimitador ainda está pendente.
Quando o quadro SSE contém um nome de evento e um tipo no JSON, eles
precisam corresponder se algum deles for conhecido. Um quadro nomeado
`ping` com tipo `message_stop` gera `ANTHROPIC_INVALID_STREAM`. O
inverso também falha. Pings coerentes, extensões desconhecidas e quadros
com apenas `data` continuam aceitos. Um evento `error` aceita o código
de falha no tipo do JSON, como `overloaded_error`. Um erro válido gera
falha mesmo que também chegue um encerramento. Em `--json`, o chat usa
a resposta sem stream e também rejeita um envelope de erro com HTTP 200.
[Documentação da Anthropic](https://platform.claude.com/docs/en/build-with-claude/streaming)

O chat sai com código 1. Em `--json`, confira `completed: false`,
`output: null` e o código no início de `error`. A resposta rejeitada fica
fora do histórico. Um lote com argumentos de ferramenta inválidos fica
fora do despacho. Ferramentas sem argumentos continuam usando `{}`.

| Código                        | Causa                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ANTHROPIC_INCOMPLETE`        | Faltou o encerramento ou seu motivo. Inclui corpo vazio.                                                     |
| `ANTHROPIC_INVALID_STREAM`    | Corpo em formato diferente de SSE, evento malformado, pendente ou evento de resposta depois do encerramento. |
| `ANTHROPIC_INVALID_RESPONSE`  | O corpo da resposta sem stream tem JSON inválido ou não contém a lista de blocos da mensagem.                |
| `ANTHROPIC_INVALID_TOOL_CALL` | A entrada da ferramenta é inválida ou não forma um objeto JSON.                                              |
| `ANTHROPIC_ERROR`             | A Anthropic declarou uma falha na resposta de sucesso HTTP.                                                  |

Um `overloaded_error` indica `route_fault`, `rate_limit_error` indica
`quota_exhausted` e `authentication_error` indica `auth_failed`. O
diagnóstico público usa mensagens locais e omite conteúdo e campos
arbitrários da resposta remota.

## Consumo e efeitos

Em uma falha da resposta HTTP 200, o Lohra registra os contadores
disponíveis em eventos completos e coerentes ou no envelope JSON inteiro. Cada
contador é cumulativo dentro da chamada. O valor válido mais recente
substitui o anterior, inclusive quando for zero. A ausência de um contador
conserva a última medição desse campo. Os totais de chamadas diferentes se
somam uma vez e a sessão conserva o uso anterior. O chat não reenvia
depois de detectar uma entrega incompleta.

Uma queda de conexão conserva a causa de transporte. Um prazo vencido
continua como `REQUEST_TIMEOUT`, e o excesso de tamanho continua como
`RESPONSE_TOO_LARGE`. Contam apenas os eventos completos que cabem no
limite de leitura. O caminho de cancelamento explícito em voo continua
registrando a informação parcial prevista no contrato de cancelamento.
O limite de tokens, a recusa do modelo e a continuação após `pause_turn`
continuam com seu motivo próprio.

Antes de prosseguir, confira as ações anteriores da sessão. Uma ação
concluída antes da resposta inválida pode ter produzido efeito. Seu custo
continua registrado mesmo quando a próxima chamada falha.

## Verificação

`npm run prova -- stream-anthropic-incompleto` cobre as duas apresentações
do chat, argumentos de ferramentas, causas, retenção de consumo, histórico
e cancelamento. O teste de transporte usa respostas sintéticas, um servidor
local e perfis descartáveis. A prova não usa uma conta Anthropic.
