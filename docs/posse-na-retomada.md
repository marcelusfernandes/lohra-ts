# Posse na retomada de um workflow

Ao retomar um workflow, o Lohra adquire a posse da tarefa antes de consultar o
gasto acumulado. Assim a preparação usa o histórico depois da liberação pelo
operador anterior. Uma tarefa ainda em posse de outro operador é recusada antes
dessas consultas.

A preparação consulta o gasto da tarefa e os totais das etapas salvas. Se uma
dessas leituras falhar, a retomada devolve o erro original antes de iniciar
qualquer etapa. O plano, os registros de gasto e o estado anterior permanecem
disponíveis para diagnóstico e uma nova tentativa.

Antes de tentar devolver a posse, o Lohra encerra a renovação daquela aquisição.
Cada renovação verifica a aquisição no mesmo bloqueio de escrita que atualiza o
vencimento. A devolução também identifica a aquisição específica. Um pulso
atrasado e uma devolução antiga deixam intacta a posse seguinte, inclusive quando
ela é do mesmo titular.

Uma falha ao cancelar a renovação ou ao devolver a posse gera um aviso separado.
A tentativa de devolver a posse ocorre mesmo se o cancelamento falhar. Se a
devolução não for confirmada e a posse ainda estiver vigente, o operador recebe
o aviso e o prazo original continua valendo, sem novas renovações pela tentativa
encerrada. Após a devolução confirmada, outro operador pode tomar a tarefa
imediatamente.

A prévia continua consultando o estado sem adquirir posse. Em uma retomada
válida, o gasto acumulado segue compondo o orçamento e a posse é renovada
durante a execução.

A prova `npm run prova -- liberar-posse-na-leitura` usa um banco temporário,
um relógio controlado e uma segunda conexão que confere a aquisição, o
vencimento e o histórico. Os testes usam um runtime local de teste para contar
as etapas iniciadas.
