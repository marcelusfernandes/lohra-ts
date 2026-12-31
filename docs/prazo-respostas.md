# Como interpretar uma espera no ResponsesClient

O limite de `timeoutMs` pertence a uma tentativa HTTP. O cliente usa por
padrão 30 segundos. A tarefa pode fazer outros pedidos, esperar por uma
ferramenta ou coordenar agentes filhos.

## O que o relógio mede

| Caminho                                  | Início e fim da espera controlada                                                                                            | Efeito de comentários SSE                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| HTTP nativo, padrão de `ResponsesClient` | `ClientRequest.setTimeout` observa a inatividade do socket conectado.                                                        | A chegada de bytes pode manter o pedido ativo mesmo sem um único resultado útil. |
| [Fetch injetado](prazo-leitura-fetch.md) | O temporizador inicia antes do envio e cobre a leitura do corpo. Antes dos cabeçalhos, o fetch precisa cooperar com o sinal. | O temporizador segue correndo mesmo quando chegam bytes.                         |

O disparo depende de o Node executar o temporizador. O limite não garante
que um turno com várias chamadas terminará dentro desse tempo. Nos dois
caminhos, o cliente processa os eventos de uma resposta normal depois que a
porta de transporte entrega o corpo. Para saber quando chegaram os primeiros
bytes, é preciso medir a própria leitura.

## Reproduzir sem credenciais

Rode `npm run prova -- prazo-respostas`. O servidor em `127.0.0.1` descarta
o corpo de cada pedido. O cliente recebe eventos sintéticos e faz uma única
requisição por tentativa. O prazo de teste é de 700 ms. Um limite separado
de 8 segundos interrompe esperas inesperadas e reprova o cenário.
A tabela apresenta três repetições por célula.

| Resposta simulada                                    | HTTP nativo         | Fetch injetado      |
| ---------------------------------------------------- | ------------------- | ------------------- |
| Evento final em 20 ms                                | 3 sucessos          | 3 sucessos          |
| Comentário inicial e silêncio até 2,1 s              | 3 `REQUEST_TIMEOUT` | 3 `REQUEST_TIMEOUT` |
| Comentários a cada 40 ms até o evento final em 2,1 s | 3 sucessos          | 3 `REQUEST_TIMEOUT` |

Mais oito testes exercitam o chat com as duas implementações. O chamador
aciona o mesmo mecanismo de interrupção usado pelos sinais do processo e
recebe `conversation cancelled`. Ao deixar a conexão em silêncio até o
prazo, recebe `REQUEST_TIMEOUT`. Em ambos os casos o chat retorna código 1,
`completed: false` e `usage: null` na chamada interrompida.

- **Interrupção no primeiro pedido.** O chat informa uma chamada, zero
  ferramentas e `usage_total: null`.
- **Interrupção no segundo pedido.** Os testes conferem o arquivo temporário
  antes de interromper e depois do retorno do chat. O chat informa duas
  chamadas, uma ferramenta confirmada e o consumo conhecido de 12 tokens
  de entrada e 3 de saída. Uma segunda execução da ferramenta ou um pedido
  extra reprova o teste.

Consulte [cancelamento](chat-cancelado-efeitos.md) e
[falha parcial](chat-falha-parcial.md) antes de tentar outra vez. Uma
operação pode ter produzido efeitos mesmo quando o resultado da conversa
está incompleto. O uso desconhecido da última tentativa não equivale a zero.

## Proposta para tarefas autônomas

Considerar dois limites por tentativa e um orçamento separado para a tarefa.

1. **Inatividade da conexão.** Detectar silêncio reduz a espera em conexões
   abandonadas. Um servidor que manda só comentários continua conectado.
2. **Prazo total por tentativa.** Limitar o tempo desde a chamada até o fim
   da leitura também interrompe fluxos ativos. Um prazo curto pode cortar
   uma resposta longa e útil. Medir as interrupções por tipo de tarefa antes
   de escolher o valor.
3. **Orçamento da tarefa.** Usar um relógio monotônico comum ao pai e aos
   filhos. Debitar também a espera por ferramentas e as novas tentativas.
   Reservar tempo para interromper os filhos e registrar os efeitos. Se não
   houver saldo, encerrar com causa explícita. Antes de repetir uma operação,
   consultar o destino e preservar evidências de resultados incertos.

Para distinguir esses casos na CLI, registrar fase, motivo da interrupção,
tentativa, duração, prazo restante, tempo até o primeiro byte e o primeiro
evento útil, última atividade, número de ferramentas e filhos pendentes,
efeitos confirmados ou incertos e consumo conhecido. Omitir pedidos,
respostas, cabeçalhos, caminhos e argumentos. Medir progresso útil durante
a leitura exige interpretar os eventos à medida que chegam e limitar a
memória usada nessa interpretação.

O executor da triagem real da [#1172](https://github.com/marcelusfernandes/lohra-ts/issues/1172)
interrompeu a primeira sessão após 420 segundos. A repetição em nova sessão
terminou em 48,4 segundos. Sem medições da rede naquela sessão, a causa do
atraso permanece em aberto.
