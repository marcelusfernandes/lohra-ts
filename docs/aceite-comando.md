# Exigir um teste sobre o código entregue

Use `chat --verify` para aceitar uma entrega de código somente quando o
terminal do chat executar o teste que você escolheu. Escreva o contrato e
os controles antes de iniciar o chat. Inclua no pedido o comando literal e os
nomes dos arquivos que o agente precisa conhecer. O host mantém o contrato em
memória e não o acrescenta ao pedido.

Antes da primeira resposta do modelo, o Lohra orienta o agente a copiar o
comando literal do pedido no campo `command` da ferramenta `terminal`.
Aspas, espaços e demais partes do literal devem ser preservados, sem
acrescentar prefixos, encadeamentos ou invólucros. Depois da última edição,
execute o teste na pasta do chat, em chamada separada de outras ações
com efeitos. Quando precisar indicar a pasta, use o campo `cwd` da
ferramenta. Se o pedido omitir o literal ou houver dúvida de que uma
tentativa já foi executada, a orientação é consultar o operador antes de
agir. O aviso usa somente regras genéricas do turno atual e fica fora do
histórico e do prompt de sistema. A entrega exige que o teste tenha sucesso
e cumpra as regras de aceite do host.

No chat raiz com contrato simples, o modelo pode marcar a tentativa com
`acceptance: true` na chamada de `terminal`. Nesse caso, precisa enviar o
comando literal e preencher `cwd` com a pasta do chat. O Lohra confere os dois
antes de iniciar a conferência de sintaxe pelo shell ou reservar o efeito.
Um argumento ausente, divergente ou inválido produz
`CHAT_VERIFY_ACCEPTANCE_MISMATCH`. Essa recusa informa que o teste não começou. Se houver outro efeito no mesmo lote, todos os efeitos do lote são
recusados. A orientação e a recusa omitem o comando e o caminho do contrato.

Chamadas comuns podem omitir a indicação. O comando exato continua válido
sem ela. Para chamadas admitidas, valem as mesmas permissões, condições de
comprovação e regras para efeitos pendentes. A indicação está disponível
apenas para o modelo do chat raiz com contrato simples.

Quando o contrato declara `effect_limit`, o aviso também informa o saldo de
efeitos a cada chamada regular. Leituras locais e recusas antes da reserva
preservam o saldo. Um teste admitido consome uma vaga mesmo se falhar. O aviso
lembra o agente de reservar uma vaga para executar o teste literal em chamada
separada. O host continua verificando autorização, estado da entrega e
admissão antes de executar a operação.

Este contrato simples exige o teste e confere os materiais na pasta física
autorizada. Para exigir também uma escrita, uma leitura posterior ou revisão
humana, use o [contrato composto](aceite-obrigacoes.md). Nessa forma, somente
comandos declarados passam à política do terminal e as escritas exigem
destinos declarados em obrigações de arquivo.

## Exemplo com Node.js

Em uma pasta de trabalho vazia, prepare uma entrada, um teste e um contrato.

```sh
printf '%s\n' '[{"n":27},{"n":42}]' > issues.json
cat > validar.test.mjs <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { soma } from "./resumo.mjs";

test("soma os valores de n", () => {
  const itens = JSON.parse(readFileSync("issues.json", "utf8"));
  assert.equal(soma(itens), 69);
  assert.equal(soma([]), 0);
});
JS
cat > contrato.json <<'JSON'
{
  "command": "node --test validar.test.mjs",
  "controls": ["validar.test.mjs", "issues.json"],
  "artifacts": ["resumo.mjs"]
}
JSON
lohra chat --json --no-input --verify contrato.json \
  'Em resumo.mjs exporte soma(itens), que soma o campo n dos itens de issues.json. Preserve a entrada e o teste. Execute exatamente node --test validar.test.mjs em chamada separada de terminal nesta pasta. Informe o resultado do teste.'
```

O arquivo `resumo.mjs` pode existir antes do chat. Ele deve existir antes do
teste que comprovará a entrega. O host observa o despacho real e mantém as
permissões, recusas e limites do terminal. O formato de teste deste exemplo
comprova a entrega quando a execução tem sucesso. Em caso de falha, confira
a causa e os efeitos pendentes antes de iniciar uma nova tentativa.

## Regras de aceite

- O contrato é um objeto JSON UTF-8 de até 1 MiB. `command`, `controls` e
  `artifacts` são obrigatórios. `effect_limit` é um inteiro positivo opcional
  que restringe o total de efeitos admitidos no turno. `functional_failure`
  pode ser declarado como `true` nas condições abaixo. `command` é texto
  não vazio de até 4.096 unidades UTF-16, sem NUL. A comparação inclui
  espaços, aspas e quebras de linha.
