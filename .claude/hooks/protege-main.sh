#!/bin/sh
# PreToolUse hook (Bash): proteção da main do lado do cliente — camada 1
# (ADR 0004 itens 4 e 9; .claude/hooks/README.md). Nega, antes de o comando rodar:
#
#   1. push forçado (--force*, -f, +refspec) em qualquer branch — sem válvula
#   2. push direto em main/master (ref explícita, HEAD:main, ou push a partir de main)
#   3. apagar main/master (git branch -D, git push --delete, :main)
#   4. gh pr merge --admin — sem válvula
#   5. gh pr merge --squash / --rebase (-s / -r) — ADR 0004 exige merge commit; sem válvula
#   6. gh pr merge (ou gh api -X PUT repos/<o>/<r>/pulls/<n>/merge, #1206) sem
#      todos os checks verdes, ou sem a label review:approved — a condição
#      mecânica de merge da ADR 0004. Pela API, merge_method diferente de merge
#      e --input (método não verificável) são negados; gh pr merge exige o
#      número da PR. Checks e PR são lidos só por REST (gh api): o GraphQL do gh
#      é recusado nas sessões em nuvem. Vale o check run mais recente por nome,
#      mais os status de commit.
#      WAIVER de classe (issue #61): se TODOS os arquivos da PR são classe `docs`
#      (docs/**, README.md, CLAUDE.md, AGENTS.md — ADR 0004 item 7), a label é
#      dispensada (avisado no stderr); os checks verdes continuam obrigatórios.
#
# Os modos `--all`/`--mirror` do push contam como push em main (empurram toda branch).
# Prefixos com flag: `sudo -u X [--]`, `env -i`, `env -u X`/`env -uX`,
# `env VAR=x [--]`, `nice -n N`/`nice -nN` são atravessados (valor separado ou
# colado ao flag; #77).
#
# O waiver de docs exige `changedFiles == files.length`: o `gh`
# devolve no máximo 100 arquivos em `files`, e uma lista truncada NÃO prova que
# tudo é docs — nega, pedindo a label (fail-closed; revisão da PR #66).
#
# BANCADA (tests/protege-main.test.ts): `LOHRA_BENCH=1` é o único portão que
# habilita as seams LOHRA_PM_BRANCH (branch atual), LOHRA_PM_CHECKS_JSON (lista
# normalizada `[{name,state}]`), LOHRA_PM_VIEW_JSON (PR normalizada
# `{head,labels,changedFiles,files:[{path}]}`) e LOHRA_PM_ARGS_OUT
# (arquivo onde o hook anexa, uma por linha, a linha de comando `gh` que
# executaria — a bancada prova que `--repo` e o número da PR são repassados).
# Sem o portão nenhuma é lida.
#
# Válvulas, para bootstrap e operação humana consciente (valem no ambiente do
# hook OU escritas no próprio comando, ex.: `LOHRA_PERMITE_PUSH_MAIN=1 git push`):
#   LOHRA_PERMITE_PUSH_MAIN=1   libera o item 2 (nunca o 1)
#   LOHRA_MERGE_LIVRE=1         libera o item 6 (nunca o 4 nem o 5)
#   LOHRA_MERGE_AUTORIZADO=<n>  libera só os checks não verdes do item 6, e só para
#                               o merge da PR <n> exata (gh pr merge <n> ou o <n>
#                               do endpoint da API); a label, a PR sem checks, os
#                               itens 4/5 e merge_method diferente de merge
#                               continuam negados (#944, #1206).
#                               Uso: OK explícito do owner para aquela PR, citado no
#                               comentário de merge.
#
# MERGE PELA API (#1206): `gh api` com `/pulls/<n>/merge` e método PUT é achado
# varrendo o comando INTEIRO (aspas, continuação de linha, URL absoluta, query e
# flags curtas do pflag não o escondem). Método numa variável, --input e mais
# de uma PR no mesmo comando são negados por não serem verificáveis. Antes da
# regra, o comando é normalizado (#1211): percent-encoding decodificado, barras
# repetidas colapsadas, segmentos . e .. resolvidos; número da PR fora de dígitos
# e percent-encoding inválido com PUT negam. O filtro em shell inclui `api`.
#
# LIMITE DECLARADO (rodada 3, PR #38): o hook lê comandos em POSIÇÃO DE COMANDO —
# início, ou depois de ; | & && || ( ) { } crase e quebra de linha — com os
# prefixos VAR=x, sudo, env, command, builtin, exec, time, nohup, nice, `\`, e as
# palavras if/elif/while/until/then/do/else/!. Evasão deliberada (eval, sh -c,
# variáveis, aliases, scripts) está FORA do escopo deste hook e é backstop das
# camadas 2–4 (pre-push nativo, ruleset, guarda-main). Falso positivo em texto
# como dado depois de um separador (heredoc, echo "…; git push …") é aceito na
# direção segura.
#
# Contrato: JSON da chamada em stdin; nega com permissionDecision "deny" + exit 2.
# Parser em node (pré-requisito do projeto; sem jq). FAIL-CLOSED se node ou git
# faltarem. Portado do Apollo (protege-main.sh); substitui o block-force-push.sh.
set -u
payload=$(cat)

