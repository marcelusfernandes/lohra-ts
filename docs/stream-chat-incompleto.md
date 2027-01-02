# Quando o Chat Completions termina sem resposta completa

O chat via OpenRouter, Ollama e outras rotas de Chat Completions exige um
`finish_reason` explícito. Em texto, a conexão HTTP pode encerrar normalmente
depois de um trecho da resposta. Nem o fechamento da conexão nem a sentinela
`[DONE]` confirmam que o provedor terminou. Em `--json`, o chat verifica a
resposta JSON sem stream, inclusive quando o status HTTP é 200.

No stream, uma linha vazia separa o evento completo dos dados ainda pendentes.
Se o evento final contém dados sem essa linha, o chat encerra com falha e
descarta esses dados. Isso inclui uma chamada de ferramenta cujos argumentos
já pareciam completos. Um campo `data` vazio, com ou sem dois-pontos ou
espaços depois deles, ainda aguarda a linha vazia. A quebra que encerra o
campo, sozinha, não fecha o evento. O chat preserva as medições de eventos
completos e ignora campos SSE desconhecidos em respostas válidas, como
uma linha `dat` já encerrada.
[Formato SSE no HTML Standard](https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation).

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

Depois de uma escrita, o chat protege o diagnóstico com
`CHAT_EFFECT_PROVIDER_FAILED`. Antes dessa proteção, o adaptador separa os
contadores do conteúdo remoto em um registro local da chamada. Se a escrita
informou 12 tokens de entrada e 4 de saída e a segunda resposta HTTP 200
informou outros 12 e 4 antes de falhar, a sessão registra duas chamadas e
24 tokens de entrada e 8 de saída. A escrita anterior permanece no disco.
Uma leitura anterior produz os mesmos totais.

O resumo automático feito pelo próprio modelo segue a mesma regra, inclusive
quando o auxiliar falhou antes. Por exemplo, se o pedido de resumo é a primeira
chamada e o provedor devolve um erro com medição, o runtime informa
`COMPACTION_FAILED` com a causa original. O SQLite registra uma chamada
e os tokens informados, e a sessão conserva o histórico anterior.
Em `--json`, `usage_total` inclui a medição do resumo rejeitado. Esse total
já inclui as chamadas anteriores do turno. O campo `tool_calls` preserva
as ferramentas observadas antes da falha. A folha de workflow também
recebe os contadores disponíveis.

Se a conexão cai durante uma resposta HTTP 200, o chat mantém a falha de
transporte e registra o consumo de um envelope JSON inteiro ou dos eventos
SSE completos já recebidos. O cliente pode exibir uma vez o trecho de texto
recebido antes do corte em SSE. Se o prazo vence com a conexão ainda aberta,
o chat mantém `REQUEST_TIMEOUT` e registra a medição já recebida sem reproduzir
o texto dos eventos. Esses casos registram só os contadores informados dentro
do limite de leitura. Um JSON pela metade e um evento SSE sem o delimitador
final ficam fora da contagem. O cancelamento pelo chamador segue seu caminho
próprio. Se o leitor alternativo (`fetch`) falha depois de receber a medição
em HTTP 200, o chat usa esses mesmos critérios e conserva a causa original.
Quando a falha vem de outro contexto JavaScript ou chega como objeto simples,
o cliente registra a medição junto do erro que devolve e mantém o valor original
intacto como causa. O leitor recupera apenas os contadores. O texto e os
argumentos de ferramenta recebidos na leitura interrompida ficam fora da entrega.
Os contadores pertencem à chamada que os recebeu, inclusive quando duas
leituras falham com o mesmo erro.
Se um evento SSE completo contém JSON inválido, o chat ainda recupera os
contadores dos eventos válidos seguintes já recebidos. A resposta continua
falha e o diagnóstico mantém a causa de transporte quando houve interrupção.
O chat reconhece um envelope JSON quando o corpo inteiro forma um objeto
válido. Se o stream começa com uma extensão SSE como `{extension}: ping`,
os eventos completos seguintes continuam disponíveis para a recuperação.

Por exemplo, uma chamada de ferramenta informou 12 tokens de entrada, dos
quais 2 vieram do cache, e 4 de saída. A segunda conexão caiu após os
cabeçalhos ou após um evento de erro sem consumo. A folha e o histórico de
consumo no SQLite preservam 10 tokens de entrada, 2 de cache e 4 de saída.
O SQLite registra duas chamadas e a folha sinaliza `usageUncertain: true`.
A falha de transporte continua visível mesmo que o evento cite um código de
cota. Se o controle de capacidade vetar o segundo envio antes de acionar o
transporte HTTP, conta apenas a primeira chamada. O veto não cria uma lacuna
de consumo. Se a guarda local vetar uma repetição depois de um HTTP 503,
a primeira tentativa já enviada conta uma vez. O uso anterior ao veto segue
a regra de [recusa local](https://github.com/marcelusfernandes/lohra-ts/issues/1296).
O uso anterior a uma falha HTTP definitiva e o uso declarado na própria
resposta HTTP de erro são tratados separadamente em
[#1323](https://github.com/marcelusfernandes/lohra-ts/issues/1323) e
[#1378](https://github.com/marcelusfernandes/lohra-ts/issues/1378).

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

## Interrupção durante a espera por uma vaga

No Chat Completions, o adaptador registra localmente quando a tentativa
chega à porta HTTP. Se o operador cancela enquanto espera e a primeira
tentativa ainda não chegou a essa porta, o turno informa zero chamadas
adicionais. Se ele envia uma nova orientação nessa fase, o Lohra usa a
próxima iteração para processá-la. A chamada seguinte conta pelo próprio
consumo. A espera não gera estimativa nem consome o saldo de chamadas ao
modelo. O limite de iterações continua valendo.

No agente delegado, uma resposta com medição integral após essa espera
serve de amostra para a previsão de quantas etapas cabem no saldo. Uma
medição ausente, inclusive a de uma chamada anterior ou da compactação,
continua sendo sinalizada como incerta.

Quando já houve uma tentativa da mesma chamada, a interrupção segue a
[regra de parcial em voo](adr/0005-abort-de-stream-em-voo.md). Adaptadores
sem esse registro local conservam a contagem e a estimativa de acordo
com os dados disponíveis. O Watch mostra a espera e o desfecho do pedido
também quando a porta HTTP recebeu zero envios. O registro de admissão
fica no host.

## Verificação

Execute `npm run prova -- stream-chat-incompleto`. Os testes cobrem o cliente,
o chat em ambos os modos, o histórico SQLite, o gateway, a folha de workflow
e o servidor HTTP. A prova reproduz a queda de uma conexão local após os
cabeçalhos, com e sem evento de erro, e confere as medições no fim do turno.
Ela cruza JSON e SSE com queda, prazo e término normal, em transferência por
blocos e com comprimento anunciado. As verificações com escrita conferem
o arquivo, o histórico, a entrega, o total no SQLite e os pedidos enviados.
A prova também verifica o histórico e o consumo quando o resumo falha,
inclusive na folha.
Em `tests/aceite-chat.test.ts`, um provedor local responde
em SSE ao modo texto e a alegação aparece na saída apenas após a validação.
