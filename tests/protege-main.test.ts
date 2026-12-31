// Bancada do hook PreToolUse(Bash) `.claude/hooks/protege-main.sh` (issue #61).
//
// Cada caso invoca o hook em subprocesso com um payload sintético de chamada Bash
// e afirma o exit code (0 = permite, 2 = nega) e o motivo no stderr. O hook
// consulta `git` (branch atual) e `gh` (checks, labels, arquivos da PR); sob
// `LOHRA_BENCH=1` — o único portão — as seams `LOHRA_PM_BRANCH`,
// `LOHRA_PM_CHECKS_JSON` e `LOHRA_PM_VIEW_JSON` substituem essas consultas, e
// `LOHRA_PM_ARGS_OUT` (#77) recebe, uma por linha, a linha de comando `gh` que o
// hook executaria (prova que `--repo` e o número da PR são repassados). Sem
// o portão nenhuma seam é lida e o hook consulta os binários de verdade.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  linkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnProcessShell } from "./helpers/process-shell.js";

const HOOK = fileURLToPath(new URL("../.claude/hooks/protege-main.sh", import.meta.url));

interface HookRun {
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

function limparAmbiente(): Record<string, string> {
  const limpo: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      k === "LOHRA_BENCH" ||
      k.startsWith("LOHRA_PM_") ||
      k === "LOHRA_PERMITE_PUSH_MAIN" ||
      k === "LOHRA_MERGE_LIVRE" ||
      k === "LOHRA_MERGE_AUTORIZADO"
    )
      continue;
    limpo[k] = v;
  }
  return limpo;
}

function rodar(root: string, command: string, env: Record<string, string>): HookRun {
  const r = spawnProcessShell([HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: root }),
    encoding: "utf8",
    env: { ...limparAmbiente(), ...env },
  });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
}

// Issue #375: sem `LOHRA_BENCH`, o hook não lê nenhuma seam e chama o `gh`
// real — dois casos fazem isso (linhas ~278 e ~291 abaixo). No job `checks`
// do CI (`.github/workflows/ci.yml:19-58`, matriz 20/22) o ambiente do passo
// `test` só define a variável usada pelo node-gyp do node-pty (ci.yml:29);
// NÃO há `GH_TOKEN`/`GITHUB_TOKEN` ali (esse token
// existe só no job `escopo`, `ci.yml:97-116`, um job diferente). Sem
// credencial, `gh` recusa antes de qualquer rede ("Please run: gh auth
// login", exit 4, ~29ms medido) — os dois casos são só exec do binário, sem
// I/O de rede, em CI e localmente. A falha registrada (job 103194419974, PR
// #374: "Test timed out in 5000ms" no caso de ~278) é compatível com o custo
// de UM exec de ~50MB sob contenção de I/O do runner (7630ms no attempt que
// falhou vs 1656ms no rerun, para o arquivo inteiro) caindo sobre o primeiro
// caso da suíte que roda `gh` de verdade — hipótese, não confirmada; nenhuma
// medição isolou o custo do exec em si. Por isso os DOIS casos usam o mesmo
// `gh` FAKE no PATH do subprocesso (molde de
// tests/mutations-runner-guard.test.ts — `GIT_SHIM`/`importInSandbox`): um
// marcador em arquivo prova que o hook foi ao binário, sem executar o `gh`
// real em lugar nenhum do arquivo. Se a plumbing do PATH regredir e a
// chamada real voltar a acontecer, o marcador não existe e o teste falha
// alto, em vez de virar flake silencioso de novo.
const GH_SHIM = "#!/bin/sh\nprintf 'invoked\\n' >> \"$GH_MARKER\"\nexit 1\n";
let windowsGhRoot = "";
let windowsGhExecutable = "";

