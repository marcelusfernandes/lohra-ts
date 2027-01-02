# Consultas de workflow no Watch

Ao acompanhar uma sessão com `lohra watch`, o operador vê a consulta à
biblioteca de modelos (`workflow_templates`) ou ao estado de uma execução
(`workflow_status`) na categoria **Ferramenta interna**. Em `lohra watch
--json`, a categoria correspondente é `builtin`. Cada consulta tem seu
próprio identificador público, com a admissão, o início e o desfecho em
ordem.

Uma consulta de estado com espera aparece iniciada enquanto a execução
segue em andamento. Uma consulta sem espera pode concluir com o estado
`running`. Em ambos os casos, a conclusão da ferramenta descreve a
consulta. A execução e suas tarefas têm seus próprios eventos e IDs.
Consultar novamente lê o estado da mesma execução. Um modelo ausente ou
um ID de execução desconhecido aparece como falha da consulta.

O comportamento vale tanto para a composição que inclui o histórico ao
vivo no resultado entregue ao agente quanto para a composição sem esse
histórico. O Watch mostra fases e identificadores públicos. Argumentos,
nomes de modelos e conteúdo dos resultados ficam na conversa. Se houver
recusa antes do despacho, a chamada aparece sem início. Uma função
substituta que devolve um resultado opaco continua na categoria
desconhecida.

A prova local `npm run prova -- consultas-do-workflow-no-watch` usa uma
biblioteca e uma execução temporárias, um provedor controlado e o Watch em
outro processo. O agente da execução fica em espera até que o Watch mostre
o início da consulta. A prova compara as chamadas, o consumo, o efeito do
agente e o estado persistido com e sem observação.
