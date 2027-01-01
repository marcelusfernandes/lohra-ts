// Scripts das skills `issue` e `pr` só por REST (#1207): o GraphQL do `gh`
// (`gh issue create/view`, `gh pr create/view`) é recusado nas sessões em
// nuvem. Um `gh` falso aceita só `gh api`, registra argv e stdin e devolve
// respostas prontas por `<MÉTODO> <endpoint>`; qualquer outro subcomando falha.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CREATE = fileURLToPath(
  new URL("../.claude/skills/issue/scripts/create-issue.sh", import.meta.url),
);
const OPEN_PR = fileURLToPath(new URL("../.claude/skills/pr/scripts/open-pr.sh", import.meta.url));

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const stdin = args.includes("--input") ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(process.env.GH_LOG, JSON.stringify({ args, stdin }) + "\\n");
if (args[0] !== "api") {
  process.stderr.write("gh falso: só gh api (GraphQL recusado): " + args.join(" ") + "\\n");
  process.exit(1);
}
const comValor = new Set(["-X", "--method", "--input", "-f", "-F", "--field", "--raw-field", "-H", "--jq", "-q"]);
let metodo = "GET";
let endpoint = "";
for (let i = 1; i < args.length; i++) {
  if (comValor.has(args[i])) {
    if (args[i] === "-X" || args[i] === "--method") metodo = args[i + 1].toUpperCase();
    i++;
    continue;
  }
  if (!endpoint && !args[i].startsWith("-")) endpoint = args[i];
}
const mapa = JSON.parse(fs.readFileSync(process.env.FAKE_GH_MAP, "utf8"));
const chave = metodo + " " + endpoint;
if (!(chave in mapa)) {
  process.stderr.write("gh falso: sem resposta para " + chave + "\\n");
  process.exit(1);
}
const resposta = mapa[chave];
if (resposta && typeof resposta === "object" && "__erro" in resposta) {
  process.stderr.write("gh: " + resposta.__erro + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(resposta));
`;

interface Chamada {
  readonly args: readonly string[];
  readonly stdin: string;
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "skills-rest-"));
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(path.join(dir, "bin", "gh"), FAKE_GH, { mode: 0o755 });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function rodar(
  argv: readonly string[],
  mapa: Record<string, unknown>,
  cwd = dir,
): {
  readonly status: number | null;
  readonly out: string;
  readonly err: string;
  readonly chamadas: readonly Chamada[];
} {
  const log = path.join(dir, "gh.log");
  writeFileSync(log, "");
  writeFileSync(path.join(dir, "mapa.json"), JSON.stringify(mapa));
  const r = spawnSync("sh", argv, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
      GH_LOG: log,
      FAKE_GH_MAP: path.join(dir, "mapa.json"),
    },
  });
  const chamadas = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((linha) => JSON.parse(linha) as Chamada);
  return { status: r.status, out: r.stdout, err: r.stderr, chamadas };
}

const SECOES = [
  "User Story",
  "Contexto",
  "Cenário atual",
  "Problema",
  "Consequências do problema",
  "O que é a solução",
  "Resultado esperado com a solução",
  "Acceptance Criteria",
  "Proof",
  "Files",
  "Fora de escopo",
  "Referências",
];
const CORPO_ISSUE = [
  "> **Tamanho:** S — x",
  "",
  ...SECOES.flatMap((s) => [
    `## ${s}`,
    "",
    s === "Acceptance Criteria"
      ? "- [ ] faz x\n- [ ] testa x"
      : s === "Files"
        ? "- `src/x.ts`"
        : "- x",
    "",
  ]),
].join("\n");

