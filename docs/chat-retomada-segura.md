# Recuperar um chat interrompido sem repetir efeitos

Se a resposta do chat falhar depois de uma operação, guarde o `session_id`.
Use o mesmo perfil e o mesmo diretório. Na retomada, o Lohra confere o que
consegue demonstrar sobre o destino antes de permitir ações.

```sh
lohra chat --json --session "$SESSAO" "Confira o que já foi entregue"
```

## Quando a queda deixou a saída vazia

Se o processo morreu antes de imprimir o ID, consulte o perfil usado no chat.
Em um perfil nomeado, acrescente `--profile NOME` a **todos** os comandos,
inclusive à retomada e à eventual confirmação.

```sh
lohra doctor --pending-effects
lohra doctor --pending-effects --json
```

```json
{ "pending_effects": [{ "session_id": "exemplo", "active": false }], "truncated": false }
```

1. Identifique a sessão pelo contexto local. A consulta mostra até 100 IDs
   em ordem lexicográfica. `truncated: true` indica que há outras pendências.
   Evite escolher a primeira por padrão. A lista diminui após cada resolução.
2. Com `active: true`, o dono pode estar ativo. Aguarde e consulte novamente.
   Um PID reutilizado ou uma sondagem inconclusiva também produzem esse valor.
   `active: false` indica que não foi detectado um dono ativo no instante
   da consulta. A tarefa continua pendente e outros processos podem estar
   em andamento.
3. Confira se o processo anterior terminou. Use o `session_id` escolhido em
   `lohra chat --json --session "$SESSAO" "continue"` no diretório original.
   Se o turno usava `--verify contrato.json`, repita a opção com o mesmo
   contrato. Só o chat decide se pode retomar a sessão.
   Em caso de dúvida, mantenha a pendência e confira o estado externo.

A consulta local dispensa provedor e ferramentas. O SQLite abre o banco
somente para leitura e inclui os registros confirmados no WAL, mesmo após
`SIGKILL`. Para coordenar leitores e escritores, o SQLite pode criar ou
atualizar o índice compartilhado `state.db-shm` e criar um `state.db-wal`
vazio. O comando não cria o banco, migra tabelas, valida recibos nem aceita
pendências. Um perfil sem banco ou um esquema antigo sem a tabela retorna
uma lista vazia. Falhas de leitura e dados inválidos detectados na consulta
resultam em saída com erro e código diferente de zero. Uma lista vazia
não comprova que uma entrega foi concluída.

Em caso de erro, a consulta escreve em stderr apenas um código. Com
`--json`, também devolve `{"error":"..."}` em stdout. Argumentos, valores do
perfil e caminhos ficam fora dessas mensagens.

| Código de erro                      | Saída | Ação sugerida                                               |
| ----------------------------------- | ----- | ----------------------------------------------------------- |
| `PENDING_EFFECTS_INVALID_ARGUMENTS` | 2     | Confira as opções em `lohra doctor --help`.                 |
| `PENDING_EFFECTS_INVALID_PROFILE`   | 2     | Confira `--profile` (ou `--p`) e o perfil no ambiente.      |
| `PENDING_EFFECTS_ENV_READ_FAILED`   | 1     | Confira o diretório base e o acesso ao arquivo de ambiente. |
| `PENDING_EFFECTS_READ_FAILED`       | 2     | Confira o acesso ao banco e a integridade do esquema.       |
| `PENDING_EFFECTS_INVALID_STATE`     | 2     | Preserve o banco e investigue as inconsistências locais.    |

## Como interpretar a retomada

O campo opcional `recovery` do JSON descreve a proteção da retomada. Leia
também `error`, `completed` e os resultados em `tool_calls`.

| Resultado                       | Interpretação                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Campo ausente                   | O comando não reportou recuperação. Confira o erro em caso de falha.                                                               |
| `{"status":"pending","id":"…"}` | Alguma operação pode ter surtido efeito. A sessão mantém a proteção.                                                               |
| `{"status":"reconciled"}`       | O arquivo da escrita anterior ainda corresponde ao recibo local. A retomada terminou sem nova mutação pelas ferramentas do modelo. |
| `{"status":"acknowledged"}`     | O operador confirmou a resolução de uma pendência. Não houve turno de chat.                                                        |

## Uma escrita de arquivo

