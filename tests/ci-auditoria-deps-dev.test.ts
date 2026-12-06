import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const linhas = ci.split(/\r?\n/u);
const inicio = linhas.indexOf("  audit-development:");
const fim = linhas.findIndex((linha, i) => i > inicio && /^ {2}\S/u.test(linha));
const job = inicio < 0 ? [] : linhas.slice(inicio + 1, fim < 0 ? undefined : fim);
const run = job.indexOf("        run: |");

// Executa o JS literal do step, substituindo npm e os canais de saída do runner.
function executar(status: number | null, stdout: string) {
  expect(run).toBeGreaterThan(0);
  const script = job
    .slice(run + 1)
    .map((linha) => linha.slice(10))
    .join("\n");
  const spawnSync = vi.fn(() => ({ status, stdout, stderr: "::error::injetado" }));
  const appendFileSync = vi.fn<(arquivo: string, texto: string) => void>();
  const log = vi.fn<(texto: string) => void>();
  runInNewContext(
    script,
    {
      process: { env: { GITHUB_STEP_SUMMARY: "resumo" } },
      console: { log },
      require: (id: string) => {
        if (id === "node:child_process") return { spawnSync };
        if (id === "node:fs") return { appendFileSync };
        throw new Error(id);
      },
    },
    { timeout: 1000 },
  );
  expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
    "npm",
    ["audit", "--include=dev", "--package-lock-only", "--ignore-scripts", "--json"],
    expect.objectContaining({ encoding: "utf8" }),
  );
  expect(appendFileSync).toHaveBeenCalledWith("resumo", expect.any(String));
  const resumo = appendFileSync.mock.calls.map(([, texto]) => texto).join("");
  const avisos = log.mock.calls.flat().join("\n");
  expect(resumo + avisos).not.toContain("injetado");
  return { resumo, avisos };
}

const zero = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
function relatorio(contagens: object) {
  return JSON.stringify({ metadata: { vulnerabilities: contagens }, extra: "::error::injetado" });
}

describe("ci.yml — audit-development (#1068)", () => {
  it("roda de forma independente e informativa em PR e push na main, sem instalar pacotes", () => {
    expect(ci).toMatch(/^ {2}push:\r?\n {4}branches: \[main\]$/mu);
    expect(ci).toMatch(/^ {2}pull_request:$/mu);
    expect(job.slice(0, run)).toEqual([
      "    runs-on: ubuntu-latest",
      "    continue-on-error: true",
      "    timeout-minutes: 5",
      "    permissions:",
      "      contents: read",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "        with:",
      "          persist-credentials: false",
      "      - uses: actions/setup-node@v4",
      "        with:",
      '          node-version: "22"',
      "      - shell: node {0}",
    ]);
    expect(job.join("\n")).not.toContain("secrets");
    expect(job.slice(run + 1).every((linha) => !linha || linha.startsWith("          "))).toBe(
      true,
    );
  });

  it("mostra todas as severidades e avisa sobre achados no grafo completo", () => {
    const contagens = { info: 1, low: 2, moderate: 3, high: 4, critical: 5, total: 15 };
    const { resumo, avisos } = executar(1, relatorio(contagens));
    expect(resumo).toContain("produção e desenvolvimento");
    for (const [nome, valor] of Object.entries(contagens)) {
      expect(resumo).toContain(`| ${nome} | ${String(valor)} |`);
    }
    expect(avisos).toMatch(/^::warning::.*15/u);
  });

  it("só publica zero sem aviso após consulta bem-sucedida", () => {
    const { resumo, avisos } = executar(0, relatorio(zero));
    expect(resumo).toContain("| total | 0 |");
    expect(avisos).toBe("");
  });

  it.each([
    [null, ""],
    [1, '{"error":{"message":"injetado"}}'],
    [0, "injetado"],
    [1, relatorio(zero)],
    [2, relatorio(zero)],
    [0, relatorio({ total: 0 })],
    [0, relatorio({ ...zero, low: 1 })],
    [0, relatorio({ ...zero, high: -1, low: 1 })],
    [0, relatorio({ ...zero, critical: "injetado" })],
    [0, JSON.stringify({ error: "injetado", metadata: { vulnerabilities: zero } })],
  ] as const)(
    "sinaliza consulta inválida ou indisponível sem inventar contagens (%#)",
    (status, stdout) => {
      const { resumo, avisos } = executar(status, stdout);
      expect(avisos).toMatch(/^::warning::/u);
      expect(resumo).toMatch(/indisponível|inválid/u);
      expect(resumo).not.toContain("|");
    },
  );
});
