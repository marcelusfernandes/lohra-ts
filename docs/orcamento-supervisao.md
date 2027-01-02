# Orçamento durável da supervisão do chat

A #1396 registra tentativas para a futura supervisão optativa do Mac. Cada
saldo pertence ao banco físico do perfil, à sessão principal e à pendência
específica do chat. A revisão da decisão autoriza uma tentativa sob os
limites vigentes. Trocar a revisão conserva a dívida da tarefa. Uma consulta
só observa a decisão e o orçamento. O chat manual continua usando os
próprios caminhos de recuperação, consumo e confirmação de efeitos.

## Operações internas

- `readChatSupervisionBudget` lê o saldo e a decisão em uma fotografia do
  banco. Mostra quantas tentativas já foram reservadas, quantas continuam
  abertas e a parte conhecida do consumo e do custo. Uma consulta com saldo
  disponível não concede posse.
- `reserveChatSupervisionAttempt` recebe a revisão do consentimento e um
  limite positivo de tokens para a tentativa. Em uma transação, vincula a
  reserva à posse real do `ChatEffects`, à pendência atual e à revisão
  habilitada. A operação confere o perfil, a sessão, o contrato atual, a
  raiz, o recibo e o saldo. Uma transação recusada não cria tentativa.
  Quando a reserva confirma, a tentativa já ocupa uma vaga do limite de
  reinícios, inclusive se o processo cair antes da partida.
- `start()` marca a partida de forma durável e devolve o limite de tokens,
  o prazo e a conexão da posse que o próprio `ChatEffects` adquiriu. Uma
  tentativa só pode abrir a partida uma vez. O fluxo futuro deve usar
  essa mesma conexão e posse, sem fazer novo `claim`.
- `revalidate()` verifica novamente a decisão, a posse, o prazo, a prova
  e o saldo, inclusive depois de esperar. A autorização original pode ser
  pausada, revogada ou cancelada pelo operador enquanto sua própria
  tentativa tem a posse da sessão. A retirada exige a revisão vigente.
  Ela é atômica em relação à partida e à baixa, preserva a posse e a
  pendência, e não permite habilitar outra tarefa nessa sessão ocupada.
- `settle()` registra o resultado e a medição agregada da tentativa.
  Quando há consumo provado, a baixa e o incremento dos contadores
  da sessão são atômicos. Vencimento, prova que mudou, pausa, revogação e
  cancelamento impedem aceitar a entrega. Com a posse e o banco ainda
  confirmados, a mesma baixa conserva o consumo conhecido. Se a decisão
  estiver indisponível, a entrega fica recusada. Se o próprio banco ou
  a posse não puderem ser confirmados, a baixa falha e a tentativa
  continua bloqueando autorização automática.
- `close()` libera a posse e fecha a conexão, preservando a pendência e
  a tentativa. A #1287 deverá concluir o efeito pelo caminho normal
  do chat quando a entrega for aceita, usando a mesma posse e conexão.
  Se o caminho normal já executou `release`, com sucesso ou falha, o
  fechamento usa a confirmação local gravada junto com essa liberação.
  Ele continua funcionando se outro responsável já tiver assumido a
  sessão. Um rollback também desfaz a confirmação da liberação, então
  `close()` ainda deve liberar a posse original. Perda real de posse
  continua sendo informada e preserva o responsável que assumiu.

O alvo contém `sessionId`, `taskId`, `cwd` e uma função síncrona `observe`.
Ela deve conferir novamente o contrato e o contexto na hora de observar.
Devolve `contractDigest` e, se houve vínculo de contexto na autorização,
`contextIdentity`. Uma observação ausente ou divergente é insuficiente.

O retorno de `settle()` informa se a entrega foi aceita e se essa chamada
gravou medição. Uma repetição idêntica nunca grava consumo nem histórico
pela segunda vez. Após uma baixa sem medição, a medição que
chegar enquanto a posse ainda for confirmada pode ser contabilizada uma
vez, mantendo a decisão sobre a entrega. Uma medição diferente de outra
já gravada exige solução fora deste registro. O chamador pode fornecer
um callback síncrono para gravar o resultado aceito na mesma conexão.
O callback roda em um ponto de salvamento após a baixa do consumo.
Nessa gravação, `lease.commit` mantém a intenção legível até a confirmação.
Ao retornar do callback, a baixa confere de novo a decisão, o prazo,
a posse, a raiz, o arquivo, o recibo e o contexto do contrato. Só depois
uma gravação válida pode marcar a intenção como consumida. Mudança na
prova, falha no callback, prazo vencido ou alteração de contadores
desfazem o histórico proposto e conservam a medição comprovada uma vez.
O callback deve retornar `undefined`. A #1287 deverá adaptar a
persistência normal de histórico a esse contrato, preservando a
configuração original da conexão. A operação não executa rede ou ferramentas.

## Limites e valores desconhecidos

O prazo é absoluto e exclusivo. No instante exato do prazo, a tentativa
já não pode começar ou entregar. Os limites de reinícios e tokens vêm da
decisão explícita do operador. A soma do consumo anterior e do limite
da nova tentativa pode chegar exatamente ao teto; acima dele, a tentativa
é recusada. Se a medição real exceder a reserva, a despesa é registrada e
o resultado é recusado. A #1287 terá de fazer o transporte e os controles
do chat respeitarem a cota durante a execução.

A medida de tokens soma entrada, saída, leitura e gravação de cache.
Tokens de raciocínio seguem no contador normal da sessão, como detalhe da
saída, sem serem somados de novo ao teto. Um resultado informa quantas
chamadas ocorreram e quantas declararam uso. Uma tentativa iniciada com
medição parcial ou ausente mantém a lacuna explícita. Um saldo que contém
essa lacuna impede outra reserva automática. Há uma distinção entre
desconhecido e zero medido. Quando a própria posse ainda confirma que a
partida não ocorreu e registra a desistência, só a vaga de reinício
continua debitada. Perder a posse, cair ou esperar não atesta desistência.

Preço ausente continua desconhecido. A consulta mostra a soma dos preços
conhecidos, ou `null` se não houver nenhum, e quantas tentativas têm preço
incompleto. A decisão da #1286 impõe teto de tokens, por isso um preço
ausente por si só não impede uma tentativa com consumo conhecido. A mesma
medição atualiza os contadores normais da sessão. A tabela de tentativas
contém identificadores, revisão, posse, medidas e resultado, inclusive a
distinção persistida entre resposta concluída e entrega aceita. Pedido,
recibo, contrato, caminhos e respostas do modelo não fazem parte da tabela.

## Prova local

`npm run prova -- orcamento-supervisao` usa perfis e processos descartáveis.
A prova compara duas tentativas concorrentes e releituras independentes,
derruba processos antes da partida e entre a gravação em SQLite e o commit
e exercita perda de posse, falta de medição, preço desconhecido, falha de
registro, troca de revisão, prazo e retirada do consentimento. A prova
confere a liberação confirmada e revertida, a posse posterior, a troca
do arquivo por outro processo e a mudança de contrato ou contexto durante
o callback de histórico. Os ensaios usam um relógio controlado e uma
entrega de arquivo sintética. A saída
compara o orçamento e os contadores normais da sessão. Executar a
supervisão real, organizar esperas, aplicar limites ao transporte e
encerrar o efeito reclamado são responsabilidades da #1287.
