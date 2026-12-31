# Como escolher uma revisão de workflow

Use o mesmo perfil em que executou o workflow. No exemplo, o perfil se chama
`ensaio`. Estes comandos apenas consultam a biblioteca.

```bash
lohra workflow templates --profile ensaio
lohra workflow templates --profile ensaio --json
```

Procure a referência na linha principal. Depois de `current` vêm o hash do
arquivo atual, o estado e o motivo. As linhas recuadas mostram o histórico
por hash. No JSON, leia `templates[].lifecycle`. O orquestrador vê os mesmos
campos com `workflow_templates({})` e pode consultar uma edição específica
por nome com `workflow_templates({"name":"soma-csv"})`. Essa consulta
também devolve a especificação atual em `spec`.

## Como interpretar a sequência

| Estado    | Quando aparece                                 | Como escolher                                                                                                                  |
| --------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `trial`   | Revisão nova ou sem sequência decisiva         | Confira entradas e saídas. Experimente a revisão como está. Só a adapte após falha ou escalonamento.                           |
| `active`  | Duas entregas autônomas validadas consecutivas | Prefira esta revisão quando servir ao pedido.                                                                                  |
| `demoted` | Duas falhas consecutivas                       | Verifique se há uma alternativa compatível em `fallback`. Duas novas entregas autônomas validadas seguidas reativam a revisão. |

`successes` e `failures` medem a sequência atual, com teto de dois.
`reason` explica a decisão. Por exemplo, após o primeiro acerto de uma
revisão rebaixada, ainda se lê `demoted failed_streak successes 1 failures 0`.
A próxima entrega validada sem intervenção muda o estado para
`active validated_streak`.

