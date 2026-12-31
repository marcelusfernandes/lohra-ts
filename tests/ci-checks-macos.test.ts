import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

// Suíte no macOS em toda PR (#1203): o macOS é a plataforma em foco e o job
// `checks` roda só no Linux.
const ciPath = fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url));
const workflow = readFileSync(ciPath, "utf8");

/** Bloco de um job de primeiro nível; vazio quando o job não existe, para a
 * falha ser de asserção (controle negativo), nunca de coleta. */
function jobBlock(yaml: string, job: string): string {
  const lines = yaml.split(/\r?\n/u);
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/u.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

it("distinguishes an absent macOS job from the configured one", () => {
  expect(jobBlock("jobs:\n  checks:\n    runs-on: ubuntu-latest\n", "checks-macos")).toBe("");
  expect(jobBlock(workflow, "checks-macos")).not.toBe("");
});

it("runs install, the suite, the build and the pack check on macOS with Node 22, bounded", () => {
  const job = jobBlock(workflow, "checks-macos");
  expect(job).toMatch(/runs-on:\s*macos-latest/u);
  expect(job).toMatch(/^ {6}matrix:\s*\n {8}node: \["22"\]$/mu);
  expect(job).toContain("node-version: ${{ matrix.node }}");
  expect(job).toMatch(/timeout-minutes:\s*\d+/u);
  // Um runner macOS por PR: o pack:check do macOS vem para cá (fila do macOS).
  const commands = ["npm ci", "npm test", "npm run build", "npm run pack:check"];
  let last = -1;
  for (const command of commands) {
    // a linha inteira: `npm test || true` não conta como a suíte
    const position = job.search(new RegExp(`^ {8}run: ${command}$`, "mu"));
    expect(position, `missing ${command}`).toBeGreaterThan(last);
    last = position;
  }
});

it("is a real gate: no continue-on-error, no event or step filter, default check name", () => {
  const job = jobBlock(workflow, "checks-macos");
  expect(job).not.toContain("continue-on-error");
  // nenhum `if:` no job nem nos passos (um `if: false` no test pularia a suíte)
  expect(job).not.toMatch(/^\s+if:/mu);
  // sem `name:` no job: o check continua `checks-macos (22)`, citado na regra
  expect(job).not.toMatch(/^ {4}name:/mu);
});

it("keeps the Linux job and the required `checks (22)` name untouched", () => {
  const linux = jobBlock(workflow, "checks");
  expect(linux).toMatch(/runs-on:\s*ubuntu-latest/u);
  expect(linux).not.toMatch(/^ {4}name:/mu);
  expect(linux).toMatch(/^ {6}matrix:\s*\n {8}node: \["22"\]$/mu);
});
