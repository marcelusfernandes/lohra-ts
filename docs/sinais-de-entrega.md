# Como interpretar a entrega no chat

Em `lohra chat --json`, confira primeiro o código de saída, `completed` e
`error`. Confira também `delivery_status`. No [contrato composto](aceite-obrigacoes.md),
o modelo pode terminar normalmente com `completed: true` e `error: null`,
mas o código de saída será 1 se faltar prova de uma obrigação obrigatória.
Leia o estado de cada item em `receipt.obligations`.

| `delivery_status` | Interpretação                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unverified`      | Sem prova independente do chat. No composto, nenhuma obrigação tem prova válida. Isso também vale se o modelo declarou sucesso ou um workflow validou sua própria saída. |
| `validated`       | O host confirmou o [contrato de aceite](aceite-chat.md) fornecido por quem chamou o chat. A prova cobre somente o que o contrato exige.                                  |
| `partial`         | Há prova de parte da entrega composta e falta alguma obrigatória.                                                                                                        |
| `blocked`         | Uma obrigação obrigatória do contrato composto foi bloqueada.                                                                                                            |
| `failed`          | Houve erro no turno, na inicialização ou na verificação. Leia `error` e confira se existem [efeitos pendentes](chat-retomada-segura.md).                                 |

Para aprovar automaticamente um arquivo, passe `--verify contrato.json`
com dados de uma fonte independente. Exija código zero, `completed: true`,
`error: null` e `delivery_status: "validated"`. A [confirmação manual de
efeitos](chat-retomada-segura.md) com `--ack-effects` é um comando separado,
sem turno nem verificação da entrega.

## Exemplo de sondagem

Um comando de investigação pode sair com código 7 e o chat, depois de
interpretar o resultado, encerrar com código zero. Este trecho do JSON mostra
o que ocorreu se a única chamada foi a desse comando.

```json
{
  "completed": true,
  "error": null,
  "delivery_status": "unverified",
  "delivery_signals": {
    "tool_results": 1,
    "failed_results": 1,
    "tool_errors": 0,
    "terminal_nonzero": 1,
    "workflow_failures": 0,
    "workflow_validated": 0,
    "unassessed": 0
  }
}
```

Em modo texto, o chat preserva a resposta e avisa em stderr com
`warning: tool failures observed: 1`. Quando há resultados sem avaliação,
um aviso separado mostra a quantidade. O código de saída segue a regra do
turno e do contrato, se houver.

## Como ler as contagens

`tool_results` conta os resultados devolvidos pelas ferramentas ao chat
neste turno. Uma chamada pedida e não executada não entra na contagem.
Cada consulta de estado conta uma vez, mesmo se consultar um workflow
já visto. Não há deduplicação por tarefa ou por execução.

Se o lote de ferramentas fizer o pedido seguinte exceder a janela de contexto,
o chat retorna `failed` e preserva a causa em `error`. O JSON mantém
`tool_calls`, as contagens e o consumo medido em `usage_total` até o último
lote concluído. O modo texto ainda avisa sobre falhas observadas. Por exemplo,
se uma resposta pedir quatro leituras e a próxima chamada não couber na
janela, espere `api_calls: 1` e `tool_results: 4`. Se o pedido inicial já
exceder a janela, nenhuma chamada principal será contada. Sem consumo medido,
`usage_total` permanece nulo.

`failed_results` soma as três categorias abaixo, na ordem de precedência
da tabela. Se um workflow falhou e sua entrega também, há uma única falha
nesse resultado.

| Categoria           | Sinal na raiz do resultado                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool_errors`       | Campo `error` textual ou `ok: false`. Inclui ações recusadas, erros de leitura, [terminal interrompido por sinal](terminal-por-sinal.md) e propostas rejeitadas pelo verificador. |
| `terminal_nonzero`  | A ferramenta `terminal` devolveu `exit_code` inteiro diferente de zero, mesmo com `ok: true`.                                                                                     |
| `workflow_failures` | `status` igual a `failed`, `degraded` ou `cancelled`, ou `delivery_status` igual a `failed`.                                                                                      |

`workflow_validated` conta observações com `status: "complete"` e
`delivery_status: "validated"`. Para ambos os contadores de workflow, o chat
considera apenas `run_workflow`, `workflow_status`, `workflow_pause` e
`workflow_cancel`. As listas de execuções, saídas de nós, dados de arquivos,
mensagens do modelo e texto do terminal não determinam nenhum sinal.

Se uma proposta for recusada e o modelo corrigir o arquivo, `tool_errors`
continua mostrando a recusa. O chat ainda pode confirmar `validated` com o
recibo da correção. Investigue em `tool_calls` se as falhas afetaram outras
obrigações. Zero falhas observadas também não prova a entrega.

Quando a verificação local entra em [correção](correcao-com-progresso.md),
`correction` informa a decisão do host, o motivo, a ação mínima e o uso
medido. Os resultados individuais e o recibo da entrega continuam
disponíveis. Por exemplo, um teste que retorna erro permanece em
`terminal_nonzero` mesmo que outro teste da versão corrigida passe. Uma
proposta bloqueada antes da execução pode ter um resultado de rejeição em
`tool_errors`, com zero novas admissões de efeito.

## Limites

O chat examina os primeiros 4.096 resultados, até 1 MiB por resultado
e 16 MiB de JSON no turno, medidos em UTF-8. `unassessed` conta resultados
fora desses limites, JSON inválido e valores que não são objetos.
Os contadores expressam apenas os sinais observados nos objetos avaliados.

O resumo contém apenas números. **Mesmo sem `--json`**, se o turno falhar
por excesso de contexto, a CLI escreve em stdout o envelope de erro em JSON.
Ele pode ser grande e incluir em `tool_calls` os argumentos e resultados das
ferramentas, inclusive o conteúdo de arquivos. Os limites acima valem apenas
para a análise do resumo. O aviso de contagem em stderr não inclui esses
dados. Antes de compartilhar logs, proteja stdout, o histórico e a resposta.

A mudança se aplica ao chat da CLI. Os envelopes da biblioteca só incluem
o resumo com a opção `deliverySignals`. Rode
`npm run prova -- sinais-de-entrega` para conferir os casos de CLI com um
provedor de teste, as falhas, as correções e a compatibilidade da biblioteca.
