# Testes do Node sob supervisão local no Mac

Defina o comando de aceite **antes da tarefa**. Neste projeto mínimo,
`node entrega.test.mjs` exerceu o teste sob supervisão. Se o projeto exige
`npm test` ou um processo por arquivo, preserve essa exigência. Quando o
sistema impede o início do teste, o aceite continua pendente.

## Resultado no ambiente medido

Em 31/12/2026, macOS 26.5.2 (25F84, arm64), Node 22.22.3, libuv 1.51.0 e
npm 10.9.8, executei os comandos da [#1291](terminal-macos.md#compatibilidade-e-reprodução)
por duas APIs. O [lançador simples](../src/tools/terminal-macos-command.ts)
serviu de controle isolado, com escrita restrita e rede negada. O
[executor supervisionado](../src/tools/terminal-macos-run.ts) aplicou ainda
as restrições do grupo privado. Cada célula mostra as saídas do shell para
**soma correta / soma incorreta**. Nenhum shell terminou por sinal.

| Comando literal                                                   | Controle | Supervisão | Diagnóstico sob supervisão   |
| ----------------------------------------------------------------- | -------- | ---------- | ---------------------------- |
| `node entrega.test.mjs`                                           | 0 / 1    | 0 / 1      | Passou / asserção falhou     |
| `node --test entrega.test.mjs`                                    | 0 / 1    | 1 / 1      | `spawn EPERM` nos dois casos |
| `node --experimental-test-isolation=none --test entrega.test.mjs` | 0 / 1    | 0 / 1      | Passou / asserção falhou     |
| `npm --offline --no-update-notifier test`                         | 0 / 1    | 255 / 255  | `spawn EPERM` nos dois casos |
| `node entrega.test.mjs && node conferir.mjs`                      | 0 / 1    | 0 / 1      | Passou / asserção falhou     |

As 20 execuções usaram pastas novas e o mesmo projeto sem dependências.
O script `test` do npm chama `node entrega.test.mjs`. O teste calcula
27 + 42 na entrada válida e 27 + 43 na inválida. Espera 69 nas duas.

- Nas oito aprovações, os arquivos `antes` e `depois` continham 69. Na
  cadeia com `&&`, o segundo programa leu `depois` e escreveu `conferido`
  somente nas duas execuções válidas.
- Nas oito falhas da asserção, `antes` continha 70, `depois` estava ausente
  e o processo emitiu `ERR_ASSERTION` com a mensagem `soma incorreta`.
- Nas quatro recusas de criação de processo, ambos os marcadores estavam
  ausentes. O Node registrou `spawn EPERM` na saída do teste. O npm registrou
  esse erro apenas no log em `.npm/_logs/` da pasta descartável. O código
  de saída sozinho seria insuficiente, inclusive o 255.

## O que explica o limite

No [Node 22.22.3](https://nodejs.org/download/release/v22.22.3/docs/api/cli.html#--experimental-test-isolationmode),
`--test` usa por padrão um processo por arquivo. O
[executor de testes](https://github.com/nodejs/node/blob/v22.22.3/lib/internal/test_runner/runner.js#L355-L365)
cria esse filho e o [npm dessa distribuição](https://github.com/nodejs/node/blob/v22.22.3/deps/npm/node_modules/@npmcli/run-script/lib/run-script-pkg.js#L61-L79)
precisa iniciar o script mesmo com `--offline`. No Mac, a
[libuv incluída nessa versão](https://github.com/nodejs/node/blob/v22.22.3/deps/uv/src/unix/process.c#L813-L837)
tenta `posix_spawn` e só segue para `fork` e `exec` ao receber `UV_ENOSYS`.
A recusa por `EPERM` encerra a tentativa. Isso explica por que a sequência
iniciada pelo shell pode funcionar mesmo quando o Node falha ao criar um filho.

A opção experimental `--experimental-test-isolation=none` surgiu no Node
22.8.0 e executa os arquivos no mesmo processo do executor de testes.
Mantém a supervisão do grupo, mas muda o isolamento entre testes. A execução
direta também muda a forma de invocar a suíte. Ambas exigem escolha explícita,
e nenhuma demonstra que o script original do npm funciona ou que outros
subprocessos internos estão disponíveis.

Liberar `posix_spawn` retiraria uma garantia da
[supervisão](terminal-macos.md#supervisão-de-uma-tarefa). O
[XNU publicado pela Apple](https://github.com/apple-oss-distributions/xnu/blob/xnu-12377.121.6/bsd/kern/kern_exec.c#L4786-L4803)
processa atributos de grupo e sessão dentro da criação do processo. Bloquear
apenas chamadas diretas a `setpgid` e `setsid` deixa esse caminho aberto.
A referência do XNU é 12377.121.6. O kernel medido reportou 12377.121.10.
Um descendente em outro grupo pode sobreviver ao encerramento do grupo privado.
O lançador simples também carece dessa proteção.

**Não foi demonstrada uma forma de executar os dois comandos indisponíveis
com as mesmas garantias.** Uma proposta futura precisaria passar pelos dois
controles com os comandos originais e demonstrar contenção e término dos
descendentes inclusive diante de troca de grupo ou sessão, cancelamento e
prazo vencido. Teria de conservar os limites de ambiente, arquivos e rede.

## Consequências para o aceite

- Na [#1271](https://github.com/marcelusfernandes/lohra-ts/issues/1271),
  preservar a escolha do operador e informar quando a execução foi impedida.
  A medição exercita as APIs internas e deixa a integração com o chat para essa issue.
- Na [#1277](https://github.com/marcelusfernandes/lohra-ts/issues/1277),
  a mesma recusa nas duas versões deixa a comparação inconclusiva.
  Evidência de início e de término precisa ser independente do candidato.
  Aqui os marcadores pertencem a um projeto conhecido e controlado pelo teste.
  Um projeto arbitrário poderia forjá-los.

## Reprodução

No checkout com as dependências de desenvolvimento já disponíveis, rode
`npm run prova -- compatibilidade-node-mac`. A [prova](../prova/compatibilidade-node-mac.ts)
inclui o [ciclo de vida do grupo](../tests/ciclo-comando-mac.test.ts) e os
[controles de diagnóstico](../tests/compatibilidade-node-mac.test.ts).
Para ver as observações individuais, use
`npm test -- tests/compatibilidade-node-mac.test.ts --reporter=verbose --silent=false`.

Fora do macOS só rodam os controles portáveis. No Node 22 anterior ao 22.8.0
a prova omite o comando com a opção experimental. Uma omissão nunca conta
como medição. A prova exige que o controle simples discrimine as duas entradas.
Se uma versão futura executar os dois comandos hoje indisponíveis sob
supervisão, ela também deverá discriminar as duas entradas. Sinal, prazo
vencido, erro da sonda, saída truncada ou evidência contraditória reprovam a
medição. Não houve instalação no projeto medido, acesso à rede, troca
automática de comando nem mudança de permissões.
