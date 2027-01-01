# Quando o Codex interrompe uma resposta

O chat pela assinatura do Codex usa o protocolo Responses. Uma ferramenta só fica disponível para execução depois de um único `response.completed` com `status: "completed"` e sem sinal de corte ou erro. Se o provedor deixar a saída final vazia, o cliente pode usar os itens `response.output_item.done` recebidos antes desse término. Um item pronto, um trecho de texto ou a sentinela `[DONE]` por conta própria nunca autoriza a execução.

Os eventos de criação, progresso, saída e término precisam pertencer à mesma resposta. O cliente aceita um fluxo sem identificadores. Quando há `response.id` ou `response_id`, todos os valores explícitos precisam coincidir, inclusive nos itens. O identificador de cada item é independente do identificador da resposta e deve permanecer estável na mesma posição de saída.

O cliente aceita comentários SSE e uma sentinela anônima `data: [DONE]` depois do término. Um evento nomeado precisa trazer dados JSON do mesmo tipo. Por exemplo, `event: response.incomplete` com dados vazios ou com `[DONE]` invalida o fluxo inteiro, mesmo depois de `response.completed`.

## Chamadas repetidas ou contraditórias

Um lote concluído sem corte é recusado inteiro, antes de qualquer despacho, quando a identidade de uma chamada de ferramenta é ambígua. Isso vale quando dois itens prontos, ou dois itens da saída final, repetem o `call_id`, o identificador do item ou a posição (`output_index`) e ao menos um deles é uma chamada. Vale também quando um item pronto e a saída final dividem a posição ou um identificador e divergem em posição, tipo, identificador, `call_id`, nome ou argumentos. Os argumentos são comparados como texto, sem interpretar o JSON.

O provedor pode omitir o `call_id`. Quando presente em um item pronto ou na saída final, o valor deve ser um texto com pelo menos um caractere que não seja espaço em branco. Um valor inválido, como `null`, uma lista ou um objeto, invalida o lote inteiro antes do despacho, mesmo que apareça uma única vez.

Cada chamada pode corresponder a no máximo um item do outro lado. Por exemplo, se um item pronto declara tanto o identificador do item quanto o `call_id`, o provedor não pode atribuir um deles a uma chamada final e o outro a outra. A mesma regra vale no sentido inverso. Se um dos itens acrescenta uma posição ou um identificador ausente no outro, esse dado também precisa ser exclusivo do par.

A posição na saída final é o índice do item no vetor `output`, começando em zero. Um `output_index` explícito deve ser um inteiro seguro não negativo, mesmo sem identificador do item. No fallback, o cliente aceita itens sem índice e não deduz a posição pela ordem de chegada.

O mesmo item aparecer em `response.output_item.added`, em `response.output_item.done` e na saída final é o ciclo de vida normal e gera uma única execução. Duas chamadas com identidades diferentes continuam executáveis, mesmo com nome e argumentos iguais. O cliente não deduplica: não escolhe uma das cópias, não compara entre turnos e não garante idempotência em serviços externos.

## Como ler o resultado

- **Corte informado pelo provedor.** O evento `response.incomplete` prevalece mesmo se o status interno faltar ou disser `completed`. O mesmo vale para um status `incomplete` no lote ou em um item finalizado e para detalhes de corte. O chat mantém o texto disponível e a medição, descarta as chamadas do lote e retorna `completed: false` e `stop_reason: "length"`. O código de saída é 1. O motivo exato do corte pode ser desconhecido, mesmo que a mensagem padrão de `length` mencione o limite de tokens.
- **Fluxo inválido.** O erro `RESPONSES_INVALID_STREAM` indica, por exemplo, que o término faltou, veio em duplicidade ou foi seguido por novos dados, ou que o lote trouxe chamada repetida ou contraditória. A mensagem de erro omite o corpo. O chat preserva os resultados e gastos das chamadas anteriores. Não atribui ao turno uma medição de terminais conflitantes.
- **Falha declarada.** Um `response.failed` final continua informando a falha e o código fornecidos pelo provedor.
- **Cancelamento em voo.** A [ADR 0005](adr/0005-abort-de-stream-em-voo.md) trata dessa situação separadamente. O cliente recupera o texto já exibido, as contagens de caracteres de raciocínio e argumentos e a medição disponível, mesmo quando o último evento chega pela metade. Não executa os argumentos parciais.

## Antes de retomar

Confira `tool_calls`, `api_calls`, `usage_total` e o estado do destino. Uma escrita anterior ao corte pode ter ocorrido. O chat não repete o pedido automaticamente. Em caso de `length`, o runtime salva o turno com o texto parcial e os efeitos anteriores para retomada com `--session`. O evento interno `turn.completed` registra essa persistência. Use `completed` no JSON do chat para decidir se a resposta foi concluída. Consulte também [efeitos parciais e retomada](chat-falha-parcial.md).

## Como verificar

Execute `npm run prova -- respostas-interrompidas` e `npm run prova -- lote-sem-duplicacao`. As provas usam uma porta HTTP simulada com o adaptador, cliente, modelo e runtime reais e uma sessão SQLite em memória. Elas verificam os efeitos e o número de pedidos antes do corte, depois dele e na retomada explícita.
