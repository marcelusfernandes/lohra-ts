# Como verificar a recusa quando o leitor falha

Na [execução Linux da PR #1167](https://github.com/marcelusfernandes/lohra-ts/actions/runs/52903258853/job/163782877635),
o teste do leitor ausente recebeu `spawnSync /usr/bin/sh EPIPE`. O processo
filho pode encerrar sem ler a entrada enquanto o pai ainda escreve no pipe.
O teste então propaga a falha antes de verificar a resposta do hook.

Em [tests/protege-escrita.test.ts](../tests/protege-escrita.test.ts),
`lerComFalha` prepara um arquivo exclusivo no repositório temporário do teste
e passa o descritor de leitura como entrada padrão. A saída e os erros
continuam em pipes. Os blocos `finally` fecham o descritor e removem o
arquivo. Um erro de lançamento ou de limpeza continua reprovando o teste.
O hook e as permissões permanecem intactos.

## Reprodução da #1168

Para repetir a comparação, use cópias isoladas das três revisões abaixo,
uma por diretório. Em cada cópia, execute apenas a suíte focal após a
instalação sem scripts. Ela requer Git, um shell e Node disponível num
diretório sem `cat`. Para a suíte completa, instale as dependências com os
scripts normais do projeto.

```sh
npm ci --ignore-scripts --no-fund --no-audit
node node_modules/vitest/vitest.mjs run tests/protege-escrita.test.ts --reporter=verbose
```

Em Ubuntu 24.04 arm64 em contêiner, Node 22.24.0 e Git 2.43.0, alternamos
as três revisões em cada rodada. A tabela indica testes aprovados por execução.

| Revisão                                                            | Rodada 1 | Rodada 2 | Rodada 3 |
| ------------------------------------------------------------------ | -------: | -------: | -------: |
| `9bd52460` com entradas pequenas                                   |    15/15 |    15/15 |    15/15 |
| `73c87ca2` com duas entradas extras de 4 MiB por pipe              |    15/17 |    15/17 |    15/17 |
| `1f4d5865` com as mesmas entradas por descritor nos casos de falha |    17/17 |    17/17 |    17/17 |

Os dois testes adicionais falharam com `EPIPE` nas três execuções por pipe.
Cada um acrescenta 4 MiB de texto fictício ao JSON. O teste confere a recusa
`deny`, saída 2 do hook, ausência dos marcadores privados e a causa da falha.
O leitor ausente gera status 127 e o leitor que escreveu uma resposta parcial
gera status 17.

Em um controle independente com entradas pequenas e quatro processos
concorrentes, o pai recebeu `EPIPE` em 7 de 2.000 lançamentos por pipe e em
0 de 2.000 por descritor. Nos 4.000 casos, o hook recusou a escrita e
informou status 127. Esse controle mostra que a recusa e a falha do pai
podem coexistir. A frequência observada em arm64 não estima a do executor
x64 do CI, onde o teste original parou antes de avaliar a recusa.
