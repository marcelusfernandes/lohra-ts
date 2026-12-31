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
   `lohra chat --json --session "$SESSAO" "Confira o que já foi entregue"`
   no diretório original. Só o chat decide se pode retomar a sessão.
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

O modelo recebe uma orientação de leitura no pedido de retomada. A orientação
não contém o caminho, os dados nem o identificador da pendência. O operador
pode indicar o caminho no pedido se o modelo precisar consultar o conteúdo.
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

## Resposta truncada com ferramentas

Quando o transporte informa `length` junto com chamadas de ferramenta,
o chat rejeita o lote inteiro antes de qualquer despacho, mesmo que os
argumentos pareçam completos. O comando sai com código 1, `completed: false`
e `stop_reason: "length"`. O JSON conserva o consumo e os resultados
anteriores. As chamadas do lote truncado não seguem para o histórico
nem para o pedido seguinte. Se houve uma operação anterior, o recibo
continua pendente. Uma resposta truncada sem ferramentas mantém a saída
parcial de texto.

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

## Verificação

`npm run prova -- consultar-pendencias` testa a descoberta antes e depois de
`SIGKILL`, a retomada pelo ID encontrado e a saída da sessão da lista.

`npm run prova -- retomada-segura` exercita a CLI, derruba um processo
de chat após uma escrita e verifica a retomada. Também testa concorrência,
falhas de persistência, cancelamento, truncamento, repetição pelo modelo,
alteração do destino, isolamento e confirmação explícita. Consulte os
[avisos de falha](chat-falha-parcial.md) e [dados de cancelamento](chat-cancelado-efeitos.md).
