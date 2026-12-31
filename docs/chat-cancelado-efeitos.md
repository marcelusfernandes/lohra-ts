# Conferir o trabalho anterior ao cancelamento

Ao interromper `lohra-ts chat --json` durante uma chamada ao modelo, confira
`tool_calls` antes de repetir a tarefa. Cada entrada contém os argumentos e o
resultado de uma ferramenta que já retornou. Verifique o resultado e o estado
do destino. Uma operação pode ter produzido efeitos mesmo se a resposta final
da conversa não chegou.

Se a primeira chamada pediu uma escrita de 20 bytes e você cancelou a segunda
enquanto aguardava o modelo, o comando sai com código 1, `completed: false` e
`error: "conversation cancelled"`. O JSON informa duas chamadas em `api_calls`
e conserva a entrada de `write_file`. Quando a primeira chamada mediu 12 tokens
de entrada e 3 de saída e não houve atividade auxiliar, `usage_total` contém
12 e 3. A chamada interrompida continua com `usage: null`.

A [proteção de retomada](chat-retomada-segura.md) permanece ativa para
operações com possíveis efeitos. Confira `recovery` mesmo se a lista de
ferramentas retornadas estiver vazia.

## Limites

- O total inclui o consumo acumulado antes da chamada interrompida e o uso
  auxiliar disponível. O chat não soma uma estimativa da chamada cancelada.
  O cálculo separado dos agentes filhos continua distinguindo
  `measuredUsage` de `partialUsage`.
- Se você cancelar a primeira chamada sem atividade anterior ou auxiliar,
  espere `tool_calls: []` e `usage_total: null`. Um cancelamento
  percebido antes do próximo envio também traz as ferramentas que já retornaram e
  o consumo acumulado (#1177). Só fica de fora a ferramenta que não retornou.
- O cancelamento não desfaz efeitos, não repete operações e não inclui
  automaticamente o trabalho parcial no histórico da sessão. Uma lista vazia
  não garante que nenhuma operação externa tenha começado.
- As [falhas do provedor](chat-falha-parcial.md) têm um caminho de erro próprio.

## Verificação

`npm run prova -- chat-cancelado-efeitos` testa o cancelamento no primeiro e
no segundo pedidos HTTP com um servidor local. No segundo caso, verifica
o conteúdo gravado em uma pasta temporária, uma única execução da ferramenta
e o resultado enviado ao servidor. A prova inclui os contratos de consumo
dos filhos e de cancelamento antes do envio.
