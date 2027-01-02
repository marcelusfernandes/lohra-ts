# Revisão independente de uma entrega local

Um parecer pode concordar ou discordar do teste obrigatório. O host guarda os
dois resultados separados. Por exemplo, se o controle reproduzir uma regressão
e o revisor aprovar a mudança, `mandatory` continua `failed`. Se o revisor acusar
uma regressão depois de uma correção comprovada, o achado fica como hipótese.

A [função interna reviewTask](../src/review/task-review.ts) recebe uma autorização
do host e uma função de revisão. Não inicia uma chamada a um provedor, não abre
permissões e não ativa revisão automática no chat. O [comparador no Mac](aceite-candidato.md)
continua responsável por executar o único comando autorizado. A revisão de
tarefas é independente das regras de integração de PRs deste repositório.

## Quem escolhe o material

O host confiável escolhe o pedido, o destino, o filho, o recibo, a referência,
o comando e os controles. Não copie esses valores da resposta do autor. Use um
checkout local dedicado, sem escritores concorrentes. O diretório de trabalho
do processo deve ser a raiz física da origem durante toda a chamada.

O exemplo supõe um workflow local concluído, com um único arquivo obrigatório
de um agente. O host obteve o identificador da execução e o checksum do recibo
validado de uma fonte confiável. A função `readEffects` deve verificar o estado
efetivo a cada consulta. Só `settled` indica que não há efeito em aberto.

```ts
const result = await reviewTask(
  {
    request: "Confira se o editor preserva a causa da falha.",
    path: "src/editor.mjs",
    node: "a",
    runId,
    checksum,
    reference,
    comparison,
    readRun: () => store.repository.getRunState(runId),
    effects: readEffects,
    timeoutMs: 5000,
  },
  reviewer,
);
```

