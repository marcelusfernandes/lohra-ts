// Testes de `scripts/mutations/all.ts` (issue #155, passo 11 de
// `orquestracao.md`). Nunca roda as nove fatias reais (lento — cada corrida
// pode levar até 20 minutos, `RUN_TIMEOUT_MS`); todo cenário aqui injeta um
// `execute` falso, no espírito de `tests/mutations-harness.test.ts` (#148/
// #149), que testa o harness comum sem rodar mutação de verdade.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runNpmSync } from "../scripts/subprocess/npm.js";
import {
  buildReport,
  evaluateRun,
  extractJsonLine,
  parseSliceReport,
  readSliceConfigs,
  realExecute,
  runAllSlices,
  runSliceTwice,
  writeAllEvidence,
  type AllMutationsReport,
  type RunResult,
  type SliceConfig,
  type SliceOutcome,
} from "../scripts/mutations/all.js";

import { timeoutChildSource, withTimeoutFixture } from "./fixtures/mutations-timeout.js";

const repoRoot = resolve(import.meta.dirname, "..");

const workdirs: string[] = [];

afterEach(() => {
  while (workdirs.length > 0) {
    const dir = workdirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function workdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mutations-all-"));
  workdirs.push(dir);
  return dir;
}

/** Um diretório temporário com o próprio `package.json` (`scripts`) — para
 * `realExecute` de verdade sem tocar o `package.json` do repo (issue #196,
 * `Files` não inclui `package.json`). */
function fakeNodeProject(
  script: string,
  source: string,
  nodeExecutable = process.execPath,
  dir = workdir(),
): string {
  const childPath = join(dir, "child.js");
  writeFileSync(childPath, source, "utf8");
  // npm usa cmd.exe no Windows: `call` mantém as aspas do executável com
  // espaços sem fazer o shell interpretar C:\Program como outro comando.
  const nodeCommand = `${process.platform === "win32" ? "call " : ""}"${nodeExecutable}" "${childPath}"`;
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "fake-mutations-all-project",
      version: "0.0.0",
      scripts: { [script]: nodeCommand },
    }),
    "utf8",
  );
  return dir;
}

/** Uma linha JSON de relatório de fatia, no mesmo formato que os seis
 * runners de `scripts/mutations/*.ts` já emitem. */
function reportLine(overrides: Partial<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    suite: "fake-suite",
    candidateSha: "deadbeef",
    killed: 3,
    total: 3,
    survivors: [],
    restoreGreen: true,
    ...overrides,
  });
}

function okRun(overrides: Partial<Record<string, unknown>> = {}): RunResult {
  return { status: 0, signal: null, stdout: `${reportLine(overrides)}\n`, stderr: "" };
}

/** Processo morto por sinal sem timeout (`error` ausente) — issue #196,
 * `MUTATION_ALL_KILLED:<fatia>:<sinal>`. */
function killedRun(signal: NodeJS.Signals): RunResult {
  return { status: null, signal, stdout: "", stderr: "" };
}

/** Timeout do `spawnSync`: `status` null, `signal` o `killSignal` (default
 * `SIGTERM`) e `error.code === "ETIMEDOUT"` — issue #196,
 * `MUTATION_ALL_TIMEOUT:<fatia>`. */
function timeoutRun(): RunResult {
  const error = Object.assign(new Error("spawnSync npm ETIMEDOUT"), { code: "ETIMEDOUT" });
  return { status: null, signal: "SIGTERM", stdout: "", stderr: "", error };
}

/** Relatório limpo, mas o processo sai com `status` != 0 — issue #196,
 * `MUTATION_ALL_EXIT:<fatia>:<status>`. */
function exitRun(status: number, overrides: Partial<Record<string, unknown>> = {}): RunResult {
  return { status, signal: null, stdout: `${reportLine(overrides)}\n`, stderr: "" };
}