Depois de uma única chamada confirmada de `write_file`, o Lohra pode comparar
os bytes esperados com o arquivo real. Se o arquivo continua íntegro, o turno
de recuperação permite ao modelo ler somente esse destino com o mesmo caminho.
Se o provedor solicitar novamente a escrita idêntica, a ferramenta devolve
`suppressed: true` e `verified: true` sem gravar outra vez.

Se a [intenção privada](#intenção-privada-de-uma-escrita-no-estado-local)
estiver vigente, o modelo recebe também o pedido original. Pode bastar
dizer `continue`, inclusive quando o destino consta apenas do pedido
interrompido. A orientação de leitura não revela o caminho do recibo,
o conteúdo do contrato nem o identificador da pendência. Se o pedido
não estiver disponível ou não identificar o arquivo, informe o caminho.

A verificação do host independe da leitura solicitada pelo modelo. Um pedido
de outra operação ou uma leitura com falha ou truncamento interrompe esse
turno. O bloqueio permanece. Se houver trabalho novo, solicite-o em outro
turno após a reconciliação. Os candidatos de memória de turnos anteriores
permanecem na caixa local. A curadoria só pode publicar notas permanentes
no próximo turno normal bem-sucedido.

A conferência usa um arquivo regular de até 1 MiB, sem múltiplos links
físicos ou link simbólico no destino final, e caminho de até 4.096 unidades
UTF-16 sem componente `..`. Compara o SHA-256 dos bytes, inclusive BOM,
e uma impressão formada pelo caminho real, dispositivo, inode e tempos de
modificação e mudança de metadados. O host confere a identidade do arquivo
aberto e do caminho, revalida antes de gravar o turno e volta a conferir
antes de liberar a sessão. A comprovação vale para esses instantes. Um
arquivo correto em bytes ainda pode conter um cálculo errado.

Uma escrita interrompida com um contrato de cálculo completo pode ser
confirmada sem novo turno de chat pelo comando
[`lohra supervise run`](supervisao-local-mac.md#confirmar-um-resultado-local).
A opção exige habilitação e consentimento explícito para aquela entrega.

## Retomar uma releitura

Se o [contrato de arquivo](aceite-chat.md#exigir-também-a-releitura) já
incluía `"reread": true` quando a escrita foi reservada, mantenha os mesmos
bytes do contrato e o mesmo diretório. Use o ID encontrado no diagnóstico.

```sh
lohra chat --json --session "$SESSAO" --verify contrato.json "continue"
```

O chat confere o arquivo antes da primeira chamada ao provedor. A permissão
continua restrita à leitura do destino confirmado. O host separa as provas.

- `receipt.proof: "reconciled"` confirma o arquivo da escrita interrompida.
- `receipt.reread: "verified"` confirma que o modelo chamou `read_file`
  e a ferramenta devolveu todos os bytes da mesma versão, inclusive BOM.
- Para aceitar o turno, confira também código zero, `completed: true`,
  `error: null`, `delivery_status: "validated"` e `recovery.status: "reconciled"`.
  Outras instruções em texto livre ainda precisam de avaliação.

Se o modelo apenas afirmar que leu ou repetir a escrita suprimida, o chat
retorna `CHAT_VERIFY_MISSING_REREAD`, `receipt.reread: "pending"` e
`recovery.status: "pending"`. Uma leitura truncada, uma operação proibida
ou uma resposta cortada por `length` também deixam a proteção ativa.
A tentativa falha antes de confirmar o histórico e conserva o pedido
enquanto ele estiver válido. Repita o comando. Se necessário, inclua no
texto a instrução de reler o caminho original. Cada tentativa precisa
obter sua própria leitura completa.

O recibo local guarda um indicador da exigência de releitura, sem incluir
o pedido ou o conteúdo do arquivo. Mesmo após descartar a intenção, o chat
mantém a pendência se você omitir o contrato. Se a intenção expirou,
está ausente ou já foi consumida por um commit antes de uma queda, a
retomada desse recibo requer [conferência manual](#operações-incertas).
Também não é possível acrescentar `reread` a um recibo antigo.

## Resposta truncada com ferramentas

Quando o transporte informa `length` junto com chamadas de ferramenta,
o chat rejeita o lote inteiro antes de qualquer despacho, mesmo que os
argumentos pareçam completos. O comando sai com código 1, `completed: false`
e `stop_reason: "length"`. O JSON conserva o consumo e os resultados
anteriores. As chamadas do lote truncado não seguem para o histórico
nem para o pedido seguinte. Se houve uma operação anterior, o recibo
continua pendente. Uma resposta truncada sem ferramentas mantém a saída
parcial de texto, exceto com `"reread": true`. Nesse caso, o chat descarta
o texto parcial e devolve `output: null` para preservar a intenção e
impedir que a tentativa incompleta entre no histórico.

Com releitura obrigatória, um corte, um veto no despacho ou uma rejeição
da verificação conserva o consumo medido do turno em `usage_total`.
Quando o provedor informa o consumo, o chat soma as chamadas, os tokens
e o custo disponível à sessão sob a mesma posse, sem aceitar a entrega.
Confira o acumulado em `session`. Se faltar posse ou falhar o registro,
o chat informa o erro e conserva as medições do turno no JSON.

Essa decisão depende do sinal de truncamento que o transporte entrega
ao chat. Se o adaptador já classificou a resposta como `tool_calls` e
omitiu o corte, o chat não consegue reconstruir a causa.

Ao exigir [aceite do arquivo](aceite-chat.md), repita `--verify contrato.json`
junto com `--session`. O host exige o mesmo destino e reaplica o critério
deste pedido aos bytes conciliados. A confirmação de uma pendência com
`--ack-effects` continua sendo uma operação separada e não pode receber
`--verify`.

## Operações incertas

Com `CHAT_EFFECT_UNCERTAIN`, a retomada sai com erro e não envia o pedido
ao modelo. É o caminho para um arquivo ausente, alterado ou suspeito,
um despacho sem recibo confirmado, mais de uma operação com possíveis
efeitos ou uma ferramenta opaca, inclusive `terminal`, MCP e delegação.
Mesmo um comando com código de saída zero pode ter mudado um serviço externo.

1. Confira o estado externo e as operações já concluídas. Verifique também
   se ainda há processos ou tarefas em andamento. Enquanto houver dúvida,
   mantenha a pendência.
2. Depois de resolver, copie o identificador de `recovery.id` ou do aviso
   local em stderr e confirme apenas essa pendência.

```sh
lohra chat --json --session "$SESSAO" --ack-effects "$PENDENCIA" "resolvido"
```

Esse comando local exige o argumento de texto do chat e o ignora. A saída
com código zero, `completed: false`, `api_calls: 0` e `tool_calls: []` confirma
somente o registro da decisão. Não há avaliação da tarefa, chamada ao modelo,
carregamento de MCP nem repetição da ferramenta nessa operação. Aguarde um
novo pedido para prosseguir. Um identificador incorreto, já consumido ou
de outra sessão falha. Instruções em texto e `--yolo` não liberam a proteção.

## Persistência e limites

- A proteção cobre o turno pai de `chat` e de `runChat` com o mesmo banco
  SQLite local. Os protocolos internos de dashboard, servidor, filhos e
  workflows continuam independentes. Outra sessão não herda essa proteção.
- Antes de despachar uma operação com possíveis efeitos, o processo registra
  a pendência em `chat_effects`. As consultas locais reconhecidas são
  `read_file`, `skill_view`, `session_search`, `workflow_status`,
  `workflow_list`, `workflow_notices`, `workflow_templates` e
  `workflow_leaf_read`. As demais passam pela barreira, inclusive consultas
  que podem atualizar caches ou descarregar gravações.
- O banco local guarda a posse do turno, o PID, o identificador da pendência
  e, quando disponível, o caminho local e as impressões da escrita. O recibo
  não armazena o conteúdo. Mensagens e resultados de ferramentas continuam
  sujeitos às políticas normais de histórico e saída do chat.
- A posse é exclusiva por sessão. Transações SQLite e a conferência do dono
  impedem a liberação por um processo concorrente. `CHAT_SESSION_BUSY`
  indica que o dono ainda pode estar ativo. Só a ausência confirmada do
  PID permite assumir uma posse abandonada. Um PID reutilizado pode adiar
  a retomada. Use o banco em um único host e espaço de PIDs.
- Uma interrupção após reservar e antes de gravar o recibo deixa a operação
  incerta, inclusive se nenhuma escrita chegou ao disco. Queda após o
  registro do recibo permite nova conferência. Uma falha de persistência,
  cancelamento ou resposta truncada conserva a proteção. A comprovação
  depende da integridade do banco e do host. Não edite o banco manualmente.
- O recibo não garante execução única em outros serviços ou impede alterações
  externas após a verificação. O provedor pode retornar texto incompleto
  mesmo após a escrita correta. Avalie separadamente os critérios da tarefa.

## Intenção privada de uma escrita no estado local

Quando o primeiro efeito do chat pai é `write_file`, sem contrato ou com
contrato de arquivo, o Lohra reserva a pendência e o pedido original antes
de chamar a ferramenta. Leituras locais e propostas recusadas antes do
despacho não contam como efeitos. O contrato de comando e as operações
opacas seguem pela reserva geral. Um segundo efeito invalida a intenção e
o recibo anteriores, ainda que reutilize a mesma pendência.

A reserva usa `ChatEffects.reserveWrite` sob posse da sessão, em uma única
transação de `chat_effects`. A versão 1 guarda os IDs da sessão e da
pendência, o instante da reserva, o pedido exato e a raiz física com a
impressão do caminho real, dispositivo e inode do diretório. Não acrescenta
orientações internas, credenciais do provedor, raciocínio, respostas do
modelo ou corpo do contrato. O SHA-256 usa os mesmos bytes do contrato
lidos na abertura do turno, inclusive espaços e quebras de linha. Sem
contrato, a identidade é `null`.

A reserva declara `["write_file"]` ou, com `"reread": true`,
`["write_file", "read_file"]`. O chat não deduz obrigações de palavras
do pedido. `reconciled` confirma o arquivo. O campo `completed` descreve
o turno atual e não certifica que o objetivo anterior foi cumprido.
Sem a opção de releitura, `delivery_status: "validated"` comprova apenas
a entrega do arquivo.

O limite é de 16 KiB para o pedido, 4.096 bytes para cada caminho de
diretório e 128 KiB para o registro serializado, em UTF-8. Erro de
validação ou de armazenamento, posse perdida ou troca da raiz detectada
antes do despacho impedem a chamada. O chat confere de novo a posse e a
intenção após a transação. Se a reserva já ficou gravada, a ausência de
recibo exige conferência manual até quando os bytes parecem corretos.

Na retomada de uma intenção vigente, use o mesmo diretório físico e
repita o mesmo contrato de arquivo, se havia um. Trocar a raiz, mudar
até um byte do contrato ou acrescentar ou omitir `--verify` impede
conciliar a intenção e preserva a pendência. Um contrato inválido pode
ser recusado antes da consulta à sessão. A conferência compara instantes
específicos e depende da integridade do host e do banco local.

O pedido recuperado entra uma vez em cada requisição do turno ao
provedor, no contexto temporário da mensagem de usuário. Fica separado
dos avisos internos e não altera o prompt de sistema. Se o próprio texto
de continuação já contém o pedido literal, o chat dispensa a cópia extra.
O provedor escolhido para a retomada recebe esse contexto. Escolha um
provedor autorizado a processar o pedido original.

Antes de cada chamada do turno, de cada envio HTTP ao modelo e de
confirmar o histórico, o chat revalida a intenção recuperada, a posse, a
raiz, o contrato e o arquivo. Isso inclui uma repetição após erro 503 e
a nova tentativa sem `stream_options`. O cliente só repete o envio se
a autorização continuar válida. A renovação de login da assinatura
acontece antes da retomada e não recebe o pedido.

Se o prazo vencer entre tentativas ou algum desses dados mudar, o chat
barra o novo envio do pedido e mantém a pendência. As chamadas anteriores
continuam no consumo e as ferramentas concluídas continuam em `tool_calls`.
Cada chamada ao modelo conta uma vez em `api_calls`, mesmo se o cliente
precisar repetir o envio HTTP. Uma nova retomada com intenção já expirada
fica limitada à conferência pelo recibo.

Somente o dono vigente pode consultar `readIntent(id)` para aquela pendência.
A adoção após morte do processo preserva a reserva. O perfil determina o
arquivo de banco. A migração adiciona duas colunas anuláveis e mantém os
registros antigos, inclusive os recibos. O resultado de `claim()` continua
separado da intenção.

| Estado de `readIntent` | Significado                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `absent`               | Sem intenção registrada, inclusive em bancos antigos ou após outro efeito.                                              |
| `pending`              | Pedido disponível. Só o recibo permite distinguir uma escrita a conferir de uma reserva incerta.                        |
| `expired`              | O prazo venceu e a cópia privada foi descartada.                                                                        |
| `committed`            | O histórico foi gravado e a cópia privada descartada na mesma transação, mesmo se o processo morreu antes da liberação. |

Nenhum desses estados autoriza repetir um efeito ou comprova aceite.
A pendência e o recibo continuam protegidos até a liberação com sucesso ou
a confirmação explícita da resolução, que removem a linha. Uma falha antes
do commit conserva a intenção. A validade é de 24 horas a partir da reserva
pelo relógio do host, sem renovação. O descarte por expiração ocorre na
próxima aquisição ou leitura da intenção nessa sessão. Sem novo acesso a
cópia pode continuar no banco. A expiração nunca libera a posse.
Para recibos sem obrigação de releitura, após expiração, commit ou na
ausência de intenção em sessões antigas, o recibo íntegro ainda permite
a reconciliação limitada à leitura. O host pode verificar o arquivo contra
um contrato simples apresentado agora, sem atribuir esse contrato à tarefa
interrompida.

Se o processo morrer após o commit e antes da liberação, quando a
reconciliação for possível, o chat usa o histórico confirmado. O modelo recebe o aviso de que o turno já foi
gravado e não deve ser refeito. A cópia privada não entra no recibo,
histórico, índice de busca, diagnóstico nem avisos persistentes.

Desde a reserva de escrita no turno original e durante a recuperação de
uma intenção vigente, o chat omite o texto livre de falhas do provedor.
Uma mensagem remota pode reproduzir até um trecho do pedido e ficar
no aviso persistente depois da expiração. O erro local
`CHAT_EFFECT_PROVIDER_FAILED` informa a categoria e, quando disponíveis,
o status HTTP e um código de rede ou cota reconhecido. Os
[avisos de operações parciais](chat-falha-parcial.md) continuam disponíveis
até a confirmação do histórico. A proteção não remove avisos antigos
gravados por versões anteriores.

O campo `input` do JSON e o registro da mensagem de usuário no histórico
conservam o texto enviado no turno atual. A resposta do modelo e os
resultados de ferramentas seguem as regras normais do chat e podem citar
o pedido. Proteja o perfil local e suas cópias de segurança. O texto
autorizado pode conter dados sensíveis e fica em claro no SQLite. O
descarte é lógico e não garante apagar bytes residuais do banco, do WAL
ou de backups.

## Verificação

`npm run prova -- retomada-curta-mac` interrompe a CLI com `SIGKILL`,
descobre a sessão pelo `doctor` e testa uma tentativa sem leitura seguida
de uma retomada com e sem pista. Conta as leituras da ferramenta e as
gravações reais, confere bytes e identidade e inspeciona a intenção e o
histórico. Também cobre a ordem dos lotes, cortes e recibos antigos.

`npm run prova -- retomada-intencao-unica` interrompe a CLI com `SIGKILL`
após o recibo ou o commit, descobre a sessão pelo `doctor` e compara as
requisições ao provedor local com o histórico. Confere a retomada curta
e com pista, a contagem de escritas, a identidade, os tempos e os bytes
do arquivo. Também testa recibos antigos, expiração durante o turno e
um erro HTTP que devolve o pedido. Simula a renovação de login e os
envios de Chat Completions, Anthropic Messages e Responses, inclusive
a repetição permitida e o bloqueio por expiração ou troca de contrato.

`npm run prova -- intencao-antes-do-efeito` interrompe processos reais
da CLI com `SIGKILL` antes e depois da reserva, depois da gravação no
destino, após o recibo e entre o commit e a liberação. Conta as escritas
no arquivo, confere bytes, identidade e tempos antes e depois da retomada
e examina a pendência, o histórico e o diagnóstico. Também cobre perda de
posse, falhas de armazenamento, troca da raiz e do contrato, expiração e
resolução manual.

`npm run prova -- intencao-sob-posse` cobre a migração, o isolamento, a
expiração, a privacidade e a disputa após `SIGKILL` na reserva, no recibo e
entre o commit e a liberação. Exercita também falhas da transação e a
limpeza ao resolver a pendência.

`npm run prova -- consultar-pendencias` testa a descoberta antes e depois de
`SIGKILL`, a retomada pelo ID encontrado e a saída da sessão da lista.

`npm run prova -- retomada-segura` exercita a CLI, derruba um processo
de chat após uma escrita e verifica a retomada. Também testa concorrência,
falhas de persistência, cancelamento, truncamento, repetição pelo modelo,
alteração do destino, isolamento e confirmação explícita. Consulte os
[avisos de falha](chat-falha-parcial.md) e [dados de cancelamento](chat-cancelado-efeitos.md).