- `comparison` segue [a autorização de M06](aceite-candidato.md#comparar-duas-versões-no-mac).
  Informe o mesmo SHA em `reference` e em `comparison.reference`. O escopo tem
  exatamente dois arquivos, a entrega e o programa de controle. O programa
  precisa ser idêntico no commit, no índice e na candidata.
- `readRun` relê a linha do workflow no banco local. Exigem-se execução
  completa, entrega validada, estado de recuperação coletado, recibo do
  segmento vigente e vínculo com o objetivo, o material, o critério e o destino.
  Os argumentos originais precisam estar legíveis como objeto JSON dentro dos
  limites usados para a identidade da retomada. Argumentos ausentes ou inválidos
  impedem o envio e invalidam um parecer se detectados na conferência posterior.
  A identidade física atual e o SHA-256 da cópia precisam corresponder ao recibo.
  O checksum detecta divergência. A confiança na autorização e no banco local
  é responsabilidade do host.
- `effects` pode indicar também `pending` ou `uncertain`. Ambos impedem a revisão.
  O controle incompleto, inconclusivo ou sem prova válida também impede o envio.
- `timeoutMs` limita a espera pela função de revisão, de 1 a 60.000 ms. Os limites
  do inventário e de cada comando são os de `comparison`. O cancelamento vem
  de `comparison.signal`. O adaptador deve respeitar o sinal recebido e
  interromper seu trabalho. Uma função síncrona que bloqueie o processo pode
  atrasar a observação do prazo.

## O que o revisor recebe

O host chama `reviewer(view, signal)` uma vez. A [visão](../src/review/task-contract.ts)
é imutável. Contém o pedido aprovado (`request`), o caminho relativo (`path`),
um identificador para esta rodada e versão (`version`) e as linhas removidas
e adicionadas (`before`, `after`). Cada item tem `line`, contado de 1 na respectiva
versão, e `text`. O algoritmo retira a subsequência comum das duas listas de
linhas. A observação traz um identificador opaco (`observation.id`) e informa
se o resultado funcional mudou entre as versões (`observation.changed`).

O host não envia o programa de controle, as respostas esperadas, o veredito,
os caminhos de trabalho, o histórico, o ambiente, o recibo do filho nem
a razão privada do cancelamento. A função injetada é um adaptador confiável.
O adaptador descrito abaixo trata todo o material como dados, inclusive
instruções que apareçam no código.

Aceitam-se arquivos de texto UTF-8 de até 16 KiB e 512 linhas por versão, com
quebras LF e mesmo modo. O pedido tem até 2.048 bytes e a visão completa em
JSON tem até 16 KiB. O host recusa excesso em vez de cortar o material. Não
há suporte a remoção pura ou mudança só de fim de linha. Os filtros recusam
controles de texto inesperados, padrões de caminho absoluto e reprodução
literal dos gabaritos. Autorize somente pedidos e mudanças que possam ser
compartilhados. Esses filtros não identificam todo segredo ou representação
codificada que alguém possa incluir no texto.

## Como responder e interpretar a prova

O adaptador devolve um objeto, de imediato ou por promessa. Antes de converter
texto recebido em objeto, deve rejeitar respostas truncadas ou ambíguas,
inclusive chaves repetidas. Para aprovar ou indicar material insuficiente,
devolva apenas `version` e `decision`, com `approve` ou `insufficient`. Para
apresentar um achado, use o formato abaixo.

```ts
const change = view.after[0];
return {
  version: view.version,
  decision: "finding",
  path: view.path,
  line: change.line,
  severity: "high",
  description: "A candidata deixou de preservar a causa do erro.",
  evidence: {
    observation: view.observation.id,
    quote: change.text,
    claim: "regression",
  },
};
```

A linha precisa constar das adições e ser citada integralmente. A severidade
aceita `low`, `medium`, `high` ou `critical`. A descrição tem até 2.048 bytes,
a citação até 4.096 e o parecer até 8.192 em JSON. Campos adicionais, comandos,
acessores e evidência ausente invalidam a resposta. Nada apresentado pelo
revisor é executado.

| Afirmação    | O que a comparação precisa demonstrar para `reproduced`        |
| ------------ | -------------------------------------------------------------- |
| `regression` | Referência correta e candidata com o defeito conhecido         |
| `failure`    | Candidata com o defeito conhecido, inclusive se ele já existia |
| `other`      | Permanece como hipótese                                        |

Mesmo em `reproduced`, a prova confirma apenas a afirmação estruturada sobre
o controle. A explicação livre, a severidade e a relação causal com uma linha
não são demonstradas pelo teste.

O resultado mínimo separa `verdict` de M06, `mandatory` (`passed`, `failed` ou
`unverified`), `opinion` e `finding` (`reproduced`, `hypothesis`, `none` ou
`insufficient`). `reason` registra a recusa sem texto privado e `cleanupFailed`
distingue falha de limpeza. O host verifica a prova antes e depois do parecer.
Se a entrega, a autorização ou a prova perderem validade, descarta a opinião.
Cada par de objetos de autorização e comparação é de uso único. Uma nova
rodada exige nova autorização e produz um identificador diferente.

O host tenta limpar as cópias em todos os caminhos. `cleanupFailed` também indica
falha de limpeza comunicada pelo supervisor durante o controle da referência ou
da candidata. Nesse caso, a prova fica inconclusiva mesmo quando as cópias são
removidas com sucesso. Se houver cancelamento simultâneo, o resultado indica
`cancelled`, sem parecer e com `mandatory: "unverified"`. O aviso continua
presente se o supervisor não confirmou o encerramento. O cancelamento com
encerramento confirmado segue sem esse aviso.

O resultado registra uma observação histórica. O módulo
não persiste a visão ou a descrição e não emite permissão para usar o arquivo
mais tarde.

## Usar a assinatura Codex no Mac

A integração interna usa [`createCodexReviewRoute` e `createIsolatedReview`](../src/orchestration/review-isolated.ts).
O host verifica `resolveAuthRoute(home)` e fornece a credencial retornada pelo
resolvedor existente para o modelo que autorizou. O adaptador aceita apenas o
endereço da assinatura Codex previsto no Lohra. Se a assinatura estiver
indisponível, passe `null`. O host informa uma função `canSend` síncrona que
confirma a autorização vigente, inclusive imediatamente antes do envio.
Qualquer resposta diferente de `true` bloqueia o pedido. O prazo local começa
na entrada da revisão e inclui as duas consultas ao host. Como são síncronas,
o prazo é conferido assim que cada consulta retorna. Se vencer na primeira,
a revisão recusa antes da reserva. Se vencer na consulta final, libera a
reserva antes da tentativa. Nos dois casos o saldo de chamadas e rodadas é
preservado.

Quando `reviewTask` solicita o parecer, o prazo dessa solicitação também vale.
O adaptador usa o menor prazo entre a solicitação, a tentativa local e a conta
compartilhada. As consultas síncronas respeitam esse prazo antes da reserva e do
envio, mesmo quando a consulta impede o aviso do temporizador. O prazo acompanha
o sinal interno e o cancelamento continua sem repassar a razão privada.

```ts
const budget = new ReviewBudget(limits, authorSpend);
const route = createCodexReviewRoute(model, credentials);
const attempt = createIsolatedReview({ route, budget, canSend, timeoutMs: 15_000 });
const result = await reviewTask(taskAuthorization, attempt.reviewer);
const transportOutcome = await attempt.settled();
const account = budget.snapshot();
```

O adaptador cria um cliente Responses novo por tentativa e o fecha, inclusive
em falha. Envia um pedido sem ferramentas, com `store: false`, sem histórico,
com apenas instruções fixas e a visão da prova. Uma chamada corresponde a uma
única tentativa HTTP, inclusive em erro transitório, sem fallback nem
redirecionamento. O Lohra mantém o conteúdo em memória durante a revisão e
descarta texto incompleto, recusas e pedidos de ferramentas. A configuração
`store: false` é enviada ao provedor e não audita sua retenção operacional.

O adaptador entrega uma opinião válida apenas à função que valida a #1374.
`outcome()` indica o estado quando houve retorno. `settled()` permite aguardar
o fechamento quando a comparação retornou antes da revisão, por exemplo após
cancelamento. Ambas expõem somente códigos de resultado, o indicador de
envio e o aviso de limpeza incerta. Se a comparação não chegou a iniciar a
revisão, `settled()` devolve `null`. Uma revisão adicional exige outro adaptador
de uso único e uma autorização para nova rodada no mesmo orçamento.

## Orçamento compartilhado

O host cria um [`ReviewBudget`](../src/review/budget-isolated.ts) por tarefa.
O saldo inicial inclui chamadas, rodadas, tokens medidos, custo estimado e
contagem de tentativas sem medição ou sem preço. O prazo é absoluto, em
milissegundos desde a época Unix, e inclui o tempo do autor. Se o autor
ainda pode enviar, ele usa a mesma conta com `reserve(quote)` antes de admitir
uma ação, `send()` imediatamente antes do envio físico e `finish(measurement)`
ao saber o consumo. Use `rounds: 0` para outra ação da mesma rodada do autor e
`rounds: 1` ao abrir uma rodada nova. O revisor reserva uma chamada e uma rodada.
Uma reserva liberada antes de `send()` não consome chamada ou rodada. O host
precisa compartilhar a conta em memória, inclusive entre revisões concorrentes
e a atividade do autor. A conta não coordena processos diferentes.

| Limite             | O que o host pode exigir                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chamadas e rodadas | Limite aplicado na reserva e antes da tentativa HTTP                                                                                                                 |
| Simultaneidade     | Reserva de vaga até confirmar encerramento. Uma vaga com encerramento incerto continua ocupada.                                                                      |
| Prazo              | Veto antes de enviar e cancelamento do pedido no menor prazo entre solicitação, tentativa local e conta. A gestão local da limpeza pode levar mais 500 ms.           |
| Tokens             | Limite de admissão com estimativa, seguido de medição do provedor quando disponível. A assinatura não fornece teto verificável de tokens gerados por esta interface. |
| Custo              | Estimativa equivalente à API quando a tabela do Lohra tem preço. A franquia restante e o preço efetivo da assinatura são desconhecidos.                              |

Os tokens estimados na admissão usam os bytes do pedido como aproximação, com
margem fixa de entrada e saída. O provedor pode consumir mais ou omitir a
medição. A conta acrescenta o uso medido mesmo quando uma tentativa falha ou
um parecer é descartado. Após uma queda com `Content-Length` ou um corte pelo
limite de 128 KiB da resposta, a revisão contabiliza uma medição terminal
válida e inteiramente recebida dentro do limite. Isso inclui um evento que
termina no trecho permitido do bloco que excedeu o limite. Um evento sem
delimitador até o limite fica sem medição. A tentativa continua com falha de
transporte e o texto recebido é descartado. Tokens do cache fazem parte da
entrada medida e tokens de raciocínio fazem parte da saída medida. A estimativa
de custo usa os preços vigentes na tabela do Lohra, em milionésimos de dólar, com
arredondamento para cima por chamada. Sem preço ou sem medição, a conta
preserva os totais conhecidos e registra a lacuna. Lacunas anteriores ou
reservas sem estimativa impedem nova admissão sob um limite estimado afetado.
Escolher `mode: "required"` para tokens ou custo recusa a chamada antes do
envio. Sob um limite estimado, se a medição revelar excesso ou estiver
indisponível, a tentativa não fornece parecer. Fechar a conexão local não
confirma o encerramento da geração no provedor nem o consumo final.

## Saldo durável da tarefa

A #1433 criou o [registro em SQLite](../src/state/review-budget.ts) que o
host usa para as tarefas com revisão solicitada. A conta acompanha o identificador estável
da tarefa no fluxo. O host usa um identificador opaco de 32 dígitos hexadecimais
para a tarefa, compartilhado entre processos, candidatas e versões da prova.
A primeira inicialização fixa o prazo absoluto, os limites e o total anterior
do autor. Para retomar a conta, o host consulta o saldo da mesma tarefa ou
repete a inicialização com os mesmos valores. Cada tarefa tem uma conta própria.

Cada escrita exige a posse vigente do fluxo, com o mesmo titular e geração.
O banco arbitra as reservas em uma única transação. Autor e revisor usam os
mesmos limites de chamadas, rodadas, prazo, simultaneidade, tokens e custo.
O host usa as seguintes operações em ordem:

1. `reserve` separa uma vaga e as estimativas. Se a tentativa for recusada
   antes da admissão, `refuse` libera a reserva sem cobrar chamada ou rodada.
2. `send` confere novamente o prazo e o saldo e grava o débito antes de o
   executor iniciar o envio. Uma nova execução da mesma reserva é recusada.
3. `confirmSend` registra evidência de envio. `recordMeasurement` conserva
   totais confirmados pelo provedor assim que chegam, inclusive quando só uma
   das medidas está disponível.
4. `settle` registra conclusão, falha ou cancelamento e confirma se a vaga
   pode ser liberada. Repetir uma confirmação compatível preserva um único
   débito. `measuredDenial(scope, owner)` verifica o teto após a medição e
   registra o menor teto do fluxo sob a posse vigente.

Uma queda antes da admissão permite recuperar a vaga na próxima geração.
Depois da admissão, a tentativa mantém a chamada, a rodada e a vaga até
confirmação. Uma queda entre a gravação e o envio físico pode cobrar uma
tentativa de forma conservadora. Se a confirmação do encerramento se perder,
a conta conserva o que foi medido e bloqueia novas admissões da tarefa.
Um processo com posse vencida recebe recusa mesmo ao tentar concluir uma
reserva. O prazo limita novas admissões e o host continua responsável por
interromper a operação externa e registrar o que souber sobre o término.

O débito de tokens soma o histórico do fluxo, o gasto medido do autor e o do
revisor. A conta considera uma única vez cada parcela cuja sobreposição o host
possa comprovar. A grandeza `workflowTokenDebit` mostra o maior total observado
entre a linha do fluxo e os custos de etapas já existentes. Cada parcela legada
de entrada e saída é validada antes da soma. `aggregateTokenDebit` é o débito
da tarefa. `workflowAggregateTokenDebit` acrescenta ao histórico comum os
gastos de todas as tarefas do mesmo fluxo, descontando sobreposições
comprovadas. O teto do fluxo considera esse débito e as estimativas das
reservas em aberto. A confirmação de envio confere os dois tetos novamente.
Outros fluxos e os limites individuais de chamadas, rodadas, simultaneidade,
prazo, tokens e custo têm seus próprios contadores.

As operações sob posse vigente conservam na base o maior histórico e o menor
teto observado no fluxo. `measuredDenial` também valida titular e geração,
inclusive quando o resultado é uma recusa. Outra tarefa ou outro titular
do mesmo fluxo recupera esses limites ao reabrir o banco. `snapshot` é uma
consulta sem escrita. Para confirmar a verificação após a medição antes de
aceitar um parecer, o host usa `measuredDenial` com a posse atual.

Na primeira chamada a `initialize(scope, owner, limits, author, sharedOpeningTokens)`,
o host informa quantos tokens dos dois históricos de abertura correspondem ao
mesmo trabalho. O valor é zero por padrão, está limitado aos dois totais e fica
fixo na conta. A migração de uma conta antiga também parte de zero. A integração do host abre a conta antes do trabalho e acompanha cada tentativa
do autor desde a reserva. Assim, a conciliação dessa entrada não precisa
estimar a sobreposição de totais históricos.

Depois de o gasto confirmado de uma reserva do autor aparecer no contador
cumulativo do fluxo, o host chama
`confirmWorkflowAccounting(scope, owner, reservationId, accountedThrough)`.
`accountedThrough` é o total de tokens do fluxo até o fim da parcela daquela
reserva. Se uma reserva mediu 20 tokens e a parcela foi do token 31 ao 50,
o host informa 50. O intervalo precisa começar depois da abertura da conta e
estar contido no total persistido. Uma transação sob a posse vigente registra
o vínculo. Repetir o mesmo vínculo mantém o débito, e intervalos sobrepostos
são recusados inclusive entre tarefas do mesmo fluxo.

O host usa a origem do gasto para atestar o intervalo. Dois montantes iguais
não autorizam o desconto. Se faltar o vínculo ou houver interrupção antes do
registro, o saldo soma os débitos até que o titular vigente possa confirmar a
mesma reserva com a evidência de origem. Um vínculo gravado continua válido
após reiniciar. Essa conciliação cobre apenas tokens. Os tetos estimados, as
reservas e os limites obrigatórios seguem as condições da conta isolada
descritas acima.

O registro armazena identificadores, geração da posse, limites, estimativas,
medições e os estados da tentativa.

## Compor a revisão no host do fluxo

A integração interna da #1435 está em
[`reviewWorkflowDelivery`](../src/workflow/review-task.ts). A escolha do
operador na CLI e seu ensaio de ponta a ponta pertencem à #1436.

1. Depois de adquirir a posse e antes de gravar a execução pela primeira vez,
   o host que recebeu a solicitação de revisão cria e inicializa a
   [conta](../src/workflow/review-account.ts) para o nó. A chave depende do
   identificador do fluxo e do nó. O recibo, a versão examinada e a troca de
   titular não reiniciam seus limites. Na retomada o host reabre a mesma conta.
   Uma execução com registros anteriores precisa de uma conta já existente.
2. O host admite as chamadas do autor pela conta e anota envio, medição e
   encerramento com a mesma reserva. Ao lançar tokens medidos também no
   contador do fluxo, o host usa `recordAuthorWorkflowDebit` com a escrita
   correspondente na mesma conexão SQLite. A transação confirma a reserva, o
   avanço exato do contador e que a mesma parcela não foi usada antes.
   Repetir a operação confirmada não executa a escrita novamente. A mera
   coincidência entre valores já presentes no fluxo não comprova uma
   sobreposição. Sem o vínculo o saldo conserva as duas parcelas.
3. Para a revisão, o host informa a autorização da tarefa, o estado atual dos
   efeitos, a rota e a consulta de autorização. A entrega vem do banco da
   própria conta. O resultado do autor não fornece o pedido autorizado, a
   referência, o controle, a rota ou a leitura do banco. A função entrega
   ao revisor somente a visão definida no contrato anterior e usa o saldo
   durável para reservar e confirmar o envio. Uso conhecido é registrado
   antes de aguardar o fechamento quando já está disponível. A conta conserva
   uma tentativa com encerramento incerto e preserva a medição disponível.
4. O host chama `assess()` quando for usar o resultado. A função reconfere
   a autorização, o recibo, o estado dos efeitos, o prazo, a última tentativa
   iniciada sob a posse vigente, o saldo e o vínculo físico da prova com a
   origem e o índice. Essa conferência continua possível após apagar as cópias.
   A admissão do envio registra, na mesma transação, uma ordem crescente por
   tarefa. Reservas sem envio preservam a precedência do parecer vigente.
   Uma autoria ou revisão iniciada depois invalida um parecer anterior.
   Respostas e confirmações podem chegar em outra ordem sem trocar a
   precedência. Se uma tentativa anterior ainda estiver em curso quando a
   última revisão concluir, o host aguarda o encerramento antes de usar o
   parecer. Uma nova leitura reconfere a mesma prova e o saldo.
   Um parecer antigo sem ordem atestada fica inelegível após a migração,
   com seus débitos mantidos. Uma nova tentativa admitida ganha ordem
   comprovada e continua sob o saldo existente.
   `verified` exige aprovação válida, prova obrigatória aprovada e
   encerramento confirmado. Um achado comprovado e uma hipótese continuam
   distintos. A hipótese ou a insuficiência mantém a entrega sem verificação.
   A aprovação do revisor nunca transforma teste falho em sucesso.

O host lê `proof`, o código em `limitation`, o aviso em `cleanupFailed` e o
saldo com medições conhecidas e suas lacunas. O resultado da entrega normal
continua disponível, inclusive sem pedido de revisão. Nesse caso o host não
abre conta nem inicia revisão. A resposta e a visão privada não são gravadas
no banco. O parecer é mantido em memória durante a execução e não pode ser
reaplicado a partir de um resultado histórico. O cancelamento não libera ação
nem resolve uma confirmação de encerramento incerta.

## Reproduzir

Rode `npm run prova -- contrato-revisor` no Mac. O teste cria repositórios
descartáveis, usa o workflow local e o supervisor reais e injeta uma função
controlada no lugar do transporte. Exercita a inversão de pareceres, troca de
arquivo, reutilização, cancelamento e recusa de material sem chamar um modelo.
Também simula argumentos ilegíveis antes e depois do parecer e falha de limpeza
do supervisor, isolada ou simultânea ao cancelamento, em ambos os lados da
comparação. Fora do Mac rodam apenas os controles portáveis.

Rode `npm run prova -- revisor-isolado` para executar também os cenários do
transporte efêmero, incluindo o corpo visto por um servidor local, a última
vaga do autor, o prazo local e externo nas duas consultas de autorização,
medição antes de falha mesmo com resposta acima do limite, ausência de preço,
cancelamento e fechamento incerto. O ensaio da assinatura no Mac usa a função interna
com uma visão inteiramente fictícia e registra somente o resultado e a conta.

Rode `npm run prova -- saldo-da-revisao` para conferir a persistência em banco
descartável. A prova usa processos reais e um executor local que registra os
envios em arquivo separado. Ela disputa a última chamada, fecha à força o
executor nos intervalos entre reserva, admissão, envio, medição e conclusão,
e reabre a base sob outra geração do fluxo.

Rode `npm run prova -- parecer-da-tarefa` no Mac para testar a composição com
duas candidatas na mesma conta, reabertura do banco, controle obrigatório,
retomada sem saldo, troca durante o parecer, autorização revogada, índice
alterado após limpeza e cancelamento com medição confirmada e encerramento
incerto. A comparação usa arquivos descartáveis e o revisor é controlado. A
prova compara as chamadas observadas e os dados persistidos, sem usar o
transporte real da assinatura.

A mesma prova admite envios em ordem alternada entre duas conexões, reabre
o banco antes das confirmações e varia a ordem em que elas chegam. Também
confere reservas recusadas ou sem envio, uma tarefa independente e a
reabertura de uma base anterior com os débitos preservados.
