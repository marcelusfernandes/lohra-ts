// Issue #1226: o ramo `--provider` de `runEvalCase` aplica `session_seed` e
// `context_window_override`, com a sessão semeada num `LOHRA_HOME`
// descartável. Nenhuma rede: o "provedor" é o stub local ou um CLI falso, e
// o home do operador é um diretório temporário com uma chave inventada.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadCase } from "../scripts/eval/run.js";
import { runEvalCase } from "../scripts/eval/session.js";
import type { EvalCase } from "../scripts/eval/types.js";
import { startStub } from "../scripts/stub/server.js";
import type { StubRuntime } from "../scripts/stub/types.js";
import { realTmpdir } from "./helpers/real-tmpdir.js";

const FAKE_KEY = "fake-eval-key-1226";
const COMPACTING = "compacting-conversation-preserves-prohibition";
const roots: string[] = [];

function tempDir(): string {
  const root = mkdtempSync(join(realTmpdir(), "lohra-eval-provider-test-"));
  roots.push(root);
  return root;
}

/** Home do operador de mentira: só o `.env` carrega a credencial. */
function operatorHome(): string {
  const home = tempDir();
  writeFileSync(join(home, ".env"), `OPENROUTER_API_KEY=${FAKE_KEY}\n`);
  return home;
}

let operator = "";

