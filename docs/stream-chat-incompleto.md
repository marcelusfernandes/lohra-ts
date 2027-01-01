# Quando o Chat Completions termina sem resposta completa

O chat via OpenRouter, Ollama e outras rotas de Chat Completions exige um
`finish_reason` explícito. Em texto, a conexão HTTP pode encerrar normalmente
depois de um trecho da resposta. Nem o fechamento da conexão nem a sentinela
`[DONE]` confirmam que o provedor terminou. Em `--json`, o chat verifica a
resposta JSON sem stream, inclusive quando o status HTTP é 200.

## Como identificar a falha

O chat sai com código 1. Em `--json`, confira `completed: false`, `output: null`
e o código no início de `error`. O diagnóstico usa mensagens locais e omite
mensagem remota, metadados e códigos desconhecidos do provedor.

| Código                               | Causa                                                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `CHAT_COMPLETIONS_INCOMPLETE`        | Faltou o término. Inclui corpo vazio em modo texto, apenas comentários, apenas consumo ou uma sentinela isolada. |
| `CHAT_COMPLETIONS_ERROR`             | O provedor informou um erro no corpo, em um evento ou em `finish_reason`.                                        |
| `CHAT_COMPLETIONS_INVALID_STREAM`    | O corpo não é SSE válido, houve erro de sintaxe ou chegaram novos dados de resposta depois do término.           |
| `CHAT_COMPLETIONS_INVALID_RESPONSE`  | JSON inválido ou sem `choices` utilizáveis.                                                                      |
| `CHAT_COMPLETIONS_INVALID_TOOL_CALL` | A chamada de ferramenta chegou incompleta ou com argumentos inválidos.                                           |

Para erros declarados, o runtime reconhece cota (`quota_exhausted`, como 429),
autenticação (`auth_failed`, como 401 e 403) e sobrecarga (`route_fault`, como
503). Um diagnóstico sem classificação específica fica em `unknown`.

## Antes de retomar

Confira `tool_calls`, `api_calls` e `usage_total`. Uma ferramenta de uma
chamada **anterior** pode ter produzido efeitos. O runtime preserva o consumo
medido, inclusive em um evento de uso separado, sem registrar a resposta
inválida no histórico. Cada contador é cumulativo dentro de uma chamada.
Se o provedor informa 12 tokens de entrada e 4 de saída, depois informa
apenas 5 de saída, o total fica em 12 e 5. Um evento de consumo vazio mantém
os dados anteriores, inclusive cache e raciocínio. Um zero explícito vale como
medição. Os totais de chamadas distintas são somados uma única vez.

Um reset da conexão durante o SSE mantém a falha de transporte e os contadores
dos eventos legíveis antes do corte, mesmo com o último evento pela metade.
O cliente pode exibir o trecho de texto recebido uma vez. O reset, por si só,
não gera uma estimativa de tokens nem equivale ao cancelamento em voo.

Por exemplo, uma chamada de ferramenta informou 12 tokens de entrada, dos
quais 2 vieram do cache, e 4 de saída. A segunda conexão caiu após os
cabeçalhos ou após um evento de erro sem consumo. A folha e o histórico de
consumo no SQLite preservam 10 tokens de entrada, 2 de cache e 4 de saída.
O SQLite registra duas chamadas e a folha sinaliza `usageUncertain: true`.
A falha de transporte continua visível mesmo que o evento cite um código de
cota. Se o controle de capacidade vetar o segundo envio antes de acionar o
transporte HTTP, conta apenas a primeira chamada. O veto não cria uma lacuna
de consumo.

Na folha de workflow, `usageUncertain: true` sinaliza que faltou o total de
entrada ou de saída em alguma chamada, inclusive quando só a última tem
medição completa. Quando uma instrução nova interrompe a chamada em curso
(steer), a folha também sinaliza `partial: true` porque o consumo inclui uma
estimativa, mesmo se a chamada seguinte falhar com medição do provedor.

O gateway pode ter mostrado um trecho antes do aviso de erro. O servidor
compatível com OpenAI envia `upstream_error` antes de `[DONE]`. O transporte
não repete uma chamada depois de detectar a resposta inválida.

Um término explícito é suficiente mesmo sem `[DONE]`. Comentários SSE e
eventos de consumo sem `choices` são aceitos. `length` e `content_filter`
mantêm seus motivos e descartam chamadas de ferramenta do lote interrompido.
Em `length`, o chat mantém o texto se a resposta era só textual. Quando havia
ferramentas no lote, descarta também a alegação de entrega e o raciocínio.
O cliente também recusa juntar duas chamadas cortadas quando os fragmentos
chegam no mesmo índice com IDs ou nomes de ferramentas conflitantes.
Outros motivos textuais não vazios e desconhecidos mantêm o tratamento
anterior de `stop`. O [cancelamento em voo](adr/0005-abort-de-stream-em-voo.md)
recupera os trechos disponíveis por um caminho separado. A assinatura do
Codex usa [Responses](respostas-interrompidas.md).

## Verificação

Execute `npm run prova -- stream-chat-incompleto`. Os testes cobrem o cliente,
o chat em ambos os modos, o histórico SQLite, o gateway, a folha de workflow
e o servidor HTTP. A prova reproduz a queda de uma conexão local após os
cabeçalhos, com e sem evento de erro, e confere as medições no fim do turno.
Em `tests/aceite-chat.test.ts`, um provedor local responde
em SSE ao modo texto e a alegação aparece na saída apenas após a validação.
