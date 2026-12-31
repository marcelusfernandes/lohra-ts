# Como interpretar a saída do terminal após um sinal

Quando o processo ligado ao pseudoterminal (PTY) morre por um sinal, o
`node-pty` pode informar `exitCode: 0` junto com o número do sinal. O terminal
descarta esse código e devolve um erro com o campo numérico `signal`. Por
exemplo, se o shell de um teste receber SIGTERM (15) e encerrar, a resposta
da ferramenta poderá ser a seguinte.

```json
{
  "error": "could not finish command: PTY terminated by signal 15",
  "command": "npm test",
  "signal": 15
}
```

A resposta de erro omite `ok` e `exit_code`. Se o tempo já havia esgotado,
`error` começa com `command timed out`. O número do sinal continua disponível
quando o PTY o informa. Falhas de limpeza também permanecem na mensagem.

Se o sinal vier ausente, nulo ou igual a zero, o terminal mantém o tratamento
normal. Um comando que termina com código 7 produz `ok: true` e `exit_code: 7`
quando a ferramenta conclui a execução e a limpeza. Para exigir saída zero,
confira os dois campos na raiz do resultado da ferramenta.

## Limite da observação

O PTY observa o processo que iniciou. Se o shell tratar uma falha de um filho
e sair com zero, o terminal só verá a saída normal do shell. O texto de
`stdout` e `stderr` não determina o resultado. A política de autorização e o
controle dos processos descendentes no Windows permanecem iguais.

## Como verificar

Rode `npm run prova -- terminal-por-sinal`. Os testes simulam eventos de saída,
falha de limpeza e timeout. Em POSIX, também executam um shell temporário que
envia SIGTERM a si mesmo e conferem a remoção dos arquivos de captura.
