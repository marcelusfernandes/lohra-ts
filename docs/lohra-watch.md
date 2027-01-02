# Eventos de atividade do Lohra

A [#1315](https://github.com/marcelusfernandes/lohra-ts/issues/1315) define a saída segura do produtor.
A [#1316](https://github.com/marcelusfernandes/lohra-ts/issues/1316) permite observar as delegações diretas no processo. A [#1317](https://github.com/marcelusfernandes/lohra-ts/issues/1317) acrescenta as chamadas do laço de conversa. A [#1321](https://github.com/marcelusfernandes/lohra-ts/issues/1321) publica a atividade do chat e do dashboard no registro do perfil. O comando de terminal é a [#1322](https://github.com/marcelusfernandes/lohra-ts/issues/1322).
O comando `lohra workflow watch --events` e os pacotes do gateway continuam com seus contratos atuais.

## Acompanhamento em outro terminal

Abra `lohra watch` antes ou durante um chat. Use o mesmo `LOHRA_HOME` e perfil do produtor. O monitor espera quando o registro ainda não existe ou quando a seleção está vazia. Use `lohra watch --profile trabalho` para escolher o perfil. Sem essa opção, o monitor usa `LOHRA_PROFILE` ou o perfil padrão.

O terminal separa sessões e distingue tarefa principal, delegação avulsa e etapa de workflow. No quadro **Estado observado**, copie as linhas do UUID público logo abaixo do cabeçalho da sessão, do primeiro ao último caractere. Cole o bloco entre aspas simples em `lohra watch --profile trabalho --session 'UUID_PÚBLICO'`. Preserve as quebras e o recuo se o UUID ocupar mais de uma linha. O filtro usa o UUID completo. Os aliases curtos ajudam a identificar a sessão na tela. A retomada de chat usa o ID local emitido pelo chat.

No Node 22, use a versão 22.15 ou posterior para que o Watch consiga reabrir uma base no modo WAL sem os arquivos auxiliares.

O primeiro quadro mostra o último estado conhecido de cada tarefa e chamada retida. Ferramentas concorrentes e tentativas têm identificadores distintos. Os rótulos seguros informam ação, espera e desfecho observáveis. Uma chamada ativa informa o instante de início em UTC e o tempo decorrido na hora do quadro. Uma recusa anterior ao despacho tem início indisponível. Após perder o sinal do produtor, a duração se limita ao último fato conhecido. Quando o pai está indisponível ou é ambíguo, a tarefa aparece separada com a referência disponível.

A linha do tempo segue a ordem local de gravação e indica o horário do fato em UTC. O histórico retido pode repetir fatos já descritos no quadro. Um evento dentro de uma execução contínua tem identidade `origin` e `seq`. Cada monitor tem cursor e ritmo próprios. A consulta é imediata ao abrir, esgota as páginas pendentes e espera 250 ms entre consultas sem páginas adicionais. Se o registro desaparecer ou ficar ocupado, o monitor indica que a leitura está indisponível e tenta voltar. Ao perder o cursor ou ultrapassar a retenção, o monitor informa a lacuna e usa o estado ainda disponível. Uma nova execução lê novamente o histórico retido.

Use Ctrl+C para fechar o monitor, com código de saída 130. O produtor continua no próprio processo. Para a auditoria durável de um workflow específico, use `lohra workflow watch RUN_ID --events`.

### Saída para automação

Use `lohra watch --json` para receber uma série de objetos JSON, um por linha, em stdout. O modo texto também funciona em um pipe e a saída dispensa sequências de controle. No JSON, os identificadores são completos e os horários estão em milissegundos Unix.

| Tipo       | Campos                                                                                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `watch`    | `profile` e `session` identificam a seleção. `null` indica perfil padrão ou todas as sessões.                                                                                                   |
| `snapshot` | `state` contém linhas com `event`, `status` e `startedAtMs`. Substitua o quadro anterior quando receber um novo.                                                                                |
| `event`    | `event` contém o fato público. Use `origin` e `seq` para correlacionar a linha do tempo.                                                                                                        |
| `notice`   | `code` indica `waiting`, `unavailable`, `reconnected`, `gap` ou `dropped`. `reason` ou `total` podem detalhar o aviso. Os avisos de disponibilidade e retenção podem abranger o perfil inteiro. |

Uma lacuna por fila cheia é publicada como `{"type":"notice","code":"gap","reason":"capacity",…}`. Os campos `origin` e `seq` identificam a posição do aviso na linha do tempo. A retenção do histórico usa `reason: "retention"` e a perda de posição do leitor usa `reason: "cursor"`.

O monitor lê somente o registro local. Ele usa categorias de tarefas e ferramentas definidas pelo host e omite nomes livres, prompts, credenciais, argumentos e resultados integrais. Estado observado, confirmação de entrega e autorização de retomada seguem os contratos dos serviços que os produzem.

Execute `npm run prova -- lohra-watch` para verificar o terminal, o registro, a leitura e os produtores de atividade. O comando reúne os testes `tests/lohra-watch*.test.ts` e a prova de compatibilidade de `lohra workflow watch --events`. As provas específicas continuam disponíveis. Execute `npm run prova -- prova-integrada-watch` para conferir que cada arquivo do Watch e o teste de compatibilidade aparecem uma vez na declaração integrada.

A prova usa o runtime real com provedor local controlado, dois leitores separados, barreiras no MCP e registros independentes das chamadas. Cobre chat, workflow e três delegações avulsas com uma falha, inclusive em um cenário que combina delegações e workflow. A carga sintética cobre retenção, atraso de um leitor, reconexão após perda do registro e transição entre captura e acompanhamento.

Para gravar os dois relatórios no Mac, escolha um destino fora do projeto.

```sh
diretorio_watch=$(mktemp -d)
LOHRA_WATCH_PROOF_FILE="$diretorio_watch/integracao.json" npm run prova -- lohra-watch
```

O teste de integração grava `integracao.json`. O teste do terminal grava `integracao.json.terminal.json` no mesmo diretório e verifica o limite de latência de 1 segundo no percentil 95 dos eventos acompanhados ao vivo.

## O que aparece antes da primeira resposta

Quando o host observa a atribuição, já pode identificar a tarefa e publicar `assigned`.
O vínculo informa se é uma tarefa principal (`root`), uma delegação avulsa (`direct`) ou uma etapa do fluxo (`workflow`).
Na espera por uma vaga, a tarefa fica em `queued`. A admissão (`admitted`) e o início efetivo (`started`) são fatos separados.
Esses rótulos podem aparecer mesmo que o modelo ainda não tenha produzido texto.
O pedido, o título livre da tarefa e o nome de uma etapa ficam com o produtor.

| Assunto (`subject`) | Fases que o host pode relatar (`phase`)                                                                                                                     | Rótulos e vínculos                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `task`              | `assigned`, `queued`, `admitted`, `started`, `waiting`, `steered`, `paused`, `resumed`, `cancel_requested`, `collected`, `completed`, `cancelled`, `failed` | Tarefa, agente e vínculo. A mudança de orientação omite o texto. |
| `provider`          | `started`, `waiting`, `cancel_requested`, `completed`, `cancelled`, `failed`                                                                                | Chamada identificada sem modelo, provedor ou rota.               |
| `tool`              | `evaluating`, `admitted`, `refused`, `started`, `waiting`, `cancel_requested`, `completed`, `returned`, `cancelled`, `failed`                               | Chamada e categoria pública da ferramenta.                       |
| `observation`       | `gap`, `unavailable`                                                                                                                                        | Lacuna ou informação indisponível, mesmo sem contexto de tarefa. |

Durante `waiting`, `waitingFor` pode indicar `child`, `provider` ou `permission` quando houver confirmação.
O host identifica a ferramenta interna antes de escolher `terminal`, `read_file`, `write_file`, `web_search`, `delegate_task`, `spawn_session`, `run_workflow` ou a categoria genérica `builtin`.
Toda ferramenta MCP recebe `mcp`, inclusive se o nome coincidir com uma interna.
Use `unknown` quando não houver identificação segura.

Uma proposta em avaliação pode terminar em `refused` sem execução. Registre `started` somente na entrada da operação efetiva, após a política de despacho.
O `tool.started` da auditoria atual pode ocorrer antes da decisão e sozinho não comprova execução.
Nenhum evento concede permissão, decide aceite ou autoriza retomada. Silêncio e lacunas não demonstram sucesso nem travamento.

## Como correlacionar

O host cria cada referência com `new ActivityId("…")` de [activity.ts](../src/watch/activity.ts).
Cada referência contém um UUID público. Guarde-a junto à entidade correspondente durante sua vida útil.
A projeção é pura e não mantém um cadastro de entidades. Recriar a referência produz uma identidade nova.
As referências usadas pelo produtor são locais ao processo. O registro conserva os valores públicos para os leitores, dentro da retenção.

- O par `origin` e `seq` identifica o evento. Reutilize ambos ao repetir um evento. Incremente a sequência por origem e crie uma origem nova ao reiniciar o contador. A sequência é um inteiro seguro a partir de zero.
- `occurredAtMs` é o instante do fato na origem, em milissegundos inteiros desde a época Unix até o limite de `Date`. Dois fatos podem ter o mesmo instante. Ordene por sequência dentro da origem.
- Compartilhe `profile` dentro do perfil, `session` dentro da sessão e `turn` dentro do turno. Identifique a tarefa por `task` e o agente por `agent`. O campo `parent` usa a referência de agente do pai e é obrigatório na delegação direta.
- Em `workflow`, informe `run` e acrescente `segment` e `step` apenas se conhecidos. O pai é opcional e uma etapa sem agente usa `agent: null`.
- Crie um `attemptId` com `new ActivityId("attempt")` por tentativa. Conserve a posição numérica original em `attempt`, inclusive zero. Omita a posição desconhecida.
- Crie um `call` por chamada ao provedor ou ferramenta e reutilize-o nas fases dessa chamada. Chamadas paralelas recebem referências diferentes mesmo com o mesmo nome, horário e ID externo.

## Registro local por perfil

A [#1319](https://github.com/marcelusfernandes/lohra-ts/issues/1319) oferece um registro opcional no `state.db` do perfil.
O host abre a base de estado, cria um [ActivityWriter](../src/watch/writer.ts) com o caminho dessa base e a referência `profile`, e fornece `writer.publish` ao produtor.
Há um escritor por origem. O chat e o dashboard ligam o escritor automaticamente ao perfil aberto. Use `LOHRA_WATCH=0` no processo produtor para desabilitar a observação.

A escrita só aceita o próprio objeto congelado da projeção, com origem e sequência válidas. Cópias, JSON reidratado e eventos de outro perfil são recusados.
Um aviso de projeção com marca válida pode entrar no histórico do perfil mesmo sem sessão. O filtro por sessão omite avisos sem esse vínculo.
Ao reiniciar, crie outro produtor. A primeira sequência da nova origem é zero.

O registro integrado agrupa a tarefa principal, as delegações avulsas e as etapas de workflow no `session` público da raiz. O filtro de sessão usa esse identificador. Para um filho com sessão própria, `childSession` guarda a identidade pública individual. `parent` aponta para o agente que iniciou a delegação ou o fluxo.
Abrir outro turno da mesma sessão conserva `profile`, `session` e o agente da raiz. O novo turno recebe outro `turn`, `task` e `attemptId`. O valor público de `run` acompanha uma retomada no mesmo perfil. Cada aquisição tem seu próprio `segment`. Um passo lógico conserva `step`. A geração aleatória do banco delimita as referências estáveis. Seus valores internos e os IDs reais da sessão e do workflow ficam no host.
O vínculo é capturado quando o host começa a tarefa. Se o turno atual pertence a outra sessão do mesmo painel, o Watch omite o vínculo da coleta e continua registrando as duas sessões. A coleta mantém o resultado do núcleo. Chamadas e filhos mantêm a própria referência, mesmo quando o gateway atende sessões concorrentes. Os IDs de ferramenta do protocolo do gateway continuam reiniciando em cada turno.

O chat registra `assigned` e `started` ao entrar no turno, inclusive durante a geração opcional do título, antes do pedido principal ao modelo. `completed` descreve a saída do laço do turno. A confirmação de entrega, a escrita do título e as verificações finais pertencem aos respectivos serviços.

O histórico conserva um trecho recente e o estado guarda o último fato por ação.
Uma ferramenta pode ultrapassar a janela do histórico. Enquanto o escritor renovar a posse, o estado conserva o primeiro `started` da chamada, inclusive durante `waiting`, sujeito aos limites de espaço e quantidade.
Quem chega nesse intervalo vê o horário de origem em `startedAtMs`. Esse campo vale `null` quando falta evidência do início efetivo, por exemplo após uma recusa.

| Estado      | Interpretação                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| `open`      | Ainda sem desfecho e com sinal do escritor. Consulte a fase para distinguir fila, espera e execução.             |
| `ended`     | Houve `completed`, `failed`, `cancelled` ou `refused`. Só a fase identifica o resultado.                         |
| `no_signal` | A posse expirou, mudou de dono ou foi liberada sem desfecho conhecido. A ação pode continuar fora da observação. |

O produtor admite até 1.024 entregas pendentes por origem, incluindo as que ainda aguardam confirmação do escritor. O receptor agrupa até 64 eventos por vez para gravar no próximo ciclo do laço. As entregas seguem independentes dos leitores.
Quando duas sessões do mesmo perfil disputam a escrita, o registro do Watch tem até cinco novas tentativas após uma resposta `SQLITE_BUSY`. Os intervalos de 5, 10, 20, 40 e 80 ms somam 155 ms agendados por operação de escrita. Os fatos pendentes mantêm identidade, horário e ordem, ocupam a mesma fila e só são confirmados após a transação. Renovação e liberação da posse também têm esse limite de tentativas. Ao enfileirar um lote ou fechar o escritor durante uma espera de renovação, a publicação ou o fechamento assume com orçamento próprio. Chegadas adicionais ocupam o mesmo lote e conservam o orçamento de escrita em andamento. A espera é assíncrona e usa uma conexão separada da sessão. O trabalho, as chamadas ao modelo e as ferramentas seguem sem esperar confirmação do Watch.

Uma fila cheia, perda de posse ou falha de armazenamento recusa a entrega e interrompe novas publicações daquela origem. Ao confirmar fila cheia, o escritor tenta registrar um único aviso no histórico, na sequência imediatamente posterior ao lote já aceito pelo receptor ou na sequência zero se a origem só conseguiu gravar o aviso. A tentativa usa a mesma posse e ocorre fora da fila de eventos. Os fatos aceitos e o estado de cada ação conservam seu significado.

O aviso informa que parte da atividade ficou sem registro. Confira o resultado da tarefa no processo que a iniciou antes de decidir se precisa repeti-la. As ações abertas podem aparecer como `no_signal` depois da liberação ou da expiração da posse.
O aviso pertence à origem no perfil. Use `lohra watch --profile NOME` sem `--session` para consultá-lo. O filtro de sessão exibe somente os fatos vinculados à sessão selecionada e omite essa lacuna. Uma origem pode atender várias sessões, e o aviso não identifica quais fatos faltam em cada uma.
Enquanto o aviso estiver no histórico, quem reabrir o monitor poderá vê-lo. O cursor impede a repetição em consultas sucessivas. Uma versão anterior do Watch exibe uma lacuna genérica e continua mostrando as tarefas, inclusive após reabrir o monitor. O Watch atualizado também lê registros anteriores à introdução desse aviso, inclusive em um perfil que ainda não foi aberto por um produtor atualizado.

Em falha, o processo produtor informa o motivo em stderr. Quando a gravação do lote ou do próprio aviso falha, o monitor pode ficar sem uma causa persistida. Silêncio, indisponibilidade da leitura e perda de posse não permitem inferir fila cheia. Em uma queda, a fila em memória se perde e uma falha antes da primeira gravação pode deixar o registro vazio.
Ao encerrar, deixe o produtor entregar as microtarefas e aguarde `writer.closeAndDrain()` para descarregar a fila e liberar a posse. O chat e o dashboard fazem isso ao fechar. Uma disputa persistente pode acrescentar até 310 ms de esperas agendadas no encerramento, entre a descarga final e a liberação. Esse tempo se soma ao processamento do SQLite e à disponibilidade do laço de eventos. Se a liberação falhar, a posse vence pelo prazo já registrado. Um desfecho já gravado continua disponível. A [política de retenção](state-sqlite.md#registro-local-de-atividade) descreve os limites e a leitura de lacunas.

Execute `npm run prova -- aviso-de-fila-do-watch` para comparar 21 e 22 tarefas em perfis separados, observar o limite do produtor sem leitor e verificar histórico, posse, escrita e retenção. A carga usa tarefas locais sem chamadas a modelos.

Execute `npm run prova -- partidas-simultaneas-no-watch` para conferir as duas partidas e os desfechos com chats concorrentes no mesmo perfil. A prova compara os eventos com as identidades e os contadores das próprias sessões e com o que o provedor local recebeu. Outra conexão SQLite segura a escrita durante o primeiro lote, o lote de encerramento e a liberação da posse. Em outra disputa, o desfecho chega enquanto a renovação aguarda a última tentativa. Os casos verificam os limites próprios da publicação e do fechamento, além do aviso local quando a observação não consegue continuar.

Execute `npm run prova -- lohra-watch-registro` para verificar em SQLite local o início preservado, a leitura por outro processo, o reinício sem encerramento limpo, a retenção e a perda de posse.
A prova usa relógio controlado e não mede latência de exibição no terminal.

## Leitura por outro processo

O [leitor de perfil](../src/watch/reader.ts) da [#1320](https://github.com/marcelusfernandes/lohra-ts/issues/1320) consulta a atividade local. O comando de terminal fica para a [#1322](https://github.com/marcelusfernandes/lohra-ts/issues/1322).
O host fornece o ambiente autorizado e pode restringir a leitura ao UUID público de uma sessão.

```ts
const page = readProfileActivity({ environment, session });
if (page !== null) {
  const next = readProfileActivity({ environment, session, cursor: page.cursor });
}
```

- `null` indica que ainda não há banco. Uma base compatível sem atividade devolve uma página vazia.
- Use `state` para substituir a visão atual. `position` acompanha essa visão na mesma transação. Preserve `startedAtMs` como o início confirmado, inclusive durante uma espera.
- Use `events` para a linha do tempo. O histórico pode estar várias páginas atrás do estado. Não aplique um evento antigo por cima da visão atual. Correlacione por `origin` e `seq` e conserve a identidade de cada chamada.
- Ao consumir a página, guarde `cursor` e passe-o na próxima consulta, inclusive se `more` for verdadeiro. A posição de avanço é `next`. Uma transição confirmada após a captura aparece na próxima leitura que alcance sua posição, enquanto houver histórico.
- Com `gap`, sinalize a perda, descarte a visão anterior e restaure apenas `state`. Uma ação ausente ou sem sinal não tem desfecho confirmado. `stateDropped` informa descartes no perfil inteiro.
- A reconexão exige o mesmo perfil, filtro de sessão e geração. Um cursor recusado exige uma nova captura sem cursor e um aviso de descontinuidade. O cursor não seleciona arquivos nem concede acesso.

`followProfileActivity({ environment, session, signal })` devolve um gerador assíncrono. Ele entrega uma página ou `null` a cada solicitação, sem manter transação nem acumular páginas enquanto o consumidor espera.
O intervalo padrão é 250 ms. `intervalMs` admite inteiros de 50 a 60.000 ms. Interrompa com `AbortSignal`. O produtor segue independente.
Uma consulta pode retomar pelo mesmo cursor enquanto outro leitor mantém uma fotografia antiga e o SQLite conclui apenas parte de um checkpoint. O monitor não exige que o produtor force a cópia do WAL para o arquivo principal.
Em caso de `busy`, inclusive durante uma troca de geração do WAL, repita a consulta com o último cursor recebido. Se o cabeçalho do WAL estiver corrompido de forma estável, o leitor devolve `format` e evita exibir como aberta uma ação cujo término pode estar apenas no WAL. Consulte os [limites de abertura e retenção](state-sqlite.md#leitura-do-perfil).

Execute `npm run prova -- lohra-watch-leitura` para verificar a entrega entre processos. A prova controla o relógio dos eventos e mede duração de consultas e memória residente do leitor em SQLite local. A latência até a exibição no terminal fica para a integração.

## Delegações diretas

O host pode passar `activity: { producer, parent: () => contextoDoPai }` ao [OrchestrationCore](../src/orchestration/core.ts).
O contexto do pai tem vínculo `root` e as referências do perfil, sessão, turno, tarefa, agente e tentativa atuais.
O pai e os filhos compartilham uma instância de [ActivityProducer](../src/watch/producer.ts).
O executor recebe como sétimo argumento opcional `{ producer, context }` da tentativa do filho.

- Tanto `spawn_session` quanto `delegate_task` produzem uma atribuição por filho. A descrição pública é a categoria `task` com vínculo `direct`. O agente do pai aparece em `parent`. Cada filho tem suas próprias referências de sessão, agente, tarefa, turno e tentativa, mesmo com pedidos idênticos. Etapas de workflow seguem sua própria auditoria.
- `queued` indica falta de vaga. Quem entra diretamente recebe `admitted` e `started` sem passar por `queued`. O início marca a entrada no executor. Uma falha ao resolver o provedor ainda pode ocorrer antes da primeira chamada ao modelo.
- Uma orientação aceita gera `steered`. Durante a fila ou execução, a tentativa é a mesma. Reabrir um filho encerrado conserva sua sessão, agente e tarefa, cria outro turno e incrementa a tentativa a partir de zero.
- Em uma coleta bloqueante de trabalho pendente, o **pai** recebe `waiting` com `waitingFor` igual a `child`. A entrega do resultado gera `collected`. Os dois eventos ligam `child` ao agente do filho e `childAttemptId` à tentativa consultada. O turno do pai fica fixo durante a espera. Uma consulta sem espera ainda pode devolver o resultado anterior enquanto o novo turno está em curso. Nesse caso, a coleta identifica a tentativa anterior. Consultar uma tarefa pendente sem aguardar não gera esses eventos.
- O pedido `cancel_requested` é distinto do desfecho. Antes da entrada, o cancelamento remove o filho da fila e confirma `cancelled` sem abrir sessão no provedor nem chamar o executor. A coleta devolve `interrupted`, provedor e modelo `unknown`, com gasto adicional de zero tokens. Uso e estimativas de turnos anteriores permanecem contabilizados.
- Após a entrada, o executor recebe o sinal de interrupção. Só o resultado confirma `cancelled`, `completed` ou `failed`. O encerramento do núcleo faz o mesmo pedido para as tentativas ainda em curso.

## Modelo e ferramentas no turno

Passe `activity: { producer }` a [ConversationRuntime](../src/conversation/runtime.ts) para observar um turno isolado.
Cada `runTurn` cria um contexto de raiz independente, com tentativa zero. Sem a opção, o laço segue sem emitir atividade.
Para correlacionar sessões ou tarefas, forneça `activity: { producer, context }`, inclusive com o objeto recebido pelo executor de um filho.
O host pode fornecer uma função sem argumentos em `context` para atualizar o vínculo a cada turno.
O laço fixa essas referências uma vez por turno. O chat e o dashboard fornecem o contexto do turno ao laço e reaproveitam o mesmo produtor nas delegações e nos workflows.

### O que a espera mede

Cada entrada em `transport.complete` gera `provider.started`. Quando o método devolve uma promessa, o laço informa `waiting` com `waitingFor` igual a `provider`, inclusive sem transmissão de texto.
Uma exceção síncrona pode levar diretamente a `failed`. A resolução gera `completed`, mesmo que um cancelamento impeça a entrega da resposta.
A chamada principal combina o sinal do turno com o de reorientação. O resumo padrão recebe o sinal do turno.
Se o transporte confirma uma interrupção por reorientação, a chamada termina em `cancelled`. Um erro independente continua sendo `failed`, inclusive quando o laço absorve a falha para aplicar a nova orientação. A próxima chamada ganha outro `call` na mesma tentativa da tarefa. Se ela termina normalmente, o turno contabiliza duas chamadas, uma delas parcial.
Quando há também um cancelamento externo reconhecido pelo turno, ele tem prioridade sobre a retomada.
O desfecho da chamada é distinto do desfecho do turno. Um transporte externo que lança diretamente o motivo do sinal pode confirmar o cancelamento da chamada mesmo quando o laço encerra o turno com `ConversationTurnFailedError`. O cancelamento confirmado ao resumir gera `cancelled` na chamada e preserva o `CompactionFailedError` do turno. A observação preserva o erro original e a contabilização.

A unidade é a chamada lógica, incluindo o resumo feito pelo transporte do turno. O estado `waitingFor: provider` informa que a promessa dessa chamada segue pendente. Sem evidência do transporte, a origem da espera é desconhecida, inclusive diante de admissão local ou de uma resposta remota atrasada. Tentativas HTTP internas à mesma promessa ficam fora da contagem. Um primeiro POST com 503, uma repetição bem-sucedida e a continuação após as ferramentas podem somar três POSTs em duas chamadas lógicas. A execução de um resumidor externo injetado também fica fora dessa medição.

### Como interpretar uma chamada de ferramenta

| Fase                  | Evidência                                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `evaluating`          | O laço avalia a proposta. Um lote incompleto pode falhar inteiro aqui.                                                  |
| `admitted`            | O veto do laço permitiu o despacho. A política da própria ferramenta ainda pode recusar.                                |
| `refused`             | O laço impediu o despacho ou o terminal negou o comando antes do executor.                                              |
| `started`             | Houve entrada em uma operação identificada.                                                                             |
| `completed`, `failed` | O registro recebeu o envelope local de sucesso ou erro. Uma exceção ou nome ausente também pode gerar falha sem início. |
| `returned`            | O despacho devolveu uma resposta sem confirmação do resultado da operação. Não há base para atribuir sucesso.           |

No terminal, o início ocorre depois da aprovação, na chamada ao executor do Mac ou ao PTY. A regra síncrona de comandos perigosos não comprova espera por uma pessoa.
No MCP, o início marca a entrada no cliente registrado. A categoria independe de prefixos e do nome do servidor. Um resultado com `isError` gera falha.
Para arquivos e web, o início marca a entrada no manipulador interno identificado pela função original.
O início não garante mudança em disco, sucesso do comando ou efeito remoto. A duração observável vai do início confirmado até o resultado, por `call`. O próximo pedido ao modelo mantém a ordem das propostas.
A leitura e a gestão de skills da sessão usam a categoria pública `builtin`. O início é a entrada no manipulador interno, inclusive quando ele devolve um erro de validação antes de escrever. Uma recusa anterior ao despacho fica sem início. Operações opacas mantêm a categoria `unknown` e podem terminar em `returned`. Confirme a existência e o conteúdo de uma skill no projeto quando precisar verificar o efeito em disco.

O vínculo segue a chamada até o parser síncrono do [RegistryToolDispatcher](../src/tools/dispatch.ts) e depois o objeto de argumentos daquela posição. Ele não adiciona campos aos argumentos. Despachantes opacos, cópias e interceptações podem impedir essa correlação. A categoria fica em `unknown` até haver identificação segura. A espera por um filho só aparece quando a coleta da delegação a confirma.

### Quando o cancelamento está confirmado

Tanto para o modelo quanto para a ferramenta, `cancel_requested` indica que o sinal disparou. A operação pode terminar normalmente ou falhar. O monitor só informa `cancelled` quando o cancelamento é confirmado ou impede a entrada.

- No modelo, o sinal da chamada precisa ter disparado. A rejeição confirma o cancelamento quando traz o próprio motivo do sinal, esse motivo em um campo de dados próprio `cause`, um `StreamAbortedError` criado pelo transporte ou um `AbortError`. O observador reconhece o nome nativo de `DOMException` e o campo de dados próprio `name` de um `Error`. Ele não consulta getters do objeto recebido nem percorre seus protótipos. Copiar o nome ou o protótipo de `StreamAbortedError` não comprova interrupção.
- O registro verifica a exceção antes de produzir a resposta da ferramenta. Com o sinal disparado, um `AbortError`, o próprio `signal.reason` ou uma causa que preserve esse motivo confirmam o cancelamento. Uma nova exceção com a mesma mensagem continua sendo uma falha. O motivo e a mensagem ficam privados.
- No terminal restrito do Mac, o executor conserva a primeira causa. O cancelamento exige que ele tenha interrompido o comando por solicitação e confirmado a limpeza do grupo ou impedido o lançamento. Prazo esgotado antes do sinal, falha independente e encerramento inconclusivo geram `failed`. O texto de uma resposta ou de um erro do supervisor não comprova a interrupção.

## Publicação e limites

Crie `new ActivityProducer({ publish })` e use `producer.emit(context, fact)` para compartilhar origem e sequência.
O relógio padrão é `Date.now`. Em testes, a opção `now` pode devolver o mesmo instante para fatos concorrentes.
A projeção lê a identidade do contexto separadamente do fato e só então agenda a entrega por microtarefa.
O receptor deve enfileirar rapidamente. Uma promessa pendente não prende a execução. Código síncrono lento no mesmo processo pode atrasar o laço de eventos.

O limite local é de 1.024 entregas pendentes por produtor, incluindo promessas sem confirmação.
Uma falha no contexto, na projeção ou na entrega, uma recusa explícita (`false`) ou o esgotamento desse limite interrompe a observação nessa origem.
O host consulta `producer.failure`, que expõe `observation` na fase `unavailable` e uma causa fechada (`context`, `projection`, `publication` ou `capacity`).
Esse diagnóstico local não usa o canal que falhou. O produtor não tenta reenviar, repetir trabalho ou corrigir uma lacuna.

## Limite de privacidade

Monte um `ActivityInput` com dados confirmados pelo host. Passe apenas o resultado de `projectActivity` ou da mesma projeção com entradas separadas (`projectActivityFact`) à fila, ao armazenamento ou ao transporte.
Os campos reservados vêm do host, inclusive relógio, sequência e rótulos. A projeção valida formato e vínculos de cada fato. O produtor responde pela veracidade, pela ordem e pelo uso consistente das referências.
Os identificadores públicos permitem correlação e exigem isolamento por perfil mesmo sem conteúdo privado.

O evento de versão 1 é plano e congelado. Tem no máximo 22 campos escalares, sem listas, e ocupa até 1.024 bytes em JSON compacto UTF-8.
A projeção consulta apenas as propriedades próprias previstas, sem percorrer coleções ou executar acessores.
Descarta IDs livres, prompts, raciocínio, argumentos, caminhos, credenciais, erros brutos, saídas e campos extras.

Uma falha de projeção gera `observation` na fase `unavailable`, com uma causa fechada em `reason`.
Se origem, sequência ou instante forem inválidos, `invalid_stamp` omite os três.
`invalid_scope`, `invalid_activity` e `too_large` preservam somente a marca válida de origem junto ao aviso.
O aviso não contém a entrada que falhou.

## Provas locais

Execute `npm run prova -- lohra-watch-eventos-seguros`.
O coletor em memória recebe três origens, chamadas sobrepostas com término em ordem inversa, uma repetição e uma falha.
Os testes verificam o conteúdo entregue, os limites, os vínculos e a preservação dos pacotes do gateway.
A prova não mede latência entre processos nem exercita um terminal ao vivo.

Execute `npm run prova -- lohra-watch-delegacoes` para verificar as delegações.
Barreiras mantêm um ou três executores abertos. A prova compara entradas, saídas e consumo com observação ativa, ausente e em falha. Inclui cancelamento em fila e durante a execução, reorientação, encerramento, privacidade e coleta em ordem inversa à conclusão.

Execute `npm run prova -- lohra-watch-chamadas` para verificar as chamadas.
A prova segura o provedor sem streaming e duas chamadas da mesma ferramenta MCP em barreiras independentes. Libera a segunda chamada antes da primeira e confere o pedido seguinte. Verifica no disco a diferença entre terminal negado e autorizado e compara pedidos, consumo, entrega e efeitos com o produtor ausente, ativo ou em falha.

Execute `npm run prova -- lohra-watch-integracao` para exercitar o chat e o gateway com um provedor local controlado. A prova abre leitores em outros processos, segura respostas e um servidor MCP por barreiras, compara fila com admissão, mede efeitos independentemente do registro e retoma um workflow em outro processo. Inclui uma tarefa com `--verify` que grava e relê um arquivo fictício em chamadas separadas. Compara o recibo público, os sinais de entrega e a reserva na base com a observação desligada, sem leitor e com dois leitores. A leitura independente do arquivo confirma o efeito antes de liberar a resposta final. Mede tempo até a leitura, duração, memória residente e bytes locais em uma carga curta. A duração inclui a inicialização dos processos e a memória é amostrada durante a espera do MCP. A prova inclui perda de leitor, banco ocupado e morte do produtor. A meta de latência de exibição no terminal e o teste com o provedor da assinatura têm validações próprias.

Execute `npm run prova -- watch-atividade-de-skills` para conferir a criação e a leitura de uma skill pelo chat em dois turnos da mesma sessão. A prova usa projetos temporários e um provedor local controlado. Compara as respostas, o consumo e o arquivo em disco com e sem um leitor em outro processo. Também verifica as fases de chamadas concorrentes, falha do manipulador, recusa antes do despacho e retorno opaco. A prova exercita o leitor de perfil e o chat em processos separados. Latência de exibição e escolha espontânea de ferramentas pelo modelo ficam para o ensaio no Mac.