function stubGh(root: string): {
  readonly shimDir: string;
  readonly marker: string;
  readonly extraEnv: Record<string, string>;
} {
  const shimDir = path.join(root, "gh-stub");
  mkdirSync(shimDir);
  writeFileSync(path.join(shimDir, "gh"), GH_SHIM, { mode: 0o755 });
  const marker = path.join(root, "gh-invoked.marker");
  if (process.platform !== "win32") return { shimDir, marker, extraEnv: {} };

  // O Node interno do hook usa spawnSync("gh") sem shell; Windows só lança
  // executáveis nativos nesse caminho. Um hardlink temporário para a cópia
  // de Node preparada antes dos testes registra a
  // chamada sem tocar o gh real; o preload é inerte no Node que roda o hook.
  linkSync(windowsGhExecutable, path.join(shimDir, "gh.exe"));
  const bootstrap = path.join(shimDir, "bootstrap.cjs");
  writeFileSync(
    bootstrap,
    'if (require("node:path").basename(process.execPath).toLowerCase() === "gh.exe") {\n' +
      '  require("node:fs").appendFileSync(process.env.GH_MARKER, "invoked\\n");\n' +
      "  process.exit(1);\n}\n",
  );
  const preload = `--require "${bootstrap.replaceAll("\\", "/")}"`;
  const nodeOptions = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" ");
  return { shimDir, marker, extraEnv: { NODE_OPTIONS: nodeOptions } };
}

const CHECKS_VERDES = JSON.stringify([
  { name: "checks (22)", state: "SUCCESS" },
  { name: "provenance", state: "SUCCESS" },
]);
const CHECKS_VERMELHOS = JSON.stringify([
  { name: "checks (22)", state: "FAILURE" },
  { name: "provenance", state: "SUCCESS" },
]);

// Forma normalizada que o hook monta a partir do REST (#1206): `GET pulls/<n>`
// dá head, labels e changed_files; `GET pulls/<n>/files` dá os caminhos.
function view(labels: readonly string[], files: readonly string[], changedFiles?: number): string {
  return JSON.stringify({
    head: "abc123",
    labels: labels.map((name) => ({ name })),
    changedFiles: changedFiles ?? files.length,
    files: files.map((p) => ({ path: p })),
  });
}

function bench(extra: Record<string, string> = {}): Record<string, string> {
  return {
    LOHRA_BENCH: "1",
    LOHRA_PM_BRANCH: "feat/1-x",
    LOHRA_PM_CHECKS_JSON: CHECKS_VERDES,
    LOHRA_PM_VIEW_JSON: view(["review:approved"], ["src/x.ts"]),
    ...extra,
  };
}

