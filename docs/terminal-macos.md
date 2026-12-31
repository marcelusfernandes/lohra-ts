# Comando local restrito no macOS

O [lançador interno](../src/tools/terminal-macos-command.ts) da #1269 aplica uma
política somente ao comando autorizado e aos processos que ele cria. Esta etapa
ainda não oferece uma opção no chat. O [terminal comum](terminal-rede.md)
continua usando o PTY. As [folhas restritas](workflow-sandbox.md) continuam
recusando `terminal`. A conexão de inferência do Lohra fica fora do lançador.

## Escopo da autorização

Use um diretório dedicado à tarefa, sem dados sensíveis, com ancestrais
confiáveis. O chamador define `root` como caminho absoluto. O lançador recusa
raiz vazia, inexistente, redirecionada ou ampla demais. Isso inclui `/`, seus
diretórios imediatos, a pasta pessoal, ancestrais dela e da pasta temporária
atual, a própria pasta temporária e a árvore que contém o executável do Node.
Os atalhos padrão do macOS `/tmp` e `/var` podem dar acesso a subpastas
físicas de `/private/tmp` e `/private/var`.

A pasta inicial `cwd` é a própria raiz por padrão. Caminhos relativos começam
nela. O lançador segue links antes de resolver `..` e recusa destinos físicos
fora da raiz. Após a sonda, confere novamente os caminhos físicos, dispositivos
e inodes dos dois diretórios. Essa conferência detecta trocas durante a sonda.
A validação e o lançamento são operações separadas. Mantenha a árvore estável.

## O que o processo recebe

- O perfil de `/usr/bin/sandbox-exec` nega por padrão. Permite leitura de
  arquivos, leitura de `sysctl`, execução e criação de processos, e escrita
  apenas sob a raiz física. Não concede acesso à rede. O caminho da raiz é um
  parâmetro `-D` do perfil fixo, sem interpolação no código do shell.
- A execução usa `/bin/sh -c` sem login. `PATH` contém a pasta do executável
  do Node e `/usr/bin:/bin:/usr/sbin:/sbin`. `HOME` e `TMPDIR` apontam para
  a raiz. O Node pode propagar `NODE_V8_COVERAGE` mesmo com ambiente
  explícito, por isso o lançador também bloqueia essa cópia. O shell pode
  definir variáveis próprias, como `PWD`. Programas podem deixar arquivos de
  configuração, cache e temporários na raiz.
- O chamador fornece um comando já autorizado e recebe um processo com
  entrada ignorada e saídas separadas em pipes. Ele responde pelos erros de
  lançamento, pelos limites de duração e saída e pelo encerramento de
  descendentes. A supervisão é objeto da #1270 e a integração ao chat, da #1271.

## Verificação e limites

O [manual de sandbox-exec](https://manp.gs/mac/1/sandbox-exec) marca o
utilitário como obsoleto. Antes de cada despacho, uma sonda síncrona executa
o Node sob o mesmo perfil com prazo de dois segundos, `SIGKILL` e limite de
4 KiB por saída. Confere o diretório inicial e a permissão de escrita na raiz.
Exige `EPERM` ao consultar permissão de escrita em `/dev/null` e ao tentar
abrir uma porta local para escuta. O teste de conexão **de saída** usa um
servidor controlado na prova abaixo.

Outra plataforma, escopo inválido, troca de diretório, utilitário ausente,
perfil recusado ou sonda inconclusiva impedem o despacho. Uma falha da sonda
produz `macOS sandbox probe failed` com a causa disponível. Não há tentativa
com o terminal comum, instalação, `sudo` ou mudança de configuração global.

**A leitura de arquivos continua permitida.** Um comando pode ler credenciais
em disco e exibi-las na saída. Não execute código de terceiros em uma conta
com dados sensíveis. A restrição de escrita é por caminho. Evite arquivos com
links físicos compartilhados fora da tarefa e volumes montados na árvore. Um
programa que dependa de serviços do sistema ou de redirecionamento de escrita
para `/dev/null` pode falhar. A prova não cobre canais indiretos, mudanças
concorrentes de montagem, suspensão física ou todas as versões do macOS.

## Reproduzir a medição

Execute `npm run prova -- comando-local-mac` com as dependências instaladas.
Os [testes](../tests/comando-local-mac.test.ts) separam os controles portáveis
de validação, ambiente, recusa e troca de pasta da medição condicional do Mac.
Um resultado em Linux cobre somente os controles portáveis.

Em macOS 26.5.2 (25F84, arm64), Node 22.22.3, o mesmo script usou pai e
filho, uma porta temporária em `127.0.0.1`, uma raiz com espaços e caracteres
especiais e uma segunda pasta descartável. Cada processo fez um pedido HTTP,
tentou gravar diretamente fora da raiz e por link simbólico, e gravou seu
resultado dentro da pasta autorizada.

| Execução       | Pedidos recebidos | Arquivos internos | Externos diretos | Externos por link |
| -------------- | ----------------: | ----------------: | ---------------: | ----------------: |
| Controle livre |                 2 |                 2 |                2 |                 2 |
| Sob o perfil   |                 0 |                 2 |                0 |                 0 |

Nos dois processos restritos as três tentativas externas retornaram `EPERM`.
Os valores sintéticos do ambiente do Lohra ficaram ausentes nos dois e o
ambiente original permaneceu intacto.