describe("readSliceConfigs", () => {
  it("lê slice/script de um slices.json válido", () => {
    const dir = workdir();
    const path = join(dir, "slices.json");
    writeFileSync(
      path,
      JSON.stringify([
        { slice: "a", script: "mutations:a", catalog: [], srcGlobs: [], focusFiles: [] },
        { slice: "b", script: "mutations:b", catalog: [], srcGlobs: [], focusFiles: [] },
      ]),
      "utf8",
    );
    expect(readSliceConfigs(path)).toEqual([
      { slice: "a", script: "mutations:a" },
      { slice: "b", script: "mutations:b" },
    ]);
  });

  it("lê o scripts/mutations/slices.json de verdade (onze fatias, script não-vazio)", () => {
    const configs = readSliceConfigs();
    expect(configs).toHaveLength(11);
    for (const config of configs) {
      expect(config.slice.length).toBeGreaterThan(0);
      expect(config.script.length).toBeGreaterThan(0);
    }
  });

  it("lança se o topo não é um array", () => {
    const dir = workdir();
    const path = join(dir, "slices.json");
    writeFileSync(path, JSON.stringify({ not: "an array" }), "utf8");
    expect(() => readSliceConfigs(path)).toThrow(/esperava um array/);
  });

  it('lança se uma entrada não tem "slice" string não-vazia', () => {
    const dir = workdir();
    const path = join(dir, "slices.json");
    writeFileSync(path, JSON.stringify([{ script: "mutations:a" }]), "utf8");
    expect(() => readSliceConfigs(path)).toThrow(/"slice"/);
  });

  it('lança se uma entrada não tem "script" string não-vazia', () => {
    const dir = workdir();
    const path = join(dir, "slices.json");
    writeFileSync(path, JSON.stringify([{ slice: "a" }]), "utf8");
    expect(() => readSliceConfigs(path)).toThrow(/"script"/);
  });
});

describe("extractJsonLine", () => {
  it("extrai a última linha que parece um objeto JSON completo", () => {
    const output = 'ruído qualquer\n{"a":1}\nmais ruído\n{"b":2}\n';
    expect(extractJsonLine(output, "ctx")).toBe('{"b":2}');
  });

  it("lança se nenhuma linha bate", () => {
    expect(() => extractJsonLine("sem json nenhum aqui\n", "ctx")).toThrow(
      /MUTATION_ALL_NO_REPORT:ctx/,
    );
  });
});

describe("parseSliceReport", () => {
  it("aceita um relatório válido", () => {
    const parsed = parseSliceReport(reportLine(), "ctx");
    expect(parsed).toEqual({
      suite: "fake-suite",
      candidateSha: "deadbeef",
      killed: 3,
      total: 3,
      survivors: [],
      restoreGreen: true,
    });
  });

  it('lança se "survivors" não é string[]', () => {
    expect(() => parseSliceReport(reportLine({ survivors: "not-an-array" }), "ctx")).toThrow(
      /MUTATION_ALL_BAD_REPORT:ctx:survivors/,
    );
  });

  it('lança se "restoreGreen" não é boolean', () => {
    expect(() => parseSliceReport(reportLine({ restoreGreen: "yes" }), "ctx")).toThrow(
      /MUTATION_ALL_BAD_REPORT:ctx:restoreGreen/,
    );
  });

  it("lança se o JSON não é um objeto", () => {
    expect(() => parseSliceReport("[1,2,3]", "ctx")).toThrow(/MUTATION_ALL_BAD_REPORT:ctx/);
  });
});

