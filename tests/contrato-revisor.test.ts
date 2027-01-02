import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bindChildSession } from "../src/orchestration/child-session.js";
import { OrchestrationCore } from "../src/orchestration/core.js";
import {
  reviewTask,
  type TaskAuthorization,
  type TaskReviewView,
} from "../src/review/task-review.js";
import { openStateDatabase } from "../src/state/index.js";
import { readFileTool, writeFileTool } from "../src/tools/filesystem.js";
import * as terminal from "../src/tools/terminal-macos-run.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { WorkflowService } from "../src/workflow/service.js";

const mac = process.platform === "darwin";
const path = "src/editor.mjs";
const script = "controle.mjs";
const request = "Confira se o editor preserva a causa da falha.";
const good = 'export const report = (e) => "erro: " + e.message;';
const bad = 'export const report = () => "erro";';
const program = (line: string) => "// CONTEXTO_PRIVADO\n" + line + "\n// OUTRO_TRECHO\n";
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
  vi.restoreAllMocks();
});

async function prepare(base = bad, next = good) {
  const previous = process.cwd();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "revisao-")));
  const source = join(root, "origem");
  const tempRoot = join(root, "provas");
  const home = join(root, "home");
  for (const dir of [source, join(source, "src"), tempRoot, home]) mkdirSync(dir);
  cleanup.push(() => {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(source);
  const git = (...args: string[]) =>
    execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Teste",
        "-c",
        "user.email=t@example.invalid",
        ...args,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    ).trim();
  git("init", "-q", "--template=", "-b", "main");
  writeFileSync(
    script,
    'import {report} from "./src/editor.mjs";\nconsole.log("MEDIDA_PRIVADA:"+report(new Error("DISCO_PRIVADO")));\n',
  );
  writeFileSync(path, program(base));
  git("add", "--", script, path);
  git("commit", "-qm", "referência");
  const reference = git("rev-parse", "HEAD");
  writeFileSync("fora.txt", "ARQUIVO_PRIVADO");
  writeFileSync(
    join(home, "workflow_policy.json"),
    JSON.stringify({ fs_allow: [{ path: source, mode: "rw" }] }),
  );
  const con = openStateDatabase(join(home, "state.db"));
  cleanup.push(() => {
    con.close();
  });
  const store = productionOwnershipStore(con.database);
  const core = bindChildSession(
    new OrchestrationCore({
      idSource: () => "filho-1",
      maxParallel: 1,
      maxSubsessions: 2,
      buildSubagentPrompt: () => "HISTORICO_PRIVADO",
      runChild: async (id, config) => {
        if (!config.wrapDispatch) throw new Error("sem dispatcher");
        const tool = config.wrapDispatch((_name, args) => Promise.resolve(writeFileTool(args)), id);
        await tool("write_file", { path, content: program(next) });
        return {
          status: "complete",
          output: '"ok"',
          tokensIn: 22,
          tokensOut: 8,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          model: "controle",
          provider: "local",
          errorKind: null,
          retryAfter: null,
        };
      },
    }),
    "sessao-privada",
  );
  const runtime = new OrchestrationChildRuntime(core, (_name, args) =>
    Promise.resolve(readFileTool(args)),
  );
  const service = new WorkflowService({ runtime, store, homeRoot: home });
  const out = await service.runAndWait(
    {
      meta: {
        name: "editor",
        contracts: { children: [{ node: "a", path, required: true, verify: "text" }] },
      },
      nodes: [{ id: "a", type: "agent", prompt: "Não revele o PEDIDO_PRIVADO." }],
    },
    {},
  );
  if (!("child_receipts" in out) || out.delivery_status !== "validated")
    throw new Error("entrega ausente");
  const runId = String(out.run_id);
  const [{ checksum }] = out.child_receipts as [{ checksum: string }];
  const ac = new AbortController();
  function authorize(): TaskAuthorization {
    return {
      request,
      path,
      node: "a",
      runId,
      checksum,
      reference,
      comparison: {
        source,
        tempRoot,
        reference,
        scope: [script, path],
        command: "node controle.mjs",
        timeoutMs: 5000,
        control: {
          expected: "MEDIDA_PRIVADA:erro: DISCO_PRIVADO\n",
          defective: "MEDIDA_PRIVADA:erro\n",
        },
        signal: ac.signal,
      },
      readRun: () => store.repository.getRunState(runId),
      effects: () => "settled",
      timeoutMs: 5000,
    };
  }
  function check() {
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(program(next));
    expect(readFileSync("fora.txt", "utf8")).toBe("ARQUIVO_PRIVADO");
  }
  return { authorize, ac, check, source, tempRoot };
}