- Um acerto exige `complete` e `delivery_status: "validated"`, sem intervenção
  nem degradação anterior. É possível exigir formato (`output`),
  [cálculos sobre os argumentos](workflow-delivery.md#conferir-cálculos-sobre-as-entradas)
  (`checks`) ou arquivos (`artifacts`). O motor exige todos os critérios declarados.
  Sem esses critérios, o motivo é `no_gate`. Validar só a entrada deixa a entrega
  sem verificação. Com verificação de saída e sem decisão, o motivo é
  `insufficient_evidence`.
- `failed`, `degraded`, falha de entrega ou degradação anterior contam como
  falha. Uma conclusão sem verificação interrompe as sequências. Um
  escalonamento disparado pelo motor também impede o acerto, mesmo com
  resposta antecipada ou em um workflow aninhado. A falha prevalece.
  Pausas comuns e cancelamentos por si só não registram um uso.
- Cada `run_id` ocupa uma posição na ordem do primeiro resultado registrado.
  Uma retomada só pode piorar a evidência desse uso. O host recalcula os
  pares afetados. O run que originou a revisão e execuções avulsas sem
  referência ficam fora da sequência.
- O host separa os usos por perfil, `ref` e hash exato. Uma edição com
  hash novo começa em teste. O histórico anterior à implantação da regra
  permanece no placar sem gerar promoção retroativa.

## Reproduzir a promoção e o retorno

Em um perfil de teste com provedor configurado, salve o [exemplo de soma
de CSV](workflow-delivery.md#exigir-uma-entrada-e-uma-soma-em-json) como
`workflows/soma-csv.json`. Comece sem usos anteriores e com o nome
`soma-v2` livre. As chamadas abaixo são ferramentas do orquestrador.
Cada execução válida pode consumir tokens do provedor.

1. Chame `run_workflow` duas vezes com os argumentos abaixo, em sequência.
   Para cada novo `run_id`, aguarde `workflow_status` com esse ID e
   `wait: true` até o resultado final. Confira `complete`, `validated` e
   `outputs.soma.total_centavos` igual a **125**. Consulte o placar após
   cada execução. A primeira registra um acerto em `trial` e a segunda
   ativa a revisão.

   ```json
   {
     "template": "soma-csv",
     "args": { "csv": "id,valor_centavos\nA,100\nC,25\n" }
   }
   ```

2. Consulte `workflow_templates({"name":"soma-csv"})`. Em `workflow_save`,
   substitua os dois marcadores pelo ID da segunda execução e pelo
   `hash` integral da resposta. A nova referência começa em `trial` com
   zero acertos. O arquivo original permanece intacto.

   ```json
   {
     "run_id": "ID_DA_SEGUNDA_EXECUCAO",
     "ref": "soma-v2",
     "description": "Segunda edição da soma de centavos",
     "revises": { "ref": "soma-csv", "hash": "HASH_DA_ORIGINAL" }
   }
   ```

3. Para testar a falha de entrada, chame `run_workflow` duas vezes com
   `{"template":"soma-v2","args":{}}`. Aguarde cada resultado como no
   passo 1. A falta do CSV produz `input_schema mismatch` antes do primeiro
   nó. Confira `workflow_templates({"name":"soma-v2"})` e a CLI. A segunda
   falha produz `demoted failed_streak successes 0 failures 2` e
   `fallback soma-csv@HASH_DA_ORIGINAL`.
4. Para voltar à original, confirme o par `ref` e `hash` de `fallback`
   com uma consulta por nome e escolha `soma-csv` no próximo lançamento.
   Para testar a recuperação, escolha explicitamente `soma-v2` e repita
   duas vezes o CSV válido do passo 1. Dois acertos consecutivos reativam
   a segunda edição.

## Quando confiar na recomendação

Para uma revisão rebaixada, o host segue até 16 vínculos
`meta.origin.revises` até encontrar a revisão ativa mais próxima.
Confere a referência e o hash em cada salto. Se um arquivo tiver mudado,
estiver ausente ou inválido, ou a busca encontrar ciclo ou exceder o
limite, consulte `fallback_error`. Sem ancestral ativo confirmado, o
campo `fallback` fica ausente. Se o placar estiver indisponível
(`stats_error`) ou truncado (`stats_truncated`), a consulta omite as decisões.

Na abertura de uma sessão com ferramentas, o chat e o dashboard examinam
até 16 entradas do diretório e incluem até oito revisões em um bloco de
até 2.048 bytes. O bloco contém identificadores e estados do host, sem
descrições nem instruções do autor. Com `--no-tools` ele fica ausente.
O contexto permanece congelado na retomada. Consulte `workflow_templates`
antes de decidir, inclusive quando o bloco estiver incompleto ou ausente.

A escolha explícita do operador prevalece. O host preserva os arquivos,
a referência indicada no lançamento e a revisão usada na retomada. Confira
a entrega e as regras de negócio mesmo em uma revisão ativa.

## Acompanhar uma execução

A primeira coluna de `lohra workflow list` e `lohra workflow watch` mostra o
`run_id` completo. Copie esse valor para `lohra workflow audit <run_id>` e
use o mesmo `--profile` da execução. A consulta exige o ID exato.

```bash
lohra workflow list --profile ensaio
lohra workflow watch RUN_ID --profile ensaio
lohra workflow audit RUN_ID --profile ensaio
```

Substitua `RUN_ID` pelo valor copiado. Em uma execução com três nós, o
plano já pode mostrar `0/3 nodes` antes do primeiro resultado. Se o plano
ainda estiver pendente, aparece `nodes pending`. O progresso pode avançar
antes da consolidação do gasto.

| Texto em `list` e `watch` | Interpretação                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `tokens pending`          | O trecho em execução ainda não tem total consolidado nem saldo positivo anterior.                   |
| `partial 120 tok`         | O trecho retomado traz 120 tokens de trechos anteriores. Aguarde a consolidação para saber o total. |
| `0 tok`                   | Há um registro de gasto com zero confirmado após o trecho.                                          |
| `tokens unavailable`      | Falta o registro de gasto após o trecho.                                                            |

O contador `tool_call_count` de cada sessão soma uma chamada por entrada
em `tool_calls` do assistente, inclusive chamadas pendentes ou que terminam
em erro. Respostas de ferramentas e compactação preservam o total. Sessões
antigas mantêm o valor gravado, sem recontagem retroativa. Cada agente tem
sua própria sessão. A auditoria também registra outros eventos, como o
início de um nó.

## O que o ensaio integrado demonstrou

No ensaio da #949 com OpenRouter, oito sessões do orquestrador incluíram
uma sessão de salvamento, duas entradas inválidas recusadas antes do
primeiro nó e cinco execuções válidas com três agentes cada. As cinco
acertaram os seis casos sintéticos de cada execução. Uma sessão nova
escolheu a alternativa ativa após o rebaixamento. Em seguida, duas
escolhas explícitas da revisão rebaixada permitiram sua recuperação.

As 28 chamadas do orquestrador coincidiram com o registro das sessões.
O [acompanhamento](#acompanhar-uma-execução) mostrou
o avanço de 0/3 a 3/3 com gasto pendente até a consolidação. O ID completo
levou aos 22 eventos de auditoria da execução observada. O ensaio usou
dados sintéticos, sem efeitos em sistemas de negócio. A amostra não
permite concluir que houve redução de custo.
