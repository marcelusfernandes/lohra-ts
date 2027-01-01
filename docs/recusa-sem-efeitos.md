# Quando o provedor recusa uma resposta

Uma resposta com `content_filter` encerra o turno com falha mesmo se vier acompanhada de chamadas válidas. O runtime descarta todas as propostas desse lote, sem repetir o pedido, gravar a resposta no histórico ou confirmar avisos pendentes. A proteção também vale para o resumo que o próprio runtime solicita ao provedor durante a compactação.

No chat, o código de saída é 1. O JSON traz `completed: false`, identifica `content_filter` em `error` e deixa `output` e `reasoning` nulos. O erro omite o texto e os argumentos do lote recusado. A ocorrência de uma palavra como “refusal” em texto livre não altera a classificação.

## Como verificar o que aconteceu

- Confira `api_calls` e `usage_total`. O total inclui a medição da recusa quando disponível e conserva o consumo anterior quando ela falta. O chat registra o consumo uma vez na sessão, sem confirmar o histórico. Se perder a posse ou a gravação falhar, a medição continua no JSON e o campo `session` fica ausente. O envelope de falha mantém `usage` e `stop_reason` nulos.
- Confira os resultados em `tool_calls`. Uma recusa posterior a uma escrita não desfaz o arquivo. Se o chat indicar `recovery.status` igual a `pending`, confira o destino antes de [retomar a sessão](chat-retomada-segura.md).
- Em Responses, o cliente verifica os eventos de recusa, as partes de conteúdo e todos os itens do lote. Isso inclui `response.output` em eventos intermediários como `response.created`, `response.queued` e `response.in_progress`. Se a recusa desaparecer da saída final, ela ainda vale para todo o lote concluído. O cliente valida a identidade das chamadas e suprime os deltas do lote recusado.
- Um [corte em Responses](respostas-interrompidas.md) tem precedência e mantém o motivo `length`. O cancelamento em voo conserva os parciais. Se uma resposta com `length` ainda trouxer ferramentas ao runtime compartilhado, o lote falha antes da execução. O chat pai já descarta essas propostas antes de entrar no runtime e conserva o tratamento de corte textual.
- A API sem estado do servidor mantém a convenção de devolver `stop` para uma recusa sem chamadas, inclusive com texto nulo. A presença de ferramentas impede essa conversão.

## Prova local

Execute `npm run prova -- recusa-sem-efeitos`. A prova exercita o cliente Responses, o runtime com SQLite e o chat com um provedor HTTP local. Ela confere pedidos, arquivos e pendências antes e depois de uma escrita e inclui controles de sucesso e corte textual.
