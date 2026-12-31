// Issue #1054: o projeto suporta e testa uma única versão de Node (22). Pina
// o piso de `engines`, a matriz do job obrigatório `checks`, a ausência de
// Node 20 nos dois workflows com matriz e a lista de checks obrigatórios que
// `scripts/github/ruleset.sh` aplica. Os jobs `windows-checks`, `pack-check`,
// `checks-macos` e `consumer-windows` têm teste próprio (`ci-windows-checks`,
// `ci-pack-check-job`, `ci-checks-macos`, `ci-windows-consumer`).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

function ler(relativo: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relativo}`, import.meta.url)), "utf8");
}

/** Bloco de um job de primeiro nível; vazio quando o job não existe, para a
 * falha ser de asserção (controle negativo), nunca de coleta. */
function bloco(yaml: string, job: string): string {
  const linhas = yaml.split(/\r?\n/u);
  const inicio = linhas.findIndex((linha) => linha === `  ${job}:`);
  if (inicio < 0) return "";
  const fim = linhas.findIndex((linha, i) => i > inicio && /^ {2}\S/u.test(linha));
  return linhas.slice(inicio, fim < 0 ? undefined : fim).join("\n");
}

/** Toda linha `node: [...]` de matriz no YAML, na ordem em que aparece. */
function matrizesDeNode(yaml: string): readonly string[] {
  return [...yaml.matchAll(/^\s*node:\s*(\[.*\])\s*$/gmu)].map((m) => m[1] ?? "");
}

describe("piso de Node (#1054)", () => {
  it("package.json declara engines.node >=22", () => {
    const manifesto = JSON.parse(ler("package.json")) as {
      readonly engines?: Readonly<Record<string, string>>;
    };
    expect(manifesto.engines?.node).toBe(">=22");
  });

  it("a entrada raiz do package-lock.json repete o piso", () => {
    const lock = JSON.parse(ler("package-lock.json")) as {
      readonly packages?: Readonly<
        Record<string, { readonly engines?: Readonly<Record<string, string>> }>
      >;
    };
    expect(lock.packages?.[""]?.engines?.node).toBe(">=22");
  });
});

describe("matrizes de CI em Node 22 (#1054)", () => {
  const ci = ler(".github/workflows/ci.yml");
  const consumidor = ler(".github/workflows/windows-consumer.yml");

  it("o job checks roda numa matriz de um valor, para o check continuar `checks (22)`", () => {
    const job = bloco(ci, "checks");
    expect(job).not.toBe("");
    expect(job).toMatch(/^ {6}matrix:\s*\n {8}node: \["22"\]$/mu);
    expect(job).toContain("node-version: ${{ matrix.node }}");
  });

  it("nenhuma matriz dos dois workflows inclui Node 20", () => {
    const matrizes = [...matrizesDeNode(ci), ...matrizesDeNode(consumidor)];
    // checks, windows-checks, pack-check, checks-macos (#1203) e consumer-windows
    expect(matrizes).toHaveLength(5);
    for (const matriz of matrizes) expect(matriz).toBe('["22"]');
  });

  it("nenhum setup-node fixa uma versão diferente de 22", () => {
    const fixas = [...`${ci}\n${consumidor}`.matchAll(/node-version:\s*"(\d+)"/gu)].map(
      (m) => m[1],
    );
    for (const versao of fixas) expect(versao).toBe("22");
  });
});

describe("ruleset.sh sem checks (20) (#1054)", () => {
  const script = ler("scripts/github/ruleset.sh");
  const contextos = [...script.matchAll(/\{ "context": "([^"]+)" \}/gu)].map((m) => m[1]);

  it("exige seis checks, com checks (22) e sem checks (20)", () => {
    expect(contextos).toEqual([
      "checks (22)",
      "provenance",
      "escopo",
      "contratos",
      "controle-negativo",
      "mutations",
    ]);
  });

  it("o cabeçalho do script não cita mais checks (20)", () => {
    expect(script).not.toContain("checks (20)");
  });
});
