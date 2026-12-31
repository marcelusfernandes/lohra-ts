# Chat interrompido por falha do provedor

Em `lohra-ts chat --json`, uma falha ao chamar o modelo encerra o comando com
código 1, `completed: false` e a causa em `error`. Se o modelo já tinha pedido
uma operação, confira `tool_calls` antes de tentar a tarefa outra vez. Uma
escrita pode ter alterado o disco mesmo sem uma resposta final.

| Campo         | Como interpretar                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool_calls`  | Ferramentas já executadas, em ordem, com os argumentos e o resultado de cada uma. Confira o resultado para saber se a ação teve êxito.               |
| `api_calls`   | Chamadas do turno, incluindo a que falhou. Chamadas auxiliares continuam separadas em `aux_calls` quando presentes.                                  |
| `usage`       | `null` porque a chamada que falhou não forneceu uma resposta.                                                                                        |
| `usage_total` | Consumo acumulado até a falha, incluindo dados auxiliares disponíveis. Nenhum valor é atribuído à tentativa que falhou. Sem dados, o total é `null`. |

Por exemplo, após um `write_file` confirmado e um `read_file` que verifica o
conteúdo, uma falha na terceira chamada informa `api_calls: 3` e os dois
resultados. Para uma falha na primeira chamada sem atividade anterior, espere
`api_calls: 1`, `tool_calls: []` e `usage_total: null`.

## Retomada

O JSON descreve o trabalho observado nesse turno incompleto. O runtime
não grava o turno como concluído nem desfaz ou repete as ferramentas.
O `session_id` identifica a sessão, mas o histórico persistido pode não incluir
essas ações. Antes de retomar com `--session`, verifique o estado do destino
e informe o que já foi feito, especialmente se repetir a ação puder duplicar
seus efeitos.

## Verificação

`npm run prova -- chat-falha-parcial` exercita os dois cenários com respostas
HTTP simuladas. A escrita e a leitura usam um diretório temporário. O teste
confere o conteúdo do arquivo, a quantidade de execuções e o JSON do chat.
