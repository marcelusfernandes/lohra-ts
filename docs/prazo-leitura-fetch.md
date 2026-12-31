# Prazo de leitura de uma resposta com fetch

Em `NativeChatHttpPort(fetch)`, o relógio de `timeoutMs` começa antes da
requisição. O mesmo prazo vale até o fim da leitura. Cada bloco recebido,
inclusive um comentário SSE, consome parte do tempo disponível. O padrão de
`ResponsesClient` é 30 segundos por tentativa.

Depois que chegam os cabeçalhos, o leitor observa diretamente o sinal que
também foi entregue ao `fetch`. Se o prazo expirar, ele cancela a leitura
mesmo quando o produtor ignora esse sinal. Uma resposta que chega vazia
depois de o sinal disparar também falha.

## Interpretar a interrupção

| Ocorrência                         | Resultado na porta de transporte                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| O temporizador vence               | `REQUEST_TIMEOUT`, sem corpo parcial                                                                            |
| O chamador cancela primeiro        | `StreamAbortedError` com a causa e os bytes já lidos, conforme a [ADR 0005](adr/0005-abort-de-stream-em-voo.md) |
| A leitura excede o limite de bytes | [`ResponseTooLargeError`](diagnostico-limite-resposta.md) com o limite e o mínimo observado                     |
| A leitura falha sem interrupção    | Erro original da fonte                                                                                          |

Se o produtor entrega um bloco e o chamador cancela no mesmo ciclo, o
resultado parcial inclui esse bloco quando ele cabe no limite de bytes.
Por exemplo, com teto de dois bytes e blocos `A` e `B`, o cancelamento junto
com o segundo bloco preserva `AB`. Se o segundo bloco for `BC`, somente `A`
cabe como bloco inteiro. A expiração do temporizador continua sem corpo
parcial mesmo quando coincide com a entrega de um bloco.

Uma falha de limpeza da fonte pode gerar o aviso `fetch response cleanup failed`
sem o conteúdo recebido. O leitor libera o bloqueio do fluxo e a porta remove
os ouvintes e o temporizador sem esperar indefinidamente a confirmação da
limpeza. O servidor remoto pode continuar trabalhando. Confira as
[operações anteriores à falha](chat-falha-parcial.md) antes de repetir uma
ação que possa produzir efeitos duplicados.

## Alcance

- O temporizador depende de o Node poder executar sua função de retorno. Antes
  dos cabeçalhos, cabe à implementação injetada de `fetch` reagir ao sinal
  para interromper uma requisição ainda pendente.
- A rota HTTP nativa, padrão de `ResponsesClient` sem injeção, mantém o
  limite de inatividade do socket. O orçamento de uma tarefa com múltiplos
  pedidos, esperas e ferramentas exige controle separado. O ensaio local
  não estabelece a causa da espera observada na assinatura em [#1172](https://github.com/marcelusfernandes/lohra-ts/issues/1172).

## Como reproduzir

Execute `npm run prova -- prazo-leitura-fetch`. Os testes usam relógio
controlado e um produtor que não coopera com o sinal de rede. Conferem o
tempo consumido pelos cabeçalhos, silêncio, blocos intermitentes, cancelamento,
término tardio, limite de bytes e limpeza rejeitada ou pendente.
Um teste adicional usa `fetch` real contra um servidor local que abre o
corpo e mantém a conexão. Exige um único pedido e uma falha por prazo antes
do limite externo de segurança.