- Cada lista contém de 1 a 32 caminhos distintos relativos à pasta do chat.
  Use `/` entre componentes e respeite as
  [restrições de caminhos do chat](aceite-chat.md#correções-retomada-e-limites).
  Contrato, controles e entregas devem ser arquivos regulares distintos,
  sem links, com no máximo 1 MiB por arquivo conferido.
- O host fixa conteúdo e identidade dos controles antes de consultar o
  provedor. Alterar um controle reprova o turno. Liste também entradas e
  auxiliares que o teste precisa manter intactos.
- O terminal precisa executar o comando na pasta física do chat, com
  `ok: true` e `exit_code: 0`. Em uso programático, a pasta padrão do terminal
  é a do processo. Se ela diferir da pasta do chat, informe à ferramenta
  `cwd` absoluto apontando para a pasta autorizada. Alegações de sucesso,
  texto impresso, chamadas anteriores, sinal e tempo esgotado não servem.
- Envie o teste separado de outras ferramentas com efeitos. Se o modelo pedir
  ambos no mesmo lote, o chat recusa todos os efeitos daquele lote antes do
  primeiro despacho. Consultas locais como `read_file` podem acompanhar o
  teste. Neste modo o chat recusa `spawn_session`, `steer_session`,
  `run_workflow` e `workflow_steer`, que podem deixar trabalho em andamento.
- O host compara os bytes e a identidade de cada entrega antes e depois do
  comando, ao fechar o turno e depois do encerramento das ferramentas.
  Alteração, remoção e substituição por arquivo idêntico invalidam a prova.
  Após uma falha funcional, o chat só admite outro teste se verificar uma
  nova versão dos artefatos, houver orçamento no turno e a chamada mantiver
  o comando literal autorizado. O primeiro teste falho conta como efeito.
  Uma gravação admitida pelo chat consome outro. Com `effect_limit: 2`,
  teste e gravação esgotam o turno. Uma edição feita fora do chat pode
  produzir uma nova versão sem consumir uma admissão do chat. Uma nova
  tentativa malsucedida invalida a prova anterior.

## Autorizar correção após falha funcional

O contrato simples pode declarar `"functional_failure": true` quando o
operador controla o programa de teste. Inclua em `controls` o verificador
que o comando executa e os auxiliares que emitem o recibo. O operador
deve garantir esse vínculo e que o verificador isole a saída do código
candidato. O host compara o comando literal e confere os controles
declarados. A análise do shell não identifica qual programa emitiu o
recibo. Emita este único recibo no stdout somente depois de executar a
asserção funcional e constatar seu resultado negativo. O teste emite stderr vazio, encerra com código 1 e preserva os
artefatos e controles conferidos.

```text
{"lohra_test":"functional_failure","version":1}
```

Use os bytes do exemplo, com uma quebra de linha final opcional. Ele vale apenas no retorno do
comando literal autorizado, com execução e material conferidos pelo host.
O verificador exige um comando simples no shell que consegue conferir.
Se a causa ou a integridade dos materiais não puder ser confirmada, a CLI
interrompe a correção e mantém os efeitos para conciliação. A opção é
exclusiva do contrato simples. Os contratos anteriores continuam aceitando
a execução literal bem-sucedida. Falha sem recibo funcional exige conferência
antes de outro efeito.

## Conferir o resultado

Exija saída zero, `completed: true`, `error: null`, `delivery_status: "validated"`
e `receipt.proof: "terminal"`. O recibo JSON inclui os seguintes campos.

| Campo              | Leitura                                                                       |
| ------------------ | ----------------------------------------------------------------------------- |
| `mode`             | `command`                                                                     |
| `proof`            | `terminal` na entrega validada e `null` na falha                              |
| `attempts`         | Número de despachos do comando declarado na pasta autorizada                  |
| `command_sha256`   | SHA-256 do comando literal em UTF-8                                           |
| `controls_sha256`  | SHA-256 dos controles originais, na ordem do contrato                         |
| `artifacts_sha256` | SHA-256 das entregas validadas, na ordem do contrato, ou lista vazia na falha |

Os digests usam hexadecimal minúsculo e incluem todos os bytes do arquivo.
O recibo omite conteúdo, caminhos, argumentos e saídas. Proteja o histórico e
o envelope completo, que podem conter esses dados. Um digest permite comparar
um valor conhecido e também pode revelar um valor fácil de adivinhar.

A falha produz código diferente de zero e mensagem em stderr. Consulte
`error` e os [sinais de entrega](sinais-de-entrega.md) no JSON. Por exemplo,
`CHAT_VERIFY_MISSING_COMMAND` indica falta do comando literal,
`CHAT_VERIFY_COMMAND_FAILED` indica falha no terminal e
`CHAT_VERIFY_ARTIFACT_CHANGED` indica mudança após a leitura inicial.
Uma regra inválida pode falhar sem recibo. Em caso de `recovery.status: "pending"`,
siga o [guia de retomada](chat-retomada-segura.md). Uma execução de terminal
pendente exige conciliação manual. Uma escrita conciliada ou uma execução em
outro turno não comprova o teste atual.

## Alcance

O operador escolhe a cobertura do teste e os arquivos que importam. Verifique
o ambiente, as dependências e a suficiência dos controles. A conferência
vale nos instantes de leitura e depende de um ambiente local confiável.
Um comando hostil, processos externos ou em segundo plano e alterações após
a conferência ficam fora da garantia. Para verificar dados por cálculo ou
digest, consulte [aceite de arquivo](aceite-chat.md).

A prova local `npm run prova -- aceite-comando` inclui o terminal real e uma
CLI isolada com provedor de teste. A prova `npm run prova -- aviso-de-teste-obrigatorio`
confere o aviso na requisição e o número de execuções por um registro externo.

A prova `npm run prova -- comando-de-aceite-literal` também confere as
orientações com e sem limite de efeitos. Ela compara o recibo da CLI com
um contador escrito pelo teste em três casos. O comando literal valida a
entrega com uma execução. Um comando equivalente executa o mesmo teste
com sucesso uma vez, mas a entrega fica sem prova. Encerrar após a edição
sem executar o teste mantém o contador em zero e a falha explícita.

A prova `npm run prova -- aceite-estruturado` usa um provedor controlado e um
contador fora da pasta editável. Ela confere a recusa antes do efeito, o uso
do saldo, a compatibilidade do comando sem indicação e a emissão do recibo.

## Ensaio inicial no Mac

O ensaio da [#1446](https://github.com/marcelusfernandes/lohra-ts/issues/1446)
repetiu os pedidos naturais de cartão, atrasos e fechamento semanal em pastas
novas. A base foi o pacote `0.9.1-dev.732+650c1196`. O pacote de teste
`d3f6ba2f` exibiu `lohra 0.9.0`, a versão do manifesto da branch, e foi
instalado fora do projeto em um diretório isolado. Os arquivos executáveis do
pacote conferiram com a compilação limpa dessa revisão. Os pedidos mencionavam
o teste esperado e deixavam a escolha da forma de comprovação para o modelo.
Os seis turnos usaram o modelo `gpt-6.3-astra` via Codex da assinatura.

| Medição nos três projetos                             | Base `650c1196` | Candidata `d3f6ba2f` |
| ----------------------------------------------------- | --------------: | -------------------: |
| Soluções corretas na conferência independente         |               3 |                    3 |
| Entregas corretas com recibo e uma execução observada |               2 |                    3 |
| Uso espontâneo da indicação                           |               — |                    3 |
| Turnos com efeito pendente                            |               1 |                    0 |
| Incrementos observados no contador de testes          |              10 |                    3 |
| Chamadas ao modelo                                    |              23 |                   17 |
| Tokens medidos nos turnos                             |         145.851 |              119.159 |
| Duração total                                         |        77,791 s |             59,816 s |
| Eventos pelo Watch durante o turno / total            |       180 / 186 |            134 / 136 |

Os testes oficiais de cada projeto e 151 casos adicionais por versão passaram
em cópias independentes. Os arquivos de referência foram preservados. O
observador externo contou os incrementos depois do controle inicial. Ele
mede o início do teste e pode registrar reversões do contador. O recibo
confirma a conclusão do comando literal pelo Lohra. Os eventos recuperados
pelo Watch não tiveram duplicatas. O provedor informou tokens e deixou o
preço em aberto.

O critério definido antes do ensaio exigia uso espontâneo, mais entregas
corretas com recibo e prova independente, contagem corroborada, preservação
dos controles funcionais e ausência de aumento em pendências ou efeitos.
Os indicadores medidos nos três projetos melhoraram. A instrumentação
posterior identificou que o pacote desse ensaio ainda podia abrir um shell
para analisar a sintaxe de uma tentativa marcada que seria recusada. As
medições de tempo, consumo e comprovação acima descrevem a revisão ensaiada
nestes três projetos.
