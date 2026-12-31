# Quando o Codex interrompe uma resposta

O chat pela assinatura do Codex usa o protocolo Responses. Uma ferramenta só fica disponível para execução depois de um único `response.completed` com `status: "completed"` e sem sinal de corte ou erro. Se o provedor deixar a saída final vazia, o cliente pode usar os itens `response.output_item.done` recebidos antes desse término. Um item pronto, um trecho de texto ou a sentinela `[DONE]` por conta própria nunca autoriza a execução.

## Como ler o resultado

- **Corte informado pelo provedor.** O evento `response.incomplete` prevalece mesmo se o status interno faltar ou disser `completed`. O mesmo vale para um status `incomplete` no lote ou em um item finalizado e para detalhes de corte. O chat mantém o texto disponível e a medição, descarta as chamadas do lote e retorna `completed: false` e `stop_reason: "length"`. O código de saída é 1. O motivo exato do corte pode ser desconhecido, mesmo que a mensagem padrão de `length` mencione o limite de tokens.
- **Fluxo inválido.** O erro `RESPONSES_INVALID_STREAM` indica, por exemplo, que o término faltou, veio em duplicidade ou foi seguido por novos dados. A mensagem de erro omite o corpo. O chat preserva os resultados e gastos das chamadas anteriores. Não atribui ao turno uma medição de terminais conflitantes.
- **Falha declarada.** Um `response.failed` final continua informando a falha e o código fornecidos pelo provedor.
- **Cancelamento em voo.** A [ADR 0005](adr/0005-abort-de-stream-em-voo.md) trata dessa situação separadamente. O cliente recupera o texto já exibido, as contagens de caracteres de raciocínio e argumentos e a medição disponível, mesmo quando o último evento chega pela metade. Não executa os argumentos parciais.

## Antes de retomar

Confira `tool_calls`, `api_calls`, `usage_total` e o estado do destino. Uma escrita anterior ao corte pode ter ocorrido. O chat não repete o pedido automaticamente. Em caso de `length`, o runtime salva o turno com o texto parcial e os efeitos anteriores para retomada com `--session`. O evento interno `turn.completed` registra essa persistência. Use `completed` no JSON do chat para decidir se a resposta foi concluída. Consulte também [efeitos parciais e retomada](chat-falha-parcial.md).

## Como verificar

Execute `npm run prova -- respostas-interrompidas`. A prova usa uma porta HTTP simulada com o adaptador, cliente, modelo e runtime reais e uma sessão SQLite em memória. Ela verifica os efeitos e o número de pedidos antes do corte, depois dele e na retomada explícita.