describe("protege-main.sh", () => {
  let root = "";
  beforeAll(() => {
    if (process.platform !== "win32") return;
    windowsGhRoot = mkdtempSync(path.join(tmpdir(), "gh-executable-"));
    windowsGhExecutable = path.join(windowsGhRoot, "gh.exe");
    copyFileSync(process.execPath, windowsGhExecutable);
  });
  afterAll(() => {
    if (windowsGhRoot) rmSync(windowsGhRoot, { recursive: true, force: true });
  });
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "protege-main-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe("git push", () => {
    it("push normal para branch de issue: permite", () => {
      expect(rodar(root, "git push -u origin feat/1-x", bench()).status).toBe(0);
    });

    it("push forçado: nega sem válvula", () => {
      const r = rodar(
        root,
        "git push --force origin feat/1-x",
        bench({ LOHRA_PERMITE_PUSH_MAIN: "1" }),
      );
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/forçado/u);
    });

    it("HEAD:main: nega", () => {
      const r = rodar(root, "git push origin HEAD:main", bench());
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/main/u);
    });

    it(":main apaga a branch remota: nega", () => {
      const r = rodar(root, "git push origin :main", bench());
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/apagar/u);
    });

    it("push sem refspec a partir de main: nega; com LOHRA_PERMITE_PUSH_MAIN=1: permite", () => {
      expect(rodar(root, "git push", bench({ LOHRA_PM_BRANCH: "main" })).status).toBe(2);
      expect(
        rodar(root, "git push", bench({ LOHRA_PM_BRANCH: "main", LOHRA_PERMITE_PUSH_MAIN: "1" }))
          .status,
      ).toBe(0);
    });

    it("--all e --mirror empurram main junto: nega", () => {
      expect(rodar(root, "git push --all origin", bench()).status).toBe(2);
      expect(rodar(root, "git push --mirror origin", bench()).status).toBe(2);
    });

    it("prefixo com flag (sudo -u, env -i) não esconde o push: nega", () => {
      expect(rodar(root, "sudo -u root git push --force origin feat/1-x", bench()).status).toBe(2);
      expect(rodar(root, "env -i PATH=/usr/bin git push origin HEAD:main", bench()).status).toBe(2);
    });

    it("valor colado ao flag (`nice -n10`, `env -uFOO`) não esconde o push: nega (#77)", () => {
      expect(rodar(root, "nice -n10 git push --force origin feat/1-x", bench()).status).toBe(2);
      expect(rodar(root, "env -uFOO git push origin HEAD:main", bench()).status).toBe(2);
      expect(rodar(root, "env -u FOO git push origin HEAD:main", bench()).status).toBe(2);
    });

    it("`--` depois de sudo/env e `nice -n N` não escondem o push: nega", () => {
      expect(rodar(root, "sudo -u root -- git push --force origin feat/1-x", bench()).status).toBe(
        2,
      );
      expect(rodar(root, "env -- git push origin HEAD:main", bench()).status).toBe(2);
      expect(rodar(root, "nice -n 10 git push --force origin feat/1-x", bench()).status).toBe(2);
    });

    it("git branch -D main: nega", () => {
      expect(rodar(root, "git branch -D main", bench()).status).toBe(2);
    });
  });

  describe("gh pr merge", () => {
    it("--admin: nega sem válvula", () => {
      const r = rodar(root, "gh pr merge 5 --admin", bench({ LOHRA_MERGE_LIVRE: "1" }));
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/admin/u);
    });

    it("--squash / --rebase: nega", () => {
      expect(rodar(root, "gh pr merge 5 --squash", bench()).status).toBe(2);
      expect(rodar(root, "gh pr merge 5 --rebase", bench()).status).toBe(2);
    });

    it("checks verdes + review:approved: permite", () => {
      expect(rodar(root, "gh pr merge 5 --merge", bench()).status).toBe(0);
    });

    it("um check vermelho: nega citando o check", () => {
      const r = rodar(
        root,
        "gh pr merge 5 --merge",
        bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS }),
      );
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/checks \(22\)=FAILURE/u);
    });

    it("sem label e com src/ no diff: nega", () => {
      const r = rodar(
        root,
        "gh pr merge 5 --merge",
        bench({ LOHRA_PM_VIEW_JSON: view([], ["src/x.ts", "README.md"]) }),
      );
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/review:approved/u);
    });

    it("classe docs (só docs/**, README, CLAUDE.md, AGENTS.md) sem label: permite e avisa", () => {
      const r = rodar(
        root,
        "gh pr merge 5 --merge",
        bench({
          LOHRA_PM_VIEW_JSON: view(
            [],
            ["docs/adr/0005-x.md", "README.md", "CLAUDE.md", "AGENTS.md"],
          ),
        }),
      );
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/classe docs/u);
    });

    it("classe docs com check vermelho: nega (o waiver dispensa só a label)", () => {
      const r = rodar(
        root,
        "gh pr merge 5 --merge",
        bench({
          LOHRA_PM_VIEW_JSON: view([], ["docs/x.md"]),
          LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS,
        }),
      );
      expect(r.status).toBe(2);
    });

    it("lista de arquivos truncada pelo gh (changedFiles > files): não é classe docs, nega", () => {
      const cem = Array.from({ length: 100 }, (_, i) => `docs/a${String(i).padStart(3, "0")}.md`);
      const r = rodar(
        root,
        "gh pr merge 5 --merge",
        bench({ LOHRA_PM_VIEW_JSON: view([], cem, 101) }),
      );
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/truncad/u);
    });

    it("PR sem arquivos: não é classe docs, nega sem label", () => {
      expect(
        rodar(root, "gh pr merge 5 --merge", bench({ LOHRA_PM_VIEW_JSON: view([], []) })).status,
      ).toBe(2);
    });

    it("LOHRA_MERGE_LIVRE=1 pula checks e label (nunca --admin/--squash)", () => {
      expect(
        rodar(
          root,
          "gh pr merge 5 --merge",
          bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS, LOHRA_MERGE_LIVRE: "1" }),
        ).status,
      ).toBe(0);
    });

    describe("LOHRA_MERGE_AUTORIZADO=<n> (#944)", () => {
      const autorizado = (extra: Record<string, string> = {}) =>
        bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS, LOHRA_MERGE_AUTORIZADO: "5", ...extra });

      it("mesma PR, check vermelho e review:approved: permite e lista o check no stderr", () => {
        const r = rodar(root, "gh pr merge 5 --merge", autorizado());
        expect(r.status).toBe(0);
        expect(r.stderr).toMatch(/PR #5 autorizad/u);
        expect(r.stderr).toMatch(/checks \(22\)=FAILURE/u);
      });

      it("escrita no próprio comando tem o mesmo efeito que no ambiente", () => {
        const r = rodar(
          root,
          "LOHRA_MERGE_AUTORIZADO=5 gh pr merge 5 --merge",
          bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS }),
        );
        expect(r.status).toBe(0);
        expect(r.stderr).toMatch(/PR #5 autorizad/u);
      });

      it("outra PR: nega citando a PR autorizada", () => {
        const r = rodar(root, "gh pr merge 5 --merge", autorizado({ LOHRA_MERGE_AUTORIZADO: "6" }));
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/LOHRA_MERGE_AUTORIZADO=6/u);
      });

      it("merge sem número explícito da PR: nega", () => {
        expect(rodar(root, "gh pr merge --merge", autorizado()).status).toBe(2);
      });

      it("sem review:approved e fora de docs: nega pela label", () => {
        const r = rodar(
          root,
          "gh pr merge 5 --merge",
          autorizado({ LOHRA_PM_VIEW_JSON: view([], ["src/x.ts"]) }),
        );
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/review:approved/u);
      });

      it("PR sem nenhum check registrado: nega", () => {
        const r = rodar(root, "gh pr merge 5 --merge", autorizado({ LOHRA_PM_CHECKS_JSON: "[]" }));
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/nenhum check/u);
      });

      it("nunca libera --admin, --squash nem --rebase", () => {
        expect(rodar(root, "gh pr merge 5 --admin", autorizado()).status).toBe(2);
        expect(rodar(root, "gh pr merge 5 --squash", autorizado()).status).toBe(2);
        expect(rodar(root, "gh pr merge 5 --rebase", autorizado()).status).toBe(2);
      });
    });

    it("--repo é repassado ao gh (LOHRA_PM_ARGS_OUT registra os argumentos sob LOHRA_BENCH)", () => {
      const saida = path.join(root, "args.txt");
      const r = rodar(
        root,
        "gh pr merge 5 --repo o/r --merge",
        bench({ LOHRA_PM_ARGS_OUT: saida }),
      );
      expect(r.status).toBe(0);
      const linhas = readFileSync(saida, "utf8").trim().split("\n");
      // Só REST (#1206): GraphQL é recusado nas sessões em nuvem.
      expect(linhas).toEqual([
        "gh api repos/o/r/pulls/5",
        "gh api repos/o/r/commits/abc123/check-runs?per_page=100",
        "gh api repos/o/r/commits/abc123/status",
      ]);
    });

    it("sem --repo, o endpoint usa os marcadores {owner}/{repo} do gh", () => {
      const saida = path.join(root, "args-sem-repo.txt");
      expect(rodar(root, "gh pr merge 5 --merge", bench({ LOHRA_PM_ARGS_OUT: saida })).status).toBe(
        0,
      );
      const linhas = readFileSync(saida, "utf8").trim().split("\n");
      expect(linhas[0]).toBe("gh api repos/{owner}/{repo}/pulls/5");
    });

    it("LOHRA_PM_ARGS_OUT sem LOHRA_BENCH não é lido: nada é gravado", () => {
      const saida = path.join(root, "args-sem-bench.txt");
      const { shimDir, marker, extraEnv } = stubGh(root);
      rodar(root, "gh pr merge 5 --repo o/r --merge", {
        LOHRA_PM_ARGS_OUT: saida,
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
        GH_MARKER: marker,
        ...extraEnv,
      });
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(saida)).toBe(false);
    });
  });

  it("sem LOHRA_BENCH, nenhuma seam é lida: gh falha (stub) e o hook nega", () => {
    const { shimDir, marker, extraEnv } = stubGh(root);
    const r = rodar(root, "gh pr merge 5 --merge", {
      LOHRA_PM_CHECKS_JSON: CHECKS_VERDES,
      LOHRA_PM_VIEW_JSON: view(["review:approved"], ["src/x.ts"]),
      PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
      GH_MARKER: marker,
      ...extraEnv,
    });
    expect(existsSync(marker)).toBe(true);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/não consegui ler|nenhum check/u);
  });

  describe("merge pela API REST (#1206)", () => {
    const API = "gh api -X PUT repos/o/r/pulls/5/merge";

    it("checks verdes + review:approved: permite, com método merge ou omitido", () => {
      expect(rodar(root, `${API} -f merge_method=merge`, bench()).status).toBe(0);
      expect(rodar(root, API, bench()).status).toBe(0);
      expect(rodar(root, "gh api --method PUT repos/o/r/pulls/5/merge", bench()).status).toBe(0);
    });

    it("um check vermelho: nega como o gh pr merge", () => {
      const r = rodar(root, API, bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS }));
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/checks \(22\)=FAILURE/u);
    });

    it("sem review:approved: nega", () => {
      const r = rodar(root, API, bench({ LOHRA_PM_VIEW_JSON: view([], ["src/x.ts"]) }));
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/review:approved/u);
    });

    it("squash ou rebase: nega mesmo com tudo verde e com a válvula livre", () => {
      for (const metodo of ["squash", "rebase"]) {
        const r = rodar(
          root,
          `${API} -f merge_method=${metodo}`,
          bench({ LOHRA_MERGE_LIVRE: "1" }),
        );
        expect(r.status, metodo).toBe(2);
        expect(r.stderr).toMatch(/merge commit/u);
      }
      expect(rodar(root, `${API} --field=merge_method=squash`, bench()).status).toBe(2);
      expect(
        rodar(root, `gh api --method=PUT repos/o/r/pulls/5/merge -F merge_method=rebase`, bench())
          .status,
      ).toBe(2);
    });

    it("endpoint com marcadores {owner}/{repo} não escapa (chaves separam segmentos)", () => {
      const ep = "gh api -X PUT repos/{owner}/{repo}/pulls/5/merge";
      expect(rodar(root, `${ep} -f merge_method=squash`, bench()).status).toBe(2);
      const r = rodar(root, ep, bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS }));
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/checks \(22\)=FAILURE/u);
      const saida = path.join(root, "args-marcador.txt");
      expect(rodar(root, ep, bench({ LOHRA_PM_ARGS_OUT: saida })).status).toBe(0);
      expect(readFileSync(saida, "utf8").split("\n")[0]).toBe(
        "gh api repos/{owner}/{repo}/pulls/5",
      );
    });

    it("corpo por --input: nega, o método não é verificável", () => {
      const r = rodar(root, `${API} --input corpo.json`, bench());
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--input/u);
    });

    it("LOHRA_MERGE_AUTORIZADO vale para a PR do endpoint", () => {
      const env = bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS, LOHRA_MERGE_AUTORIZADO: "5" });
      expect(rodar(root, API, env).status).toBe(0);
      expect(rodar(root, "gh api -X PUT repos/o/r/pulls/6/merge", env).status).toBe(2);
    });

    it("leituras e outros endpoints não são merge: permite sem consultar", () => {
      const saida = path.join(root, "args-leitura.txt");
      const env = bench({ LOHRA_PM_ARGS_OUT: saida, LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS });
      expect(rodar(root, "gh api repos/o/r/pulls/5/merge", env).status).toBe(0);
      expect(rodar(root, "gh api -X PUT repos/o/r/pulls/5/update-branch", env).status).toBe(0);
      expect(existsSync(saida)).toBe(false);
    });

    // Rodada 2 da PR #1208: formas que o revisor fez escapar. O hook varre o
    // comando inteiro, não os segmentos, e nega o que não consegue verificar.
    it("aspas, continuação de linha, URL absoluta, query e flags curtas não escapam", () => {
      const vermelho = bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS });
      const formas = [
        'gh api --method PUT -H "Accept: application/vnd.github+json" /repos/o/r/pulls/5/merge',
        'gh api -H "X-A: a;b" -X PUT repos/o/r/pulls/5/merge',
        "gh api \\\n  --method PUT \\\n  /repos/o/r/pulls/5/merge",
        "gh api -X PUT https://api.github.com/repos/o/r/pulls/5/merge",
        "gh api -X PUT 'repos/o/r/pulls/5/merge?x=1'",
        "gh api -X=PUT repos/o/r/pulls/5/merge",
        "gh api -iXPUT repos/o/r/pulls/5/merge",
        "gh api -XPUT repos/o/r/pulls/5/merge",
        "gh api -X PUT /repos/o/r/pulls/5/merge",
        'gh api -X "put" repos/o/r/pulls/5/merge',
      ];
      for (const forma of formas) {
        const r = rodar(root, forma, vermelho);
        expect(r.status, forma).toBe(2);
        expect(r.stderr, forma).toMatch(/checks \(22\)=FAILURE/u);
      }
    });

    it("merge_method colado, com = ou entre aspas: squash e rebase negados", () => {
      for (const campo of [
        "-fmerge_method=squash",
        "-f=merge_method=squash",
        "-Fmerge_method=rebase",
        "--raw-field merge_method=squash",
        "-F 'merge_method=squash'",
      ]) {
        const r = rodar(root, `gh api -X PUT repos/o/r/pulls/5/merge ${campo}`, bench());
        expect(r.status, campo).toBe(2);
        expect(r.stderr, campo).toMatch(/merge commit/u);
      }
    });

    // #1211: o proxy ou o GitHub normalizam essas grafias e o merge acontece.
    it("barra dupla, segmento de ponto e percent-encoding no endpoint não escapam", () => {
      const vermelho = bench({ LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS });
      for (const ep of [
        "repos/o/r/pulls//5/merge",
        "repos/o/r/pulls/5//merge",
        "repos//o/r/pulls/5/merge",
        "repos/o/r/pulls/5/./merge",
        "repos/o/r/pulls/5/%6Derge",
        "repos/o/r/%70ulls/5/merge",
      ]) {
        const r = rodar(root, `gh api -X PUT ${ep}`, vermelho);
        expect(r.status, ep).toBe(2);
        expect(r.stderr, ep).toMatch(/checks \(22\)=FAILURE/u);
      }
      const squash = rodar(
        root,
        "gh api -X PUT repos/o/r/pulls//5/merge -f merge_method=squash",
        bench(),
      );
      expect(squash.status).toBe(2);
      expect(squash.stderr).toMatch(/merge commit/u);
    });

    it("percent-encoding inválido num gh api com PUT: nega, não é verificável", () => {
      const r = rodar(root, "gh api -X PUT repos/o/r/pulls/5/%E0%A4%Amerge", bench());
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/percent-encoding/u);
    });

    it("número da PR fora de dígitos no endpoint de merge: nega, não é verificável", () => {
      for (const n of ["+5", "%205", "5.0", "5e0", "5x"]) {
        const r = rodar(root, `gh api -X PUT repos/o/r/pulls/${n}/merge`, bench());
        expect(r.status, n).toBe(2);
        expect(r.stderr, n).toMatch(/número da PR/u);
      }
    });

    it("% solto em comando sem PUT não é merge: leituras e edições seguem sem consulta", () => {
      const saida = path.join(root, "args-porcento.txt");
      const env = bench({ LOHRA_PM_ARGS_OUT: saida, LOHRA_PM_CHECKS_JSON: CHECKS_VERMELHOS });
      for (const c of [
        'gh api -X PATCH repos/o/r/pulls/5 -f body="cobertura 95%"',
        "gh api -X GET 'repos/o/r/pulls?state=closed' --template '{{printf \"%d\" .number}}'",
        'gh api --method POST repos/o/r/pulls/5/reviews -f body="100% ok"',
      ]) {
        expect(rodar(root, c, env).status, c).toBe(0);
      }
      expect(existsSync(saida)).toBe(false);
    });

    it("método numa variável ou duas PRs no mesmo comando: nega, não é verificável", () => {
      expect(rodar(root, 'gh api -X "$M" repos/o/r/pulls/5/merge', bench()).status).toBe(2);
      const duas = "gh api -X PUT repos/o/r/pulls/5/merge; gh api -X PUT repos/o/r/pulls/6/merge";
      expect(rodar(root, duas, bench()).status).toBe(2);
    });

    it("gh pr merge por URL usa o owner/repo da URL", () => {
      const saida = path.join(root, "args-url.txt");
      const r = rodar(
        root,
        "gh pr merge https://github.com/x/y/pull/5 --merge",
        bench({ LOHRA_PM_ARGS_OUT: saida }),
      );
      expect(r.status).toBe(0);
      expect(readFileSync(saida, "utf8").split("\n")[0]).toBe("gh api repos/x/y/pulls/5");
    });
  });

  // Leitura REST de verdade, sem seams: um gh falso devolve respostas prontas
  // por endpoint e registra o argv. Script POSIX (node no shebang); o
  // Windows saiu do CI de PR (#1202).
  describe.skipIf(process.platform === "win32")("leitura REST real (#1206)", () => {
    const FAKE_GH =
      "#!/usr/bin/env node\n" +
      'const fs = require("node:fs");\n' +
      'fs.appendFileSync(process.env.GH_MARKER, process.argv.slice(2).join(" ") + "\\n");\n' +
      'const mapa = JSON.parse(fs.readFileSync(process.env.FAKE_GH_MAP, "utf8"));\n' +
      "const args = process.argv.slice(2);\n" +
      'const endpoint = args.slice(1).find((a) => !a.startsWith("-"));\n' +
      'if (args[0] !== "api" || !(endpoint in mapa)) {\n' +
      '  process.stderr.write("gh falso: sem resposta para " + endpoint + "\\n");\n' +
      "  process.exit(1);\n" +
      "}\n" +
      "process.stdout.write(JSON.stringify(mapa[endpoint]));\n";

    const PR = "repos/o/r/pulls/5";
    const RUNS = "repos/o/r/commits/abc/check-runs?per_page=100";
    const STATUS = "repos/o/r/commits/abc/status";
    const FILES = "repos/o/r/pulls/5/files?per_page=100";
    type Run = { id: number; name: string; status: string; conclusion: string | null };
    const run = (
      id: number,
      name: string,
      conclusion: string | null,
      status = "completed",
    ): Run => ({
      id,
      name,
      status,
      conclusion,
    });
    const verdes = [
      run(1, "checks (22)", "failure"),
      run(2, "checks (22)", "success"),
      run(3, "provenance", "success"),
    ];

    function rodarReal(
      command: string,
      opts: {
        labels?: readonly string[];
        runs?: readonly Run[];
        statuses?: readonly { context: string; state: string }[];
        files?: readonly string[];
        semPr?: boolean;
        totalRuns?: number;
      } = {},
    ): HookRun & { readonly argv: readonly string[] } {
      const dir = path.join(root, "gh-falso");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "gh"), FAKE_GH, { mode: 0o755 });
      const files = opts.files ?? ["src/x.ts"];
      const mapa: Record<string, unknown> = {
        [RUNS]: {
          total_count: opts.totalRuns ?? (opts.runs ?? verdes).length,
          check_runs: opts.runs ?? verdes,
        },
        [STATUS]: { state: "success", statuses: opts.statuses ?? [] },
        [FILES]: files.map((filename) => ({ filename })),
      };
      if (!opts.semPr)
        mapa[PR] = {
          head: { sha: "abc" },
          labels: (opts.labels ?? ["review:approved"]).map((name) => ({ name })),
          changed_files: files.length,
        };
      const mapaPath = path.join(root, "gh-mapa.json");
      writeFileSync(mapaPath, JSON.stringify(mapa));
      const marker = path.join(root, "gh-argv.txt");
      const r = rodar(root, command, {
        PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
        GH_MARKER: marker,
        FAKE_GH_MAP: mapaPath,
      });
      const argv = existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];
      return { ...r, argv };
    }

    it("vale o check run mais recente por nome", () => {
      const r = rodarReal("gh pr merge 5 --repo o/r --merge");
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.argv).toEqual([`api ${PR}`, `api ${RUNS}`, `api ${STATUS}`]);
    });

    it("check run em andamento: nega com o estado", () => {
      const r = rodarReal("gh pr merge 5 --repo o/r --merge", {
        runs: [...verdes, run(4, "pack-check (macos-latest, 22)", null, "queued")],
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/pack-check \(macos-latest, 22\)=QUEUED/u);
    });

    it("status de commit vermelho: nega", () => {
      const r = rodarReal("gh pr merge 5 --repo o/r --merge", {
        statuses: [{ context: "ext/ci", state: "failure" }],
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/ext\/ci=FAILURE/u);
    });

    it("sem label: lê os arquivos; classe docs passa e src nega", () => {
      expect(
        rodarReal("gh pr merge 5 --repo o/r --merge", { labels: [], files: ["docs/x.md"] }).status,
      ).toBe(0);
      const r = rodarReal("gh pr merge 5 --repo o/r --merge", { labels: [], files: ["src/x.ts"] });
      expect(r.status).toBe(2);
      expect(r.argv).toContain(`api ${FILES}`);
    });

    it("merge pela API com check vermelho: nega", () => {
      const r = rodarReal("gh api -X PUT repos/o/r/pulls/5/merge", {
        runs: [run(1, "checks (22)", "failure")],
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/checks \(22\)=FAILURE/u);
    });

    it("lista de check runs truncada (total_count maior que a página): nega", () => {
      const r = rodarReal("gh pr merge 5 --repo o/r --merge", { totalRuns: 150 });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/truncada/u);
    });

    it("PR ilegível: nega citando o erro do gh", () => {
      const r = rodarReal("gh pr merge 5 --repo o/r --merge", { semPr: true });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/não consegui ler a PR \(gh falso: sem resposta/u);
    });
  });

  it("comando sem push/merge/branch: sai 0 sem consultar nada", () => {
    expect(rodar(root, "ls -la", {}).status).toBe(0);
  });
});
