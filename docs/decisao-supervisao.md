# Decisão do operador sobre supervisão local

A decisão fica no banco de estado do perfil. Cada registro vale para uma
sessão e uma tarefa, identificada pela pendência local do chat. O registro
serve à supervisão futura. A #1286 oferece consulta e comandos explícitos
do operador. A #1396 contabiliza tentativas e consumo. A #1287 integra a
execução supervisionada.

A instalação do esquema acrescenta a tabela de decisões, inicialmente
vazia. Um perfil antigo começa sem consentimento e mantém seu histórico,
recibos e pendências. A consulta abre o banco em modo somente leitura e
consulta o WAL vigente. Um perfil ausente continua ausente. Ao gravar, a
rotina espera um banco existente cujo esquema já tenha sido instalado
pelo mecanismo normal de estado.

A identidade do perfil combina o dispositivo e o inode da pasta e do
banco. No macOS, considera também as datas de criação. Configurações
diferentes que abrem o mesmo banco na mesma pasta compartilham decisão
e revisão, inclusive grafias equivalentes no volume. Uma cópia, uma
substituição do arquivo ou sua mudança para outra pasta física começa
sem o consentimento do perfil original.

A abertura usa a pasta física e confere a identidade do banco e da
pasta imediatamente antes e depois de conectar. Mudanças nos metadados
da pasta nesse intervalo tornam a identificação inconclusiva. O caminho
principal informado pelo SQLite e o caminho solicitado precisam apontar
para o mesmo banco e a mesma pasta observados. A rotina verifica de novo
essas identidades antes de devolver a consulta ou confirmar a transação.
Nesse último passo, o WAL e o SHM podem ter sido criados normalmente.
A biblioteca SQLite expõe o caminho principal, e a evidência disponível
combina esse caminho com as observações do sistema de arquivos.
Quando a identificação falha, a consulta ou gravação retorna
`CHAT_SUPERVISION_STATE`. Nenhuma habilitação é retornada, e uma escrita
iniciada é desfeita junto com a mudança de posse. A decisão persistida
permanece válida quando a identidade volta a ser confirmada. O caminho
manual continua disponível de forma independente.

## Contrato interno

`readChatSupervisionDecision(environment, target)` recebe o perfil já
resolvido pelo chamador. O alvo tem `sessionId`, `taskId` (o ID da
pendência), `cwd` e `contractDigest` (SHA-256 dos bytes atuais do
contrato ou `null` quando inexiste). A consulta retorna `absent`,
`enabled`, `paused`, `cancelled`, `revoked` ou `blocked`.
Uma decisão existente tem uma revisão opaca. Uma habilitação válida inclui
os três limites aprovados. `blocked` informa `evidence` ou `expired` e
conserva a revisão para que o operador possa mudar a decisão. Uma falha
no banco retorna `CHAT_SUPERVISION_STATE`, inclusive na consulta.

`recordChatSupervisionDecision(environment, target, change)` recebe uma
ação explícita e a revisão que o operador consultou. Use
`expectedRevision: null` para a primeira decisão. Uma revisão já
substituída resulta em `CHAT_SUPERVISION_STALE`. Um cancelamento é
definitivo para aquele ID de tarefa. Para habilitar após uma pausa ou
revogação, o operador precisa usar a revisão vigente, a prova da tarefa
e limites novos. Pausa, cancelamento e revogação de uma decisão existente
continuam disponíveis se a prova tiver expirado ou a pendência tiver
desaparecido. Na primeira decisão, uma negativa requer a pendência
correspondente. Uma sessão que tem um dono ativo ou cuja morte é
inconclusiva mantém a proteção e responde `CHAT_SESSION_BUSY`.

`enable` exige os limites abaixo, todos inteiros positivos
representáveis com precisão no JavaScript.

- `deadlineMs` é o prazo futuro absoluto, pelo relógio do host.
- `maxRestarts` é o total de reinícios aprovados para a tarefa.
- `maxTokens` é o teto aprovado de tokens da tarefa.

A prova aceita uma intenção de escrita vigente do chat local, em sessão
principal, com recibo verificável de um arquivo na mesma raiz física. As
obrigações de releitura, quando presentes, precisam coincidir entre a
intenção e o recibo. Recibos compostos, vetados ou sem intenção íntegra
continuam sujeitos à verificação apropriada. A raiz combina caminho
resolvido, dispositivo e inode. A decisão guarda uma impressão da
intenção e do recibo e uma identidade do perfil físico. Outra pendência,
prova modificada, arquivo trocado, raiz substituída ou contrato diferente
impedem reaproveitar o consentimento. O chamador da #1286 deve fornecer
o resumo do contrato que conferiu e verificar as permissões e as
condições de execução na hora de agir.

O SQLite grava a decisão sob a mesma posse usada pelo chat manual. A
revisão, a gravação e a liberação da posse fazem parte da mesma
transação. Uma falha desfaz a transação inteira. A leitura fornece
uma fotografia da decisão. A #1396 deve revalidá-la junto da posse,
da elegibilidade e do saldo corrente. Limites são tetos da tarefa.
Uma nova revisão mantém a necessidade de considerar o consumo acumulado.

O registro guarda os identificadores da sessão e da pendência, a revisão,
o estado e, se houver adesão, a impressão e os limites. A saída comunica
estado e revisão com os limites aplicáveis. O pedido, o caminho, o recibo
e o corpo do contrato permanecem fora dessa saída. A decisão de supervisão
e a confirmação manual de um efeito incerto são operações distintas. A
decisão local termina no registro e não aciona modelo, ferramenta ou
reenvio.

## Verificação

`npm run prova -- decisao-supervisao` usa perfis e arquivos descartáveis.
A prova inclui vencedores concorrentes com revisão compartilhada, dono
vivo e morto, leitura por processo independente e uma barreira que mata
o processo escritor depois da mudança SQL e antes do commit. Também
confere falha no banco, perdas de evidência, perfis antigos, permanência
da decisão e preservação dos registros do chat. Processos separados abrem
o mesmo banco pelo perfil nomeado, pela pasta direta e por uma segunda
grafia ou um alias da pasta. A prova confere posse ocupada, recusa da
revisão antiga e cancelamento definitivo pelos dois acessos. Também
exercita cópia, substituição na mesma pasta e mudança do banco entre
pastas físicas, sempre com os bancos fechados. A reabertura da decisão
é conferida com WAL ativo e sem WAL ou SHM preexistente. Dublês de
metadados conferem recusa quando a identidade fica indisponível ou
diverge na abertura, e o rollback quando a confirmação falha na
transação. Esses ensaios observam o caminho informado pelo SQLite e os
metadados do sistema de arquivos. O descritor interno da conexão fica
fora da observação.