function approve({ version }: TaskReviewView) {
  return { version, decision: "approve" };
}

function finding(view: TaskReviewView) {
  const change = view.after[0];
  if (!change) throw new Error("sem mudança");
  return {
    version: view.version,
    decision: "finding",
    path: view.path,
    line: change.line,
    severity: "high",
    description: "Perda da causa do erro.",
    evidence: { observation: view.observation.id, quote: change.text, claim: "regression" },
  };
}

describe("contrato da revisão local", () => {
  it("barra autorização incompleta, entrega sem recibo, origem incorreta ou efeito pendente", async () => {
    const f = await prepare();
    const review = vi.fn(approve);
    for (const patch of [
      { request: "" },
      { runId: "outro" },
      { checksum: "a".repeat(64) },
      { node: "b" },
      { path: "fora.txt" },
      { reference: "f".repeat(40) },
      { readRun: () => null },
      { effects: () => "pending" as const },
      { effects: () => "uncertain" as const },
    ]) {
      const result = await reviewTask({ ...f.authorize(), ...patch }, review);
      expect(result).toMatchObject({
        version: null,
        mandatory: "unverified",
        finding: "insufficient",
        opinion: null,
      });
    }
    expect(review).not.toHaveBeenCalled();
    f.check();
  });

  it("recusa argumentos duráveis ilegíveis antes de executar a prova", async () => {
    const f = await prepare();
    const auth = f.authorize();
    const review = vi.fn(approve);
    const run = vi.spyOn(terminal, "runMacCommand");
    for (const args_json of ["{", "", undefined]) {
      expect(
        await reviewTask(
          { ...f.authorize(), readRun: () => ({ ...auth.readRun(), args_json }) },
          review,
        ),
      ).toMatchObject({
        reason: "delivery",
        version: null,
        mandatory: "unverified",
        opinion: null,
      });
    }
    expect(run).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    f.check();
  });

  it.runIf(mac)("aprovar uma regressão não reverte o controle obrigatório", async () => {
    const f = await prepare(good, bad);
    const review = vi.fn(approve);
    const auth = f.authorize();
    expect(await reviewTask(auth, review)).toMatchObject({
      version: expect.any(String) as unknown,
      verdict: "regression",
      mandatory: "failed",
      opinion: "approve",
      finding: "none",
      reason: null,
    });
    expect(await reviewTask(auth, review)).toMatchObject({ reason: "used", opinion: null });
    expect(review).toHaveBeenCalledTimes(1);
    f.check();
  });

  it.runIf(mac)(
    "a acusação contra uma correção fica como hipótese sem expor os controles",
    async () => {
      const f = await prepare();
      const review = vi.fn(finding);
      const result = await reviewTask(f.authorize(), review);
      expect(result).toMatchObject({
        verdict: "fixed",
        mandatory: "passed",
        opinion: "finding",
        finding: "hypothesis",
      });
      const view = review.mock.calls[0]?.[0];
      expect(view).toEqual({
        version: expect.any(String) as unknown,
        request,
        path,
        before: [{ line: 2, text: bad }],
        after: [{ line: 2, text: good }],
        observation: { id: expect.any(String) as unknown, changed: true },
      });
      expect(JSON.stringify(result)).not.toContain("Perda da causa");
      f.check();
    },
  );

  it.runIf(mac)("a troca da origem por arquivo de bytes idênticos invalida o parecer", async () => {
    const f = await prepare();
    const review = vi.fn((view: TaskReviewView) => {
      writeFileSync("troca", program(good));
      renameSync("troca", path);
      return approve(view);
    });
    expect(await reviewTask(f.authorize(), review)).toMatchObject({
      version: null,
      mandatory: "unverified",
      opinion: null,
    });
    expect(review).toHaveBeenCalledTimes(1);
    f.check();
  });
});
describe("validade, isolamento e recusa", () => {
  it("rejeita prova ausente, escopo maior, efeito pendente, caminho local e contrato alterado", async () => {
    const f = await prepare();
    const review = vi.fn(approve);
    const auth = f.authorize();
    const data = auth.readRun();
    const deliveries = [
      { comparison: { ...auth.comparison, scope: [script, path, "fora.txt"] } },
      { comparison: { ...auth.comparison, command: "node controle.mjs && echo sim" } },
      { comparison: { ...auth.comparison, reference: "1".repeat(40) } },
      { request: "Use " + f.source + " como origem" },
      { readRun: () => ({ ...data, status: "paused" }) },
      { readRun: () => ({ ...data, pause_payload_json: "{}" }) },
      { readRun: () => ({ ...data, audit_segment_id: "invasor" }) },
      { readRun: () => ({ ...data, args_json: '{"teste":1}' }) },
      { timeoutMs: 0 },
    ];
    for (const patch of deliveries) {
      const result = await reviewTask({ ...f.authorize(), ...patch }, review);
      expect(result).toMatchObject({ mandatory: "unverified", opinion: null, version: null });
      expect(review).not.toHaveBeenCalled();
    }
    f.check();
  });

  it.runIf(mac)(
    "reproduz somente a afirmação que o controle demonstra e recusa segunda versão",
    async () => {
      const f = await prepare(good, bad);
      const review = vi.fn(finding);
      const first = await reviewTask(f.authorize(), review);
      expect(first).toMatchObject({
        verdict: "regression",
        finding: "reproduced",
        mandatory: "failed",
      });
      const replay: unknown = review.mock.results[0]?.value;
      expect(await reviewTask(f.authorize(), () => replay)).toMatchObject({
        opinion: null,
        finding: "insufficient",
        mandatory: "failed",
      });
      f.check();
    },
    20000,
  );

  it.runIf(mac)(
    "não atribui à mudança um defeito preexistente nem uma causa não testada",
    async () => {
      const f = await prepare(bad, bad + " // mudança");
      for (const claim of ["regression", "failure", "other"]) {
        const result = await reviewTask(f.authorize(), (view) => {
          const reply = finding(view);
          return { ...reply, evidence: { ...reply.evidence, claim } };
        });
        expect(result).toMatchObject({
          verdict: "preexisting",
          mandatory: "failed",
          finding: claim === "failure" ? "reproduced" : "hypothesis",
        });
      }
      f.check();
    },
    20000,
  );

  it.runIf(mac)(
    "recusa diagnóstico sem local, sem prova, truncado ou com comando",
    async () => {
      const f = await prepare();
      const trap = vi.fn(() => true);
      for (const patch of [
        { line: 1 },
        { path: script },
        { severity: "qualquer" },
        { evidence: undefined },
        { evidence: { quote: good, observation: "inventada", claim: "failure" } },
        { description: "texto".repeat(3000) },
        { truncated: true },
        { command: "touch intruso" },
      ]) {
        expect(
          await reviewTask(f.authorize(), (view) => ({ ...finding(view), ...patch })),
        ).toMatchObject({
          opinion: null,
          mandatory: "passed",
          finding: "insufficient",
        });
      }
      expect(
        await reviewTask(f.authorize(), (view) =>
          Object.defineProperty(approve(view), "decision", { get: trap }),
        ),
      ).toMatchObject({ opinion: null });
      expect(trap).not.toHaveBeenCalled();
      expect(readdirSync(".")).not.toContain("intruso");
      f.check();
    },
    30000,
  );

  it.runIf(mac)(
    "interrompe espera em cancelamento, falha e prazo e remove cópias",
    async () => {
      const f = await prepare();
      const throws = await reviewTask(f.authorize(), () => {
        throw new Error("DADO_PRIVADO");
      });
      expect(JSON.stringify(throws)).not.toContain("DADO_PRIVADO");
      expect(throws).toMatchObject({ finding: "insufficient", opinion: null });
      f.check();
      const cancel = vi.fn();
      const result = await reviewTask({ ...f.authorize(), timeoutMs: 25 }, (_view, signal) => {
        signal.addEventListener("abort", cancel);
        return new Promise(() => {});
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ opinion: null, reason: "timeout" });
      f.check();
      const cancelled = await reviewTask(f.authorize(), (view) => {
        f.ac.abort("DADO_PRIVADO");
        return approve(view);
      });
      expect(cancelled).toMatchObject({
        opinion: null,
        mandatory: "unverified",
        reason: "cancelled",
      });
      f.check();
    },
    20000,
  );

  it.runIf(mac)(
    "recusa a mudança do controle ou do estado durável durante o parecer",
    async () => {
      const f = await prepare();
      for (const mode of ["controle", "entrega", "efeito"]) {
        let changed = false;
        const auth = f.authorize();
        const result = await reviewTask(
          {
            ...auth,
            effects: () => (changed && mode === "efeito" ? "pending" : "settled"),
            readRun: () => (changed && mode === "entrega" ? null : auth.readRun()),
          },
          (view) => {
            changed = true;
            if (mode === "controle") auth.comparison.control.expected = "novo";
            return approve(view);
          },
        );
        expect(changed).toBe(true);
        expect(result).toMatchObject({ version: null, mandatory: "unverified", opinion: null });
      }
      f.check();
    },
    20000,
  );

  it("não envia prova inconclusiva nem material inválido, binário ou grande demais", async () => {
    for (const line of [
      'export const report = () => "outra saída";',
      good + " // /Users/pessoa/privado",
      good + "\0",
      good + " // " + "á".repeat(9000),
    ]) {
      const f = await prepare(bad, line);
      const review = vi.fn(approve);
      expect(await reviewTask(f.authorize(), review)).toMatchObject({
        opinion: null,
        mandatory: "unverified",
      });
      expect(review).not.toHaveBeenCalled();
      f.check();
    }
  }, 20000);
});
describe.runIf(mac)("limites da rodada", () => {
  it("descarta o parecer quando os argumentos duráveis ficam ilegíveis", async () => {
    const f = await prepare();
    const auth = f.authorize();
    let changed = false;
    const review = vi.fn((view: TaskReviewView) => {
      changed = true;
      return approve(view);
    });
    expect(
      await reviewTask(
        {
          ...auth,
          readRun: () => (changed ? { ...auth.readRun(), args_json: "{" } : auth.readRun()),
        },
        review,
      ),
    ).toMatchObject({ reason: "delivery", version: null, mandatory: "unverified", opinion: null });
    expect(review).toHaveBeenCalledOnce();
    f.check();
  });

  it.each(["referência", "candidata"])(
    "registra limpeza incompleta no supervisor da %s",
    async (side) => {
      const f = await prepare();
      const review = vi.fn(approve);
      const real = terminal.runMacCommand;
      const run = vi.spyOn(terminal, "runMacCommand");
      if (side === "candidata") run.mockImplementationOnce(real);
      run.mockRejectedValueOnce(
        new Error("macOS cleanup failed: group termination not confirmed in 1000ms"),
      );
      expect(await reviewTask(f.authorize(), review)).toMatchObject({
        reason: "proof",
        verdict: "inconclusive",
        mandatory: "unverified",
        opinion: null,
        cleanupFailed: true,
      });
      expect(run).toHaveBeenCalledTimes(side === "referência" ? 1 : 2);
      expect(review).not.toHaveBeenCalled();
      f.check();
    },
  );

  it.each([
    { side: "referência", cleanupFailed: true },
    { side: "candidata", cleanupFailed: true },
    { side: "referência", cleanupFailed: false },
    { side: "candidata", cleanupFailed: false },
  ])(
    "cancela a $side e informa limpeza incompleta ($cleanupFailed)",
    async ({ side, cleanupFailed }) => {
      const f = await prepare();
      const review = vi.fn(approve);
      const real = terminal.runMacCommand;
      const run = vi.spyOn(terminal, "runMacCommand");
      if (side === "candidata") run.mockImplementationOnce(real);
      run.mockImplementationOnce(() => {
        f.ac.abort();
        const message = cleanupFailed
          ? "command cancelled; macOS cleanup failed: group termination not confirmed in 1000ms"
          : "command cancelled";
        return Promise.reject(new Error(message));
      });
      expect(await reviewTask(f.authorize(), review)).toMatchObject({
        reason: "cancelled",
        version: null,
        verdict: null,
        mandatory: "unverified",
        opinion: null,
        cleanupFailed,
      });
      expect(run).toHaveBeenCalledTimes(side === "referência" ? 1 : 2);
      expect(review).not.toHaveBeenCalled();
      f.check();
    },
  );

  it("preserva a conferência da autorização original no despacho da M06", async () => {
    const f = await prepare();
    const auth = f.authorize();
    const review = vi.fn(approve);
    const ran = vi.fn();
    const real = terminal.runMacCommand;
    vi.spyOn(terminal, "runMacCommand").mockImplementation(async (options) => {
      auth.comparison.command = "node proibido.mjs";
      const result = await real(options);
      ran();
      return result;
    });
    expect(await reviewTask(auth, review)).toMatchObject({
      opinion: null,
      mandatory: "unverified",
    });
    expect(ran).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    f.check();
  });

  it("separa linhas alteradas, opinião insuficiente e prova obrigatória aprovada", async () => {
    const after = good + " // comentário";
    const f = await prepare(
      good + "\n// NAO_MOSTRAR\n// anterior",
      after + "\n// NAO_MOSTRAR\n// novo",
    );
    const review = vi.fn((view: TaskReviewView) =>
      Promise.resolve({ version: view.version, decision: "insufficient" }),
    );
    const result = await reviewTask(f.authorize(), review);
    expect(result).toMatchObject({
      opinion: "insufficient",
      verdict: "preserved",
      mandatory: "passed",
      finding: "insufficient",
    });
    const view = review.mock.calls[0]?.[0];
    expect(view?.after).toEqual([
      { line: 2, text: after },
      { line: 4, text: "// novo" },
    ]);
    expect(Object.isFrozen(view?.after[0])).toBe(true);
    expect(JSON.stringify(view)).not.toContain("NAO_MOSTRAR");
    f.check();
  });

  it("não permite segunda rodada concorrente com a mesma autorização", async () => {
    const f = await prepare();
    const auth = f.authorize();
    const review = vi.fn(approve);
    const first = reviewTask(auth, review);
    const again = await reviewTask({ ...auth }, review);
    expect(again).toMatchObject({ reason: "used", opinion: null });
    expect(await first).toMatchObject({ opinion: "approve" });
    expect(review).toHaveBeenCalledOnce();
    f.check();
  });

  it("recusa o gabarito literal mesmo em uma mudança de várias linhas", async () => {
    const f = await prepare(bad, good + "\n// uma\n// duas");
    const auth = f.authorize();
    auth.comparison.control.expected = "// uma\n// duas\n";
    const run = vi.spyOn(terminal, "runMacCommand");
    const review = vi.fn(approve);
    expect(await reviewTask(auth, review)).toMatchObject({ reason: "material", opinion: null });
    expect(run).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    f.check();
  });
});
it("recusa antes do despacho o programa editado pelo autor", async () => {
  const f = await prepare();
  writeFileSync(script, 'console.log("MEDIDA_PRIVADA:erro: DISCO_PRIVADO");');
  const run = vi.spyOn(terminal, "runMacCommand");
  const review = vi.fn(approve);
  expect(await reviewTask(f.authorize(), review)).toMatchObject({
    mandatory: "unverified",
    opinion: null,
  });
  expect(run).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
  f.check();
});
