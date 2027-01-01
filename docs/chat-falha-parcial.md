# Chat interrompido por falha do provedor

Em `lohra-ts chat --json`, uma falha ao chamar o modelo encerra o comando com
código 1, `completed: false` e a causa em `error`. Se o modelo já tinha pedido
uma operação, confira `tool_calls` antes de tentar a tarefa outra vez. Uma
escrita pode ter alterado o disco mesmo sem uma resposta final.

| Campo         | Como interpretar                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool_calls`  | Ferramentas já executadas, em ordem, com os argumentos e o resultado de cada uma. Confira o resultado para saber se a ação teve êxito.               |
| `api_calls`   | Chamadas do turno, incluindo a que falhou. Chamadas auxiliares continuam separadas em `aux_calls` quando presentes.                                  |
| `usage`       | `null` porque a chamada que falhou não forneceu uma resposta.                                                                                        |
| `usage_total` | Consumo acumulado até a falha, incluindo dados auxiliares disponíveis. Nenhum valor é atribuído à tentativa que falhou. Sem dados, o total é `null`. |

Por exemplo, após um `write_file` confirmado e um `read_file` que verifica o
conteúdo, uma falha na terceira chamada informa `api_calls: 3` e os dois
resultados. Para uma falha na primeira chamada sem atividade anterior, espere
`api_calls: 1`, `tool_calls: []` e `usage_total: null`.

## Limites da medição

Uma falha de transporte pode deixar incompleta a medição da tentativa.
O valor de `usage_total` por si só não comprova que o consumo entrou na
sessão. Se o processo morrer com `SIGKILL` antes de registrar o uso, pode
até existir um recibo de escrita sem o incremento correspondente. A retomada
não reconstrói esse consumo a partir do recibo ou da quantidade de pedidos.

Quando o provedor já respondeu com uma medição e o host rejeita o aceite,
o chat pode [registrar esse uso na sessão](aceite-chat.md#conferir-o-consumo-das-tentativas)
mesmo com `completed: false`. Uma tentativa sem medições do modelo principal
não acrescenta valores aos contadores da sessão. A ausência de medição não
significa que a chamada foi gratuita.

Na retomada, o chat confere o contrato ao preparar cada chamada e outra
vez antes de enviar o pedido. Se o contrato mudar ou desaparecer entre as
duas verificações, a pendência permanece aberta. Confira `api_calls` e a
diferença em `session.api_call_count`.

| Momento do veto local                                                   | `api_calls` | Efeito na sessão                                                                           |
| ----------------------------------------------------------------------- | ----------: | ------------------------------------------------------------------------------------------ |
| Antes do primeiro envio                                                 |           0 | Os contadores não mudam. O JSON omite `session`.                                           |
| Depois de uma leitura medida, antes do segundo envio                    |           1 | Soma uma chamada e a medição da leitura.                                                   |
| Depois da leitura e de um HTTP 503 na segunda chamada, antes do reenvio |           2 | Soma duas chamadas e apenas o consumo conhecido da leitura. Com tarifa, o custo é parcial. |

Se o operador cancelar ao mesmo tempo que a guarda local veta o envio,
o JSON informa `conversation cancelled` e conserva a medição anterior.
Uma mensagem remota que imite o código do veto não altera a contagem.

A mesma contagem vale se a segunda chamada for um resumo do histórico pelo
modelo principal. Se o resumo já forneceu uma medição antes de o chat vetar
a resposta seguinte, a sessão soma também esse uso. Quando o resumo vem
de um modelo auxiliar, confira `aux_calls` e `usage_total`. O consumo
auxiliar fica fora dos contadores da sessão.

Se o SQLite falhar ao registrar o uso depois de um veto ao envio do
resumo, confira o erro de gravação no JSON e o motivo do veto em stderr.
O consumo do turno permanece no JSON sem o acumulado da sessão.

A verificação local de retomada é distinta das falhas de stream ou de
resposta inválida com HTTP 200 (#1237), dos erros HTTP definitivos (#1323)
e de uma interrupção durante a espera por capacidade (#1369). Nesses
casos, confira a sessão antes de considerar persistido o consumo informado.

## Retomada

Leia o campo opcional `recovery`. A [proteção de retomada](chat-retomada-segura.md)
confere uma escrita simples persistida e impede novos efeitos no turno de
reconciliação. Em caso de incerteza, exige a confirmação local do operador
antes de liberar a sessão. O aviso a seguir continua informativo.

O JSON descreve o trabalho observado nesse turno incompleto. O runtime
não grava o turno como concluído nem desfaz ou repete as ferramentas.
O `session_id` identifica a sessão, mas o histórico persistido pode não incluir
essas ações. Antes de retomar com `--session`, verifique o estado do destino
e informe o que já foi feito, especialmente se repetir a ação puder duplicar
seus efeitos.

Se o provedor falhar depois que uma ou mais ferramentas retornarem, o Lohra
inclui um resumo no aviso de falha da sessão. Por exemplo, se o provedor
recusar a resposta de `write_file`, o próximo pedido com o aviso informa ao
modelo que uma chamada de `write_file` retornou. O aviso orienta a verificar
os efeitos antes de repetir a operação. Uma ferramenta pode ter retornado
um erro ou só parte do resultado. A decisão de tentar novamente exige
conferir o destino.

O resumo conta todas as chamadas que retornaram, inclusive as repetidas.
Lista até seis nomes na ordem das chamadas. Aceita de 1 a 64 letras ASCII,
dígitos, hífens ou sublinhados por nome. Outros nomes aparecem como
`[omitted]`. O resumo ocupa menos de 600 bytes e não copia os argumentos,
caminhos, identificadores de chamada, resultados ou conteúdo das ferramentas.
O aviso mantém a classificação da falha. A causa pode ser abreviada
pelo limite de 2.048 bytes do aviso completo.

A partir da reserva de uma intenção de escrita e na retomada com intenção
vigente, a mensagem do provedor pode revelar o pedido no aviso. Por isso
o chat informa um diagnóstico local no aviso, em `error` e em stderr,
como `CHAT_EFFECT_PROVIDER_FAILED (route_fault, ECONNREFUSED)`. Quando
disponível, o status HTTP também aparece. O prazo local conserva o código
`REQUEST_TIMEOUT`. Um servidor que devolva esse texto em um erro HTTP
recebe o tratamento de falha remota. O campo `input` ainda identifica
o texto digitado no turno atual. Uma falha antes da reserva mantém o
diagnóstico habitual do provedor.

A entrega segue a fila de avisos da sessão e sua linhagem. Se o novo turno
falhar, o aviso continua pendente. Após a confirmação de um turno que
recebeu o aviso, ele sai da fila de pendências. O limite de espaço pode adiar
a entrega. O aviso não garante que um efeito ocorra apenas uma vez. Em
cancelamentos, o tratamento específico de interrupção permanece inalterado.

## Contexto do próximo pedido após interrupção

O chat registra em `sessions.chat_request_id` o identificador da mensagem
ativa que dá contexto à continuação. A coluna `chat_request_scope` limita
o uso desse identificador ao diálogo ou à combinação de diretório físico
e contrato de arquivo ou de obrigações. Essas colunas opcionais não
guardam texto nem resumo do pedido. A migração deixa ambas vazias em
sessões antigas.

Na aquisição da sessão, a CLI invalida a marca antes de chamar o modelo.
Somente a gravação do histórico sob a mesma posse pode restabelecê-la,
inclusive ao guardar a entrada após faltar um insumo. Gravar somente
consumo ou um aviso não restabelece a marca. Se a CLI cair nesse intervalo,
ou se a mensagem deixar de estar ativa, a
[continuação curta verificada](aceite-chat.md#queda-antes-da-primeira-escrita)
exige o pedido completo. Essa barreira evita uma ação nova sem contexto.
Ela não recupera consumo anterior que o provedor ainda não informou.

Rode `npm run prova -- retomada-antes-do-efeito` para conferir a interrupção
por SIGINT e SIGKILL no Mac após uma leitura e antes de gravar o destino.
A prova usa a CLI em processos descartáveis e um servidor local que
conhece o resultado mesmo sem receber o pedido. Compara o histórico,
os contadores da sessão, a fonte e o destino antes e depois da recusa e
confere o reenvio explícito da instrução.

## Verificação

`npm run prova -- chat-falha-parcial` exercita os dois cenários com respostas
HTTP simuladas. A escrita e a leitura usam um diretório temporário. O teste
confere o conteúdo do arquivo, a quantidade de execuções e o JSON do chat.

`npm run prova -- aviso-efeitos-parciais` verifica também o pedido enviado
por um novo processo ao retomar a sessão. Um servidor local recusa a primeira
retomada. O teste confere a nova entrega, a confirmação após sucesso e o
isolamento de outra sessão.
