# Proteção de arquivos ao usar conteúdo da internet

- **Data:** 2027-01-01
- **Origem:** [decisão do proprietário na #1240](https://github.com/marcelusfernandes/lohra-ts/issues/1240#issuecomment-8285047333)

## Contexto

Quando uma folha ou um nó `call` consulta a internet por `web_fetch`, o Lohra
registra essa origem para o workflow e a sessão que o iniciou, dentro do
processo em execução. Nas operações seguintes das folhas e dos nós `call` da
sessão, a regra recusa `read_file` e `web_fetch`. A orientação para uma
execução que precisa das duas operações é concluir as leituras locais antes
da consulta à internet.

A [#1240](https://github.com/marcelusfernandes/lohra-ts/issues/1240) registrou
estes resultados na main `f9e221e9`, com provedor simulado.

- A consulta pelo próprio turno do chat ficou fora da marcação observada.
- Em outro processo, um workflow que recebeu conteúdo de uma execução
  anterior ainda conseguiu ler arquivos. A medição de leitura de resultados
  cobriu `workflow_status`, `workflow_leaf_read`, `session_search`,
  `collect_session` e a retomada de um workflow.
- A marca também ficou fora dos modelos salvos e das tarefas agendadas.
  Ao reabrir o painel depois de um reinício, a marca mantida em memória foi
  perdida.

## Decisão de produto

Em 1º de janeiro de 2027, o proprietário escolheu a opção 3 da #1240.
A proteção de arquivos deverá acompanhar a origem do conteúdo da internet
quando outra sessão lê o resultado, quando esse conteúdo é usado em um
modelo salvo ou uma tarefa agendada e quando a consulta é feita diretamente
no chat. A marca deverá ser preservada ao reabrir a sessão no painel e
continuar valendo depois de reiniciar o Lohra. A implementação e as provas
seguem pendentes.

Com o alcance ampliado, uma sessão que consultou a internet ou recebeu
conteúdo dessa origem poderá ter leituras de arquivos recusadas nos
workflows que iniciar depois, inclusive após reabrir o painel. Até a
verificação das entregas, planeje o uso de arquivos contando apenas com o
alcance documentado acima. Considere a origem do conteúdo compartilhado ao
planejar uma nova execução com acesso a arquivos. A
[orientação de uso](../workflow-supervision.md#blocos-de-controle-de-fluxo-call-switch-loop-e-escalate-épico-976)
resume os limites para quem opera workflows.

## Próximas verificações

A [#1229](https://github.com/marcelusfernandes/lohra-ts/issues/1229) trata da
escrita entre sessões e permanece sob a responsabilidade de quem iniciou o
trabalho. As entregas abaixo implementam e verificam o alcance escolhido na
[#1240](https://github.com/marcelusfernandes/lohra-ts/issues/1240).

- [#1383](https://github.com/marcelusfernandes/lohra-ts/issues/1383) cobre a
  consulta direta no chat e a permanência da origem ao reabrir a sessão em
  outro processo ou no painel.
- [#1384](https://github.com/marcelusfernandes/lohra-ts/issues/1384) cobre a
  leitura de resultados compartilhados pelas quatro operações acima e a
  retomada de uma execução, com a origem preservada após reinício.
- [#1385](https://github.com/marcelusfernandes/lohra-ts/issues/1385) cobre o
  uso de modelos salvos em outra sessão e a execução de tarefas agendadas
  após reinício.

## Evidência

Os resultados acima vêm do cenário atual registrado na #1240. O
[guia na versão `3802d661`](https://github.com/marcelusfernandes/lohra-ts/blob/3802d661/docs/workflow-supervision.md#L463-L466)
descreve as recusas nas folhas e nos nós `call` da mesma sessão. A decisão
define o alcance pretendido, cuja confirmação depende das provas das três
entregas.
