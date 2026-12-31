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
  descendentes. Para cumprir esses limites, use o executor supervisionado da
  #1270 descrito abaixo. A integração ao chat é objeto da #1271.

## Verificação e limites

O [manual de sandbox-exec](https://manp.gs/mac/1/sandbox-exec) marca o
utilitário como obsoleto. No lançador sem supervisão, uma sonda síncrona executa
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

## Supervisão de uma tarefa

[runMacCommand](../src/tools/terminal-macos-run.ts) recebe `root`, `command`,
`timeoutMs` e, se necessário, `cwd` e `signal`. O chamador autoriza o comando e
define o prazo total em milissegundos inteiros positivos, até 2.147.483.647.
O retorno contém o código do shell em `exitCode`, até 50.000 bytes de entrada
por fluxo em `stdout` e `stderr`, e `truncated` se descartou bytes. Os pipes
continuam sendo drenados até o fim. Confira o código de saída, pois um comando
pode falhar mesmo quando foi possível confirmar o encerramento.

Um [auxiliar temporário](../src/tools/terminal-macos-supervisor.ts) do Node
inicia uma sessão própria e confirma o grupo antes de executar as sondas.
O perfil supervisionado mantém a política de arquivos, rede e ambiente da
#1269 e nega `setsid`, `setpgid` e `posix_spawn`. Bloquear só as duas
primeiras chamadas ainda permitiu criar grupos e sessões via atributos de
`posix_spawn` no Mac medido.

As duas sondas assíncronas precedem o despacho, cada uma com limite de dois
segundos e 4 KiB por saída. A primeira usa `/usr/bin/perl` com o módulo
`POSIX` para conferir o grupo e exigir `EPERM` em `setsid` e `setpgid`. A outra
repete as verificações do Node descritas acima e exige `EPERM` em `spawnSync`
com e sem `detached`. Ferramenta ausente, perfil incompatível ou resposta
inesperada impedem o envio do comando. O pai revalida diretórios, cancelamento
e prazo antes de enviá-lo pelo canal privado. O shell e os descendentes não
recebem esse canal.

### Término e falhas

Ao sair o shell, inclusive com código zero, ao vencer o prazo ou ao perder o
canal com o pai, o auxiliar envia `SIGTERM` ao próprio grupo e programa
`SIGKILL` para 75 ms depois, incluindo a si mesmo. O cancelamento fecha o canal.
O pai aguarda o término do auxiliar e dos pipes e exige `ESRCH` na consulta de
existência do grupo. Essa consulta usa o sinal zero. O pai nunca envia um sinal
de término a um PID ou grupo coletado.

Enquanto o grupo estiver visível ou a consulta devolver `EPERM`, o pai volta
a consultar o grupo no ciclo de 25 ms, sem reiniciar o prazo de limpeza.
Somente `ESRCH` confirma que o grupo desapareceu. Se o prazo se esgotar
com a consulta ainda negada, a falha de limpeza inclui `EPERM`. Qualquer
outro erro de consulta interrompe a verificação imediatamente. O diagnóstico
de limpeza preserva a indicação de prazo vencido ou cancelamento.

O encerramento tem orçamento de um segundo a partir da primeira indicação
de término ou interrupção. Um timeout pode consumir esse intervalo adicional
para confirmar a limpeza. `command cancelled` identifica o cancelamento e
`command timed out` indica prazo vencido. `macOS cleanup failed` indica
encerramento anormal ou sem confirmação, mesmo que o shell tenha retornado zero.
Nesse caso, considere a tarefa pendente de verificação. Se o auxiliar morrer
prematuramente ou permanecer parado, pode haver sobreviventes. Um identificador
de grupo reutilizado também pode impedir a confirmação.

O executor conta validação, sondas e execução no mesmo prazo. O pai e o
auxiliar consultam `process.hrtime.bigint()` a cada 25 ms e antes do despacho.
O pai também confere o prazo antes de devolver sucesso. A precisão depende do
agendamento pelo sistema. Uma parada suspende a capacidade de executar código.
A prova pausa e retoma apenas o grupo descartável com `SIGSTOP` e `SIGCONT`.
A suspensão física e a ordem em que processos retomam a execução após despertar
a máquina ainda exigem um ensaio específico. Não há garantia de que nenhum
processo fará uma operação antes de o supervisor voltar a executar.

### Compatibilidade e reprodução

Na medição com macOS 26.5.2 arm64 e Node 22.22.3, o shell conseguiu executar
filhos com `fork` e `exec`. O bloqueio de `posix_spawn` também atingiu o
lançamento normal de filhos pelo Node. Em um projeto mínimo com `node:test`
e sem dependências externas, os cinco comandos passaram no perfil da #1269.
Com a restrição de grupo, o mesmo ensaio apresentou os seguintes resultados.

| Comando                                                           | Resultado com o perfil supervisionado |
| ----------------------------------------------------------------- | ------------------------------------- |
| `node entrega.test.mjs`                                           | 0                                     |
| `node --experimental-test-isolation=none --test entrega.test.mjs` | 0                                     |
| `node entrega.test.mjs && node conferir.mjs`                      | 0                                     |
| `node --test entrega.test.mjs`                                    | 1, `EPERM`                            |
| `npm --offline --no-update-notifier test`                         | 255                                   |

O executor preserva o comando autorizado. Desligar o isolamento dos testes
muda suas condições de execução e requer escolha explícita. A cobertura
de processos se limita ao grupo privado sob o perfil sondado. Não há cota
de CPU, memória ou número de processos, controle de serviços externos ou
garantia de compatibilidade com outras versões do sistema.

Execute `npm run prova -- ciclo-comando-mac`. Os
[testes](../tests/ciclo-comando-mac.test.ts) simulam relógio, falha de
lançamento e incerteza no encerramento em qualquer plataforma. No Mac também
conferem a política no comando, a tentativa de mudar de grupo, a ausência
dos PIDs de pai, filho e neto, o arquivo de escrita tardia e um processo
testemunha independente. O ensaio cobre descendentes que fecham os pipes
e ignoram o primeiro sinal.

Para verificar os prazos da [#1298](https://github.com/marcelusfernandes/lohra-ts/issues/1298),
execute `npm run prova -- prazo-supervisor-mac`. O controle com relógio simulado
expira antes do despacho. Já os dois ensaios de expiração com processo real
reservam três segundos para preparação e execução. Exigem o PID gravado pelo
shell, seu desaparecimento e retorno em menos de 4,3 segundos, incluindo a
limpeza e 300 ms de tolerância ao agendamento. O ensaio de pausa confere com
`ps` que o auxiliar e o shell pertencem ao grupo privado e continuam parados
após o prazo, antes de retomá-los e verificar a ausência de escrita tardia.

Em [12 execuções no Mac antes da correção](https://github.com/marcelusfernandes/lohra-ts/issues/1298#issuecomment-8267410754),
uma consulta devolveu `EPERM` aos 783 ms. Nova consulta com sinal zero obteve
`ESRCH` aos 809 ms. A medição mostra que a recusa pode ser temporária.
A causa no sistema operacional permanece desconhecida.
