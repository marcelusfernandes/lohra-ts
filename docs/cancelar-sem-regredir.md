# Cancelar uma execução preservando o progresso

Quando o Lohra cancela uma execução conhecida apenas pelo estado persistido, a versão confirmada mais recente é a que fica registrada. Se outra sessão tomou a posse, atualizou a execução e liberou a posse antes do cancelamento, o progresso, o segmento de auditoria, os argumentos, o orçamento e a origem do workflow continuam associados à atualização confirmada.

O repositório lê a linha corrente dentro da mesma transação de escrita. A gravação só passa se a execução estiver sem posse ativa. Se a linha já não existir quando a transação começa, o cancelamento informa `busy` e a execução continua ausente. A decisão usa a própria linha no SQLite e a guarda de posse. Duas gravações no mesmo instante lógico têm a mesma proteção. O horário da linha mantém o maior valor entre o horário já gravado e o do cancelamento.

O status passa a `cancelled` e o motivo, o prazo e os demais dados transitórios da pausa deixam de valer. Quando há um contrato de entrega de filho, o resumo de cancelamento mantém os recibos válidos, os dados recuperáveis do filho e os pivôs reconhecidos da mesma versão. Decisões de retomada e seus pivôs protegidos continuam registrados. Um workflow legado sem esses registros conserva o formato de cancelamento anterior. A especificação, os argumentos e o progresso ficam nos bytes já gravados. As criações de estado e as escritas com posse continuam usando seus caminhos existentes.

## Prova no Mac

Execute `npm run prova -- cancelar-sem-regredir`. A prova usa duas conexões SQLite reais em um banco temporário e controla a ordem imediatamente antes da escrita de `WorkflowService.cancel`. Ela mede a linha antes e depois de adquirir, gravar e liberar a posse no mesmo instante lógico. Inclui mudanças isoladas de progresso, segmento, argumentos, orçamento, entrega e decisão. Também cobre linha removida, posse ativa, liberação, expiração, formato legado e gravações com posse.

A prova usa dados sintéticos e não executa modelos nem efeitos de workflows. A revalidação integral da retomada é acompanhada na [#1312](https://github.com/marcelusfernandes/lohra-ts/issues/1312).
