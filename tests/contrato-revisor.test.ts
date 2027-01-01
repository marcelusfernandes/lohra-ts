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
    'import {report} from "./src/editor.mjs";\nconsole.log(report(new Error("DISCO_PRIVADO")));\n',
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
        control: { expected: "erro: DISCO_PRIVADO\n", defective: "erro\n" },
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
