# Exigir a entrega de um arquivo no chat

Use `chat --verify contrato.json` para condicionar o código de saída ao arquivo
que você vai consumir. Escreva o contrato a partir de uma fonte que você
conferiu. O chat lê e prepara as regras no host antes de chamar o provedor.
O modelo recebe o pedido que você escreveu e pode consultar os dados
disponíveis pelas ferramentas. O chat não anexa o contrato ao pedido.

Para condicionar uma entrega de código ao resultado do terminal, veja como
[exigir um teste sobre o código entregue](aceite-comando.md). As regras a
seguir tratam dos contratos de arquivo por cálculo e por digest. Se a mesma
entrega exige várias provas, consulte o
[contrato composto](aceite-obrigacoes.md). Nele, o término normal do turno
e o aceite integral têm sinais separados.

## Conferir cálculos

Salve este exemplo em `contrato.json`.

```json
{
  "artifact": "resultado.json",
  "args": { "itens": [{ "n": 27 }, { "n": 42 }] },
  "checks": [
    { "op": "count", "input": "itens", "node": "result", "field": "total" },
    { "op": "sum", "input": "itens", "node": "result", "field": "soma", "by": "n" }
  ]
}
```

```sh
lohra chat --json --no-input --verify contrato.json \
  'Os valores são 27 e 42. Grave a contagem em total e a soma em soma no JSON resultado.json. Se houver erro, corrija o arquivo.'
```