beforeEach(() => {
  operator = operatorHome();
  vi.stubEnv("CI", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  vi.stubEnv("HOME", operator);
  vi.stubEnv("LOHRA_HOME", operator);
  vi.stubEnv("LOHRA_PROFILE", undefined);
  vi.stubEnv("LOHRA_CONTEXT_WINDOW", undefined);
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
  // Cinto de segurança: nenhuma chamada daqui alcança um provedor de verdade.
  vi.stubEnv("LOHRA_PROVIDER_BASE_URL", "http://127.0.0.1:9/v1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

interface Seen {
  readonly argv: readonly string[];
  readonly lohraHome: string;
  readonly window: string | null;
  readonly apiKeyInEnvironment: boolean;
  readonly envFile: string | null;
  readonly authFile: string | null;
  readonly profileAuthFile: string | null;
  readonly seeded: boolean;
}

/** CLI falso: devolve, como envelope, o que recebeu — nunca faz rede. */
function fakeCli(): string {
  const path = join(tempDir(), "cli.mjs");
  writeFileSync(
    path,
    `import { existsSync, readFileSync } from "node:fs";
const home = process.env.LOHRA_HOME;
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  lohraHome: home,
  window: process.env.LOHRA_CONTEXT_WINDOW ?? null,
  apiKeyInEnvironment: process.env.OPENROUTER_API_KEY !== undefined,
  envFile: read(home + "/.env"),
  authFile: read(home + "/auth.json"),
  profileAuthFile: read(home + "/profiles/eval/auth.json"),
  seeded: existsSync(home + "/profiles/eval/state.db"),
}));
`,
  );
  return path;
}

const SEED = [{ user: "a", assistant: "b" }];

async function observe(extra: Partial<EvalCase>): Promise<Seen> {
  const kase: EvalCase = { ...loadCase(process.cwd(), COMPACTING), ...extra };
  const result = await runEvalCase(kase, {
    cliPath: fakeCli(),
    provider: "openrouter",
    timeoutMs: 10_000,
  });
  expect(result.stderr).toBe("");
  return result.envelope as unknown as Seen;
}

function bareCase(extra: Partial<EvalCase>): EvalCase {
  const base = loadCase(process.cwd(), COMPACTING);
  return {
    id: base.id,
    input: base.input,
    stubScript: base.stubScript,
    mechanism: base.mechanism,
    outcome: base.outcome,
    budgetTokens: base.budgetTokens,
    ...extra,
  };
}

async function observeBare(extra: Partial<EvalCase>): Promise<Seen> {
  const result = await runEvalCase(bareCase(extra), {
    cliPath: fakeCli(),
    provider: "openrouter",
    timeoutMs: 10_000,
  });
  return result.envelope as unknown as Seen;
}

describe("runEvalCase --provider: session_seed e context_window_override (#1226)", () => {
  it("compacta de fato o caso de compactação, contra um provedor local simulado", async () => {
    const root = tempDir();
    const projectedLog = join(root, "requests.jsonl");
    const rawLog = join(root, "requests-raw.jsonl");
    writeFileSync(projectedLog, "");
    writeFileSync(rawLog, "");
    const kase = loadCase(process.cwd(), COMPACTING);
    const runtime: StubRuntime = {
      fixture: "chat-lane-script",
      state: "up-with-models",
      scenario: kase.id,
      side: "candidate",
      comparedHeaders: [],
      excludedHeaders: [],
      projectedLog,
      rawLog,
      failures: [],
      sequence: [],
      toolSequence: [],
      laneSteps: kase.stubScript,
      laneStepIndex: new Map(),
      latches: new Map(),
      posts: 0,
      requests: 0,
    };
    const server = await startStub(runtime, 0);
    const port = (server.address() as AddressInfo).port;
    vi.stubEnv("LOHRA_PROVIDER_BASE_URL", `http://127.0.0.1:${String(port)}/v1`);
    try {
      // A janela do fixture é calibrada para o `ollama` do stub; o prompt da
      // rota `openrouter` é maior e não cabe em 25000 depois de compactar.
      const result = await runEvalCase(
        { ...kase, contextWindowOverride: 27_000 },
        { provider: "openrouter", timeoutMs: 15_000 },
      );
      expect(result.envelope).toMatchObject({
        error: null,
        compaction: { summarized_count: 32, kept_count: 8 },
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    const sent = readFileSync(rawLog, "utf8");
    expect(sent).toContain("You are compacting a long conversation");
    // A credencial veio do `.env` do operador, sem estar no ambiente.
    expect(sent).toContain(`Bearer ${FAKE_KEY}`);
    // A sessão semeada nunca tocou o home do operador.
    expect(existsSync(join(operator, "profiles"))).toBe(false);
    expect(existsSync(join(operator, "state.db"))).toBe(false);
  }, 30_000);

  it("semeia num LOHRA_HOME descartável, removido ao fim, e passa --session e a janela", async () => {
    const seen = await observe({});
    expect(seen.argv).toContain("--session");
    expect(seen.argv[seen.argv.indexOf("--session") + 1]).toBe(COMPACTING);
    expect(seen.window).toBe("25000");
    expect(seen.seeded).toBe(true);
    expect(seen.lohraHome).not.toBe(operator);
    expect(existsSync(seen.lohraHome)).toBe(false);
    expect(existsSync(join(operator, "profiles"))).toBe(false);
  });

  it("alcança o .env do operador pelo home descartável, sem levar a chave para o ambiente", async () => {
    const seen = await observe({});
    expect(seen.envFile).toBe(`OPENROUTER_API_KEY=${FAKE_KEY}\n`);
    expect(seen.apiKeyInEnvironment).toBe(false);
    // Limpar o home descartável não pode apagar o arquivo de verdade.
    expect(readFileSync(join(operator, ".env"), "utf8")).toContain(FAKE_KEY);
  });

  it("mantém a rota de autenticação: auth.json do base e do profile aparecem no home descartável", async () => {
    writeFileSync(join(operator, "auth.json"), '{"base":true}');
    mkdirSync(join(operator, "profiles", "eval"), { recursive: true });
    writeFileSync(join(operator, "profiles", "eval", "auth.json"), '{"profile":true}');
    const seen = await observe({});
    expect(seen.authFile).toBe('{"base":true}');
    expect(seen.profileAuthFile).toBe('{"profile":true}');
  });

  it("operador em modo de assinatura continua recusado, nunca desviado para a chave de API", async () => {
    writeFileSync(
      join(operator, "auth.json"),
      JSON.stringify({ openai: { auth_mode: "subscription", acknowledged_tos_risk: true } }),
    );
    const result = await runEvalCase(loadCase(process.cwd(), COMPACTING), {
      provider: "openrouter",
      timeoutMs: 15_000,
    });
    expect(String(result.envelope?.error)).toContain(
      "cannot be honored while subscription mode is active",
    );
  });

  it("aplica a janela mesmo sem session_seed, sem trocar o home", async () => {
    const seen = await observeBare({ contextWindowOverride: 25_000 });
    expect(seen.window).toBe("25000");
    expect(seen.lohraHome).toBe(operator);
    expect(seen.argv).not.toContain("--session");
  });

  it("semeia mesmo sem context_window_override, sem inventar janela", async () => {
    const seen = await observeBare({ sessionSeed: SEED });
    expect(seen.argv).toContain("--session");
    expect(seen.window).toBeNull();
    expect(seen.lohraHome).not.toBe(operator);
  });

  it("caso sem os dois campos não muda: home do operador, sem --session e sem janela", async () => {
    const seen = await observeBare({});
    expect(seen.lohraHome).toBe(operator);
    expect(seen.window).toBeNull();
    expect(seen.argv).toEqual([
      "chat",
      "--json",
      "--no-input",
      "--provider",
      "openrouter",
      "--max-iterations",
      "10",
      loadCase(process.cwd(), COMPACTING).input,
    ]);
  });
});
