# Última linha de um comando POSIX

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
