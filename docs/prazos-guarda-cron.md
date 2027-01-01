# Prazos da guarda do cron

No [job de macOS da PR #1295](https://github.com/marcelusfernandes/lohra-ts/actions/runs/53050117658/job/164270143861),
o Vitest interrompeu a leitura por `CronStore.list()` em 5.063 ms e a disputa
pela transação em 5.026 ms. O limite genérico era de 5.000 ms. Uma única
barreira de preparação já podia levar 7.000 ms. O log registra a interrupção,
sem medir quanto tempo cada processo levou para iniciar.

No [job da PR #1299 em `e6d6a10c`](https://github.com/marcelusfernandes/lohra-ts/actions/runs/53051987008/job/164276365085),
o concorrente B passou por `READY`, mas o teste esgotou os 4.000 ms até
`close` sem ter recebido nada em `stderr`. A primeira abertura do banco
carrega o módulo nativo do SQLite depois de `READY`. Ainda faltam a tentativa
de obter a guarda, o fechamento do banco e a entrega da saída. O registro
do job não permite concluir em qual dessas etapas B estava.

## O que os dois testes verificam

Cada caso usa um diretório temporário próprio e processos Node reais. O
detentor entra na transação antes de o concorrente tentar a leitura ou a
entrada na guarda. O concorrente deve terminar com código 2, causa
`SQLITE_BUSY` e mensagem `timed out after 2000 ms`. O detentor deve continuar
vivo até a liberação explícita e terminar com código zero. A leitura seguinte
deve funcionar. No teste direto da guarda, o registro completo de entradas e
saídas deve ser `ENTER-A`, `EXIT-A`, `ENTER-C`, `EXIT-C`.

Os dois testes separam três esperas.

1. Cada processo tem 7 segundos para sinalizar a barreira de preparação.
2. O concorrente tem 10 segundos após a barreira para informar o resultado
   da guarda em `stdout`. Essa janela inclui a carga do módulo nativo e a
   tentativa real de 2 segundos do SQLite. O teste exige
   `GUARD_RESULT SQLITE_BUSY`. Uma entrada indevida produz `GUARD_RESULT OK`.
3. Só depois do resultado o teste aguarda até 4 segundos por `close` do
   concorrente e confere a saída completa, inclusive `stderr`. O detentor tem
   os mesmos 4 segundos a partir da liberação.

O limite total de cada teste soma preparo e fechamento por processo, uma
janela de contenção e um segundo de margem. São 33 segundos para a leitura e
44 para a guarda. O detentor encerra com erro após 25 segundos sem liberação,
o suficiente para as três etapas do concorrente e 4 segundos de margem.
Em caso de falha, a limpeza sinaliza apenas os filhos ainda vivos do teste,
aguarda o fechamento e remove os diretórios que criou.

## Como reproduzir

Execute `npm run prova -- prazos-guarda-cron` para medir os dois arquivos sem
interferência. Para comparar `60e94fb7` (prazo global), `e6d6a10c` (prazo
único após a barreira) e a correção, rode o bloco abaixo na raiz de cada
revisão com as dependências instaladas. O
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
  const concorrente = (loja && modo === "list") || (guarda && process.argv[6] === "B");
  const pausar = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  if (concorrente && process.env.CONTROLE === "carga") {
    const carregar = process.dlopen.bind(process);
    process.dlopen = (modulo, arquivo, ...args) => {
      if (arquivo.endsWith("better_sqlite3.node")) pausar(2550);
      return carregar(modulo, arquivo, ...args);
    };
  }
  if (concorrente && process.env.CONTROLE === "escrita") {
    const escrever = process.stderr.write.bind(process.stderr);
    process.stderr.write = (...args) => {
      pausar(2550);
      return escrever(...args);
    };
  }
}
JS
  for controle in atraso carga escrita desvio; do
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

O atraso deve reproduzir os dois erros de 5.000 ms em `60e94fb7` e
passar nos dois casos corrigidos. Confira as duas medições do preload e a
duração de cada teste no relatório.

Na revisão `e6d6a10c`, acrescentar 2.550 ms à carga do módulo nativo
(`carga`) ou antes da escrita em `stderr` (`escrita`) reproduz a mesma falha
de 4.000 ms com `stderr` vazio. No segundo caso o SQLite já retornou.
Na revisão corrigida os dois controles devem passar. Para testar os limites,
substitua o atraso de `carga` por 10.500 ms e o de `escrita` por 4.700 ms.
O primeiro deve acusar `guard result` em 10.000 ms. O segundo deve acusar
`close` em 4.000 ms e mostrar `GUARD_RESULT SQLITE_BUSY` no diagnóstico.

O controle `desvio` direciona apenas os concorrentes para uma segunda
guarda no mesmo diretório temporário. Ambos
conseguem entrar e terminam com código zero. **Os dois testes têm de falhar**
na comparação com o código 2. Esse controle manual é necessário porque
`ci:controle-negativo` retorna `SKIP` quando só os testes existentes, seus
auxiliares, a declaração de prova e a documentação mudam.
