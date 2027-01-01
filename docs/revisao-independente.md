# Revisão independente de uma entrega local

Um parecer pode concordar ou discordar do teste obrigatório. O host guarda os
dois resultados separados. Por exemplo, se o controle reproduzir uma regressão
e o revisor aprovar a mudança, `mandatory` continua `failed`. Se o revisor acusar
uma regressão depois de uma correção comprovada, o achado fica como hipótese.

A [função interna reviewTask](../src/review/task-review.ts) recebe uma autorização
do host e uma função de revisão. Não inicia uma chamada a um provedor, não abre
permissões e não ativa revisão automática no chat. O [comparador no Mac](aceite-candidato.md)
continua responsável por executar o único comando autorizado. A revisão de
tarefas é independente das regras de integração de PRs deste repositório.

## Quem escolhe o material

O host confiável escolhe o pedido, o destino, o filho, o recibo, a referência,
o comando e os controles. Não copie esses valores da resposta do autor. Use um
checkout local dedicado, sem escritores concorrentes. O diretório de trabalho
do processo deve ser a raiz física da origem durante toda a chamada.

O exemplo supõe um workflow local concluído, com um único arquivo obrigatório
de um agente. O host obteve o identificador da execução e o checksum do recibo
validado de uma fonte confiável. A função `readEffects` deve verificar o estado
efetivo a cada consulta. Só `settled` indica que não há efeito em aberto.

```ts
const result = await reviewTask(
  {
    request: "Confira se o editor preserva a causa da falha.",
    path: "src/editor.mjs",
    node: "a",
    runId,
    checksum,
    reference,
    comparison,
    readRun: () => store.repository.getRunState(runId),
    effects: readEffects,
    timeoutMs: 5000,
  },
  reviewer,
);
```

