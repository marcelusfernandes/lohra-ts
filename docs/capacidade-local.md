# Capacidade local por perfil

A [#1326](https://github.com/marcelusfernandes/lohra-ts/issues/1326) entrega
a política pura e a [#1327](https://github.com/marcelusfernandes/lohra-ts/issues/1327)
acrescenta o repositório de reservas entre processos. A
[#1328](https://github.com/marcelusfernandes/lohra-ts/issues/1328) permite
recuperar inscrições após a queda de um titular. A
[#1329](https://github.com/marcelusfernandes/lohra-ts/issues/1329)
permite ao host aplicar o teto por operação nos clientes de modelo e nas
ferramentas. Os limites por tarefa e por fluxo continuam em vigor.
A [#1348](https://github.com/marcelusfernandes/lohra-ts/issues/1348)
prepara o acordo entre produtores e a observação passiva. A ativação nas
entradas da aplicação faz parte da
[#1330](https://github.com/marcelusfernandes/lohra-ts/issues/1330).

## Teto opcional

O host passa o valor do perfil a `resolveProfileCapacity(configured, recorded?)`
em `src/config/profile-capacity.ts`. A origem confiável é a configuração local
do operador para aquele perfil. Uma mensagem do usuário, uma ferramenta ou
um modelo não pode escolher o teto.

| Valor de `configured`                           | Efeito                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| Ausente (`undefined`)                           | Retorna `null`. Manter os limites atuais e pular a seleção compartilhada. |
| Número inteiro de 1 a 64                        | Aplicar também esse teto ao conjunto das sessões do perfil.               |
| Outro valor, inclusive texto numérico ou `null` | Recusar com `CAPACITY_LIMIT_INVALID`.                                     |

`recorded` é o acordo já vigente nesse perfil. Ausência significa que ainda
não há acordo. Um `null` registrado representa o modo desligado. Qualquer
divergência entre modos ou números válidos gera `CAPACITY_LIMIT_CONFLICT`.
Um registro numérico inválido também falha. O produtor deve parar em caso
de conflito, sem adotar o valor mais alto ou desligar o controle.

Os limites são cumulativos. A tarefa precisa caber nos limites locais,
inclusive `maxParallel` e o pool do fluxo, e ainda haver vaga no perfil.
Por exemplo, um teto de quatro vagas mantém uma tarefa limitada a duas se
esse for o seu limite local. Outro perfil tem acordo, fila e rotação próprios.

## Como preparar um perfil no host

A API de `src/state/capacity-profile.ts` usa a conexão SQLite do perfil.
Somente o operador local deve controlar a mudança. Mantenha as funções
fora do registro de ferramentas. Antes de migrar, encerre os executáveis
anteriores à #1348. Eles ainda não registravam presença e podem manter
trabalho em execução mesmo sem pedidos na fila.

```ts
const before = readCapacityProfile(database);
const change = prepareCapacityChange(database, before ?? undefined);
try {
  change.apply(2, [prioritySessionId]);
} finally {
  change.release();
}
```

1. Consulte o perfil. O resultado `null` significa que nenhuma sessão
   estabeleceu um acordo. Um retrato com `ceiling: null` registra o acordo
   desligado. Passe o retrato ao preparo para conferir também a revisão.
   A forma curta aceita `undefined` para ausência, `null` para desligado ou
   o número esperado. Ela confere a revisão a partir do preparo.
2. O preparo obtém posse exclusiva de mudança. Outra sessão pode entrar
   e trabalhar nesse intervalo. Em caso de falha no preparo por
   `CAPACITY_BUSY`, aguarde o responsável. Se o processo morreu, repita o
   preparo no mesmo host e espaço de PIDs. Um PID visível, inclusive parado
   ou reutilizado, ou sem permissão de consulta impede a tomada de posse.
3. Use `apply(teto, prioridades)` para ativar ou trocar o número e a lista.
   A lista padrão é vazia. Uma mudança só de prioridades também cria nova
   revisão. Use `apply(undefined)` para desligar. A aplicação confere a posse,
   a geração e o acordo sob a mesma transação que verifica o repouso e grava
   a nova política. Nenhum produtor pode continuar vivo, mesmo desligado
   ou sem ações. Nenhum pedido, reserva, execução ou término incerto pode
   permanecer. Solicite a drenagem e a baixa aos titulares. Após uma queda,
   siga a [recuperação pelo operador](#recuperação-pelo-operador).
4. O sucesso consome a posse. `release()` devolve `true` somente quando
   descarta uma posse ainda vigente. Uma falha antes do commit preserva
   o acordo e permite liberar a posse ou tentar de novo enquanto ela
   continuar válida. Em caso de `CAPACITY_CHANGE_STALE` ou
   `CAPACITY_LIMIT_CONFLICT`, leia o perfil novamente e revise a decisão.

### Entrada e saída de um produtor

```ts
const producer = openCapacityProducer(database, configured, rootSessionId);
producer.assertCurrent();
const { repo, origin } = producer;
```

Abra uma instância para cada sessão raiz autenticada, inclusive com
`configured` ausente. Um perfil novo aceita a primeira abertura desligada.
Um teto numérico exige a ativação explícita acima. Um perfil com acordo
numérico da #1327 precisa da mesma transição, mesmo mantendo o número.
A configuração divergente falha sem atualizar o acordo.

O host determina as raízes prioritárias na transição. Use até 1.024 ids
distintos no formato descrito na [seleção](#como-selecionar). Passe um
array comum de strings, sem lacunas, índices herdados, getters ou proxies.
O host verifica o tamanho uma vez e valida a lista codificada antes da
gravação. Ao desligar, omita a lista ou passe uma lista vazia. Uma lista
inválida mantém o acordo anterior e a posse de mudança.

A identidade da raiz deve vir da sessão autenticada. Passe o mesmo `repo` e a mesma
`origin` opaca a todos os descendentes e tentativas dessa sessão.
Uma segunda instância com a mesma raiz no mesmo perfil obtém a mesma
origem. Outro perfil usa identidade própria. Um pedido com origem trocada
falha. Prioridade declarada nos argumentos, no texto do modelo ou em
opções extras do produtor não tem efeito.

Antes de um despacho, use `producer.assertCurrent()` para recusar posse
encerrada ou acordo alterado. Com teto, use também a admissão no
[executor](#como-aplicar-o-teto-nos-executores). Sem teto, omita o
contexto de capacidade e mantenha a presença do produtor durante todo o
trabalho. O host continua responsável por impedir novo despacho durante
o encerramento e confirmar a drenagem, inclusive a limpeza externa.
A API não rastreia ações individuais no modo desligado.

Depois da drenagem, chame `producer.close()` antes de fechar a conexão.
A baixa exige que o próprio produtor esteja sem inscrições e impede
reutilizar a instância. Ela devolve `true` uma vez. O perfil comporta
até 1.024 produtores registrados. Um processo vivo que fechar o banco
sem liberar o produtor pode impedir a transição até sair.

### Consulta passiva

Use `readCapacityProfile(db)` com uma conexão já aberta, de preferência
`new Database(caminho, { readonly: true, fileMustExist: true })` de
`better-sqlite3`. Não inicialize o esquema para observar. O retrato traz
`revision`, `ceiling` e contagens de `producers`, `queued`, `reserved`,
`active` e `uncertain`. A ocupação soma as três últimas. Um único commit
fornece as contagens. A leitura não sonda PIDs, aplica vencimentos,
renova inscrições nem muda a ordem. Um produtor morto ainda sem baixa
conta em `producers`. Uma ação vencida pode continuar registrada como
ativa até a próxima transação do repositório.

Somente a ausência de acordo em banco inicializado retorna `null`.
Dados inconsistentes geram `CAPACITY_STATE_INVALID`. Isso inclui uma
operação sem PID e escopo de execução após a primeira mudança de acordo
ou uma execução sem o resumo do recibo de início. A consulta preserva as
operações antigas da revisão zero e não corrige o banco. Falta de esquema,
conexão fechada ou erro de leitura geram `CAPACITY_UNAVAILABLE`.
A abertura de arquivo inexistente falha no próprio SQLite.
Não use o retrato para autorizar uma operação ou supor que há repouso.

## O que ocupa uma vaga

Uma tentativa HTTP física ou uma ação de ferramenta em execução ocupa uma
vaga. O início e o término no executor delimitam a ocupação. Cada nova
tentativa volta a concorrer. Uma camada que apenas coordena a mesma ação
não entra na conta de novo.

- Enquanto o pai espera pelo filho, só o trabalho ativo do filho conta.
  A espera por permissão, pelo prazo para tentar de novo no provedor e a
  consulta do monitor ficam fora da ocupação.
- Em `occupied`, cada operação aparece uma única vez. Uma reserva ainda sem
  início (`reserved`) bloqueia a vaga para evitar outra admissão. Durante a
  execução é `active`. Se o término for incerto, permanece como `uncertain`.
- Um pedido de cancelamento, a saída do observador ou o vencimento de um
  prazo não comprovam o fim da execução. O host deve conservar a vaga até
  confirmação. O repositório verifica a posse em cada transição.

## Como selecionar

`selectCapacity(snapshot, priorityOrigins)`, em
`src/orchestration/capacity-policy.ts`, recebe um retrato de **um perfil**.
O host constrói os dados. A função não autentica o chamador.

1. Informe em `limit` o teto habilitado e em `occupied` as vagas tomadas,
   cada uma com `id` e `state`. Em `queue` informe pedidos com `id`,
   `origin`, `sequence`, `kind` (`http` ou `tool`) e `eligible` booleano.
   O host atribui a sequência de chegada e propaga a sessão de origem
   até o último descendente. O identificador do filho não vira outra origem.
2. Marque como elegíveis apenas pedidos prontos segundo o host, inclusive
   quanto aos limites locais. Remova cancelados. Passe separadamente em
   `priorityOrigins` as origens prioritárias atestadas pela política local.
   A lista vazia é o padrão. Texto e campos extras do pedido, como
   `priority`, não interferem.
3. Na primeira chamada omita `rotation`. Depois use o valor devolvido na
   decisão anterior. As listas `normal` e `priority` contêm origens em ordem
   de atendimento. O contador `streak` guarda as escolhas prioritárias
   consecutivas, limitado a dois.
4. Uma decisão retorna `selected` com o id de **um** pedido, ou `null` sem
   vaga ou candidato. Uma escolha não autoriza a execução. O repositório
   valida a posse, retira o pedido, registra a reserva e salva a rotação
   na mesma transação. Se a transação falhar, descarte a
   decisão. Reavalie permissões, fila e limites antes de ocupar outra vaga.
5. Reconcilie a rotação também quando houver saída, pausa ou cancelamento,
   mesmo sem vaga. Uma origem sem pedido elegível desaparece. Ao retornar,
   entra na cauda. Sem observar a saída, a política só enxerga continuidade.

A fila comporta até 1.024 pedidos, incluindo inelegíveis. Ao exceder o
limite, a decisão falha com `CAPACITY_QUEUE_FULL`. A rotação e a lista
de prioridades comportam até 1.024 origens cada. Use identificadores opacos
de 1 a 128 caracteres ASCII (`A-Z`, `a-z`, `0-9`, `_`, `.`, `:` ou `-`).
O id de operação deve ser único no conjunto da fila e das vagas ocupadas.
`sequence` vai de zero a `Number.MAX_SAFE_INTEGER`, sem frações. Recuse a
próxima inscrição se a sequência se esgotar. Estado inconsistente, inclusive
origens duplicadas na rotação ou mais vagas tomadas que o teto, gera
`CAPACITY_STATE_INVALID`. Os erros não reproduzem os dados recebidos.

## Limite de espera

Uma oportunidade é a escolha de um pedido para uma vaga livre com trabalho
elegível. Com duas vagas livres há até duas oportunidades sucessivas, cada
uma com nova avaliação. Uma consulta com o teto ocupado não conta. O limite
mede escolhas até o atendimento da **sessão**, incluindo a escolha que a
atende. O tempo de execução de cada ação pode variar sem limite conhecido.

Cada origem oferece só o primeiro pedido elegível por sequência crescente,
com desempate pelo id ASCII em ordem binária. A mesma ordem desempata novas
origens. Em cada classe, quem foi atendido vai para o fim. Entradas e
reentradas ficam atrás de quem já espera. Se uma origem permanece elegível
na posição `N` (a primeira vale 1), bastam até `N` escolhas de sua classe.
Saídas à frente só encurtam a espera.

- **Comum**. Após no máximo duas escolhas prioritárias, a próxima é comum
  se houver demanda. O limite é `3 × N`, mesmo com novas prioridades a
  cada oportunidade.
- **Prioritária**. Enquanto houver demanda prioritária, não há duas escolhas
  comuns seguidas. O limite conservador é `2 × N`.
- **Mudança de classe**. A revogação é imediata, com entrada na cauda comum.
  A promoção de quem já espera na fila comum vale na volta após atendimento.
  Assim a mesma origem continuamente elegível pode mudar de fila no máximo
  uma vez antes de ser atendida. Mesmo alternando a prioridade, a espera
  total fica em até `2 × 1.024 + 3 × 1.024 = 5.120` oportunidades.
  Se a origem deixar de ser elegível, uma nova espera começa na reentrada.

Com uma vaga e três sessões comuns A, B e C com dez, dois e um pedidos,
a ordem começa por A, B, C, A, B e segue com A. Com chegadas prioritárias
contínuas e as três comuns sempre elegíveis, cada uma avança pelo menos
uma vez a cada nove oportunidades.

## Reserva entre processos

Em um perfil gerenciado, use a [entrada do produtor](#entrada-e-saída-de-um-produtor).
O contrato inicial da #1327 continua disponível em perfis sem transição.
Use a conexão do perfil obtida com `openStateForEnvironment` e uma
instância de `CapacityRepository` de `src/state/capacity-repository.ts`
por produtor. Todos os produtores do perfil precisam compartilhar o mesmo
arquivo de estado, o teto, o relógio e a política local de prioridades.

```ts
const repo = new CapacityRepository(connection.database, 2, {
  ttlMs: 30_000,
  priorityOrigins: () => ["sessao-prioritaria"],
});
const ticket = repo.enqueue({ id: "tentativa-1", origin: "sessao-A", kind: "http" });
```

A abertura do repositório estabelece o acordo, inclusive quando recebe
`undefined` para o modo desligado. Nesse modo `enqueue` falha com
`CAPACITY_DISABLED`. O host mantém os controles locais e não usa a fila.
O acordo persiste quando a fila esvazia. Uma divergência na abertura ou
em uma operação recusa o produtor. Chame `repo.close()` após a drenagem.
Após uma transição, uma instância sem raiz vinculada ainda pode executar
recuperação e deve ser fechada também. A inscrição por essa instância
falha com `CAPACITY_ORIGIN_REQUIRED`. O perfil aplica apenas a política
compartilhada nas transações.

| Operação            | Condição e resultado                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enqueue(ação)`     | Inscreve atividade pronta e devolve o ticket. Repetir a mesma ação pelo titular enquanto a inscrição existe devolve a mesma geração, sem renovar o prazo.        |
| `reserve(ticket)`   | Só muda para `reserved` se a política escolher esse pedido e a posse continuar válida. Consultar fora da vez não avança a rotação nem reserva para outra sessão. |
| `start(ticket)`     | Só um retorno `true` permite iniciar aquela tentativa. A transação já confirmou a mudança de `reserved` para `active`. Nova chamada retorna `false`.             |
| `begin(ticket)`     | Alternativa a `start`. Retorna o recibo privado da execução após o mesmo commit de início, ou `null` se recusado.                                                |
| `renew(ticket)`     | Estende o prazo a partir de agora enquanto a inscrição estiver vigente em fila, reservada ou ativa.                                                              |
| `cancel(ticket)`    | Retira da fila ou desfaz uma reserva sem início, inclusive vencida. Recusa atividade já iniciada.                                                                |
| `uncertain(ticket)` | Registra dúvida sobre o fim de uma ação ativa e preserva a vaga.                                                                                                 |
| `complete(ticket)`  | O titular confirma o fim físico de ação ativa ou incerta e devolve a vaga.                                                                                       |
| `status(ticket)`    | Retorna a fase atual, inclusive `queued` para inscritos ainda na fila, ou `null` se a posse não conferir. Observa vencimentos na mesma transação.                |

Guarde o ticket completo. Para reenviar uma inscrição conhecida use
`enqueue(ticket)`, que rejeita uma geração já encerrada. Uma ação **sem**
ticket após a baixa é uma nova solicitação, mesmo se o id for reutilizado.
A geração cresce por perfil e o identificador aleatório da inscrição muda.
O ticket anterior não pode afetar a nova ação. O titular também é aleatório
e privado da instância. Reabrir uma conexão e recriar o repositório não
transfere a posse.

O prazo padrão é 30 segundos, a partir da inscrição ou da última renovação.
`now` permite fornecer um relógio em milissegundos para testes. O banco
registra o maior instante confirmado. Enquanto o relógio estiver atrás
dele, novas inscrições, reservas, inícios e renovações ficam bloqueados.
Uma inscrição vencida fica inelegível e continua contando no limite da
fila. Uma reserva vencida não pode iniciar e continua bloqueando a vaga.
Uma execução vencida passa a incerta na próxima transação. Nenhuma dessas
situações autoriza executar em duplicidade.

O host deve retirar pedidos que deixarem de estar prontos, revalidar os
limites locais antes do início e limitar as tentativas de espera e renovação.
Uma falha do banco interrompe o caminho de admissão. Consulte as
[garantias da transação SQLite](state-sqlite.md#reservas-locais-por-perfil).

### Espera e renovação

`waitForCapacity(repo, ticket, { attempts, intervalMs, signal })` em
`src/orchestration/capacity-wait.ts` aceita um pedido em fila. Tenta reservar
de 1 a 120 vezes. A primeira tentativa é imediata. Antes de cada nova
tentativa, aguarda de 1 a 1.000 ms e renova o pedido. O sinal é opcional.
Aborto, recusa de renovação ou esgotamento de tentativas cancelam o pedido
e devolvem `false`. Erros propagam, inclusive se a própria baixa falhar.
Os tempos de disputa pelo SQLite e de suspensão do processo também
podem alongar a espera. Não há tarefa periódica em segundo plano.

A espera só pode renovar e retirar inscrições na fase `queued`. A fase e a
posse são verificadas na mesma transação de `renewQueued` ou `cancelQueued`.
Se duas esperas começarem para a mesma geração e uma reservar, a outra
sai sem desfazer a reserva nem renovar uma execução já iniciada.

Um retorno `true` entrega uma reserva. Confira de novo cancelamento, prazo,
permissões, sessão e limites locais. Se algo mudou, use `cancel`. Caso
contrário, peça o início uma única vez ao repositório imediatamente antes
do despacho. Só despache após obter autorização. Uma espera no pai que
acaba por timeout não dá ao pai o direito de baixar a ação do executor.

Há até 120 renovações por geração, somadas todas as fases. Se o relógio
regredir durante uma renovação ou o orçamento acabar, aquela inscrição
não pode iniciar depois. Um erro lançado por `renew` impede novos inícios
pela instância inteira, mesmo se o banco voltar. Depois de restabelecer a
conexão, use o titular original para retirar os pedidos e confirmar os
términos pendentes. Crie outra instância para as próximas inscrições.

### Como vincular o executor

O host escolhe o escopo na inscrição. A escolha vale para toda a geração.

- `repo.enqueue(ação)` usa `external`, obrigatório para HTTP e recomendado
  sempre que a operação puder sobreviver ao processo. Inclui ferramentas
  que delegam a um subprocesso, grupo ou serviço.
- `repo.enqueue(ação, "process")` exige uma ferramenta cujo trabalho se
  encerre integralmente com a morte desse processo. Apenas o código local
  confiável pode atestar essa propriedade. Na dúvida, use `external`.
- O reenvio de um ticket preserva o escopo. Reenviar só a ação requer
  repetir o escopo inicial. Uma tentativa de troca falha.

Para trabalho que exige confirmação independente, chame `repo.begin(ticket)`
e entregue o recibo **somente** ao supervisor confiável por canal privado.
O supervisor pode receber o segredo de antemão, mas deve devolver o recibo
para recuperação **somente após** comprovar o fim de todos os efeitos,
inclusive descendentes. A autoridade para atestar o fim físico é desse
supervisor. O repositório verifica o vínculo do recibo com a execução.
Mantenha o recibo fora de argumentos, prompts, logs e do alcance do comando
executado. A referência de recuperação, o PID e o ticket não contêm o segredo.

Com o titular vivo, use `complete` após confirmar a conclusão física.
Use `uncertain` quando a limpeza for inconclusiva, inclusive se o prazo
já venceu. Isso exige confirmação independente se o titular morrer,
mesmo para uma operação originalmente restrita a `process`. O atalho
`start` descarta o recibo. Em uma ação externa, ele só permite a baixa
pelo titular e pode deixar a vaga retida em caso de queda.

### Recuperação pelo operador

Consulte `repo.recovery()` no mesmo perfil, **no mesmo host e espaço de
PIDs**. É uma API local do host, sem comando de CLI nesta etapa. Procure
a geração e a inscrição (`generation`, `tag`). A listagem inclui a fase,
o escopo, a causa registrada, o motivo atual e o próximo passo.

| Motivo             | Próximo passo                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `owner-visible`    | Aguarde a baixa pelo titular. O PID pode estar parado ou ter sido reutilizado.                                  |
| `owner-unverified` | Repita a consulta quando puder conferir o processo. Acesso negado preserva a vaga.                              |
| `owner-gone`       | Use `repo.recover(ref)`. O pedido não iniciou ou o trabalho estava restrito ao processo, sem dúvida de limpeza. |
| `receipt-required` | Obtenha do supervisor a confirmação de conclusão daquela execução e use `repo.recover(ref, recibo)`.            |
| `legacy`           | Solicite a baixa ao titular original. A inscrição anterior à migração carece de evidência de posse recuperável. |

Um retorno `true` confirma a baixa. Volte à fila normal para o próximo
trabalho. Se retornar `false`, consulte novamente. Outra sessão pode ter
feito a baixa, ou a confirmação pode ser insuficiente. A listagem e a
recuperação nunca iniciam trabalho. Se o titular morreu antes de transmitir
o recibo ou se não há confirmação conclusiva, a vaga externa fica retida.
O fim do pai, um grupo aparentemente vazio e o relógio não substituem a
confirmação. Não encerre processos pelo PID nem apague a linha do banco.

## Como aplicar o teto nos executores

Monte o contexto no host, depois de autenticar a sessão e antes de criar
os clientes. Use a origem da sessão raiz em todos os seus descendentes.
O exemplo pressupõe que o host já abriu o repositório e instalou os
handlers locais de coordenação no registro de ferramentas.

```ts
const capacity: CapacityContext = {
  repo,
  origin: producer.origin,
  canStart: () => sessionIsCurrent() && authorized() && localBudgetAvailable(),
  signal: sessionSignal,
  deadlineMs: sessionDeadline,
};
const client = createResponsesClient(credentials, { capacity });
const base = withToolCapacity(registry.dispatch.bind(registry), capacity, registry);
const runtime = new OrchestrationChildRuntime(core, base, capacity);
```

Importe `CapacityContext` de `src/orchestration/capacity-action.ts` e
`withToolCapacity` de `src/tools/capacity.ts`. Sem teto, omita `capacity`.
Sem o contexto, o cliente usa a porta original e `withToolCapacity`
devolve a própria função recebida.

O host fornece `canStart`, uma consulta síncrona sem efeitos. Apenas
`true` autoriza. O contexto admite um `signal` e um `deadlineMs` opcional
em milissegundos desde a época Unix. A ação verifica as condições antes
da inscrição, durante a espera, ao receber a reserva e logo após o
commit de início, antes de despachar. A espera padrão tenta 120 vezes
com intervalo de 250 ms. O host pode passar `wait: { attempts, intervalMs }`
dentro dos limites da [espera](#espera-e-renovação).

### Chamadas de modelo

As opções de `createChatCompletionsClient`, `buildClient` e
`createResponsesClient` aceitam o mesmo contexto. Forneça-o também a
`ClientPool` para as fábricas padrão de outros provedores. Um cliente
auxiliar que reutiliza o cliente principal já participa do teto. Fábricas
personalizadas continuam responsáveis pelos próprios clientes.

Cada `post` usa uma geração nova, inclusive após uma resposta transitória
ou ao repetir uma chamada sem `stream_options`. O cliente conserva a rota,
os cabeçalhos, o tratamento de erros e a medição de uso. A espera antes
da próxima tentativa deixa a vaga disponível. O contexto fica fora dos
argumentos enviados ao provedor.

Em `vision_analyze`, o registro local passa as condições da ferramenta
até o adaptador de modelo pela chave simbólica `localCapacity`. Nenhum
campo JSON pode defini-la. A análise confere a autorização após preparar
a imagem. Os adaptadores de Chat Completions, Anthropic e Responses
repassam as condições por chamada ao cliente, separadas do corpo HTTP.
Cada tentativa combina os vetos da sessão, da ferramenta e do cliente,
inclusive durante a espera em fila. Vale o menor prazo. Uma divergência
de origem ou de repositório falha com `CAPACITY_CONTEXT_CONFLICT`.
Adaptadores personalizados precisam preservar essa chave na chamada
local e aplicar as restrições antes de cada tentativa.

No HTTP nativo a vaga acompanha o encerramento do pedido, inclusive
quando o resultado chega antes do fim da drenagem de um redirecionamento.
No leitor de `fetch`, a baixa espera a conclusão de `reader.cancel()` em
caso de interrupção ou excesso de bytes. O chamador ainda recebe a
interrupção sem aguardar a limpeza. O limite cobre atividade local do
cliente. Ele não mede trabalho que o provedor remoto possa continuar
após a desconexão.

A porta HTTP usada pelo chat revalida a continuidade antes de encaminhar
cada envio e a confirmação de limpeza. Esse comportamento cobre o
cliente da assinatura, Chat Completions e Anthropic. A visão reutiliza o
transporte de modelo, o título e o resumo reutilizam o cliente principal.
As fábricas do pool usam os contratos dos respectivos clientes.

Um host que dispõe de encerramento coordenado fornece
`trackSettlement: shutdown.trackCapacity` no contexto da capacidade.
A promessa inclui a decisão gravada no SQLite, inclusive quando a
operação lógica já voltou ao chamador. O host aguarda os produtores e
clientes, drena as conclusões de capacidade e então libera a posse e
fecha o banco. O prazo do encerramento limita a espera do chamador. A
drenagem continua enquanto houver código usando a posse e o banco.
Uma confirmação rejeitada retém a vaga como incerta. Se a escrita também
falhar, a inscrição ativa continua protegendo a vaga e o diagnóstico
registra as duas causas, `CAPACITY_CLEANUP_UNCONFIRMED` e
`CAPACITY_CLEANUP_FAILED`. Se a retirada da fila lançar, o host sinaliza
a falha de limpeza e mantém o veto, cancelamento, prazo ou esgotamento
que interrompeu a admissão. Os códigos são fixos e preservam a ordem
das demais causas de encerramento. As causas conhecidas até o prazo
constam da resposta. Depois do prazo, cada novo código de capacidade
gera um aviso uma única vez assim que for conhecido, mesmo enquanto
outras conclusões aguardam.

A prova `capacidade-entre-sessoes-http` usa perfis descartáveis e portas
HTTP em loopback. Exercita redirecionamento recusado com resposta aberta,
interrupção do leitor com limpeza pendente, cancelamento antes do envio,
nova tentativa, continuidade e uso sem teto. A integração de admissão
do chat e dos descendentes segue na #1351. O dashboard, o WebSocket, o
cron e a ativação por perfil seguem na #1330. A prova cobre a rota da
assinatura com credenciais fictícias e deixa autenticação e geração de
imagem fora do seu alcance.

Uma porta personalizada deve encerrar o trabalho físico ao cumprir ou
rejeitar sua promessa. Se a limpeza puder continuar, registre a promessa
de limpeza antes do retorno pelo segundo argumento de
`post(request, trackCleanup?)`. Adaptadores precisam repassar esse
argumento ao delegar.

### Ferramentas e coordenação

Passe o despacho protegido em `baseDispatch` ao construir o núcleo dos
filhos e ao construir o runtime do fluxo. O sinal do filho, o prazo de
`callTool` e a instalação vigente do sandbox se somam às condições da
sessão. A [#1428](https://github.com/marcelusfernandes/lohra-ts/issues/1428)
separa inscrição, reserva e ingresso na composição. A espera antecede as
camadas intermediárias de permissão. Elas julgam a chamada uma vez e podem
recusá-la enquanto a vaga ainda está reservada. O despacho original entregue
a `composeToolCapacity` é o ponto de entrada no executor. Ali o runtime
revalida os sinais do despacho e do último encaminhamento, o prazo,
a geração do registro e a decisão do host. A conferência acontece antes e
depois do commit de início. Um veto até esse ponto baixa a inscrição sem
chamar o executor. Quando o registro confiável desconhece o nome
encaminhado, a chamada termina sem ingresso e a reserva é baixada. A
resposta padrão vem do próprio registro, sem entregar a recusa ao
adaptador ou enfileirar a consulta. A ausência de declaração usa esse
mesmo caminho seguro para adaptadores diretos e filas.

Para manter uma recusa personalizada, o host declara o contrato interno
na composição, com o registro confiável. Um adaptador que consulta o
mesmo registro na cadeia assíncrona da chamada usa
`refusal: { mode: "direct" }`. Ele recebe o nome, o mesmo objeto de
argumentos e a aridade original. A composição não deduz o modo pela
assinatura do adaptador.

Um consumidor de fila usa `refusal: { mode: "queue", format? }`. O
executor da fila recebe apenas chamadas aceitas. Sem `format`, o
registro devolve a recusa padrão. Um formatador separado recebe o
nome e os argumentos do pedido. Se precisar consultar o registro por
uma fila local, captura `registry.captureDispatch()` ao montar cada
item e entrega a função capturada fora dos dados. O consumidor usa
a função com os dados originais ou copiados por spread, `structuredClone`
ou JSON. A recusa permanece vinculada à consulta após troca de geração,
cancelamento, prazo ou retorno do formatador. Uma fila que encaminha
só nome e dados pode continuar executando ações aceitas. Para formatar
uma recusa, ela precisa preservar a função capturada.

A migração interna é declarar o modo onde a recusa já é personalizada.
As composições seguintes herdam a declaração. A passagem sem contexto
de capacidade mantém o despacho original. Uma chamada válida
independente pode usar o mesmo nome e os mesmos dados.

O runtime mantém o limite da fila para formatações pendentes. Na
saturação, o registro devolve a recusa padrão. Antes do ingresso, o
sinal externo, o sinal encaminhado pela última camada e o prazo são
acompanhados até a resposta definitiva. Um cancelamento retira a
reserva enquanto a camada ou o formatador aguarda, inclusive após
o formato devolver sua parte da resposta. Se a espera ainda estiver
aberta no vencimento, tanto o retorno normal quanto a falha entregam
`CAPACITY_DEADLINE`, mesmo que o timer ainda não tenha rodado. Uma
falha recebida antes do prazo chega ao chamador com a causa original.
A baixa ocorre uma única vez. Se falhar durante o cancelamento, o
chamador recebe o cancelamento, a vaga segue protegida e o host
recebe um aviso fixo.

Se uma camada voltar a encaminhar a ação após a interrupção, a
fronteira recusa o ingresso. O veto dessa própria admissão já é
explicado pelo resultado da espera, inclusive quando a camada
apenas repassa o mesmo erro. Uma falha tardia independente do
formatador ou da camada gera um aviso de código fixo uma vez,
inclusive se outra verificação usar a mesma mensagem do veto.
O aviso preserva o prazo vencido ou o cancelamento já entregue.
Depois do ingresso, a conclusão física é responsável pela baixa
da vaga.

O host pode instalar no
despacho original a confirmação de intenções exigida pelo executor.
As camadas que apenas conferem permissões devem repassar a chamada e deixar
que o despacho original efetive a ação. A composição usa uma única vaga
mesmo quando recebe uma função já protegida, e o encaminhamento ao executor
só pode acontecer uma vez por chamada.

`composeToolCapacity` aceita `observe(event)` na guarda local. A porta
recebe o identificador aleatório da chamada, a categoria fixa de ferramenta
ou coordenador e as transições de fila, reserva, ingresso e conclusão.
Coordenadores só publicam ingresso e conclusão. A conclusão indica veto,
cancelamento, falha, sucesso ou encerramento incerto. Os eventos não carregam
nome de ferramenta, origem, registro de capacidade, argumentos, caminhos,
resultados ou erros. A porta entrega os eventos da chamada em ordem,
depois da decisão de ingresso, para que uma notificação de fila não consuma
o prazo que ela descreve. São até quatro notificações por chamada.
Um retorno assíncrono do observador não é aguardado, e sua falha gera um
aviso fixo. O observador roda no mesmo processo: trabalho síncrono demorado
pode atrasar outras chamadas. Use a porta para registrar sinais locais.
A porta tem uma única inscrição por composição. A guarda de uma camada pode
usar a porta herdada ou fornecer uma substituta. A observação destina-se a
instrumentação local e não faz parte do histórico persistido ou do Watch.

O terceiro argumento de `withToolCapacity` é o registro local confiável
do próprio despacho. Forneça-o **após** instalar as ferramentas e os
coordenadores. Uma troca de geração exige nova composição. O host atesta
a implementação desses handlers ao fornecer o registro. Sem ele, todos
os nomes contam como ações. Os pares de nome e conjunto local reconhecidos
em `coordinates` permitem ao pai aguardar ou observar sem tomar a vaga
do filho. Por exemplo, `workflow_audit` aguarda a drenagem da trilha e
lê os eventos locais mesmo quando a única vaga está ocupada. A análise
de visão conta apenas as tentativas HTTP. Um nome parecido, outra família
de ferramentas ou campos nos argumentos não concedem isenção.

A promessa do despacho original deve acompanhar seu executor até o fim.
Prazos e abortos do chamador, inclusive quando uma camada deixa de aguardar,
deixam a operação ativa até a conclusão. Falhas de
limpeza do supervisor do terminal e rejeição da limpeza HTTP deixam a
operação incerta. Uma limpeza pendente mantém a vaga ocupada. A conexão
SQLite precisa permanecer aberta até a baixa. Uma ação externa usa
`start` e a confirmação do titular. Se ele morrer antes de confirmar,
valem as [restrições de recuperação](#recuperação-pelo-operador).

As falhas locais usam códigos fixos como `CAPACITY_DENIED`,
`CAPACITY_WAIT_EXHAUSTED`, `CAPACITY_DEADLINE` e
`CAPACITY_COORDINATOR_FAILED`. Uma falha de baixa gera
`CAPACITY_CLEANUP_FAILED`. Quando o erro de baixa chega ao chamador, ele próprio informa a falha.
Se o resultado da camada externa não carregar esse erro, um aviso local
`CAPACITY_CLEANUP_FAILED` é emitido uma vez e a baixa não é repetida.
Uma limpeza inconclusiva mantém seu aviso `CAPACITY_CLEANUP_UNCONFIRMED`. O host deve investigar a inscrição
retida antes de encerrar o perfil.

## Provas

Execute `npm run prova -- capacidade-entre-sessoes-politica` para verificar
a política em memória. Execute `npm run prova -- capacidade-entre-sessoes-reservas`
para exercitar dois processos com SQLite compartilhado, relógio controlado
e três sessões. Uma barreira por arquivo libera os concorrentes. Cada
processo escreve o início e o fim da atividade em arquivos externos, com
timestamp monotônico. A prova calcula o pico pelos intervalos e verifica
a ordem sob prioridades, a saída da fila, a queda dentro da transação e
a reabertura do banco. A atividade medida é a da fixture local. Nenhum
cliente de modelo participa desta prova.

Execute `npm run prova -- capacidade-entre-sessoes-recuperacao` em macOS
ou Linux. A prova pausa um processo descartável com SIGSTOP além do prazo
e usa SIGCONT para verificar a retomada. Exercita morte em fila, após
reserva e durante trabalho local. Um executor em grupo separado continua
após o SIGKILL do coordenador. Arquivos testemunham o início, o fim e
o efeito da sessão concorrente. Dois processos disputam a baixa do mesmo
recibo. A reutilização de PID e o erro EPERM são simulados. A prova não
suspende a máquina.

Execute `npm run prova -- capacidade-entre-sessoes-acoes` para verificar
as 24 disputas entre esperas, o atendimento com uma vaga, o veto em fila
e a ocupação após timeout ou aborto. Um servidor HTTP local registra
início e fim de cada pedido da rota Responses e segura o último byte.
As demais rotas usam portas controladas. A prova inclui vetos após a
checagem de arquivos no sandbox, cancelamento da visão em fila e entre
tentativas e consulta ao registro de auditoria com a única vaga ocupada.
Dois filhos usam o runtime real
e leem um arquivo temporário com respostas de modelo simuladas. A prova
não consome créditos de provedor nem ativa um perfil da CLI.

Execute `npm run prova -- capacidade-entre-sessoes-perfil` para exercitar
a mudança sob concorrência de dois processos com barreira, a retomada
após morte, a migração, a observação em conexão somente leitura e a mesma
ordem de execução com e sem consulta. A prova mede 256 consultas com um
pedido em fila e verifica o limite de produtores separadamente. Ela usa
bancos descartáveis e a API do host. Não habilita a CLI nem mede a
drenagem dos executores da aplicação.

A prova `entrada-na-ferramenta` usa barreiras determinísticas e um perfil
descartável de uma vaga. Conta os ingressos no executor, as reservas e as
baixas de forma independente. Compara o comportamento com e sem observação
e cobre veto, nome ausente, cancelamento ou prazo durante uma conferência
pendente, geração trocada e encerramento incerto. Compara a entrada sob um
prazo menor que o tempo de um observador síncrono. A prova
usa executores locais de teste. Chat, descendentes, Watch e ativação pelo
operador seguem nas entregas de integração.
