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
| `active`        | Um processo responde pelo PID observado.                                          |
| `eligible`      | Há prova local de uma escrita verificável e nenhum dono ativo foi detectado.      |
| `opaque`        | O tipo de pendência exige outra forma de conferência.                             |
| `inconclusive`  | Posse, evidência, contrato ou condições locais insuficientes para confirmar.      |
| `read_failed`   | A consulta falhou. O JSON inclui um código de erro e a saída é diferente de zero. |

O diagnóstico é uma fotografia. A disponibilidade e a decisão do operador
aparecem separadamente. Uma tarefa elegível ainda pode estar sem consentimento,
pausada, cancelada ou revogada. Um perfil antigo começa sem consentimento e
precisa passar pela abertura normal do Lohra antes de aceitar uma decisão.
A leitura abre o estado sem migração, inclui o WAL vigente e não altera o banco
principal nem os registros do WAL. O SQLite pode criar um WAL vazio ou
atualizar o índice compartilhado de coordenação `state.db-shm`.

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
A prova compara o banco e WAL antes e depois da consulta, exercita duas
instâncias com a mesma revisão e relê uma pausa em outro processo.
