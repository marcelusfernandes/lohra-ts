# Decidir se há progresso na correção

A [política de correção](../src/conversation/correction.ts) avalia fatos
locais de uma única obrigação. O host fornece a falha observada, a
autorização vigente e o consumo acumulado do turno. A política informa
se há uma correção candidata, um impedimento ou uma conclusão comprovada.
O [chat da CLI](aceite-chat.md#correções-retomada-e-limites) usa a política no
mesmo turno para contratos simples de arquivo e de comando. O aceite
continua sendo calculado pelo verificador do contrato.

## Exemplo de cálculo

O host confere os valores definidos no [contrato de arquivo](aceite-chat.md).
Na primeira proposta, a soma verificada é 71. Na seguinte, é 72. Os
identificadores abaixo são ilustrativos. Na execução, o host precisa
vincular cada identidade às informações que conferiu.

```ts
import { createCorrectionPolicy } from "./src/conversation/correction.js";

const policy = createCorrectionPolicy({
  proposals: 3,
  calls: 12,
  effects: 5,
  elapsedMs: 10000,
  tokens: 5000,
  costMicros: null,
});
const used = {
  proposals: 1,
  calls: 1,
  effects: 0,
  elapsedMs: 100,
  tokens: 150,
  costMicros: null,
};
const original = { operation: "report", material: "inputs-v1", result: "checked-71" };
policy.observe({ signal: "data-error", fact: original, used });
const fact = { ...original, result: "checked-72" };
const correction = policy.decide({ kind: "data", fact }, { gate: "ready", authorized: true, used });
```

A decisão `advance` vale para essa proposta e exige observação posterior.
A conta corrigida ainda precisa chegar ao destino pelas verificações
normais. Uma segunda consulta à mesma instância enquanto falta o recibo
devolve `stop` com motivo `awaiting-result`.

Somente depois que o host confirmar a entrega e contabilizar o trabalho,
uma observação `verified` pode concluir a obrigação.

```ts
const final = { ...used, proposals: 2, calls: 2, effects: 1, tokens: 260 };
policy.observe({ signal: "verified", fact, used: final });
const completion = policy.decide(null, { gate: "ready", authorized: true, used: final });
```

## O que serve de evidência

Forneça objetos simples criados pelo host. Nunca repasse mensagens do
modelo, resultados brutos de uma ferramenta ou campos livres do pedido
como uma observação. A biblioteca não autentica quem a chama. O host
determina o diagnóstico pelo evento de origem e pela prova atual. Uma saída
zero sem o teste autorizado ou sem o artefato exigido não encerra a tarefa.
Os [sinais agregados](sinais-de-entrega.md) não bastam para identificar
qual obrigação foi satisfeita.

- `operation` identifica a mesma operação, obrigação e destino autorizado.
  Mudança de alvo ou tipo exige nova análise do host.
- `material` identifica a versão relevante das entradas, artefatos e
  controles. Use os fatos conferidos, sem incluir identificador de chamada,
  instante, pedido, explicação, tentativas ou custo. Voltar ao material
  anterior deve recuperar a mesma chave.
- `result` identifica o resultado verificável. Em um contrato de cálculo,
  use os valores validados dos campos exigidos na ordem fixa dos critérios.
  Um valor fora dessa projeção, a ordem das chaves e a formatação do JSON
  não mudam o resultado. Para um contrato de digest, os próprios bytes
  importam. Para um teste, mudar a descrição do erro não comprova edição.

Quando o host comprova um comando inválido, use um diagnóstico estável.
Por exemplo, mudar de 80 para 60 linhas em uma consulta sem fechar uma
aspa mantém `unclosed-single-quote`. Para prosseguir, o host precisa
confirmar a correção sintática (`syntax-valid`) e conferir separadamente a
autorização do comando **literal**. A política não interpreta comandos nem
infere erro de sintaxe pelo texto de stderr. Se o comando puder ter deixado
efeitos, use `uncertain-effect` até a reconciliação.

## Decisões e limites

| Sinal observado   | Condição para `advance`                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `data-error`      | O verificador rejeitou dados sem executar a escrita. A projeção conferida da nova proposta ou a versão dos insumos mudou. |
| `test-failed`     | O teste efetivamente alcançou uma falha funcional. Uma edição ou um novo insumo mudou a versão verificada desde então.    |
| `invalid-command` | O host confirmou a sintaxe da nova proposta. O comando continua sujeito à autorização literal.                            |

Use uma instância por obrigação e compartilhe os totais do turno entre
elas. Confirme a ausência de efeitos incertos e de bloqueios antes de
usar `gate: "ready"` e `authorized: true`. A decisão não cria permissão.
Continue aplicando os contratos existentes e os limites reais no momento
da operação. Não há previsão do custo futuro.

| Campo de `used` e do teto | Unidade cumulativa                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `proposals`               | Propostas de dados submetidas ao verificador, inclusive as rejeitadas. O teto efetivo é o menor entre três e o limite do turno. |
| `calls`                   | Chamadas já contabilizadas pelo host.                                                                                           |
| `effects`                 | Admissões de ações com efeitos, inclusive testes que falharam.                                                                  |
| `elapsedMs`               | Tempo desde o início do turno pelo relógio monotônico do host, em milissegundos.                                                |
| `tokens`                  | Consumo acumulado medido pelo host.                                                                                             |
| `costMicros`              | Custo em milionésimos da unidade monetária do teto, calculado pelo host.                                                        |

Informe números inteiros seguros não negativos, sempre como totais, inclusive
o trabalho anterior à primeira falha. Um valor menor que o registrado
bloqueia a correção. `null` só é permitido para tokens e custo. No teto,
indica que o host não impõe esse limite. Na medição, indica uma lacuna.
Medições posteriores parciais não recuperam o que faltou. Uma lacuna com
teto exigido interrompe a decisão. Não arredonde o gasto para baixo.

A política compara chaves internas derivadas das três identidades, cada
uma com até 256 caracteres ASCII entre letras, algarismos, ponto,
dois-pontos, sublinhado e hífen. Em testes, o diagnóstico pode variar
sem que a versão testada mude. A política retém as versões anteriores para
impedir ciclos do tipo A → B → A. Limita cada instância a 64 observações,
sem descartar o início para abrir espaço. Os registros devolvidos contêm
apenas decisão, motivo, ação e contadores. Não inclua o pedido ou a saída
do programa nos identificadores.

Uma consulta sem progresso devolve `stop`. Ela não consome uma nova
proposta nem permite outra chamada ao modelo. O host pode comparar, com o
mesmo estado, uma alternativa que **já** possua evidência diferente.
Uma interrupção definitiva bloqueia a instância. A retomada de uma tarefa
com efeito incerto exige [conciliação](chat-retomada-segura.md).

| Motivo de parada                                     | Próximo passo                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `paused`, `cancelled`, `refused`                     | Aguardar retomada explícita quando houver pausa. Respeitar o cancelamento e a recusa. |
| `denied`, `delegated`                                | Conferir permissão e manter a decisão local. Não há correção por agentes filhos.      |
| `uncertain-effect`                                   | Conciliar o efeito antes de outra tarefa.                                             |
| `environment`, `transport`                           | Conferir o ambiente ou a conexão. A política não muda a rota de inferência.           |
| `missing-input`, `invalid-input`                     | Fornecer ou corrigir o insumo identificado pelo host.                                 |
| `missing-test`                                       | Confirmar o teste exigido. Um comando diferente não prova que o teste falhou.         |
| `unknown`, `inconsistent`                            | Conferir a prova antes de prosseguir.                                                 |
| `limit`, `history-limit`, `unmeasured`, `accounting` | Conferir os limites e a medição sem reiniciar contadores.                             |

Reproduza as sequências sem inferência com `npm run prova -- decisao-de-correcao`.

## Correção no chat da CLI

Se uma proposta de arquivo falhar, o verificador compara os campos exigidos
com os das propostas anteriores. No contrato de hash, compara os bytes.
Uma proposta equivalente, inclusive depois de uma proposta diferente, encerra
a tentativa com `correction.reason: "no-progress"`. Ela não gasta uma
proposta adicional nem grava o arquivo. O contrato permite até três propostas
distintas. Um lote concorrente continua sujeito à verificação de ordem.

No contrato de comando, o host recusa as cópias simultâneas de um comando
quando a análise sintática confirma o erro. A comparação preserva o texto
literal. Um comando parecido que passe pelas guardas continua elegível.
Após falha funcional, a repetição do mesmo lote de efeitos já recusado
encerra por `no-progress` se os controles e artefatos conferidos continuam
os mesmos. IDs de ferramentas e formatação dos argumentos não mudam essa
comparação. Uma chamada válida isolada pode seguir após a primeira recusa.
Se o host perder um artefato ou não conseguir confirmar seu estado ao
verificar um lote recusado após falha funcional, a tentativa encerra com
`CHAT_VERIFY_ARTIFACT_UNAVAILABLE` e `correction.reason: "uncertain-effect"`.
A pendência fica disponível para conciliação, sem nova reserva de efeito
nem nova chamada ao modelo.

Em uma verificação por comando, o teste literal pode rodar de novo depois
de uma falha funcional quando a versão verificada dos artefatos mudou.
Uma escrita com os mesmos bytes ou que retorna a uma versão já considerada
durante a correção é barrada antes da reserva. O teste que altera o material
ou a perda de uma prova já obtida interrompe a correção e preserva a
pendência para conciliação. Falha funcional é comprovada pelo
[recibo do teste local](aceite-comando.md#autorizar-correção-após-falha-funcional)
e pela opção explícita `functional_failure` do contrato simples. A admissão do
primeiro teste já consome um efeito mesmo quando o teste falha. O contrato
local pode declarar `"effect_limit": 2` para restringir as admissões nesse
turno. Gravações admitidas também consomem esse teto. Nenhuma operação de
reconciliação repõe o limite do turno interrompido.

O host distingue sintaxe inválida de retorno não zero do programa.
O reconhecimento de sintaxe usa o modo de análise sem execução de
`/bin/sh` para comandos simples. No terminal padrão, essa análise requer
que o shell configurado seja `/bin/sh`. Um composto, shell diferente ou
erro sem prova de execução limpa não sustenta uma correção automática.
A única proposta de terminal elegível após esse diagnóstico continua
sendo o comando literal do contrato, em lote isolado e no diretório
confirmado. Um código 2 ou um trecho de stderr não dão esse diagnóstico.
Confira efeitos pendentes antes de reconhecer a sessão ou iniciar outra
tarefa.

O campo `correction` tem decisão, motivo, próxima ação e contadores do
laço principal. As chamadas auxiliares continuam nos contadores próprios
do envelope. O campo não tem o pedido, caminhos ou a saída do terminal.
Uso faltante e custo sem preço confirmado são nulos. A CLI preserva
o recibo e os resultados individuais de ferramentas.

A correção automática fica restrita aos contratos simples locais. Para
contratos compostos, use os recibos por obrigação e as proteções de
retomada existentes. O contrato composto é inválido quando um critério
inclui `effect_limit`, `required_inputs` ou `functional_failure`. Uma falha
local não autoriza delegação e a integração com filhos depende do vínculo da #1247. Recusas, cancelamento, pausa,
corte e efeitos pendentes não concedem uma nova admissão.

Para reproduzir no Mac com um servidor de teste local e o verificador
real no processo da CLI, rode `npm run prova -- correcao-com-progresso`.
