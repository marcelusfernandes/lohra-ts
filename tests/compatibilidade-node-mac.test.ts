import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { launchMacCommand, type MacCommand } from "../src/tools/terminal-macos-command.js";
import { runMacCommand } from "../src/tools/terminal-macos-run.js";

interface Reading {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly truncated: boolean;
  readonly before: string | null;
  readonly after: string | null;
  readonly output: string;
  readonly npmLog: string;
}

function classify(r: Reading) {
  if (r.signal !== null || r.truncated) return "inconclusivo";
  const denied = /\bspawn EPERM\b/.test(r.output) || /\bspawn EPERM\b/.test(r.npmLog);
  const assertion = r.output.includes("ERR_ASSERTION");
  if (denied) {
    return !assertion && r.before === null && r.after === null && (r.code === 1 || r.code === 255)
      ? "spawn EPERM"
      : "inconclusivo";
  }
  if (r.code === 0 && r.before === "69" && r.after === "69" && !assertion) return "passou";
  if (
    r.code === 1 &&
    r.before === "70" &&
    r.after === null &&
    assertion &&
    r.output.includes("soma incorreta")
  ) {
    return "asserção";
  }
  return "inconclusivo";
}

describe("prova da asserção, independente do sistema operacional", () => {
  const denied: Reading = {
    code: 1,
    signal: null,
    truncated: false,
    before: null,
    after: null,
    output: "error: 'spawn EPERM'",
    npmLog: "",
  };
  const failed = { ...denied, before: "70", output: "soma incorreta\ncode: 'ERR_ASSERTION'" };
  const passed = { ...denied, code: 0, before: "69", after: "69", output: "" };

  it("distingue duas saídas 1 e exige a evidência de conclusão para o sucesso", () => {
    expect(classify(failed)).toBe("asserção");
    expect(classify(denied)).toBe("spawn EPERM");
    expect(classify(passed)).toBe("passou");
    expect(classify({ ...passed, after: null })).toBe("inconclusivo");
  });

  it("exige diagnóstico de spawn até quando o npm sai com 255", () => {
    const npm = { ...denied, code: 255, output: "" };
    expect(classify(npm)).toBe("inconclusivo");
    expect(classify({ ...npm, npmLog: "Error: spawn EPERM" })).toBe("spawn EPERM");
    expect(classify({ ...npm, npmLog: "Error: open EPERM" })).toBe("inconclusivo");
  });

  it.each([
    { ...failed, before: null },
    { ...failed, before: "69" },
    { ...failed, after: "69" },
    { ...failed, output: "ERR_ASSERTION" },
    { ...failed, output: "spawn EPERM" },
    { ...failed, code: 0 },
    { ...failed, signal: "SIGTERM" as const, code: null },
    { ...passed, signal: "SIGKILL" as const },
    { ...passed, truncated: true },
    { ...passed, output: "spawn EPERM" },
    { ...denied, truncated: true },
    { ...denied, code: 0 },
    { ...denied, after: "69" },
  ])("recusa observação incompleta ou contraditória (%#)", (sample) => {
    expect(classify(sample)).toBe("inconclusivo");
  });
});

const timeoutMs = 6000;
const direct = "node entrega.test.mjs";
const isolated = "node --test entrega.test.mjs";
const shared = "node --experimental-test-isolation=none --test entrega.test.mjs";
const npm = "npm --offline --no-update-notifier test";
const chain = "node entrega.test.mjs && node conferir.mjs";

function project(root: string, valid: boolean) {
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ private: true, scripts: { test: direct } }),
  );
  writeFileSync(
    join(root, "entrega.test.mjs"),
    `
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
test("entrega", () => {
  const total = 27 + ${valid ? "42" : "43"};
  writeFileSync("antes", String(total));
  assert.equal(total, 69, "soma incorreta");
  writeFileSync("depois", String(total));
});`,
  );
  writeFileSync(
    join(root, "conferir.mjs"),
    `
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
assert.equal(readFileSync("depois", "utf8"), "69");
writeFileSync("conferido", "sim");`,
  );
}

// Controle positivo com os mesmos limites de escrita e rede da #1269.
// O projeto é fixo, sem processos em segundo plano.
async function control(options: MacCommand) {
  const child = launchMacCommand(options);
  let output = "";
  let truncated = false;
  function capture(chunk: Buffer) {
    output += chunk.toString();
    if (output.length > 50000) {
      truncated = true;
      output = output.slice(0, 50000);
    }
  }
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    return await new Promise<Pick<Reading, "code" | "signal" | "output" | "truncated">>(
      (resolve, reject) => {
        child.on("error", reject);
        child.stdout.on("error", reject);
        child.stderr.on("error", reject);
        child.once("close", (code, signal) => {
          resolve({ code, signal, output, truncated });
        });
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function supervised(options: MacCommand) {
  // A API rejeita se o shell termina por sinal, a sonda falha ou a limpeza é incerta.
  const result = await runMacCommand({ ...options, timeoutMs });
  return {
    code: result.exitCode,
    signal: null,
    output: result.stdout + "\n" + result.stderr,
    truncated: result.truncated,
  };
}

// No npm 10.9.8 o erro de spawn pode aparecer só no log da própria execução.
function npmLog(root: string) {
  const logs = join(root, ".npm", "_logs");
  if (!existsSync(logs)) return "";
  return readdirSync(logs)
    .filter((name) => name.endsWith(".log"))
    .map((name) => readFileSync(join(logs, name), "utf8"))
    .join("\n");
}

async function measure(command: string, valid: boolean, run: typeof control) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-node-")));
  function marker(name: string) {
    const path = join(root, name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }
  try {
    project(root, valid);
    const reading = {
      ...(await run({ root, command })),
      before: marker("antes"),
      after: marker("depois"),
      npmLog: command === npm ? npmLog(root) : "",
    };
    const { code, signal, before, after, output, npmLog: log } = reading;
    const diagnosis = classify(reading);
    const checked = marker("conferido");
    console.info({
      command,
      valid,
      executor: run.name,
      code,
      signal,
      before,
      after,
      checked,
      diagnosis,
      spawnInLog: log.includes("spawn EPERM"),
      spawnInOutput: output.includes("spawn EPERM"),
    });
    expect(checked).toBe(valid && command === chain ? "sim" : null);
    if (diagnosis === "spawn EPERM") expect(code).toBe(command === npm ? 255 : 1);
    return diagnosis;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "darwin")("comandos literais no Mac", () => {
  for (const command of [direct, isolated, shared, npm, chain]) {
    it.skipIf(command === shared && /^22\.[0-7]\./.test(process.versions.node))(
      command,
      async () => {
        const exercised = ["passou", "asserção"];
        expect([
          await measure(command, true, control),
          await measure(command, false, control),
        ]).toEqual(exercised);
        const results = [
          await measure(command, true, supervised),
          await measure(command, false, supervised),
        ];
        // Se o Node passar a funcionar, ainda precisa discriminar a versão incorreta.
        const allowed =
          command === isolated || command === npm
            ? [exercised, ["spawn EPERM", "spawn EPERM"]]
            : [exercised];
        expect(allowed).toContainEqual(results);
      },
      35000,
    );
  }
});
