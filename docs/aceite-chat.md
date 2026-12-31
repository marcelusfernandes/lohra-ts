# Exigir a entrega de um arquivo no chat

Use `chat --verify contrato.json` para condicionar o código de saída ao arquivo
que você vai consumir. Escreva o contrato a partir de uma fonte que você
conferiu. O chat lê e prepara as regras no host antes de chamar o provedor.
O modelo recebe o pedido que você escreveu e pode consultar os dados
disponíveis pelas ferramentas. O chat não anexa o contrato ao pedido.

Para condicionar uma entrega de código ao resultado do terminal, veja como
[exigir um teste sobre o código entregue](aceite-comando.md). As regras a
seguir tratam dos contratos de arquivo por cálculo e por digest.

## Conferir cálculos

Salve este exemplo em `contrato.json`.

```json
{
  "artifact": "resultado.json",
  "args": { "itens": [{ "n": 27 }, { "n": 42 }] },
  "checks": [
    { "op": "count", "input": "itens", "node": "result", "field": "total" },
    { "op": "sum", "input": "itens", "node": "result", "field": "soma", "by": "n" }
  ]
}
```

```sh
lohra chat --json --no-input --verify contrato.json \
  'Os valores são 27 e 42. Grave a contagem em total e a soma em soma no JSON resultado.json com write_file. Se houver erro, corrija o arquivo.'
```

A saída esperada no disco é `{"total":2,"soma":69}`. Cada regra compara uma
propriedade do objeto JSON entregue. Use sempre `node: "result"`. Valem as
[regras de cálculo do workflow](workflow-delivery.md#conferir-cálculos-sobre-as-entradas)
para `count`, `sum`, `group_ids` e `filter_ids`, com até 16 regras e 4.096 linhas
por fonte. Todos os campos verificados precisam bater. Outros campos e a
formatação do arquivo ficam livres. A validação de um workflow usado durante
a preparação também deixa essa verificação final a cargo do chat.

## Exigir conteúdo exato

Para exigir os bytes de um texto conhecido, substitua `args` e `checks` pelo
SHA-256 de uma referência independente. O exemplo corresponde aos três bytes
UTF-8 de `abc`, sem quebra de linha.

```json
{
  "artifact": "entrega.txt",
  "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
}
```

O digest inclui qualquer espaço, BOM e quebra de linha. Nenhuma das duas
modalidades executa código do contrato. Uma fonte de confiança incorreta
produz um critério igualmente incorreto.

## Interpretar o resultado

Exija **código zero**, `completed: true`, `error: null` e
`delivery_status: "validated"`. No primeiro exemplo, uma proposta errada
seguida de correção produz este trecho no JSON.

```json
{
  "delivery_status": "validated",
  "receipt": { "mode": "checks", "checks": 2, "attempts": 2, "proof": "write_file" }
}
```

- `mode` identifica o critério. `checks` conta as regras declaradas ou uma
  comparação de digest. `attempts` conta propostas submetidas neste turno.
- `proof` informa se o chat observou a escrita (`write_file`), confirmou um
  recibo anterior (`reconciled`) ou ainda não tem prova (`null`). O estado
  final pode ser `failed` mesmo com uma escrita confirmada.
- O recibo omite caminhos, dados, valores esperados e observados. A própria
  saída do chat, inclusive `tool_calls`, e o histórico podem conter esses
  dados. Proteja os registros.
- Com o contrato, uma falha retorna código diferente de zero, indica a causa
  em stderr e em JSON usa `completed: false`, `delivery_status: "failed"` e
  `error`. Se o contrato for inválido, o chat pode falhar sem recibo.
  Sem `--verify`, um turno normal informa `delivery_status: "unverified"`.
- Consulte os [sinais de entrega](sinais-de-entrega.md) em `delivery_signals`
  para saber se houve falhas durante o turno. No exemplo acima, a primeira
  proposta recusada ainda aparece em `tool_errors` após a correção aceita.

## Correções, retomada e limites

1. O arquivo de regras pode ter caminho absoluto ou relativo ao diretório
   do chat. O destino `artifact` deve ser relativo, com componentes separados
   por `/`, sem `.`, `..`, componentes vazios, links ou nomes reservados.
   Limites de 64 componentes e 4.096 unidades UTF-16 no caminho completo.
   Contrato e destino são arquivos distintos, regulares e sem múltiplos
   links físicos. O limite é de 1 MiB para o contrato e para o conteúdo
   entregue. O JSON usa UTF-8, até 64 níveis e nomes únicos em cada objeto.
2. O host fixa os critérios antes do turno. Trocar o contrato no disco durante
   a execução não altera essa decisão. Mantenha a fonte sob seu controle.
   O chat pode usar ferramentas de preparação, inclusive terminal e workflow,
   com as permissões habituais. A verificação não isola essas ferramentas
   nem autoriza novas operações.
3. Peça que o modelo envie o destino com a grafia exata em `write_file`,
   separado de outras operações com efeitos. Uma proposta incorreta não
   chega à escrita. Mesmo um arquivo preexistente correto exige nova escrita
   confirmada ou reconciliação. Se a versão anterior mudar antes da escrita,
   o chat recusa a substituição.
4. Após a primeira proposta, o chat permite consultas locais, como
   `read_file`, e correção apenas no destino declarado. Um erro como
   `check 1 mismatch` indica a segunda regra, contada a partir de zero.
   O modelo pode corrigir em até três propostas no total, dentro do
   orçamento existente. Se encerrar sem corrigir, o turno falha. O host
   não inicia outro turno nem repete uma operação.
5. Após uma escrita confirmada o host compara bytes e identidade do arquivo
   antes de confirmar o turno e depois do encerramento das ferramentas.
   Remoção, alteração, substituição, cancelamento ou truncamento impedem o
   aceite. A prova vale para os instantes de leitura. Ela depende de um
   ambiente local confiável e não protege contra outro processo hostil que
   altere o sistema de arquivos durante uma operação ou após a conferência.
6. Se houver `recovery.status: "pending"`, siga o
   [guia de retomada](chat-retomada-segura.md). Na retomada com `--session`
   e `--verify`, o arquivo da única escrita conciliável deve atender também
   ao contrato deste pedido. Uma sessão antiga sem pendência não oferece
   essa prova. Operações opacas anteriores exigem conciliação manual após
   uma interrupção. Confirme a resolução em comando separado, pois combinar
   `--verify` e `--ack-effects` falha sem consumir a pendência.

A prova local `npm run prova -- aceite-chat` inclui processos reais da CLI
com um provedor de teste, correção, falhas, limites e retomada.