# `api` entra no filtro (#1211): `gh api .../%6Derge` não contém `merge` e só
# vira o endpoint de merge depois da normalização feita no node.
case "$payload" in
  *push*|*merge*|*branch*|*"pr "*|*api*) ;;
  *) exit 0 ;;
esac

deny_missing() {
  reason="Bloqueado por .claude/hooks/protege-main.sh: $1 ausente no PATH; nego por segurança (fail-closed)."
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}' "$reason"
  echo "$reason" >&2
  exit 2
}
command -v node >/dev/null 2>&1 || deny_missing node
command -v git >/dev/null 2>&1 || deny_missing git

PM_PAYLOAD="$payload" node -e '
  const { spawnSync } = require("child_process");
  const raw = process.env.PM_PAYLOAD || "";
  let j; try { j = JSON.parse(raw); } catch { process.exit(0); }
  if (j.tool_name !== "Bash") process.exit(0);
  const cmd = (j.tool_input && j.tool_input.command) || "";
  const cwd = j.cwd || process.cwd();
  const bench = process.env.LOHRA_BENCH === "1";
  const seam = (nome) => (bench && ("LOHRA_PM_" + nome) in process.env) ? String(process.env["LOHRA_PM_" + nome]) : undefined;

  const PROTEGIDAS = /^(?:refs\/heads\/)?(?:main|master)$/;
  const negar = (motivo) => {
    const reason = "Bloqueado por .claude/hooks/protege-main.sh: " + motivo +
      " Ver docs/adr/0004-trabalho-autonomo.md e .claude/rules/git-workflow.md.";
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
    process.stderr.write(reason + "\n");
    process.exit(2);
  };
  const sh = (args) => {
    const r = spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
    return { ok: r.status === 0, out: String(r.stdout || ""), err: String(r.stderr || "") };
  };
  // Bancada: sob LOHRA_BENCH=1, LOHRA_PM_ARGS_OUT recebe a linha `gh` que seria executada (#77).
  const registrarArgs = (args) => {
    const alvo = seam("ARGS_OUT");
    if (alvo !== undefined) require("fs").appendFileSync(alvo, args.join(" ") + "\n");
  };
  const branchAtual = () => {
    const viaSeam = seam("BRANCH");
    if (viaSeam !== undefined) return viaSeam;
    const r = sh(["git", "rev-parse", "--abbrev-ref", "HEAD"]);
    if (!r.ok) negar("não consegui ler a branch atual (" + r.err.trim().slice(0, 120) + "); nego por segurança.");
    return r.out.trim();
  };
  const unquote = (t) => t.replace(/^(["\x27])(.*)\1$/, "$2");

  const valvula = (nome) => process.env[nome] === "1" || new RegExp("(?:^|[\\s;&|(){}`])" + nome + "=1(?=\\s)").test(cmd);
  const PERMITE_MAIN = valvula("LOHRA_PERMITE_PUSH_MAIN");
  const MERGE_LIVRE = valvula("LOHRA_MERGE_LIVRE");
  // Válvula por PR (#944): o número escrito no comando prevalece sobre o do ambiente.
  const mAutorizado = cmd.match(/(?:^|[\s;&|(){}`])LOHRA_MERGE_AUTORIZADO=(\S*)(?=\s)/);
  const MERGE_AUTORIZADO = mAutorizado ? mAutorizado[1] : String(process.env.LOHRA_MERGE_AUTORIZADO || "");

  // Segmentos em posição de comando (ver LIMITE DECLARADO no cabeçalho).
  const PALAVRAS = /^(?:(?:if|elif|while|until|then|do|else|!)\s+)*/;
  // sudo: flags com argumento (-u/-g/-C/-D/-h/-p/-r/-T) e flags soltas; env: -i, -u X, VAR=x
  const PREFIXOS = /^(?:\w+=\S*\s+|sudo(?:\s+(?:-[ugCDhprT]\s+\S+|-[A-Za-z]+|--\S*))*\s+|env(?:\s+(?:-i|-u\s*\S+|--\S*|\w+=\S*))*\s+|command\s+|builtin\s+|exec\s+|time\s+|nohup\s+|nice(?:\s+-n\s*\S+)?\s+|\\)*/;
  // Os marcadores do gh api ({owner}, {repo}, {branch}) não são agrupamento de
  // shell: protegidos antes do corte em chaves, senão o endpoint de merge se
  // parte e escapa da regra (#1206). O parser da API os devolve depois.
  const segmentos = cmd
    .replace(/\{(owner|repo|branch)\}/g, "\x01$1\x01")
    .replace(/&&|\|\|/g, "\n")
    .split(/[;|&\n(){}`]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(PALAVRAS, "").replace(PREFIXOS, "").replace(PALAVRAS, "").replace(PREFIXOS, ""));

  // Condições mecânicas de merge (ADR 0004), lidas só por REST: o GraphQL do
  // gh é recusado nas sessões em nuvem (#1206). Vale o check run mais recente
  // por nome, mais os status de commit; o waiver de classe docs dispensa só a
  // label. Sob LOHRA_BENCH, CHECKS_JSON e VIEW_JSON trazem a forma normalizada.
  const lerJson = (args, oque) => {
    registrarArgs(args);
    const r = sh(args);
    let v = null;
    if (r.ok) { try { v = JSON.parse(r.out); } catch {} }
    if (v === null || typeof v !== "object")
      negar("não consegui ler " + oque + " (" + (r.err || r.out || "sem saída").trim().slice(0, 160) + ").");
    return v;
  };
  const validarMerge = (numero, repoArg) => {
    const R = repoArg || "{owner}/{repo}";
    const argsPr = ["gh", "api", "repos/" + R + "/pulls/" + numero];
    const viewSeam = seam("VIEW_JSON");
    let pr = null;
    if (viewSeam !== undefined) {
      registrarArgs(argsPr);
      try { pr = JSON.parse(viewSeam); } catch {}
      if (!pr) negar("não consegui ler a PR (seam VIEW_JSON inválida).");
    } else {
      const p = lerJson(argsPr, "a PR");
      pr = { head: p.head && p.head.sha, labels: p.labels, changedFiles: p.changed_files, files: null };
    }
    const head = String(pr.head || "");
    if (!head) negar("não consegui ler o head da PR #" + numero + ".");
    const argsRuns = ["gh", "api", "repos/" + R + "/commits/" + head + "/check-runs?per_page=100"];
    const argsStatus = ["gh", "api", "repos/" + R + "/commits/" + head + "/status"];
    const checksSeam = seam("CHECKS_JSON");
    let lista = null;
    if (checksSeam !== undefined) {
      registrarArgs(argsRuns);
      registrarArgs(argsStatus);
      try { lista = JSON.parse(checksSeam || "[]"); } catch {}
      if (!Array.isArray(lista)) negar("não consegui ler os checks da PR (seam CHECKS_JSON inválida).");
    } else {
      const runs = lerJson(argsRuns, "os checks da PR");
      const status = lerJson(argsStatus, "os status da PR");
      const nRuns = Array.isArray(runs.check_runs) ? runs.check_runs.length : 0;
      const nStatus = Array.isArray(status.statuses) ? status.statuses.length : 0;
      if (Number(runs.total_count) > nRuns || Number(status.total_count) > nStatus)
        negar("a lista de checks da PR veio truncada (" + nRuns + " de " + runs.total_count + " check runs, " + nStatus + " de " + status.total_count + " status); nego por segurança.");
      const porNome = new Map();
      for (const c of Array.isArray(runs.check_runs) ? runs.check_runs : []) {
        const atual = porNome.get(c.name);
        if (!atual || Number(c.id) > Number(atual.id)) porNome.set(c.name, c);
      }
      lista = [...porNome.values()].map((c) => ({
        name: c.name,
        state: String(c.status === "completed" ? c.conclusion : c.status).toUpperCase(),
      }));
      for (const s of Array.isArray(status.statuses) ? status.statuses : [])
        lista.push({ name: s.context, state: String(s.state).toUpperCase() });
    }
    if (lista.length === 0) negar("a PR não tem nenhum check registrado; sem CI não há merge autônomo. (LOHRA_MERGE_LIVRE=1 só para bootstrap.)");
    const ruins = lista.filter((c) => !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(String(c.state).toUpperCase()));
    if (ruins.length) {
      const naoVerdes = ruins.map((c) => c.name + "=" + c.state).join(", ");
      if (!MERGE_AUTORIZADO) negar("checks não verdes: " + naoVerdes + ".");
      if (numero !== MERGE_AUTORIZADO)
        negar("checks não verdes: " + naoVerdes + "; LOHRA_MERGE_AUTORIZADO=" + MERGE_AUTORIZADO + " vale só para a PR nomeada no merge (aqui: " + numero + ").");
      process.stderr.write("protege-main: merge da PR #" + numero + " autorizado pelo owner (LOHRA_MERGE_AUTORIZADO) com checks não verdes: " + naoVerdes + "; os obrigatórios seguem com o ruleset.\n");
    }
    const temLabel = (pr.labels || []).some((l) => l && l.name === "review:approved");
    if (temLabel) return;
    // waiver de classe docs (ADR 0004 item 7): só a label é dispensada; checks acima já foram exigidos
    let arquivos = [];
    const argsFiles = ["gh", "api", "repos/" + R + "/pulls/" + numero + "/files?per_page=100"];
    if (viewSeam !== undefined) {
      registrarArgs(argsFiles);
      arquivos = Array.isArray(pr.files) ? pr.files.map((f) => String((f && f.path) || "")) : [];
    } else {
      const f = lerJson(argsFiles, "os arquivos da PR");
      arquivos = Array.isArray(f) ? f.map((x) => String((x && x.filename) || "")) : [];
    }
    const ehDocs = (f) => f === "README.md" || f === "CLAUDE.md" || f === "AGENTS.md" || f.startsWith("docs/");
    const total = typeof pr.changedFiles === "number" ? pr.changedFiles : -1;
    if (arquivos.length > 0 && total !== arquivos.length)
      negar("a lista de arquivos da PR veio truncada (" + arquivos.length + " de " + total + "); não dá para provar que é classe docs — o waiver não se aplica, aplique review:approved.");
    if (arquivos.length > 0 && arquivos.every(ehDocs)) {
      process.stderr.write("protege-main: PR de classe docs (" + arquivos.length + " arquivo(s) em docs/**, README, CLAUDE.md, AGENTS.md): label review:approved dispensada; checks verdes conferidos.\n");
      return;
    }
    negar("a PR não tem a label review:approved; o revisor precisa passar e o orquestrador aplicar a label antes do merge (ADR 0004 item 4).");
  };

  // ---- merge pela API REST (#1206) ----------------------------------------
  // `gh api -X PUT repos/<o>/<r>/pulls/<n>/merge` é o mesmo merge por outra
  // porta. A varredura é do comando INTEIRO, não dos segmentos: aspas com
  // espaço ou `;`, continuação de linha, URL absoluta, query e as formas
  // curtas do pflag (-X=PUT, -iXPUT, -fmerge_method=...) não podem deslocar o
  // endpoint para fora da regra (rodada 2 da PR #1208). O que não dá para
  // verificar é negado; texto citado como dado cai aqui também, na direção
  // segura (LIMITE DECLARADO).
  let cmdApi = cmd.replace(/\\\r?\n/g, " ");
  // #1211: o proxy ou o GitHub normalizam o caminho (barra dupla, segmento de
  // ponto, percent-encoding) e o merge acontece; normalizar antes da regra.
  if (/(?:^|[^\w-])gh\s+api(?:\s|$)/.test(cmdApi)) {
    try {
      cmdApi = decodeURIComponent(cmdApi);
    } catch {
      if (/pulls/i.test(cmdApi) && /(?:^|\s)(?:--method(?:=|\s+)|-[A-Za-z]*X=?\s*)["\x27]?put\b/i.test(cmdApi))
        negar("gh api com PUT e percent-encoding inválido: o endpoint não é verificável.");
    }
    cmdApi = cmdApi.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "");
    for (let antes = ""; antes !== cmdApi; ) {
      antes = cmdApi;
      cmdApi = cmdApi.replace(/\/[^/\s"\x27]+\/\.\.(?=\/)/, "");
    }
  }
  if (/(?:^|[^\w-])gh\s+api(?:\s|$)/.test(cmdApi) && /\/pulls\/[^/]*\/merge(?![\w-])/.test(cmdApi)) {
    const metodos = [...cmdApi.matchAll(/(?:^|\s)(?:--method(?:=|\s+)|-[A-Za-z]*X=?\s*)["\x27]?([^\s"\x27]+)/g)].map((m) => m[1]);
    if (metodos.some((v) => !/^[A-Za-z]+$/.test(v)))
      negar("merge pela API com método não verificável (" + metodos.join(", ") + "); escreva o método literal (-X PUT).");
    if (metodos.some((v) => v.toUpperCase() === "PUT")) {
      if (/(?:^|\s)--input(?:=|\s|$)/.test(cmdApi))
        negar("merge pela API com --input: o método de merge não é verificável; use -f merge_method=merge.");
      const valores = [...cmdApi.matchAll(/merge_method\s*=\s*["\x27]?([^\s"\x27]*)/g)].map((m) => m[1]);
      const outro = valores.find((v) => v !== "merge");
      if (outro !== undefined)
        negar("merge pela API com merge_method=" + outro + " reescreve a branch fora da história; a ADR 0004 exige merge commit (merge_method=merge).");
      const alvos = [...cmdApi.matchAll(/repos\/([^/\s"\x27?]+)\/([^/\s"\x27?]+)\/pulls\/([^/"\x27?]*)\/merge(?![\w-])/g)];
      // O GitHub aceita +5, 5.0, 5e0, 5x... como 5: só dígitos são verificáveis.
      const torto = alvos.find((m) => !/^\d+$/.test(m[3]));
      if (torto) negar("merge pela API com número da PR não verificável (" + JSON.stringify(torto[3]) + "); escreva só os dígitos.");
      const distintos = [...new Set(alvos.map((m) => m[1] + "/" + m[2] + "#" + m[3]))];
      if (distintos.length !== 1)
        negar("merge pela API com " + (distintos.length ? "mais de uma PR (" + distintos.join(", ") + ")" : "endpoint não reconhecido") + "; um merge por comando.");
      if (!MERGE_LIVRE) validarMerge(alvos[0][3], alvos[0][1] + "/" + alvos[0][2]);
    }
  }

  const GIT_OPTS = /^git\s+(?:-C\s+\S+\s+|-c\s+\S+\s+|--\S+\s+)*/;
  for (const seg of segmentos) {
    // ---- git push ---------------------------------------------------------
    const mPush = seg.match(new RegExp(GIT_OPTS.source + "push\\b(.*)$"));
    if (mPush) {
      const tokens = mPush[1].trim().split(/\s+/).filter(Boolean).map(unquote).filter((t) => t !== "--");
      const args = " " + tokens.join(" ");
      const forcado = /--force\b/.test(args) || /(?:^|\s)-[A-Za-z]*f[A-Za-z]*(?=\s|$)/.test(args) || /\s\+\S/.test(args);
      if (forcado) negar("push forçado é proibido em qualquer branch: reescrever histórico quebra o invariante de proveniência (job provenance).");
      const apagar = tokens.includes("--delete") || tokens.includes("-d");
      const refs = tokens.filter((t) => !t.startsWith("-"));
      const refspecs = refs.slice(1); // refs[0] costuma ser o remote
      let alvoMain = false;
      for (const r of refspecs) {
        if (r.startsWith(":") && PROTEGIDAS.test(r.slice(1))) negar("apagar main/master no remoto (:main) é proibido.");
        const dest = r.includes(":") ? r.split(":").pop() : r;
        if (PROTEGIDAS.test(dest)) alvoMain = true;
      }
      if (tokens.includes("--all") || tokens.includes("--mirror")) alvoMain = true; // empurra main junto
      else if (refspecs.length === 0 || refspecs.every((r) => r === "HEAD")) {
        if (PROTEGIDAS.test(branchAtual())) alvoMain = true;
      }
      if (apagar && refspecs.some((r) => PROTEGIDAS.test(r))) negar("apagar main/master no remoto é proibido.");
      if (alvoMain && !PERMITE_MAIN)
        negar("push direto em main/master é proibido; abra uma PR — o orquestrador mergeia com CI verde + review:approved. (LOHRA_PERMITE_PUSH_MAIN=1 só para bootstrap.)");
      continue;
    }
    // ---- git branch -D main ---------------------------------------------
    if (new RegExp(GIT_OPTS.source + "branch\\s+.*(?:-D|--delete\\s+--force|-d)\\s+[\"\\x27]?(?:main|master)[\"\\x27]?(?:\\s|$)").test(seg))
      negar("apagar main/master localmente é proibido.");
    // ---- gh pr merge ------------------------------------------------------
    const mMerge = seg.match(/^gh\s+pr\s+merge\b(.*)$/);
    if (mMerge) {
      const tokens = mMerge[1].trim().split(/\s+/).filter(Boolean).map(unquote);
      if (tokens.includes("--admin")) negar("gh pr merge --admin fura os checks; proibido.");
      if (tokens.some((t) => t === "--squash" || t === "-s" || t === "--rebase" || t === "-r"))
        negar("gh pr merge --squash/--rebase reescreve a branch fora da história; a ADR 0004 exige merge commit (--merge).");
      if (MERGE_LIVRE) continue;
      const COM_VALOR = new Set(["--repo", "-R", "--subject", "-t", "--body", "-b", "--body-file", "-F", "--match-head-commit", "--author-email", "-A"]);
      let alvo = "", repoArg = "";
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.startsWith("--repo=")) { repoArg = t.slice(7); continue; }
        if (COM_VALOR.has(t)) { if ((t === "--repo" || t === "-R") && tokens[i + 1]) repoArg = tokens[i + 1]; i++; continue; }
        if (t.startsWith("-")) continue;
        if (!alvo) alvo = t;
      }
      // Número explícito (ou URL da PR): a consulta REST precisa dele (#1206).
      const mUrl = alvo.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
      const numero = /^\d+$/.test(alvo) ? alvo : mUrl ? mUrl[3] : "";
      if (mUrl && !repoArg) repoArg = mUrl[1] + "/" + mUrl[2];
      if (!numero) negar("gh pr merge sem o número da PR (" + (alvo || "nenhum") + "); informe o número, ex.: gh pr merge 123 --merge.");
      validarMerge(numero, repoArg);
      continue;
    }
  }
  process.exit(0);
'
exit $?
