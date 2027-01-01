# Conferir uma entrega com várias obrigações

Um arquivo pode estar correto e ainda faltar a releitura, o teste ou a revisão
de uma pessoa. O contrato composto separa essas provas. A avaliação cobre
somente os critérios que o chamador forneceu antes do turno.

Use `lohra chat --verify contrato.json` com `version: 1`. As formas simples
de [arquivo](aceite-chat.md) e [comando](aceite-comando.md) continuam
funcionando sem `version`. A preparação ocorre antes da primeira chamada ao
provedor. Um contrato inválido impede a execução do turno.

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

Salve o JSON em `contrato.json`. Prepare o teste antes de iniciar o chat
e mencione o comando e o destino no pedido. O host não envia os critérios
ao modelo. O exemplo exige Node.js na pasta de trabalho do chat.

```sh
cat > validar.test.mjs <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
assert.equal(readFileSync("entrega.txt", "utf8"), "abc");
JS
lohra chat --json --no-input --verify contrato.json \
  'Grave abc sem quebra de linha em entrega.txt com write_file. Em uma chamada posterior, releia o arquivo inteiro com read_file. Depois execute exatamente node --test validar.test.mjs nesta pasta. Informe o resultado.'
```

## Interpretar a saída

Exija **código zero**, `completed: true`, `error: null` e
`delivery_status: "validated"`. O recibo do exemplo, se o modelo encerrar o
turno depois da leitura e omitir o teste, tem esta forma.

```json
{
  "completed": true,
  "error": null,
  "delivery_status": "partial",
  "receipt": {
    "mode": "obligations",
    "version": 1,
    "status": "partial",
    "obligations": [
      { "id": "entrega", "kind": "file", "required": true, "status": "validated" },
      { "id": "leitura", "kind": "reread", "required": true, "status": "validated" },
      { "id": "teste", "kind": "command", "required": true, "status": "pending" },
      { "id": "revisao", "kind": "review", "required": false, "status": "pending" }
    ]
  }
}
```

Nesse caso o chat sai com código 1 e informa `CHAT_VERIFY_INCOMPLETE` em
stderr. O campo `completed` indica que o modelo encerrou o turno normalmente.
Se o turno falhou ou foi interrompido, confira `completed: false`, `error`
e `delivery_status: "failed"`. O recibo, quando disponível, descreve só as
provas observadas. O estado de cada obrigação e os critérios do veredito
estão [abaixo](#resultado).

O recibo público contém somente os campos do exemplo. Escolha IDs públicos
curtos. Proteja o restante do envelope, o histórico, a pasta da tarefa e o
perfil. `input`, `output`, `reasoning` e `tool_calls` podem conter dados privados.
O provedor pode consultar arquivos pelas próprias ferramentas.

Os avisos de cancelamento do contrato composto indicam se uma chamada de
ferramenta já tinha retornado ou estava em curso no momento do sinal. Um
retorno não comprova sucesso. Confira os efeitos antes de repetir qualquer
operação. Esses avisos usam frases fixas e omitem o pedido, nomes, argumentos
e resultados das ferramentas. Ao mostrar um aviso antigo de cancelamento
na saída ou em stderr, o chat usa uma mensagem genérica se o texto original
estiver fora desse conjunto. O perfil local pode conter avisos antigos.

## Efeitos permitidos

Em um contrato composto, peça uma escrita por vez, com `write_file` e o
caminho relativo exato de uma obrigação `file`. O host confere a proposta
antes da escrita e só aceita uma escrita confirmada por alvo. Cada arquivo
admite até três propostas. Uma nova proposta depois do sucesso fica
bloqueada e invalida a leitura anterior daquele alvo. Consultas locais são
permitidas. Outros efeitos, inclusive delegações e comandos diferentes dos
declarados, são recusados.

O teste requer `terminal` com o comando literal de uma obrigação `command` na
pasta física da tarefa. Permanecem as regras de aprovação do terminal e os
limites do turno. Um controle alterado invalida o teste. O comando não
autoriza o agente a modificar os controles. Use somente testes confiáveis e
verifique a cobertura de cada um. A verificação não isola o terminal.

Envie cada efeito em lote separado. Duas operações com efeito no mesmo lote
são recusadas. A leitura e o teste devem observar o arquivo depois do lote
de escrita. Uma leitura enviada no lote da escrita não serve, mesmo que a
leitura termine por último. A execução e as versões físicas dos materiais
são verificadas pelo host antes do registro no histórico e depois do
encerramento das ferramentas. A saída de um terminal, o texto do modelo e
os resultados de outro turno não substituem a prova.

## Retomada após interrupção

Se houver `recovery.status: "pending"`, consulte o
[guia de retomada](chat-retomada-segura.md). O chat só concilia automaticamente
uma única escrita confirmada e associada à intenção privada ainda vigente.
Use a mesma sessão, o mesmo perfil, a mesma pasta física e o mesmo contrato.
O argumento deve ser o pedido original exato, `continue` ou `Pode continuar.`.

```sh
lohra chat --json --no-input --session "$SESSAO" --verify contrato.json continue
```

A reserva identifica a tarefa. Uma impressão privada vincula a sessão,
a reserva e sua revisão ao pedido, ao contrato, aos controles e à escrita.
A identidade física desses arquivos participa da conferência, mesmo se uma
substituição conservar os mesmos bytes. A intenção privada segue a
[validade de 24 horas](chat-retomada-segura.md#intenção-privada-de-uma-escrita-no-estado-local).
Uma troca de objetivo, perda da intenção ou falta de recibo compatível
impede retomar a entrega antes da inferência.

Se o host confirmou uma escrita e depois negou nova proposta para o mesmo
alvo, a negativa acompanha o recibo privado antes do próximo pedido ao
modelo. A atualização exige a mesma posse da sessão, a intenção vigente e
o recibo anterior exato. Se a gravação falhar, o turno para e o host tenta
invalidar a intenção ligada àquele recibo. Um segundo efeito impede reaproveitar
essa prova.

A escrita continua `blocked` após a interrupção. Se ela for obrigatória,
a releitura fica `pending` e o chat sai com código 1. Se a escrita for
opcional, uma nova leitura completa da mesma versão física em lote posterior
pode validar a releitura. Uma leitura anterior à negativa perdeu a validade.

A retomada só permite reler o alvo. A repetição idêntica de `write_file`
é suprimida. O host exige nova leitura se ela for obrigatória. Nenhum teste
é iniciado. Se o teste obrigatório ficou faltando, o resultado continua
parcial e a pendência permanece protegida. Uma operação opaca como o
terminal ou um segundo efeito também impede a reconciliação automática
após o corte. Confira os efeitos antes de resolver a pendência com
[`--ack-effects`](chat-retomada-segura.md#operações-incertas) em comando
separado. Esse passo não certifica a entrega. Faça trabalho novo em outro
turno e exija novas provas.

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
à tarefa. Um recibo isolado de reconciliação é insuficiente.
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

A prova local `npm run prova -- aceite-obrigacoes` cobre a CLI em processos
isolados, com provedor programado, terminal real e conferência independente
dos arquivos. Inclui interrupção e retomada em processos distintos, corte
com `SIGKILL` após a negativa, cancelamentos por `SIGINT` e `SIGTERM`,
perda de posse e falha de persistência.

A prova local `npm run prova -- contrato-obrigacoes` usa arquivos reais
temporários e resultados de terminal controlados. A prova cobre o contrato
interno e a avaliação, sem chamar provedor ou executar o comando do exemplo.
