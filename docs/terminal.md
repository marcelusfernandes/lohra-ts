# Terminal no chat

No POSIX, o terminal comum usa um PTY com o ambiente do Lohra. No Mac,
`lohra chat --terminal-mac` seleciona o [terminal restrito por tarefa](terminal-macos.md).
Nesse modo o shell usa pipes, recebe um ambiente reduzido, não acessa a
rede e só pode gravar na árvore física onde o chat começou. Leia os limites
de leitura, processos e duração antes de usá-lo. As seções seguintes
descrevem o modo comum.

## Última linha de um comando POSIX

A ferramenta `terminal` aceita um heredoc cujo delimitador encerra o comando,
com ou sem uma quebra de linha final. Por exemplo, o agente pode enviar este
comando até o último caractere de `END`.

```sh
cat <<'END'
lohra-ok
END
```

O terminal coloca o fechamento do grupo de comandos em uma linha própria.
Assim, o shell reconhece o delimitador e também respeita comentários como
`printf 'ok' # fim`. A quebra de linha adicionada pelo terminal faz parte
do script e não acrescenta bytes à saída do comando.

Confira `exit_code` para saber se o comando teve sucesso. A ferramenta captura
`stdout` e `stderr` separadamente, inclusive quando o comando usa um pipe ou
termina com um código diferente de zero. A invocação no Windows segue as regras
do `cmd.exe`.

## Diretório de trabalho no POSIX

A ferramenta fornece o mesmo diretório absoluto à verificação do shell e ao
PTY. O `node-pty` usa esse valor para preencher `PWD`. Se o agente omitir
`cwd` ou usar `"."`, o shell recebe o diretório atual do processo do Lohra.
Com isso, um caminho derivado de `$PWD` antes de um `cd` continua apontando
para o mesmo lugar depois da mudança de diretório.

Com `cwd: "."` na raiz deste projeto, o exemplo mostra o
caminho absoluto de `package.json` e confirma que ele continua válido após
entrar em `tests`.

```sh
manifesto="$PWD/package.json"
cd tests && test -f "$manifesto" && printf '%s\n' "$manifesto"
```

Em um caminho relativo como `link/..`, o sistema segue o link simbólico
antes de subir para o diretório pai. O Lohra conserva esses componentes ao
montar o caminho absoluto. A regra de aprovação dos comandos e a execução
no Windows permanecem inalteradas.

## Rede dos comandos

Mesmo um comando local pode consultar a rede. No npm 10.9.8, a opção
`offline` sozinha ainda permitiu a consulta de atualização do npm.
Veja [como medir e evitar essa consulta](terminal-rede.md) e quando é
necessário restringir as conexões dos subprocessos.
