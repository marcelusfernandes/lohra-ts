# Preparo dos testes de pacote e limpeza do shell

Na [#1198](https://github.com/marcelusfernandes/lohra-ts/issues/1198),
os dois testes de conteúdo do pacote passaram a consultar a mesma lista de
caminhos. A limpeza das pastas temporárias do shell ganhou tentativas limitadas
de remoção. Os prazos dos testes e o comportamento do produto permanecem iguais.

## O que motivou a mudança

No Windows, os dois casos do manifesto levaram 6.128 e 6.177 ms na
[#1187](https://github.com/marcelusfernandes/lohra-ts/actions/runs/52962781478/job/163990819618).
Na [#1194](https://github.com/marcelusfernandes/lohra-ts/actions/runs/52968693988/job/163999101402),
o segundo levou 5.506 ms. Ambos executavam o mesmo `npm pack --dry-run --json`.
Na [#1188](https://github.com/marcelusfernandes/lohra-ts/actions/runs/52964790476/job/164005678489),
o caso de precedência do PATH durou 164 ms e a remoção do `gh.exe` temporário
falhou com `EBUSY`. O log não identifica quem mantinha o arquivo ocupado.

## Comparação local

Medição em macOS arm64, Node 22.22.3 e npm 10.9.8, com `dist/` gerado por
`npm run build`. Em cada revisão, os dois arquivos rodaram em série. Um
observador temporário carregado por `NODE_OPTIONS=--import` registrou somente
o código de saída dos processos `npm-cli.js` com argumentos exatos
`pack --dry-run --json`. O observador não modificou o comando nem a resposta.
Os tempos em ms são os de cada caso no relatório JSON do Vitest.

| Revisão              | Saídas do pack real | Scripts | Documentação | Resultado dos dois arquivos |
| -------------------- | ------------------- | ------: | -----------: | --------------------------- |
| Base `bce93636`      | 0 e 0               |     912 |          767 | 18 passaram                 |
| Controles `5597a8c4` | 0 e 0               |   1.079 |          812 | 17 passaram, 2 falharam     |
| Ajuste `2ce89a6b`    | 0                   |     764 |            1 | 19 passaram                 |

Os controles detectaram duas execuções do pack e a falta das opções de
repetição na limpeza. No ajuste, cada caso de conteúdo também passou sozinho,
com **uma** execução real e saída 0 por seleção. O controle de Node ausente
preservou `ENOENT` sem iniciar o npm. Em outro controle local, apontar
`npm_execpath` para um arquivo ausente fez os dois casos de conteúdo
reprovarem com `NPM_CLI_NOT_FOUND`.

Para reproduzir a comparação completa e as seleções individuais após o build,
use os comandos abaixo. A prova funcional roda os dois arquivos inteiros.

```sh
npm test -- tests/package-manifest.test.ts tests/process-shell.test.ts --no-file-parallelism --reporter=json
npm test -- tests/package-manifest.test.ts -t 'inclui scripts/postinstall'
npm test -- tests/package-manifest.test.ts -t 'mantém README'
npm test -- tests/package-manifest.test.ts -t 'preserva a causa quando o Node'
npm run prova -- preparo-pacote-windows
```

## Garantias e limites

No [manifesto](../tests/package-manifest.test.ts), o primeiro caso selecionado
faz o pack real dentro do próprio prazo de 5 s. Os dois casos usam a mesma
promessa, restrita à suíte. Ela entrega uma lista congelada de strings ou
propaga o erro original. O contador do Vitest chama a função real. Os casos
continuam conferindo os scripts publicados e a inclusão dos três documentos.

Na [bancada de shell](../tests/process-shell.test.ts), só a limpeza de cada
pasta temporária usa as opções de repetição do
[`rmSync` recursivo do Node 22](https://nodejs.org/docs/latest-v22.x/api/fs.html#fsrmsyncpath-options).
São até três novas tentativas, com intervalo inicial de 50 ms e espera linear,
para `EBUSY`, `EMFILE`, `ENFILE`, `ENOTEMPTY` ou `EPERM`. O erro final chega
ao Vitest. O teste de PATH continua lançando o executável temporário no
Windows. O controle adicional injeta uma falha final apenas no removedor e
verifica as opções recebidas e a propagação do erro.

A amostra local comprova a redução de duas chamadas para uma. Uma única
chamada ainda pode exceder o prazo. O controle do removedor não reproduz um
bloqueio real do Windows. O job nativo da PR permite conferir os testes nessa
plataforma, e uma execução verde isolada não estabelece a frequência de falhas.