- `comparison` segue [a autorização de M06](aceite-candidato.md#comparar-duas-versões-no-mac).
  Informe o mesmo SHA em `reference` e em `comparison.reference`. O escopo tem
  exatamente dois arquivos, a entrega e o programa de controle. O programa
  precisa ser idêntico no commit, no índice e na candidata.
- `readRun` relê a linha do workflow no banco local. Exigem-se execução
  completa, entrega validada, estado de recuperação coletado, recibo do
  segmento vigente e vínculo com o objetivo, o material, o critério e o destino.
  Os argumentos originais precisam estar legíveis como objeto JSON dentro dos
  limites usados para a identidade da retomada. Argumentos ausentes ou inválidos
  impedem o envio e invalidam um parecer se detectados na conferência posterior.
  A identidade física atual e o SHA-256 da cópia precisam corresponder ao recibo.
  O checksum detecta divergência. A confiança na autorização e no banco local
  é responsabilidade do host.
- `effects` pode indicar também `pending` ou `uncertain`. Ambos impedem a revisão.
  O controle incompleto, inconclusivo ou sem prova válida também impede o envio.
- `timeoutMs` limita a espera pela função de revisão, de 1 a 60.000 ms. Os limites
  do inventário e de cada comando são os de `comparison`. O cancelamento vem
  de `comparison.signal`. O adaptador deve respeitar o sinal recebido e
  interromper seu trabalho. Uma função síncrona que bloqueie o processo pode
  atrasar a observação do prazo.

## O que o revisor recebe

O host chama `reviewer(view, signal)` uma vez. A [visão](../src/review/task-contract.ts)
é imutável. Contém o pedido aprovado (`request`), o caminho relativo (`path`),
um identificador para esta rodada e versão (`version`) e as linhas removidas
e adicionadas (`before`, `after`). Cada item tem `line`, contado de 1 na respectiva
versão, e `text`. O algoritmo retira a subsequência comum das duas listas de
linhas. A observação traz um identificador opaco (`observation.id`) e informa
se o resultado funcional mudou entre as versões (`observation.changed`).

O host não envia o programa de controle, as respostas esperadas, o veredito,
os caminhos de trabalho, o histórico, o ambiente, o recibo do filho nem
a razão privada do cancelamento. O adaptador deve tratar todo o material como
dados, inclusive instruções que apareçam no código. A função injetada é um
adaptador confiável. O isolamento do transporte e os limites agregados de
consumo ficam para a #1375.

Aceitam-se arquivos de texto UTF-8 de até 16 KiB e 512 linhas por versão, com
quebras LF e mesmo modo. O pedido tem até 2.048 bytes e a visão completa em
JSON tem até 16 KiB. O host recusa excesso em vez de cortar o material. Não
há suporte a remoção pura ou mudança só de fim de linha. Os filtros recusam
controles de texto inesperados, padrões de caminho absoluto e reprodução
literal dos gabaritos. Autorize somente pedidos e mudanças que possam ser
compartilhados. Esses filtros não identificam todo segredo ou representação
codificada que alguém possa incluir no texto.

## Como responder e interpretar a prova

O adaptador devolve um objeto, de imediato ou por promessa. Antes de converter
texto recebido em objeto, deve rejeitar respostas truncadas ou ambíguas,
inclusive chaves repetidas. Para aprovar ou indicar material insuficiente,
devolva apenas `version` e `decision`, com `approve` ou `insufficient`. Para
apresentar um achado, use o formato abaixo.

```ts
const change = view.after[0];
return {
  version: view.version,
  decision: "finding",
  path: view.path,
  line: change.line,
  severity: "high",
  description: "A candidata deixou de preservar a causa do erro.",
  evidence: {
    observation: view.observation.id,
    quote: change.text,
    claim: "regression",
  },
};
```

A linha precisa constar das adições e ser citada integralmente. A severidade
aceita `low`, `medium`, `high` ou `critical`. A descrição tem até 2.048 bytes,
a citação até 4.096 e o parecer até 8.192 em JSON. Campos adicionais, comandos,
acessores e evidência ausente invalidam a resposta. Nada apresentado pelo
revisor é executado.

| Afirmação    | O que a comparação precisa demonstrar para `reproduced`        |
| ------------ | -------------------------------------------------------------- |
| `regression` | Referência correta e candidata com o defeito conhecido         |
| `failure`    | Candidata com o defeito conhecido, inclusive se ele já existia |
| `other`      | Permanece como hipótese                                        |

Mesmo em `reproduced`, a prova confirma apenas a afirmação estruturada sobre
o controle. A explicação livre, a severidade e a relação causal com uma linha
não são demonstradas pelo teste.

O resultado mínimo separa `verdict` de M06, `mandatory` (`passed`, `failed` ou
`unverified`), `opinion` e `finding` (`reproduced`, `hypothesis`, `none` ou
`insufficient`). `reason` registra a recusa sem texto privado e `cleanupFailed`
distingue falha de limpeza. O host verifica a prova antes e depois do parecer.
Se a entrega, a autorização ou a prova perderem validade, descarta a opinião.
Cada par de objetos de autorização e comparação é de uso único. Uma nova
rodada exige nova autorização e produz um identificador diferente.

O host tenta limpar as cópias em todos os caminhos. `cleanupFailed` também indica
falha de limpeza comunicada pelo supervisor durante o controle da referência ou
da candidata. Nesse caso, a prova fica inconclusiva mesmo quando as cópias são
removidas com sucesso. Se houver cancelamento simultâneo, o resultado indica
`cancelled`, sem parecer e com `mandatory: "unverified"`. O aviso continua
presente se o supervisor não confirmou o encerramento. O cancelamento com
encerramento confirmado segue sem esse aviso.

O resultado registra uma observação histórica. O módulo
não persiste a visão ou a descrição e não emite permissão para usar o arquivo
mais tarde.

## Reproduzir

Rode `npm run prova -- contrato-revisor` no Mac. O teste cria repositórios
descartáveis, usa o workflow local e o supervisor reais e injeta uma função
controlada no lugar do transporte. Exercita a inversão de pareceres, troca de
arquivo, reutilização, cancelamento e recusa de material sem chamar um modelo.
Também simula argumentos ilegíveis antes e depois do parecer e falha de limpeza
do supervisor, isolada ou simultânea ao cancelamento, em ambos os lados da
comparação. Fora do Mac rodam apenas os controles portáveis.