A saída esperada no disco é `{"total":2,"soma":69}`. Cada regra compara uma
propriedade do objeto JSON entregue. Use sempre `node: "result"`. Valem as
[regras de cálculo do workflow](workflow-delivery.md#conferir-cálculos-sobre-as-entradas)
para `count`, `sum`, `group_ids` e `filter_ids`, com até 16 regras e 4.096 linhas
por fonte. Todos os campos verificados precisam bater. Outros campos e a
formatação do arquivo ficam livres. A validação de um workflow usado durante
a preparação também deixa essa verificação final a cargo do chat.

## Exigir conteúdo exato

Para exigir os bytes de um texto conhecido, substitua `args` e `checks` pelo
SHA-256 de uma referência independente. O exemplo corresponde aos três bytes
UTF-8 de `abc`, sem quebra de linha.

```json
{
  "artifact": "entrega.txt",
  "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
}
```

O digest inclui qualquer espaço, BOM e quebra de linha. Nenhuma das duas
modalidades executa código do contrato. Uma fonte de confiança incorreta
produz um critério igualmente incorreto.

## Exigir também a releitura

Acrescente `"reread": true` ao contrato de digest ou de cálculo para exigir
que o modelo solicite uma leitura completa do arquivo entregue. Só o valor
booleano `true` é válido. Para verificar apenas a entrega, omita o campo.
O exemplo abaixo usa o mesmo texto de três bytes.

```json
{
  "artifact": "entrega.txt",
  "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  "reread": true
}
```

```sh
lohra chat --json --no-input --verify contrato.json \
  'Grave abc sem quebra de linha em entrega.txt. Releia o arquivo e informe o conteúdo.'
```

Use essa opção quando a escrita puder ser o primeiro efeito do turno.
Consultas locais como `read_file` podem vir antes. Um efeito opaco prévio,
como `terminal`, impede vincular a escrita a uma intenção única. Nesse
caso o chat barra a escrita e exige que você confira a pendência.

O host precisa observar um resultado de `read_file` em um lote posterior
ao de `write_file`. Confere o caminho, a versão do arquivo e o conteúdo
completo, incluindo o BOM. Uma nova tentativa de escrita exige outra
leitura posterior, mesmo se a ferramenta negar a gravação. O limite de
`read_file` é de 100.000 pontos de código depois de retirar um BOM inicial.
Escolha arquivos dentro desse limite e do limite de 1 MiB da entrega.

Confira `receipt.reread` junto com o resultado do turno.

- `"verified"` indica que o host observou a leitura exigida neste turno.
  A interpretação do conteúdo pelo modelo fica fora dessa prova.
- `"pending"` indica que falta a leitura. Se o arquivo foi confirmado e o
  modelo apenas declarou ter lido, o erro é `CHAT_VERIFY_MISSING_REREAD`.
  Com `recovery.status: "pending"`, mantenha o mesmo contrato e siga a
  [retomada após a escrita](chat-retomada-segura.md#retomar-uma-releitura).
- Campo ausente em um contrato simples deixa qualquer instrução de leitura
  em texto livre para conferência do operador. O chat não deduz obrigações
  do texto do pedido.

## Interpretar o resultado

Exija **código zero**, `completed: true`, `error: null` e
`delivery_status: "validated"`. No primeiro exemplo, uma proposta errada
seguida de correção produz este trecho no JSON.

```json
{
  "delivery_status": "validated",
  "receipt": { "mode": "checks", "checks": 2, "attempts": 2, "proof": "write_file" }
}
```

- `mode` identifica o critério. `checks` conta as regras declaradas ou uma
  comparação de digest. `attempts` conta propostas submetidas neste turno.
- `proof` informa se o chat observou a escrita (`write_file`), confirmou um
  recibo anterior (`reconciled`) ou ainda não tem prova (`null`). O estado
  final pode ser `failed` mesmo com uma escrita confirmada.
- O recibo omite caminhos, dados, valores esperados e observados. A própria
  saída do chat, inclusive `tool_calls`, e o histórico podem conter esses
  dados. Proteja os registros.
- Com o contrato, uma falha retorna código diferente de zero, indica a causa
  em stderr e em JSON usa `completed: false`, `delivery_status: "failed"` e
  `error`. Se o contrato for inválido, o chat pode falhar sem recibo.
  Sem `--verify`, um turno normal informa `delivery_status: "unverified"`.
- Consulte os [sinais de entrega](sinais-de-entrega.md) em `delivery_signals`
  para saber se houve falhas durante o turno. No exemplo acima, a primeira
  proposta recusada ainda aparece em `tool_errors` após a correção aceita.

## Conferir o consumo das tentativas

Se o provedor informou o uso e o turno terminou com uma recusa de aceite
ou uma falha HTTP definitiva, confira o consumo da tentativa em
`usage_total` e o acumulado em `session`. Por exemplo, se
faltou o teste após três chamadas e a nova tentativa usou mais quatro,
uma sessão inicialmente vazia passa de 3 para 7 em `session.api_call_count`.
Isso vale para o aceite por comando, cálculo ou digest, com ou sem releitura,
para obrigações compostas e para o veto a uma ferramenta na retomada.

- A sessão soma o uso principal medido, incluindo cache e raciocínio
  informados. `usage_total` também inclui o uso auxiliar disponível, como a
  geração do título. Confira `aux_calls` antes de comparar os números.
- Se apenas uma de duas respostas informar uso e houver tarifa, o chat
  registra duas chamadas em `session.api_call_count` e uma em
  `session.priced_call_count`. O custo inclui só os tokens conhecidos.
  Confira `session.cost.partial: true` para reconhecer a soma incompleta.
  Isso vale tanto para a primeira como para a última resposta sem medição.
- Sem preço conhecido, como pode ocorrer na assinatura, `cost` fica em
  `null` e o uso medido entra na sessão sem aumentar a contagem de chamadas
  precificadas. Se nenhuma resposta trouxer uso, o turno não incrementa os
  contadores de consumo da sessão.
- O chat verifica a posse da sessão na mesma transação que soma o uso,
  inclusive no limite de iterações e em chamadas de ferramenta incompletas.
  O incremento isolado não grava mensagens nem libera efeitos pendentes.
  Se a transação falhar, o JSON conserva o consumo medido e omite
  `session`. Confira o estado local antes de continuar.

Na retomada, o chat só desconta a chamada se a guarda local confirmar
que nenhum envio ocorreu. Uma tentativa que recebeu HTTP 503 conta uma
vez mesmo que a guarda impeça o reenvio. Se o chat pedir a instrução
completa com `CHAT_VERIFY_RESEND_REQUEST`, essa recusa também preserva
os contadores. Confira [como reenviar o pedido](#queda-antes-da-primeira-escrita).

Quando falta espaço na janela de contexto, o chat pode resumir o histórico.
Se a intenção vencer ou o contrato mudar depois de uma leitura, a guarda da
retomada pode vetar esse resumo. A sessão mantém o consumo da leitura e
a pendência continua aberta. O código do veto aparece em `error`. Um veto
ao resumo auxiliar também impede que o modelo principal o substitua.

As provas `npm run prova -- uso-aceite-pendente` e
`npm run prova -- uso-em-erro-http` comparam os pedidos HTTP da CLI, o JSON
e o SQLite. Consulte os [limites de medição após uma interrupção](chat-falha-parcial.md#limites-da-medição).

## Continuar depois de fornecer a entrada

Se o modelo precisa ler `issues.json`, informe no pedido a fonte, os campos
e o caminho exato do resultado. Pode usar o contrato de cálculo acima.

```sh
lohra chat --json --no-input --verify contrato.json \
  'Leia issues.json. Grave a quantidade de itens em total e a soma dos valores de n em soma no arquivo resultado.json.'
```

Se a leitura falhar e o modelo encerrar o turno explicando o impedimento,
confira `error: "CHAT_VERIFY_MISSING_WRITE"`, `receipt.attempts: 0` e a
ausência de `recovery`. O turno falhou. A saída mantém o consumo e a leitura
que falhou. O histórico da sessão conserva somente o texto original do
pedido desse turno. A resposta descartada, o raciocínio, os resultados das
ferramentas e as instruções temporárias ficam fora dele. Avisos pendentes
continuam disponíveis.

O chat salva o pedido elegível, a confirmação para retomá-lo e o consumo
medido na mesma transação. Se o SQLite recusar uma dessas gravações, o
acumulado da sessão fica como estava e o pedido não fica disponível para
retomada. O JSON ainda informa o uso do turno, sem o campo `session`.

Forneça a entrada (neste exemplo, `[{"n":27},{"n":42}]`) e copie o valor
de `session_id` para `SESSAO`. Use o mesmo perfil, diretório e contrato.

```sh
lohra chat --json --no-input --session "$SESSAO" --verify contrato.json 'Pode continuar.'
```

O chat envia o pedido anterior uma vez e tenta a entrega no novo turno.
Confira o recibo desse turno antes de consumir o arquivo. A retenção exige
resposta final de texto, sem cancelamento nem efeito pendente. Ela não
adiciona mensagens em caso de corte, recusa sinalizada pelo provedor,
proposta rejeitada ou reconciliação. Se o chat perder a posse da sessão
(`CHAT_EFFECT_FENCE_LOST`) ou falhar ao salvar (`CHAT_EFFECT_STATE_ERROR`),
confira o estado antes de continuar.

## Queda antes da primeira escrita

Se a CLI for interrompida antes de confirmar o pedido, `continue` pode
chegar sem contexto. Com `--session` e `--verify`, confira o diagnóstico
`CHAT_VERIFY_RESEND_REQUEST`. O chat sai com código 1, entrega falha,
zero chamadas e nenhuma ferramenta executada nesse turno. Confira a pasta
de trabalho e as pendências. Se for seguro prosseguir, reenvie o pedido
inteiro no mesmo perfil com a sessão e o contrato pretendidos. Assim,
com os arquivos do exemplo anterior, repita a instrução de cálculo.

```sh
lohra chat --json --no-input --session "$SESSAO" --verify contrato.json \
  'Leia issues.json. Grave a quantidade de itens em total e a soma dos valores de n em soma no arquivo resultado.json.'
```

Essa verificação reconhece somente as frases inteiras `continue`,
`continuar`, `pode continuar`, `prossiga`, `retome` e `resume`. Aceita
diferenças de maiúsculas, espaços e um ponto final, de interrogação ou
de exclamação. Uma instrução como `Continue a soma de 18 e 34` é texto
livre. Uma sessão nova mantém o comportamento normal. A proteção só reconhece as
frases da lista.

Sem `--verify`, essas mesmas frases exigem contexto ao usar `--session`
com uma sessão existente e sem mensagens ativas. Se o chat não conseguir
recuperar o contexto, ele sai com código 1 e `CHAT_EFFECT_RESEND_REQUEST`
antes de consultar o modelo. O resultado tem zero chamadas, nenhuma
ferramenta e entrega falha. O aviso de cancelamento ainda aparece para o
operador e permanece pendente até um turno bem-sucedido. Reenvie a
instrução completa na mesma sessão, sem adicionar um contrato, para
iniciar a entrega.

Uma sessão com mensagens ativas segue o diálogo existente. Na sessão
vazia, um único workflow pausado com vínculo durável à sessão e ao perfil
dá contexto para conferir a execução pelo seu identificador. Em um
workflow comum, o vínculo vem da auditoria do segmento atual e da sessão
filha do agente. O chat compara o nome da etapa literalmente, incluindo
acentos, pontos e espaços. Em um fluxo aninhado, a auditoria identifica
a folha e registra o caminho até ela. O chat confere a raiz do caminho com
o nó de workflow na especificação gravada. O vínculo independe da versão
atual do template aninhado no disco.

A auditoria guarda até 64 pontos de código por parte do caminho. No limite,
a raiz precisa corresponder a um único nome integral do plano gravado. Se
o nome de uma etapa interna atingir esse limite, o chat pede o reenvio.
O plano gravado só contém o nó raiz do subfluxo. Em workflows com contrato
de entrega filha, o chat também verifica os recibos. A decisão independe do
Watch e a reconciliação de efeito pendente vem primeiro.

A consulta tem limites por sessão e por execução. Quando os registros
são insuficientes, incoerentes, indicam mais de uma pausa ou passam do
limite, o chat pede a instrução completa. Sob `--no-tools`, ele orienta
retomar com as ferramentas habilitadas para consultar a execução
vinculada. Uma mudança concorrente que invalide a leitura pode resultar
em `CHAT_SESSION_BUSY`. Nesse caso, tente novamente depois de conferir
quem está usando a sessão ou o perfil. O vínculo identifica a execução
existente e as ferramentas continuam aplicando as permissões normais.

O diálogo confirmado e o pedido retido pela falta de insumo podem dar
contexto à frase curta. Para contratos de arquivo e de obrigações, o
contexto também depende dos mesmos bytes do contrato e da identidade
física da pasta. Voltar a um diálogo anterior, recuperar um aviso ao
operador ou encontrar só o arquivo de saída não comprova o pedido
interrompido. Com contrato, bancos antigos sem a marca de contexto
exigem o reenvio mesmo que tenham mensagens anteriores. Se houver um efeito pendente,
primeiro valem as regras de [reconciliação](chat-retomada-segura.md).

## Correções, retomada e limites

Em contratos simples, o chat compara a [evidência de correção](correcao-com-progresso.md)
antes de admitir outra proposta. Uma repetição sem mudança relevante para
o aceite interrompe o turno. Confira `correction` para ver o motivo e a ação
mínima, além dos sinais e do recibo que a entrega já publica.

O contrato de arquivo pode declarar `"required_inputs": ["issues.json"]`
com os caminhos relativos das entradas obrigatórias. Se o host constatar
uma entrada ausente, o diagnóstico público indica `missing-input` e
`supply-input`. Os nomes ficam no contrato local. Uma busca exploratória
por arquivo ausente não recebe esse diagnóstico. A regra de retenção do
pedido e as confirmações da retomada continuam aplicáveis.

Nos contratos de arquivo ou de comando, um `effect_limit` inteiro positivo
opcional restringe as admissões do turno. Com cota explícita, as chamadas
regulares ao modelo recebem o saldo inicial e o saldo atualizado após cada
lote. Leituras locais como `read_file` e recusas anteriores à reserva
preservam o saldo. Um efeito admitido, como uma escrita ou um comando de
terminal, consome uma vaga mesmo quando falha.

O aviso orienta o modelo a reservar a última vaga para a entrega. Ele vale
só no turno, cabe no espaço do aviso de aceite, fica fora do histórico e
do resumo e não altera o prompt da sessão. O host continua decidindo cada
admissão. A cota zero não dispara outra chamada, mas pode aparecer numa
requisição já prevista pelo laço para concluir a conversa. Composição,
execuções filhas e reconciliação de efeitos anteriores seguem seus próprios
controles. O teto de propostas e a opção `--max-iterations` continuam valendo.

1. O arquivo de regras pode ter caminho absoluto ou relativo ao diretório
   do chat. O destino `artifact` deve ser relativo, com componentes separados
   por `/`, sem `.`, `..`, componentes vazios, links ou nomes reservados.
   Limites de 64 componentes e 4.096 unidades UTF-16 no caminho completo.
   Contrato e destino são arquivos distintos, regulares e sem múltiplos
   links físicos. O limite é de 1 MiB para o contrato e para o conteúdo
   entregue. O JSON usa UTF-8, até 64 níveis e nomes únicos em cada objeto.
2. O host fixa os critérios antes do turno. Trocar o contrato no disco durante
   a execução não altera essa decisão. Com `reread`, a mudança dos bytes do
   contrato também impede o aceite. Mantenha a fonte sob seu controle.
   O chat pode usar ferramentas de preparação, inclusive terminal e workflow,
   com as permissões habituais, respeitando o requisito de primeiro efeito
   da releitura. A verificação não isola essas ferramentas
   nem autoriza novas operações.
3. Para cálculo e digest, o chat orienta o modelo a entregar o destino
   solicitado com `write_file` em uma chamada separada e a evitar gravar
   esse destino pelo terminal. Essa orientação dura só o turno, sem alterar
   o prompt da sessão nem incluir dados do contrato. Ela não se aplica
   à reconciliação nem a contratos de comando. Um arquivo gravado pelo
   terminal não comprova a entrega. Uma proposta incorreta não chega à
   escrita. Mesmo um arquivo preexistente correto exige nova escrita
   confirmada ou reconciliação. Se a versão anterior mudar antes da escrita,
   o chat recusa a substituição.
4. Após a primeira proposta, o chat permite consultas locais, como
   `read_file`, e correção apenas no destino declarado. Um erro como
   `check 1 mismatch` indica a segunda regra, contada a partir de zero.
   O modelo pode corrigir em até três propostas no total, dentro do
   orçamento existente. Se encerrar sem corrigir, o turno falha. O host
   não inicia outro turno nem repete uma operação.
5. Após uma escrita confirmada o host compara bytes e identidade do arquivo
   antes de confirmar o turno e depois do encerramento das ferramentas.
   Remoção, alteração, substituição, cancelamento ou truncamento impedem o
   aceite. A prova vale para os instantes de leitura. Ela depende de um
   ambiente local confiável e não protege contra outro processo hostil que
   altere o sistema de arquivos durante uma operação ou após a conferência.
6. Se houver `recovery.status: "pending"`, siga o
   [guia de retomada](chat-retomada-segura.md). Na retomada com `--session`
   e `--verify`, o arquivo da única escrita conciliável deve atender também
   ao contrato deste pedido. Uma sessão antiga sem pendência não oferece
   essa prova. Operações opacas anteriores exigem conciliação manual após
   uma interrupção. Confirme a resolução em comando separado, pois combinar
   `--verify` e `--ack-effects` falha sem consumir a pendência.

A prova local `npm run prova -- aceite-chat` inclui processos reais da CLI
com um provedor de teste, correção, falhas, limites e retomada. A prova
`npm run prova -- retomada-pedido-verificado` também confere os pedidos
enviados ao provedor em dois processos e o histórico no SQLite.