describe("evaluateRun", () => {
  it("extrai relatório e digest de uma corrida", () => {
    const run = okRun();
    const outcome = evaluateRun(run, "ctx");
    expect(outcome.report.suite).toBe("fake-suite");
    expect(outcome.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("o mesmo texto produz o mesmo digest", () => {
    const a = evaluateRun(okRun(), "ctx");
    const b = evaluateRun(okRun(), "ctx");
    expect(a.digest).toBe(b.digest);
  });

  // issue #196, achado 1 do revisor da PR #194: timeout do `spawnSync`
  // nomeia a fatia, em vez de vazar `ETIMEDOUT` sem contexto.
  it("lança MUTATION_ALL_TIMEOUT nomeando a fatia quando error.code é ETIMEDOUT", () => {
    expect(() => evaluateRun(timeoutRun(), "ctx")).toThrow(/^MUTATION_ALL_TIMEOUT:ctx$/);
  });

  // issue #196, achado 1: sinal externo sem timeout inclui o sinal na causa.
  it("lança MUTATION_ALL_KILLED com o sinal quando o processo morre sem ser por timeout", () => {
    expect(() => evaluateRun(killedRun("SIGKILL"), "ctx")).toThrow(
      /^MUTATION_ALL_KILLED:ctx:SIGKILL$/,
    );
  });

  it("MUTATION_ALL_KILLED nomeia o sinal certo mesmo que outro seja usado", () => {
    expect(() => evaluateRun(killedRun("SIGTERM"), "ctx")).toThrow(
      /^MUTATION_ALL_KILLED:ctx:SIGTERM$/,
    );
  });

  // issue #196: o shell POSIX pode converter sinal em status 128+n. No
  // Windows medido, cmd.exe retorna status 1 sem signal: o filho imprime o
  // marcador antes de morrer e evaluateRun falha por NO_REPORT, sem inventar
  // um SIGKILL que a API não informou.
  it("lança MUTATION_ALL_KILLED:SIGKILL quando status é 137 (128+SIGKILL) sem signal", () => {
    expect(() => evaluateRun(exitRun(137), "ctx")).toThrow(/^MUTATION_ALL_KILLED:ctx:SIGKILL$/);
  });

  it("lança MUTATION_ALL_KILLED:SIGTERM quando status é 143 (128+SIGTERM) sem signal", () => {
    expect(() => evaluateRun(exitRun(143), "ctx")).toThrow(/^MUTATION_ALL_KILLED:ctx:SIGTERM$/);
  });

  it("cai para o literal 128+n quando o código >= 128 não mapeia para nenhum sinal conhecido", () => {
    expect(() => evaluateRun(exitRun(200), "ctx")).toThrow(/^MUTATION_ALL_KILLED:ctx:128\+72$/);
  });

  // issue #196, achado 2 do revisor da PR #194: relatório limpo não é
  // suficiente — status != 0 é fault, mesmo com report parseável.
  it("lança MUTATION_ALL_EXIT nomeando a fatia e o status quando o relatório sai limpo mas o processo sai != 0", () => {
    expect(() => evaluateRun(exitRun(3), "ctx")).toThrow(/^MUTATION_ALL_EXIT:ctx:3$/);
  });

  it("não lança quando status é 0 e o relatório é limpo", () => {
    expect(() => evaluateRun(okRun(), "ctx")).not.toThrow();
  });
});

const fakeSlice: SliceConfig = { slice: "fake", script: "mutations:fake" };

describe("runSliceTwice", () => {
  it("agrega as duas corridas idênticas num SliceOutcome com digest comum", () => {
    let calls = 0;
    const outcome = runSliceTwice(fakeSlice, () => {
      calls += 1;
      return okRun();
    });
    expect(calls).toBe(2);
    expect(outcome).toEqual({
      slice: "fake",
      script: "mutations:fake",
      suite: "fake-suite",
      candidateSha: "deadbeef",
      killed: 3,
      total: 3,
      survivors: [],
      restoreGreen: true,
      digest: evaluateRun(okRun(), "ctx").digest,
    });
  });

  // AC2: sobrevivente injetado à mão numa fatia faz sair 1 nomeando a fatia
  // e o id.
  it("lança nomeando a fatia e o id quando a primeira corrida tem sobrevivente", () => {
    let calls = 0;
    expect(() =>
      runSliceTwice(fakeSlice, () => {
        calls += 1;
        return calls === 1 ? okRun({ survivors: ["T-survivor-1"] }) : okRun();
      }),
    ).toThrow(/MUTATION_SURVIVOR:fake:T-survivor-1/);
  });

  it("lança nomeando a fatia e o id quando a segunda corrida tem sobrevivente", () => {
    let calls = 0;
    expect(() =>
      runSliceTwice(fakeSlice, () => {
        calls += 1;
        return calls === 2 ? okRun({ survivors: ["T-survivor-2"] }) : okRun();
      }),
    ).toThrow(/MUTATION_SURVIVOR:fake:T-survivor-2/);
  });

  it("lança quando restoreGreen vem false em qualquer corrida", () => {
    expect(() => runSliceTwice(fakeSlice, () => okRun({ restoreGreen: false }))).toThrow(
      /MUTATION_RESTORE_NOT_GREEN:fake/,
    );
  });

  // AC3: digests divergentes entre as duas corridas saem 1 com
  // MUTATION_NONDETERMINISTIC.
  it("lança MUTATION_NONDETERMINISTIC quando os digests das duas corridas divergem", () => {
    let calls = 0;
    expect(() =>
      runSliceTwice(fakeSlice, () => {
        calls += 1;
        return calls === 1 ? okRun({ killed: 3 }) : okRun({ killed: 2, survivors: [] });
      }),
    ).toThrow(/MUTATION_NONDETERMINISTIC:fake/);
  });

  it("não lança MUTATION_NONDETERMINISTIC para duas corridas byte-a-byte iguais", () => {
    expect(() => runSliceTwice(fakeSlice, () => okRun())).not.toThrow();
  });
});

describe("runAllSlices", () => {
  it("roda cada fatia na ordem e agrega os outcomes", () => {
    const slices: readonly SliceConfig[] = [
      { slice: "one", script: "mutations:one" },
      { slice: "two", script: "mutations:two" },
    ];
    const seen: string[] = [];
    const outcomes = runAllSlices(slices, (script) => {
      seen.push(script);
      return okRun();
    });
    expect(seen).toEqual(["mutations:one", "mutations:one", "mutations:two", "mutations:two"]);
    expect(outcomes.map((outcome) => outcome.slice)).toEqual(["one", "two"]);
  });

  it("para na primeira fatia que falhar, sem rodar as seguintes", () => {
    const slices: readonly SliceConfig[] = [
      { slice: "one", script: "mutations:one" },
      { slice: "two", script: "mutations:two" },
    ];
    const seen: string[] = [];
    expect(() =>
      runAllSlices(slices, (script) => {
        seen.push(script);
        return okRun({ survivors: ["T-x"] });
      }),
    ).toThrow(/MUTATION_SURVIVOR:one:T-x/);
    expect(seen).toEqual(["mutations:one"]);
  });
});

describe.runIf(process.platform !== "win32")("limpeza do timeout no POSIX", () => {
  function controlledChild(source: string) {
    // O filho só termina pelo IPC do pai. O timeout de spawn limita a
    // própria bancada mesmo se a asserção que libera o filho falhar.
    const script = `${source}
      clearInterval(tick);
      process.once('message', finish);
      process.send('ready');`;
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      timeout: 4_000,
    });
    return {
      pid: child.pid,
      ready: once(child, "message", { signal: AbortSignal.timeout(2_000) }),
      exited: once(child, "close"),
      release: () => child.send("release"),
    };
  }

  it("aguarda a última escrita e a saída do filho mesmo se a asserção falhar", async () => {
    const dir = workdir();
    const fault = new Error("asserção intencional");
    let child: ReturnType<typeof controlledChild> | undefined;
    let removed = false;
    const run = withTimeoutFixture(
      dir,
      async (source) => {
        child = controlledChild(source);
        await child.ready;
        // O pai precisa ceder pelo menos uma volta do event loop.
        setImmediate(child.release);
        throw fault;
      },
      {
        remove: (path) => {
          expect(readFileSync(join(path, "child.stop"), "utf8")).toBe("stop");
          expect(readFileSync(join(path, "child.done"), "utf8")).toBe("done");
          const pid = Number(readFileSync(join(path, "child.pid"), "utf8"));
          expect(pid).toBe(child?.pid);
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
          rmSync(path, { recursive: true });
          removed = true;
        },
      },
    );
    try {
      await expect(run).rejects.toBe(fault);
      expect(removed).toBe(true);
      expect(existsSync(dir)).toBe(false);
    } finally {
      await child?.exited;
    }
  });

  it("expõe o limite vencido sem remover a pasta do filho ainda vivo", async () => {
    const dir = workdir();
    let child: ReturnType<typeof controlledChild> | undefined;
    const run = withTimeoutFixture(
      dir,
      async (source) => {
        child = controlledChild(source);
        await child.ready;
      },
      { exitTimeoutMs: 0 },
    );
    try {
      await expect(run).rejects.toThrow("TIMEOUT_FIXTURE_CHILD_STILL_RUNNING");
      expect(existsSync(dir)).toBe(true);
    } finally {
      child?.release();
      await child?.exited;
    }
  });

  it("comprova a saída por SIGTERM sem exigir child.done", async () => {
    const dir = workdir();
    await withTimeoutFixture(dir, (source) => {
      const child = spawnSync(
        process.execPath,
        ["-e", `${source}process.kill(process.pid, 'SIGTERM');`],
        { timeout: 2_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.signal).toBe("SIGTERM");
      expect(existsSync(join(dir, "child.pid"))).toBe(true);
      expect(existsSync(join(dir, "child.done"))).toBe(false);
    });
    expect(existsSync(dir)).toBe(false);
  });

  it("revoga a escrita de um filho que nem começou antes da limpeza", async () => {
    const dir = workdir();
    let lateSource = "";
    await withTimeoutFixture(dir, (source) => {
      lateSource = source;
    });
    expect(existsSync(dir)).toBe(false);
    const late = spawnSync(process.execPath, ["-e", lateSource], {
      timeout: 2_000,
      encoding: "utf8",
    });
    expect(late.error).toBeUndefined();
    expect(late.status, late.stderr).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  it("propaga ENOTEMPTY mesmo com a asserção verde", async () => {
    const dir = workdir();
    const run = withTimeoutFixture(dir, () => undefined, { remove: rmdirSync });
    await expect(run).rejects.toMatchObject({ code: "ENOTEMPTY" });
  });

  it("preserva a asserção e ENOTEMPTY quando a remoção também falha", async () => {
    const dir = workdir();
    const fault = new Error("asserção intencional");
    const run = withTimeoutFixture(
      dir,
      () => {
        throw fault;
      },
      { remove: rmdirSync },
    );
    await expect(run).rejects.toMatchObject({
      message: "TIMEOUT_FIXTURE_AND_ASSERTION_FAILED",
      cause: { code: "ENOTEMPTY" },
      errors: [fault, { code: "ENOTEMPTY" }],
    });
  });
});

// issue #196, achado 3 do revisor da PR #194: `realExecute` nunca tinha
// teste — a metade de falha ponta a ponta de `mutations:all` (timeout,
// sinal, exit != 0) nunca era exercitada de verdade. `npm run <script>` de
// cada cenário abaixo roda dentro de um `package.json` falso, num diretório
// temporário — nunca o `package.json` do repo.
describe("realExecute", () => {
  it("executa um Node cujo caminho contém espaços e preserva saída 3 com relatório limpo", () => {
    const dir = workdir();
    const nodePath = join(
      dir,
      process.platform === "win32" ? "node com espacos.exe" : "node com espacos",
    );
    copyFileSync(process.execPath, nodePath);
    if (process.platform !== "win32") chmodSync(nodePath, 0o755);
    fakeNodeProject(
      "clean3",
      "console.log(JSON.stringify({suite:'x',candidateSha:'d',killed:1,total:1,survivors:[],restoreGreen:true}));process.exit(3)",
      nodePath,
      dir,
    );
    const run = realExecute("clean3", { cwd: dir, timeoutMs: 5000 });
    expect(run.status).toBe(3);
    expect(run.signal).toBeNull();
    expect(run.error).toBeUndefined();
    expect(extractJsonLine(run.stdout, "ctx")).toContain('"suite":"x"');
  });

  it("MUTATION_ALL_TIMEOUT: mata o script que dorme além do timeout e marca error.code ETIMEDOUT", async () => {
    const dir =
      process.platform === "win32" ? workdir() : mkdtempSync(join(tmpdir(), "mutations-all-"));
    await withTimeoutFixture(dir, (source) => {
      fakeNodeProject("sleep", source, process.execPath, dir);
      const run = realExecute("sleep", { cwd: dir, timeoutMs: 300 });
      expect(run.status).toBeNull();
      expect(run.signal).toBe("SIGTERM");
      expect(run.error?.message).toMatch(/ETIMEDOUT/);
      expect((run.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
    });
  }, 10_000);

  it("fixture de timeout encerra o próprio filho após 5 s sem STOP", () => {
    const dir = workdir();
    fakeNodeProject("sleep", timeoutChildSource(dir), process.execPath, dir);
    const child = spawnSync(process.execPath, [join(dir, "child.js")], {
      timeout: 6_500,
      encoding: "utf8",
    });
    expect(child.status).toBe(0);
    expect(child.signal).toBeNull();
    expect(child.error).toBeUndefined();
    expect(readFileSync(join(dir, "child.done"), "utf8")).toBe("done");
  }, 10_000);

  // issue #196, rodada 2 (revisão da PR #200): `npm run <script>` sempre
  // passa por um shell entre `spawnSync` e o script. No Linux da CI, esse
  // shell converte SIGKILL em `status` 137 (`signal: null`); no macOS o
  // sinal chega direto (`status: null`, `signal: "SIGKILL"`). Sem nenhum
  // `process.platform` aqui: os dois caminhos possíveis convergem para a
  // mesma causa em `evaluateRun` (ver testes dedicados a cada caminho, com
  // subprocesso real, no describe abaixo), e é isso que se prova aqui —
  // qualquer forma bruta que `realExecute` devolva vira o mesmo fault.
  it("morte por sinal do script (direta ou convertida em 128+n pelo shell) vira MUTATION_ALL_KILLED:SIGKILL", () => {
    const dir = fakeNodeProject(
      "killself",
      "console.log('SIGNAL_CHILD_STARTED');process.kill(process.pid, 'SIGKILL')",
    );
    const run = realExecute("killself", { cwd: dir, timeoutMs: 5000 });
    expect(run.error).toBeUndefined();
    expect(run.stdout).toContain("SIGNAL_CHILD_STARTED");
    if (process.platform === "win32") {
      expect(run.status).toBe(1);
      expect(run.signal).toBeNull();
      expect(run.stderr).toBe("");
      expect(() => evaluateRun(run, "ctx")).toThrow(/^MUTATION_ALL_NO_REPORT:ctx$/);
    } else {
      expect(() => evaluateRun(run, "ctx")).toThrow(/^MUTATION_ALL_KILLED:ctx:SIGKILL$/);
    }
  });

  it("devolve status != 0 (sem lançar) quando o script imprime relatório limpo e sai 3", () => {
    const dir = fakeNodeProject(
      "clean3",
      "console.log(JSON.stringify({suite:'x',candidateSha:'d',killed:1,total:1,survivors:[],restoreGreen:true}));process.exit(3)",
    );
    const run = realExecute("clean3", { cwd: dir, timeoutMs: 5000 });
    expect(run.status).toBe(3);
    expect(run.signal).toBeNull();
    expect(run.error).toBeUndefined();
    expect(extractJsonLine(run.stdout, "ctx")).toContain('"suite":"x"');
  });
});

/** Um `RunResult` mínimo a partir de um `spawnSync` real — só os quatro
 * campos que `evaluateRun` lê. */
function toRunResult(raw: { status: number | null; signal: NodeJS.Signals | null }): RunResult {
  return { status: raw.status, signal: raw.signal, stdout: "", stderr: "" };
}

function shellSignalRun(signal: "SIGKILL" | "SIGTERM"): RunResult {
  const dir = fakeNodeProject(
    "signal",
    `console.log('SIGNAL_CHILD_STARTED');process.kill(process.pid, '${signal}')`,
  );
  if (process.platform === "win32") {
    // O shell intermediário do npm é cmd.exe, que reporta status 1 sem
    // NodeJS.Signals quando o filho se mata. A ausência de relatório falha.
    return realExecute("signal", { cwd: dir, timeoutMs: 5000 });
  }
  const raw = spawnSync("sh", ["-c", `"${process.execPath}" "${join(dir, "child.js")}"; exit $?`], {
    timeout: 5000,
    encoding: "utf8",
  });
  return {
    status: raw.status,
    signal: raw.signal,
    stdout: raw.stdout,
    stderr: raw.stderr,
    ...(raw.error !== undefined ? { error: raw.error } : {}),
  };
}

// issue #196: sinal direto e via shell continuam provados no POSIX. No
// Windows, o status e a ausência de signal são assertados como observados,
// e a falta de relatório permanece falha.
describe("evaluateRun (sinal de subprocesso real)", () => {
  it("sinal direto, sem intermediário: spawnSync devolve status null, signal SIGKILL", () => {
    const raw = spawnSync(
      process.execPath,
      ["-e", "console.log('SIGNAL_CHILD_STARTED');process.kill(process.pid, 'SIGKILL')"],
      {
        timeout: 5000,
        encoding: "utf8",
      },
    );
    expect(raw.error).toBeUndefined();
    expect(raw.stdout).toContain("SIGNAL_CHILD_STARTED");
    if (process.platform === "win32") {
      expect(raw.status).toBe(1);
      expect(raw.signal).toBeNull();
      expect(() => evaluateRun(toRunResult(raw), "ctx")).toThrow(/^MUTATION_ALL_NO_REPORT:ctx$/);
    } else {
      expect(raw.status).toBeNull();
      expect(raw.signal).toBe("SIGKILL");
      expect(() => evaluateRun(toRunResult(raw), "ctx")).toThrow(
        /^MUTATION_ALL_KILLED:ctx:SIGKILL$/,
      );
    }
  });

  it("sinal convertido em 128+n pelo shell intermediário (sh -c): status 137, signal null", () => {
    const raw = shellSignalRun("SIGKILL");
    expect(raw.error).toBeUndefined();
    expect(raw.stdout).toContain("SIGNAL_CHILD_STARTED");
    expect(raw.signal).toBeNull();
    if (process.platform === "win32") {
      expect(raw.status).toBe(1);
      expect(raw.stderr).toBe("");
      expect(() => evaluateRun(raw, "ctx")).toThrow(/^MUTATION_ALL_NO_REPORT:ctx$/);
    } else {
      // `; exit $?` força o sh a aguardar e propagar 128 + sinal.
      expect(raw.status).toBe(137);
      expect(() => evaluateRun(raw, "ctx")).toThrow(/^MUTATION_ALL_KILLED:ctx:SIGKILL$/);
    }
  });

  it("SIGTERM convertido em 128+n pelo shell intermediário: status 143, signal null", () => {
    const raw = shellSignalRun("SIGTERM");
    expect(raw.error).toBeUndefined();
    expect(raw.stdout).toContain("SIGNAL_CHILD_STARTED");
    expect(raw.signal).toBeNull();
    if (process.platform === "win32") {
      expect(raw.status).toBe(1);
      expect(raw.stderr).toBe("");
      expect(() => evaluateRun(raw, "ctx")).toThrow(/^MUTATION_ALL_NO_REPORT:ctx$/);
    } else {
      expect(raw.status).toBe(143);
      expect(() => evaluateRun(raw, "ctx")).toThrow(/^MUTATION_ALL_KILLED:ctx:SIGTERM$/);
    }
  });
});

// issue #196, achado 3: o bloco de entrypoint (`catch` → `process.exitCode =
// 1`) também não tinha teste. Roda `npm run mutations:all` de verdade, num
// subprocesso, apontado (via `MUTATIONS_ALL_SLICES_PATH`) para um
// `slices.json` falso — nunca o `scripts/mutations/slices.json` real, nem
// `package.json` do repo. O lançador portátil chama o npm pelo CLI JS, sem
// depender do wrapper npm.cmd que spawnSync não executa sem shell no Windows.
describe("entrypoint (subprocesso real, mutations:all)", () => {
  it("sai 1 nomeando a fatia quando o script da fatia falsa não existe", () => {
    const dir = workdir();
    const slicesPath = join(dir, "slices.json");
    writeFileSync(
      slicesPath,
      JSON.stringify([{ slice: "fatia-fake", script: "mutations-all-diag-nao-existe" }]),
      "utf8",
    );
    const result = runNpmSync(["run", "mutations:all"], {
      cwd: repoRoot,
      timeoutMs: 60_000,
      env: { ...process.env, MUTATIONS_ALL_SLICES_PATH: slicesPath },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/fatia-fake/);
  }, 90_000);
});

function fakeOutcome(overrides: Partial<SliceOutcome> = {}): SliceOutcome {
  return {
    slice: "fake",
    script: "mutations:fake",
    suite: "fake-suite",
    candidateSha: "deadbeef",
    killed: 3,
    total: 3,
    survivors: [],
    restoreGreen: true,
    digest: "abc123",
    ...overrides,
  };
}

describe("buildReport", () => {
  it("agrega os outcomes sob o candidateSha comum", () => {
    const report = buildReport([fakeOutcome({ slice: "a" }), fakeOutcome({ slice: "b" })]);
    expect(report.candidateSha).toBe("deadbeef");
    expect(report.slices.map((s) => s.slice)).toEqual(["a", "b"]);
  });

  it("lança se a lista de fatias vier vazia", () => {
    expect(() => buildReport([])).toThrow(/MUTATION_ALL_EMPTY_SLICES/);
  });

  it("lança se alguma fatia relata candidateSha diferente da primeira", () => {
    expect(() =>
      buildReport([
        fakeOutcome({ slice: "a", candidateSha: "sha-a" }),
        fakeOutcome({ slice: "b", candidateSha: "sha-b" }),
      ]),
    ).toThrow(/MUTATION_ALL_SHA_MISMATCH/);
  });
});

describe("writeAllEvidence", () => {
  it("escreve o relatório em JSON canônico no caminho dado", () => {
    const dir = workdir();
    const path = join(dir, "nested", "all.json");
    const report: AllMutationsReport = buildReport([fakeOutcome()]);
    writeAllEvidence(report, path);
    expect(existsSync(path)).toBe(true);
    const written: unknown = JSON.parse(readFileSync(path, "utf8"));
    expect(written).toEqual(report);
  });
});

describe("package.json", () => {
  it("declara mutations:all rodando scripts/mutations/all.ts", () => {
    const packageJson = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    expect(packageJson.scripts?.["mutations:all"]).toBe("tsx scripts/mutations/all.ts");
  });
});
