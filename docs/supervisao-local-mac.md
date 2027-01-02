# Consentimento para supervisão local no Mac

Use o perfil e o diretório da tarefa original. Se precisar identificar a sessão
após uma queda, consulte `lohra doctor --pending-effects`. Em seguida, consulte
a sessão específica:

```sh
lohra supervise status --session "$SESSAO"
```

Se o chat começou com `--verify contrato.json`, use a mesma opção no diagnóstico
e na habilitação. Acrescente `--profile NOME` a todos os comandos de um perfil
nomeado. Use `--json` se quiser ler referências e revisões em um script local.

| Disponibilidade | O que a consulta observou                                                         |
| --------------- | --------------------------------------------------------------------------------- |
| `absent`        | Nenhuma pendência selecionada. Uma decisão anterior ainda pode aparecer.          |
| `active`        | Um processo responde pelo PID da posse, mesmo antes do primeiro efeito.           |
| `eligible`      | Há prova local de uma escrita verificável e nenhum dono ativo foi detectado.      |
| `opaque`        | O tipo de pendência exige outra forma de conferência.                             |
| `inconclusive`  | Posse, evidência, contrato ou condições locais insuficientes para confirmar.      |
| `read_failed`   | A consulta falhou. O JSON inclui um código de erro e a saída é diferente de zero. |

O diagnóstico é uma fotografia. A disponibilidade e a decisão do operador
aparecem separadamente. Uma tarefa elegível ainda pode estar sem consentimento,
pausada, cancelada ou revogada. Um perfil antigo começa sem consentimento e
precisa passar pela abertura normal do Lohra antes de aceitar uma decisão.
A consulta da sessão observa a posse mesmo antes de existir uma pendência.
Uma consulta explícita com `--task` mostra a tarefa selecionada e sua decisão.
A atividade de outra tarefa na mesma sessão não muda esse histórico.

O diagnóstico consolida em memória uma cópia consistente do banco e do
WAL presente. Mantém a identidade do perfil de origem e lê os commits já
visíveis, inclusive durante um checkpoint parcial. O SQLite abre somente
a imagem em memória e mantém em memória os dados temporários da consulta.
A consulta preserva os bytes e a presença dos arquivos do perfil,
inclusive quando a última conexão já fechou e os auxiliares estão ausentes.

A consulta funciona mesmo quando `TMPDIR` ou um atalho aponta para a raiz,
uma subpasta da tarefa, o perfil ou a pasta de onde a CLI foi chamada. O
diagnóstico não usa esses caminhos para guardar a cópia. Uma consulta feita
fora da raiz registrada continua sem confirmar a evidência daquela tarefa.
Uma alteração real dos metadados da raiz continua exigindo nova consulta.

O banco e o WAL somados podem ter até 128 MiB, e a imagem lógica do banco
também tem limite de 128 MiB. A leitura tem até duas tentativas de dois
segundos cada. Se não for possível confirmar a origem ou consolidar uma
imagem dentro dos limites, o diagnóstico responde `inconclusive` com
`reason: "snapshot"` no JSON. Esse resultado não demonstra ausência.
O tempo e a memória da consulta também dependem dos dados que o SQLite
mantém em uso. A fotografia serve ao diagnóstico daquele instante. O
registro de decisões confirma o estado do perfil em sua própria transação.

O diagnóstico informa `inconclusive` com `reason: "profile_root"`
quando o banco do perfil e a raiz registrada da tarefa estão na mesma
pasta física. A abertura normal do SQLite pode criar ou remover arquivos
auxiliares nessa pasta e alterar a evidência que a habilitação precisa.
O Lohra recusa a habilitação antes de abrir o banco para escrita, com
`CHAT_SUPERVISION_PROFILE_ROOT`. A regra vale com o banco aberto ou
fechado, inclusive com grafias equivalentes ou atalhos. Um perfil em
subpasta ou em pasta separada continua pelo fluxo normal.

Uma decisão existente fica registrada e aparece como bloqueada na
consulta. Você ainda pode pausar, cancelar ou revogar pela referência
da tarefa e pela revisão atual. Para essa tarefa, consulte o
[procedimento de retomada manual](chat-retomada-segura.md). Para futuras
tarefas que usem supervisão, mantenha o perfil e a raiz de trabalho em
pastas físicas distintas.

## Registrar uma decisão

Copie a referência da tarefa e a revisão da consulta. Use `none` se ainda
não houver decisão. O prazo conta em minutos a partir da habilitação:

```sh
lohra supervise enable --session "$SESSAO" --task "$TAREFA" --revision "$REVISAO" \
  --minutes 30 --restarts 2 --tokens 2000
```

As opções `--minutes`, `--restarts` e `--tokens` exigem inteiros positivos.
A referência vem da sessão e tarefa específicas no perfil físico. Quando a
pendência é elegível, a referência também confirma o contexto observado,
incluindo a prova da escrita, a raiz, o contrato e as permissões observáveis
dos arquivos e do diretório. Se o contexto mudar, consulte a tarefa novamente
antes de decidir. A habilitação verifica as condições sob posse da sessão e
registra os limites. Esta entrega não executa trabalho nem administra saldo.

Para pausar, cancelar ou revogar, consulte a tarefa e passe a revisão atual:

```sh
lohra supervise status --session "$SESSAO" --task "$TAREFA"
lohra supervise pause --session "$SESSAO" --task "$TAREFA" --revision "$REVISAO"
lohra supervise cancel --session "$SESSAO" --task "$TAREFA" --revision "$REVISAO"
lohra supervise revoke --session "$SESSAO" --task "$TAREFA" --revision "$REVISAO"
```

Uma revisão antiga é recusada. Para habilitar depois de pausa ou revogação,
use a revisão atual, evidência válida e novos limites explícitos. O
cancelamento é definitivo para aquela tarefa. Uma tarefa que já tem decisão
pode ser selecionada com a referência anterior depois que sua pendência acaba.
Uma nova tarefa na mesma sessão tem outra referência e começa sem decisão.

O operador é a pessoa que usa a conta local para invocar a CLI. Outros
programas que rodam com a mesma conta e têm acesso de escrita ao perfil
podem invocar os mesmos comandos. Uma mensagem de chat, inatividade,
perda da prova e reinício não registram consentimento. A CLI só registra a
decisão e seus limites. A execução da tarefa exige uma etapa separada.

## Retomada manual e verificação

A retomada manual e a confirmação de efeitos incertos continuam seguindo o
[procedimento do chat](chat-retomada-segura.md). A referência de supervisão
é distinta do identificador usado pela confirmação manual. Nenhuma saída
inclui o pedido, os caminhos do perfil ou da tarefa, o contrato, o recibo ou
o identificador de confirmação manual. A CLI de supervisão não chama o
provedor ou ferramentas, não cria serviço e não instala instruções.

`npm run prova -- autorizacao-supervisao` usa perfis e arquivos descartáveis.
A prova compara o banco, o WAL e o SHM antes e depois da consulta, inclusive
com checkpoint parcial. Também verifica a posse antes do primeiro efeito, a
ausência de novos auxiliares após fechar a última conexão, duas instâncias
com a mesma revisão e a releitura da pausa em outro processo. Cobre pasta
temporária igual ou interna à tarefa, atalho, perfil e consulta de outra
pasta, além de verificar que uma mudança real na raiz continua invalidando
a evidência.
