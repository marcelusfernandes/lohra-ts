# Diretório de leitura e escrita no chat embutido

Ao chamar `runCli(["chat", …], io)` do módulo interno `src/cli.ts`, use
`io.cwd` para indicar o diretório do projeto. Essa função continua interna ao
runtime. O módulo raiz do pacote mantém a mesma API.

Se o processo está em A e `io.cwd` aponta para B, a ferramenta `read_file`
com `path: "input"` lê B/input. A ferramenta `write_file` com
`path: "sub/output"` cria B/sub/output. O campo `path` da resposta conserva a
grafia recebida pela ferramenta. Um caminho absoluto permitido continua
apontando para o mesmo arquivo. Omitir `io.cwd` mantém o diretório do processo,
como no uso normal do binário.

A CLI resolve o diretório fornecido com a função nativa de caminho real antes
de repassá-lo ao chat. Ele deve existir e ser um diretório. Um valor relativo
parte da pasta do processo. No POSIX, se `link` aponta para `B/child`, o
sistema segue o link antes de subir um nível em `link/..`. Nesse caso B é a
base do contexto e das ferramentas de arquivo. Duas invocações concorrentes
podem usar pastas diferentes sem trocar o diretório global.

## Alcance

- As leituras de arquivos externos à raiz do projeto recebem `untrusted: true`.
  A verificação usa o destino físico, inclusive quando há links no caminho.
- O diretório informado define a base de caminhos relativos. O acesso a
  caminhos absolutos e a pastas superiores continua sujeito às regras das
  ferramentas. A base de caminhos por si só não confina o processo.
- O contexto de arquivos vale para o chat principal. As folhas de workflow
  seguem as [regras do sandbox](workflow-sandbox.md). O [terminal](terminal.md)
  conserva seu parâmetro próprio de diretório e sua política de aprovação.

## Verificação

Execute `npm run prova -- chat-cwd-injetado`. A regressão usa um servidor HTTP
local e invoca o chat em processo descartável. Confere o conteúdo gravado em
disco, o controle A igual a B, duas chamadas concorrentes, uma base relativa,
a recusa de um arquivo como base e o caso de link seguido de `..` em POSIX.
