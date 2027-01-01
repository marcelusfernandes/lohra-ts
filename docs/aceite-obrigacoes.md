# Conferir uma entrega com várias obrigações

Um arquivo pode estar correto e ainda faltar a releitura, o teste ou a revisão
de uma pessoa. O contrato composto separa essas provas. A avaliação cobre
somente os critérios que o chamador forneceu antes do turno.

Esta etapa (#1274) entrega a biblioteca interna em
`src/commands/chat-obligations.ts`. A integração do chat com os eventos, a
retomada, o envelope e o código de saída pertence à #1275. Para usar a CLI
hoje, consulte os contratos simples de [arquivo](aceite-chat.md) e de
[comando](aceite-comando.md).

## Exemplo

O arquivo `entrega.txt` deve conter os três bytes de `abc`, sem quebra de
linha. Quem chamou o agente também exige uma releitura e a execução do
teste que preparou em `validar.test.mjs`. A revisão humana é opcional.

```json
{
  "version": 1,
  "obligations": [
    {
      "id": "entrega",
      "kind": "file",
      "required": true,
      "criterion": {
        "artifact": "entrega.txt",
        "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
      }
    },
    { "id": "leitura", "kind": "reread", "required": true, "file": "entrega" },
    {
      "id": "teste",
      "kind": "command",
      "required": true,
      "criterion": {
        "command": "node --test validar.test.mjs",
        "controls": ["validar.test.mjs"],
        "artifacts": ["entrega.txt"]
      }
    },
    { "id": "revisao", "kind": "review", "required": false, "files": ["entrega"] }
  ]
}
```

## Regras de preparação

O host chama `loadObligations(cwd, source, { id, revision })` com a pasta
absoluta, o caminho do contrato e os identificadores da tarefa e da revisão.
Use uma nova instância para cada turno e para qualquer mudança de objetivo.
O carregamento falha com `CHAT_VERIFY_INVALID_CONTRACT` se encontrar uma
ambiguidade ou um formato inválido.

- O documento tem exatamente `version` igual a 1 e `obligations` com 1 a
  16 itens. Pelo menos um tem `required: true`. Cada item tem os quatro
  campos da modalidade correspondente. Os IDs são únicos e públicos.
  Use nomes sem segredos. Todos os identificadores usam 1 a 64 letras
  ASCII, dígitos, `-` ou `_`, começam por letra ou dígito e distinguem
  maiúsculas de minúsculas. Nomes de propriedades de `Object.prototype`
  e `prototype` são reservados.
- `file` aceita o critério de digest ou de cálculo do contrato simples.
  Declare cada destino uma vez. O limite de três propostas por verificador
  de arquivo continua valendo.
- `reread` aponta para o ID de um `file`, mesmo que declarado depois.
  Cada arquivo admite uma única obrigação de releitura. O host ativa
  `reread: true` no verificador desse arquivo. Dentro de `criterion` o
  campo é recusado para que toda releitura tenha ID e obrigatoriedade
  explícitos. O digest do contrato cobre o documento inteiro.
- `command` usa o contrato simples de comando, inclusive o limite de
  4.096 unidades UTF-16 e as listas de 1 a 32 caminhos. Declare cada
  comando literal uma vez. O mesmo arquivo pode participar de vários
  testes. Um controle não pode ser também uma entrega.
- `review` identifica uma revisão subjetiva de um conjunto não vazio de
  IDs de arquivos. Cada conjunto é único e as referências não se repetem.
  A revisão fica pendente. Se obrigatória, impede o aceite integral.
- O leitor de JSON exige UTF-8, nomes únicos, até 64 níveis e no máximo
  1 MiB. Valem os limites individuais de 1 MiB por arquivo conferido e os
  controles de caminhos do chat. O plano também recusa `..` na raiz,
  arquivos usados como diretórios e nomes potencialmente iguais depois de
  decomposição Unicode e conversão para maiúsculas. Compare o caminho
  relativo completo ao falar de arquivos homônimos em pastas diferentes.

## Coleta pelo host

O host mantém o plano e os verificadores em memória. Preparar ou avaliar
o plano não concede permissões nem inicia comandos ou correções. O host continua
responsável por autorização, reservas duráveis, limites de execução, ordem
dos lotes e encerramento das ferramentas.

1. Consulte `plan.obligations` e `plan.verifier(id)`. Antes de despachar,
   informe o lote a `batch` e respeite a decisão de `beforeEffect`. Use o
   destino verificado na escrita. Registre o recibo capturado pelo host em
   `record` e entregue o resultado real de `read_file` a `observeRead`.
   Para o comando, use `observe` em torno do despacho real do terminal.
   Se o host instalou o [terminal restrito](terminal-macos.md), chame
   `useSessionBase()` ao preparar o verificador de comando para que ele
   interprete caminhos relativos a partir da mesma raiz do terminal.
   Argumentos sugeridos, texto final, stdout e alegações do modelo não são
   eventos do host. Encaminhe apenas o resultado original da operação
   desta tarefa. A biblioteca depende do host para fazer essa associação.
2. Logo após cada operação, guarde `plan.evidence(id, lote)`. O lote é um
   inteiro positivo seguro atribuído pelo host. Guarde só a observação
   mais recente por ID. Use `plan.blocked(id)` diante de bloqueio explícito.
   O plano aceita apenas suas próprias referências em memória. Uma cópia,
   outro plano, um recibo JSON ou um ID repetido invalida o conjunto enviado.
3. Depois de encerrar as ferramentas, obtenha `plan.snapshot()`. O host
   confere novamente pasta física, contrato, critérios e materiais. Uma
   substituição pelos mesmos bytes também invalida a prova afetada. Em
   `evaluateObligations(snapshot, evidencias)` a ordem da lista é livre.
   A captura é opaca e só funciona na instância do módulo que a criou.
   A função avalia só aquele instante. Para detectar mudanças posteriores
   obtenha outra captura e avalie novamente.

A leitura exige escrita confirmada e resultado completo de um lote posterior.
Um teste sobre um arquivo entregue também precisa de lote posterior à escrita.
A confirmação de uma escrita interrompida exige associar a intenção original
à tarefa. Um recibo isolado de reconciliação é insuficiente nesta etapa.
Não repita uma escrita apenas para produzir prova.

### Escrita opcional e teste obrigatório

Se o arquivo já existia e conserva a identidade física e o conteúdo da
preparação, o teste pode comprovar essa versão. Uma proposta de escrita
opcional pendente, recusada ou bloqueada antes ou depois do teste mantém
seu próprio estado. O comando aprovado continua `validated`. Por exemplo,
com a escrita `blocked` e o teste como único requisito obrigatório, o
resultado geral é `validated`. Um bloqueio de escrita obrigatória impede
o aceite integral.

Se houve escrita, informe a prova com seu lote mesmo quando a escrita for
opcional. Um bloqueio posterior preserva o vínculo com essa versão e o lote
da escrita confirmada. Use a referência mais recente devolvida pelo plano.
Um teste do mesmo lote ou de um lote anterior falha. Uma alteração sem
prova de escrita e de ordem também impede o aceite.

### Escrita opcional e releitura obrigatória

Uma releitura exige uma escrita confirmada no destino e uma leitura
completa da mesma versão física em lote posterior. Um arquivo preexistente
intacto, por si só, deixa a releitura pendente.

Se o host confirmou a escrita no primeiro lote e negou uma nova proposta
no segundo, a escrita opcional permanece `blocked`. Uma leitura completa
no terceiro lote pode comprovar a releitura e permitir o aceite integral.
Use a referência atual de `plan.blocked(id)`, que preserva a versão e o
lote da escrita confirmada, junto com a prova da nova leitura.

Cada proposta de escrita invalida a leitura anterior, mesmo quando o host
nega a operação. Use `batch` antes do despacho e registre cada bloqueio.
Após a última negativa, o host precisa observar outra leitura completa.
Ela tem sua própria prova, ainda que os bytes sejam os mesmos. Pedir outra
vez a referência em `plan.evidence` conserva o lote original daquela prova.
Trocar o arquivo por outro idêntico invalida a verificação.

## Resultado

O resultado inclui `status` geral e `obligations` em ordem de declaração.
Cada item informa `id`, `kind`, `required` e `status`. Os estados individuais
são `validated`, `pending`, `failed` e `blocked`. A avaliação omite a tarefa,
a revisão, os caminhos, os controles, os comandos e o conteúdo conferido.

| Estado geral | Condição em ordem de precedência                                        |
| ------------ | ----------------------------------------------------------------------- |
| `failed`     | Conjunto de provas inválido, falha ou prova vencida de uma obrigatória. |
| `blocked`    | Há bloqueio de uma obrigatória.                                         |
| `validated`  | Todas as obrigatórias têm prova atual, mesmo que falte uma opcional.    |
| `partial`    | Há prova de parte da entrega e ainda falta alguma obrigatória.          |
| `unverified` | Nenhuma obrigação tem prova válida.                                     |

O término do turno continua independente. No exemplo, arquivo e teste
válidos sem leitura produzem `partial`. Com a leitura confirmada, o resultado
pode ser `validated` e `revisao` permanece `pending`. A avaliação depende de
um host e ambiente local confiáveis. A cobertura do teste e a interpretação
do conteúdo lido dependem de quem preparou e revisa a tarefa.

A prova local `npm run prova -- contrato-obrigacoes` usa arquivos reais
temporários e resultados de terminal controlados. A prova cobre o contrato
interno e a avaliação, sem chamar provedor ou executar o comando do exemplo.
