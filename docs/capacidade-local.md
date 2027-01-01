# Capacidade local por perfil

A [#1326](https://github.com/marcelusfernandes/lohra-ts/issues/1326) entrega
a política pura. O runtime continua com os limites atuais por tarefa e por
fluxo. Este corte não instala configuração, altera a CLI, abre banco,
reserva vagas ou executa trabalho. As etapas seguintes da
[#1303](https://github.com/marcelusfernandes/lohra-ts/issues/1303) cuidam da
coordenação entre processos e da integração com os executores.

## Teto opcional

O host passa o valor do perfil a `resolveProfileCapacity(configured, recorded?)`
em `src/config/profile-capacity.ts`. A origem confiável é a configuração local
do operador para aquele perfil. Uma mensagem do usuário, uma ferramenta ou
um modelo não pode escolher o teto.

| Valor de `configured`                           | Efeito                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| Ausente (`undefined`)                           | Retorna `null`. Manter os limites atuais e pular a seleção compartilhada. |
| Número inteiro de 1 a 64                        | Aplicar também esse teto ao conjunto das sessões do perfil.               |
| Outro valor, inclusive texto numérico ou `null` | Recusar com `CAPACITY_LIMIT_INVALID`.                                     |

`recorded` é o acordo já vigente nesse perfil. Ausência significa que ainda
não há acordo. Um `null` registrado representa o modo desligado. Qualquer
divergência entre modos ou números válidos gera `CAPACITY_LIMIT_CONFLICT`.
Um registro numérico inválido também falha. O produtor deve parar em caso
de conflito, sem adotar o valor mais alto ou desligar o controle.

Os limites são cumulativos. A tarefa precisa caber nos limites locais,
inclusive `maxParallel` e o pool do fluxo, e ainda haver vaga no perfil.
Por exemplo, um teto de quatro vagas mantém uma tarefa limitada a duas se
esse for o seu limite local. Outro perfil tem acordo, fila e rotação próprios.

## O que ocupa uma vaga

Uma tentativa HTTP física ou uma ação de ferramenta em execução ocupa uma
vaga. O início e o término no executor delimitam a ocupação. Cada nova
tentativa volta a concorrer. Uma camada que apenas coordena a mesma ação
não entra na conta de novo.

- Enquanto o pai espera pelo filho, só o trabalho ativo do filho conta.
  A espera por permissão, pelo prazo para tentar de novo no provedor e a
  consulta do monitor ficam fora da ocupação.
- Em `occupied`, cada operação aparece uma única vez. Uma reserva ainda sem
  início (`reserved`) bloqueia a vaga para evitar outra admissão. Durante a
  execução é `active`. Se o término for incerto, permanece como `uncertain`.
- Um pedido de cancelamento, a saída do observador ou o vencimento de um
  prazo não comprovam o fim da execução. O host deve conservar a vaga até
  confirmação. O dono da reserva e a verificação de posse cabem à #1327.

## Como selecionar

`selectCapacity(snapshot, priorityOrigins)`, em
`src/orchestration/capacity-policy.ts`, recebe um retrato de **um perfil**.
O host constrói os dados. A função não autentica o chamador.

1. Informe em `limit` o teto habilitado e em `occupied` as vagas tomadas,
   cada uma com `id` e `state`. Em `queue` informe pedidos com `id`,
   `origin`, `sequence`, `kind` (`http` ou `tool`) e `eligible` booleano.
   O host atribui a sequência de chegada e propaga a sessão de origem
   até o último descendente. O identificador do filho não vira outra origem.
2. Marque como elegíveis apenas pedidos prontos segundo o host, inclusive
   quanto aos limites locais. Remova cancelados. Passe separadamente em
   `priorityOrigins` as origens prioritárias atestadas pela política local.
   A lista vazia é o padrão. Texto e campos extras do pedido, como
   `priority`, não interferem.
3. Na primeira chamada omita `rotation`. Depois use o valor devolvido na
   decisão anterior. As listas `normal` e `priority` contêm origens em ordem
   de atendimento. O contador `streak` guarda as escolhas prioritárias
   consecutivas, limitado a dois.
4. Uma decisão retorna `selected` com o id de **um** pedido, ou `null` sem
   vaga ou candidato. Uma escolha não autoriza a execução. Para integrar,
   a #1327 precisará validar a posse, retirar o pedido, registrar a reserva
   e salvar a rotação na mesma transação. Se a transação falhar, descarte a
   decisão. Reavalie permissões, fila e limites antes de ocupar outra vaga.
5. Reconcilie a rotação também quando houver saída, pausa ou cancelamento,
   mesmo sem vaga. Uma origem sem pedido elegível desaparece. Ao retornar,
   entra na cauda. Sem observar a saída, a política só enxerga continuidade.

A fila comporta até 1.024 pedidos, incluindo inelegíveis. Ao exceder o
limite, a decisão falha com `CAPACITY_QUEUE_FULL`. A rotação e a lista
de prioridades comportam até 1.024 origens cada. Use identificadores opacos
de 1 a 128 caracteres ASCII (`A-Z`, `a-z`, `0-9`, `_`, `.`, `:` ou `-`).
O id de operação deve ser único no conjunto da fila e das vagas ocupadas.
`sequence` vai de zero a `Number.MAX_SAFE_INTEGER`, sem frações. Recuse a
próxima inscrição se a sequência se esgotar. Estado inconsistente, inclusive
origens duplicadas na rotação ou mais vagas tomadas que o teto, gera
`CAPACITY_STATE_INVALID`. Os erros não reproduzem os dados recebidos.

## Limite de espera

Uma oportunidade é a escolha de um pedido para uma vaga livre com trabalho
elegível. Com duas vagas livres há até duas oportunidades sucessivas, cada
uma com nova avaliação. Uma consulta com o teto ocupado não conta. O limite
mede escolhas até o atendimento da **sessão**, incluindo a escolha que a
atende. O tempo de execução de cada ação pode variar sem limite conhecido.

Cada origem oferece só o primeiro pedido elegível por sequência crescente,
com desempate pelo id ASCII em ordem binária. A mesma ordem desempata novas
origens. Em cada classe, quem foi atendido vai para o fim. Entradas e
reentradas ficam atrás de quem já espera. Se uma origem permanece elegível
na posição `N` (a primeira vale 1), bastam até `N` escolhas de sua classe.
Saídas à frente só encurtam a espera.

- **Comum**. Após no máximo duas escolhas prioritárias, a próxima é comum
  se houver demanda. O limite é `3 × N`, mesmo com novas prioridades a
  cada oportunidade.
- **Prioritária**. Enquanto houver demanda prioritária, não há duas escolhas
  comuns seguidas. O limite conservador é `2 × N`.
- **Mudança de classe**. A revogação é imediata, com entrada na cauda comum.
  A promoção de quem já espera na fila comum vale na volta após atendimento.
  Assim a mesma origem continuamente elegível pode mudar de fila no máximo
  uma vez antes de ser atendida. Mesmo alternando a prioridade, a espera
  total fica em até `2 × 1.024 + 3 × 1.024 = 5.120` oportunidades.
  Se a origem deixar de ser elegível, uma nova espera começa na reentrada.

Com uma vaga e três sessões comuns A, B e C com dez, dois e um pedidos,
a ordem começa por A, B, C, A, B e segue com A. Com chegadas prioritárias
contínuas e as três comuns sempre elegíveis, cada uma avança pelo menos
uma vez a cada nove oportunidades.

## Prova

Execute `npm run prova -- capacidade-entre-sessoes-politica`. Os testes
contam os ids escolhidos, verificam a distribuição das vagas, simulam
pausas, reentradas e cancelamentos e conferem a preservação das entradas.
A prova exercita decisões em memória. A medição dos intervalos físicos
em processos concorrentes depende das próximas etapas da #1303.
