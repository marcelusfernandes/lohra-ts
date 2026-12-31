# Prazos da guarda do cron

No [job de macOS da PR #1295](https://github.com/marcelusfernandes/lohra-ts/actions/runs/53050117658/job/164270143861),
o Vitest interrompeu a leitura por `CronStore.list()` em 5.063 ms e a disputa
pela transação em 5.026 ms. O limite genérico era de 5.000 ms. Uma única
barreira de preparação já podia levar 7.000 ms. O log registra a interrupção,
sem medir quanto tempo cada processo levou para iniciar.

## O que os dois testes verificam

Cada caso usa um diretório temporário próprio e processos Node reais. O
detentor entra na transação antes de o concorrente tentar a leitura ou a
entrada na guarda. O concorrente deve terminar com código 2, causa
`SQLITE_BUSY` e mensagem `timed out after 2000 ms`. O detentor deve continuar
vivo até a liberação explícita e terminar com código zero. A leitura seguinte
deve funcionar. No teste direto da guarda, o registro completo de entradas e
saídas deve ser `ENTER-A`, `EXIT-A`, `ENTER-C`, `EXIT-C`.

Cada processo tem até 7 segundos para sinalizar a barreira. Depois do sinal
do concorrente ou da liberação do detentor, o teste dá até 4 segundos para
o fechamento. Esse prazo inclui a espera de 2 segundos do SQLite. O teste
de leitura tem limite total de 23 segundos para dois processos e o da
guarda, de 34 segundos para três. Cada total inclui um segundo de margem.
Os detentores também encerram com erro após 15 segundos sem liberação.
Em caso de falha, a limpeza sinaliza apenas os filhos ainda vivos do teste,
aguarda o fechamento e remove os diretórios que criou.

## Como reproduzir

Execute `npm run prova -- prazos-guarda-cron` para medir os dois arquivos sem
interferência. Para comparar a revisão `test(red):` com a correção, rode o
bloco abaixo na raiz de cada revisão com as dependências instaladas. O
preload do Node só afeta o comando de teste. O primeiro controle atrasa o
início de cada detentor em 3.500 ms, antes de abrir o SQLite. Somada à
contenção, a duração de cada caso ultrapassa cinco segundos.

```sh
(
  set -eu
  dir=$(mktemp -d)
  touch "$dir/medidas.txt" "$dir/controle.mjs"
  trap 'rm "$dir/medidas.txt" "$dir/controle.mjs" && rmdir "$dir"' EXIT
  cat > "$dir/controle.mjs" <<'JS'
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as esperar } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";

const nome = basename(process.argv[1] ?? "");
const loja = nome === "cron-store-worker.ts";
const guarda = nome === "cron-store-guard-worker.ts";
const modo = process.argv[loja ? 2 : 3];
if (isMainThread && (loja || guarda)) {
  if (process.env.CONTROLE === "atraso" && modo === "hold") {
    const inicio = performance.now();
    await esperar(3500);
    const ms = Math.round(performance.now() - inicio);
    appendFileSync(new URL("medidas.txt", import.meta.url), nome + " " + ms + " ms\n");
  }
  if (process.env.CONTROLE === "desvio") {
    if (loja && modo === "list") process.argv[3] += "/isolado";
    if (guarda && modo === "enter" && process.argv[6] === "B") process.argv[2] += ".isolado";
  }
}
JS
  for controle in atraso desvio; do
    codigo=0
    CONTROLE="$controle" NODE_OPTIONS="--import=$dir/controle.mjs" \
      npm test -- tests/cron-store-cross-process.test.ts tests/cron-store-guard.test.ts \
      --reporter=verbose -t 'does not let a live guard holder|never steals a living paused owner' \
      || codigo=$?
    echo "$controle terminou com código $codigo"
    if [ "$controle" = atraso ]; then cat "$dir/medidas.txt"; fi
  done
)
```

O atraso deve reproduzir os dois erros de 5.000 ms na revisão vermelha e
passar nos dois casos corrigidos. Confira as duas medições do preload e a
duração de cada teste no relatório. O controle `desvio` direciona apenas os
concorrentes para uma segunda guarda no mesmo diretório temporário. Ambos
conseguem entrar e terminam com código zero. **Os dois testes têm de falhar**
na comparação com o código 2. Esse controle manual é necessário porque
`ci:controle-negativo` retorna `SKIP` quando só os testes existentes, seus
auxiliares, a declaração de prova e a documentação mudam.