describe("create-issue.sh por REST", () => {
  const MAPA = {
    "GET repos/o/r/milestones?state=open&per_page=100": [
      { number: 3, title: "Outro" },
      { number: 7, title: "M" },
    ],
    "POST repos/o/r/issues": {
      number: 42,
      id: 999,
      html_url: "https://github.com/o/r/issues/42",
      labels: [{ name: "complexity:S" }, { name: "enhancement" }],
      milestone: { number: 7 },
    },
    "POST repos/o/r/issues/10/sub_issues": {},
  };

  function criar(extra: readonly string[] = []) {
    const corpo = path.join(dir, "corpo.md");
    writeFileSync(corpo, CORPO_ISSUE);
    return rodar(
      [
        CREATE,
        "--repo",
        "o/r",
        "--title",
        "feat: x",
        "--body-file",
        corpo,
        "--milestone",
        "M",
        "--labels",
        "enhancement",
        ...extra,
      ],
      MAPA,
    );
  }

  it("cria pela API com título, corpo, número do milestone e rótulos, e imprime a URL", () => {
    const r = criar();
    expect(r.err).toBe("");
    expect(r.status).toBe(0);
    expect(r.out.trim().split("\n").pop()).toBe("https://github.com/o/r/issues/42");
    expect(r.chamadas.every((c) => c.args[0] === "api")).toBe(true);
    const post = r.chamadas.find(
      (c) => c.args.includes("-X") && c.args.includes("repos/o/r/issues"),
    );
    expect(post).toBeDefined();
    const payload = JSON.parse(post?.stdin ?? "{}") as Record<string, unknown>;
    expect(payload).toEqual({
      title: "feat: x",
      body: CORPO_ISSUE,
      milestone: 7,
      labels: ["complexity:S", "enhancement"],
    });
  });

  it("liga ao épico pai pela API de sub-issues com o id da issue nova", () => {
    const r = criar(["--parent", "10"]);
    expect(r.status).toBe(0);
    const sub = r.chamadas.find((c) => c.args.includes("repos/o/r/issues/10/sub_issues"));
    expect(sub?.args).toContain("sub_issue_id=999");
  });

  it("milestone inexistente: recusa com exit 2 antes de criar", () => {
    const corpo = path.join(dir, "corpo.md");
    writeFileSync(corpo, CORPO_ISSUE);
    const r = rodar(
      [
        CREATE,
        "--repo",
        "o/r",
        "--title",
        "feat: x",
        "--body-file",
        corpo,
        "--milestone",
        "Nenhum",
      ],
      MAPA,
    );
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/milestone.*Nenhum/u);
    expect(r.chamadas.some((c) => c.args.includes("-X"))).toBe(false);
  });

  it("rótulos ou milestone descartados pela API: falha com exit 1 em vez de anunciar sucesso", () => {
    const corpo = path.join(dir, "corpo.md");
    writeFileSync(corpo, CORPO_ISSUE);
    const semRotulos = {
      ...MAPA,
      "POST repos/o/r/issues": {
        number: 42,
        id: 999,
        html_url: "https://github.com/o/r/issues/42",
        labels: [],
        milestone: null,
      },
    };
    const r = rodar(
      [
        CREATE,
        "--repo",
        "o/r",
        "--title",
        "feat: x",
        "--body-file",
        corpo,
        "--milestone",
        "M",
        "--labels",
        "enhancement",
      ],
      semRotulos,
    );
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/rótulos|milestone/u);
  });

  it("dry-run mostra as chamadas REST e não chama o gh", () => {
    const r = criar(["--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(
      /dry-run: gh api -X POST repos\/o\/r\/issues --input - .*labels: complexity:S,enhancement/u,
    );
    expect(r.chamadas).toEqual([]);
  });
});

