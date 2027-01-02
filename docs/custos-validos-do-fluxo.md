# Validação dos custos do fluxo

O saldo de um fluxo usa medições registradas no SQLite. A camada de estado
confere entrada, saída, leitura e escrita de cache e raciocínio na gravação.
Os contadores precisam ser finitos, não negativos e estar na faixa segura do
JavaScript. A verificação ocorre antes do truncamento que já era aplicado às
frações positivas. Uma célula e sua medição continuam sujeitas à mesma posse e
à mesma transação. Se a medição for recusada, a transação preserva qualquer
célula e medição anteriores.

Na leitura, o repositório confere cada parcela antes de somá-la. Um subtotal
de 10 que inclui 50 e −40 produz uma falha de custo inválido. A prévia e a
retomada consultam o registro geral e as parcelas das etapas antes de calcular
o saldo. O repositório verifica a soma de entrada e saída em cada fonte,
mesmo que os dois contadores sejam válidos separadamente. A soma pode chegar
ao maior inteiro seguro do JavaScript, 9.007.199.254.740.991. Cache e raciocínio
continuam detalhados separadamente. Para medições válidas, a prévia e a retomada
usam a fonte com a maior soma de entrada e saída, porque as duas fontes podem
registrar o mesmo consumo.

Bases legadas podem ter uma célula sem medição, ou uma medição com os campos
opcionais de cache e raciocínio nulos. A ausência de uma medição por etapa
continua distinta de uma medição zero. Campos opcionais nulos contribuem
com zero para a contagem. Leituras recusadas preservam as linhas históricas
para diagnóstico.

Em `lohra workflow list`, um gasto registrado inválido aparece como
`tokens unavailable (invalid spend)` na linha afetada. A linha ainda
mostra o ID, o estado e o progresso do fluxo. As outras linhas mantêm
suas próprias medições. Outros erros de leitura continuam sendo relatados
como falha do comando.

## Custos do cache e da biblioteca

O total do cache confere todas as parcelas medidas das etapas em uma só
leitura. Entrada e saída precisam caber na faixa segura juntas. Os subtotais
de leitura e escrita de cache e de raciocínio são verificados separadamente.
A ausência de medição continua contribuindo com zero nesses totais.

A biblioteca mantém os limites independentes para os grupos por nome e
revisão. As duas consultas usam o mesmo retrato do banco. Em cada grupo
selecionado, a biblioteca confere a entrada e a saída de cada execução,
o subtotal do grupo e a soma dos grupos do mesmo nome ou revisão antes de
calcular a média. Exibições de modelos distintos continuam independentes
na contagem. Uma execução sem medição continua contribuindo com zero para
a média. O arredondamento usa o total inteiro para preservar a precisão
perto do limite.

Quando alguma dessas medições da biblioteca é inválida, o operador e o
agente recebem o aviso de estatísticas indisponíveis. Os modelos continuam
disponíveis para consulta, e as medições do histórico são preservadas.

## Prova

`npm run prova -- custos-validos-do-fluxo` usa SQLite temporário
e um executor local. A prova compara o conteúdo gravado antes e depois
de cada recusa, mede quantas folhas a retomada inicia e verifica a escolha
entre fontes sobrepostas no limiar do orçamento. Os testes da listagem
verificam a saída quando a linha com gasto inválido é a mais recente ou
a mais antiga e quando há um erro de leitura alheio à validação. A prova
também confere a soma no limite seguro e a recusa acima dele, tanto na
listagem como na consulta de saldo para a prévia e a retomada.

`npm run prova -- custos-na-biblioteca` usa perfis descartáveis para
conferir os totais do cache, a biblioteca do operador e do agente, o
arredondamento, os limites por grupo e a preservação das linhas históricas.