describe("open-pr.sh por REST", () => {
  const CORPO_PR_COM_CLOSES = "## Resumo\n\nCloses #42\n";
  function mapa(corpoDaPrLido: string): Record<string, unknown> {
    return {
      "GET repos/o/r/issues/42": {
        number: 42,
        title: "feat: x",
        body: CORPO_ISSUE,
        labels: [
          { name: "enhancement" },
          { name: "complexity:S" },
          { name: "state:in-progress" },
          { name: "epic" },
        ],
        milestone: { number: 7, title: "M" },
      },
      "POST repos/o/r/pulls": { number: 50, html_url: "https://github.com/o/r/pull/50" },
      "PATCH repos/o/r/issues/50": {
        labels: [{ name: "enhancement" }, { name: "complexity:S" }],
        milestone: { number: 7, title: "M" },
      },
      "GET repos/o/r/pulls/50": { number: 50, body: corpoDaPrLido },
    };
  }

  function repoGit(): string {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"],
      ["checkout", "-q", "-b", "feat/42-x"],
    ])
      spawnSync("git", args, { cwd: repo });
    return repo;
  }

  it("cria a PR pela API, herda rótulos sem state/epic e o milestone, e confere o Closes", () => {
    const r = rodar(
      [OPEN_PR, "--repo", "o/r", "--issue", "42"],
      mapa(CORPO_PR_COM_CLOSES),
      repoGit(),
    );
    expect(r.err).toBe("");
    expect(r.status).toBe(0);
    expect(r.out.trim().split("\n").pop()).toBe("https://github.com/o/r/pull/50");
    expect(r.chamadas.every((c) => c.args[0] === "api")).toBe(true);
    const post = r.chamadas.find(
      (c) => c.args.includes("repos/o/r/pulls") && c.args.includes("POST"),
    );
    const pr = JSON.parse(post?.stdin ?? "{}") as {
      title: string;
      head: string;
      base: string;
      body: string;
    };
    expect([pr.title, pr.head, pr.base]).toEqual(["feat: x", "feat/42-x", "main"]);
    expect(pr.body).toMatch(/^Closes #42$/mu);
    expect(pr.body).toContain("- [ ] faz x");
    const patch = r.chamadas.find((c) => c.args.includes("repos/o/r/issues/50"));
    expect(JSON.parse(patch?.stdin ?? "{}")).toEqual({
      labels: ["enhancement", "complexity:S"],
      milestone: 7,
    });
  });

  it("corpo lido de volta sem 'Closes #N' em texto puro: falha com exit 1", () => {
    const r = rodar([OPEN_PR, "--repo", "o/r", "--issue", "42"], mapa("Closes **#42**"), repoGit());
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/Closes #42/u);
  });

  it("falha do gh ao ler a issue aparece com a causa real, não como issue sem AC", () => {
    const m = mapa(CORPO_PR_COM_CLOSES);
    m["GET repos/o/r/issues/42"] = { __erro: "HTTP 502: Bad Gateway" };
    const r = rodar([OPEN_PR, "--repo", "o/r", "--issue", "42"], m, repoGit());
    expect(r.status).not.toBe(0);
    expect(r.err).toMatch(/502/u);
    expect(r.err).not.toMatch(/Acceptance Criteria/u);
  });

  it("rótulos descartados no PATCH: falha com exit 1 e não anuncia a URL", () => {
    const m = mapa(CORPO_PR_COM_CLOSES);
    m["PATCH repos/o/r/issues/50"] = { labels: [], milestone: null };
    const r = rodar([OPEN_PR, "--repo", "o/r", "--issue", "42"], m, repoGit());
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/rótulos|milestone/u);
  });

  it("dry-run lê a issue pela API e mostra a criação sem chamá-la", () => {
    const r = rodar([OPEN_PR, "--repo", "o/r", "--issue", "42", "--dry-run"], mapa(""), repoGit());
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/dry-run: gh api -X POST repos\/o\/r\/pulls --input -/u);
    expect(r.out).toMatch(/dry-run: gh api repos\/o\/r\/pulls\/<nova PR>/u);
    expect(r.chamadas.map((c) => c.args.join(" "))).toEqual([
      "api repos/o/r/issues/42",
      "api repos/o/r/issues/42",
    ]);
  });
});
