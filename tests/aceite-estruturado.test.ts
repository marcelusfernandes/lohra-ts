import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

vi.mock("node:child_process", { spy: true });

const artifact = "total.txt";
const control = "controle.mjs";
const contract = "contrato.json";
const privateLiteral = "literal privado 1446";
let root: string;
let cwd: string;
let counter: string;
let literal: string;
let equivalent: string;

const content = (path: string) => readFileSync(path, "utf8");
const artifactContent = () => content(join(cwd, artifact));
const runs = () => content(counter);

function configure(changes: object = {}) {
  writeFileSync(
    join(cwd, contract),
    JSON.stringify({ command: literal, controls: [control], artifacts: [artifact], ...changes }),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-aceite-estruturado-"));
  cwd = join(root, "work");
  counter = join(root, "execucoes");
  literal = `node  '${control}' ${JSON.stringify(counter)} '${privateLiteral}'`;
  equivalent = `node ./${control} ${JSON.stringify(counter)} "${privateLiteral}"`;
  mkdirSync(cwd);
  writeFileSync(counter, "");
  writeFileSync(join(cwd, artifact), "72\n");
  copyFileSync(
    new URL("./fixtures/aceite-estruturado/controle.mjs", import.meta.url),
    join(cwd, control),
  );
  configure();
  vi.stubEnv("SHELL", "/bin/sh");
  vi.mocked(spawnSync).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function call(name: string, args: object) {
  return { type: "function", function: { name, arguments: JSON.stringify(args) } };
}

const terminal = (overrides: object = {}) =>
  call("terminal", { command: literal, cwd, acceptance: true, ...overrides });
const save = () => call("write_file", { path: artifact, content: "72\n" });
const read = () => call("read_file", { path: artifact });

function reply(tools: readonly ReturnType<typeof call>[], step: number) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: tools.length ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: tools.length ? null : "Confira o resultado.",
              tool_calls: tools.map((tool, i) => ({
                ...tool,
                id: `call-${String(step)}-${String(i)}`,
              })),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      }),
    ),
  };
}

function model(...batches: readonly ReturnType<typeof call>[][]) {
  let step = 0;
  return vi.spyOn(NativeChatHttpPort.prototype, "post").mockImplementation(() => {
    const index = step++;
    return Promise.resolve(reply(batches[index] ?? [], index));
  });
}

interface Answer {
  tool_calls: { name: string; result: string }[];
  session_id: string;
  receipt?: Record<string, unknown>;
  recovery?: unknown;
}
async function chat(flags = ["--verify", contract]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    [
      "chat",
      "--provider",
      "ollama",
      "--model",
      "probe",
      "--json",
      "--no-input",
      ...flags,
      "Entregue.",
    ],
    {
      cwd,
      environment: {
        HOME: root,
        PATH: process.env.PATH ?? "",
        SHELL: "/bin/sh",
        TMPDIR: root,
        LOHRA_HOME: join(root, ".lohra"),
        CODEX_HOME: join(root, ".codex"),
        LOHRA_NO_WIZARD: "1",
        LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
        LOHRA_OLLAMA_CONNECT_URL: "http://127.0.0.1:1/tags",
      },
      stdout: (line) => {
        stdout += line;
      },
      stderr: (line) => {
        stderr += line;
      },
    },
  );
  expect(stdout, stderr).not.toBe("");
  return { code, stderr, ...(JSON.parse(stdout) as Answer) };
}

function shellSyntaxChecked() {
  return vi
    .mocked(spawnSync)
    .mock.calls.some(
      ([file, args]) => file === "/bin/sh" && Array.isArray(args) && args[0] === "-n",
    );
}

function rejected(answer: Awaited<ReturnType<typeof chat>>, reason: string, calls: number) {
  expect(answer).toMatchObject({
    code: 1,
    completed: false,
    delivery_status: "failed",
    error: reason,
    receipt: { attempts: 0, proof: null },
    api_calls: calls,
    usage_total: { input_tokens: 10 * calls, output_tokens: calls },
  });
  expect(answer.recovery).toBeUndefined();
  expect(runs()).toBe("");
}

it.each([
  ["equivalente", () => ({ command: equivalent })],
  ["ausente", () => ({ command: undefined })],
  ["inválido", () => ({ command: 44 })],
  ["pasta ausente", () => ({ cwd: undefined })],
  ["pasta vazia", () => ({ cwd: "" })],
  ["pasta nula", () => ({ cwd: null })],
  ["pasta inválida", () => ({ cwd: 44 })],
  ["pasta inexistente", () => ({ cwd: join(cwd, "inexistente") })],
  ["pasta divergente", () => ({ cwd: root })],
  ["indicação inválida", () => ({ acceptance: "true" })],
] as const)("barra aceite estruturado com %s antes do despacho", async (_label, overrides) => {
  model([terminal(overrides())]);
  const dispatch = vi.spyOn(ToolRegistry.prototype, "dispatch");
  const answer = await chat();
  rejected(answer, "CHAT_VERIFY_ACCEPTANCE_MISMATCH", 2);
  expect(dispatch).not.toHaveBeenCalled();
  expect(shellSyntaxChecked()).toBe(false);
  const result = answer.tool_calls[0]?.result ?? "";
  expect((JSON.parse(result) as { error: string }).error).toContain("not started");
  expect(result + answer.stderr + JSON.stringify(answer.receipt)).not.toContain(privateLiteral);
});

it.each([true, false])(
  "recusa inclusive efeitos enfileirados (marcada primeiro %s)",
  async (first) => {
    const siblings = Array.from({ length: 6 }, () => save());
    siblings.push(terminal({ command: "true", acceptance: undefined }));
    const marked = terminal({ command: equivalent });
    model(first ? [marked, ...siblings] : [...siblings, marked]);
    const dispatch = vi.spyOn(ToolRegistry.prototype, "dispatch");
    writeFileSync(join(cwd, artifact), "71\n");
    const answer = await chat();
    rejected(answer, "CHAT_VERIFY_CONCURRENT_COMMAND", 2);
    expect(dispatch).not.toHaveBeenCalled();
    expect(answer.tool_calls).toHaveLength(8);
    expect(shellSyntaxChecked()).toBe(false);
    expect(artifactContent()).toBe("71\n");
  },
);

it.each([true, false, undefined])(
  "edita e comprova apenas uma execução literal com acceptance=%s",
  async (acceptance) => {
    configure({ effect_limit: 2 });
    writeFileSync(join(cwd, artifact), "71\n");
    model([save()], [read(), terminal({ acceptance })]);
    const answer = await chat();
    expect(answer).toMatchObject({
      code: 0,
      completed: true,
      delivery_status: "validated",
      error: null,
      receipt: { attempts: 1, proof: "terminal" },
      api_calls: 3,
      usage_total: { input_tokens: 30, output_tokens: 3 },
    });
    expect(answer.recovery).toBeUndefined();
    expect(answer.tool_calls).toHaveLength(3);
    expect(runs()).toBe("run\n");
    expect(artifactContent()).toBe("72\n");
  },
);

it("uma tentativa marcada divergente deixa saldo para o único teste exato", async () => {
  configure({ effect_limit: 2 });
  writeFileSync(join(cwd, artifact), "71\n");
  model([save()], [terminal({ command: equivalent })], [terminal()]);
  const answer = await chat();
  expect(answer).toMatchObject({
    code: 0,
    completed: true,
    delivery_status: "validated",
    receipt: { attempts: 1, proof: "terminal" },
    api_calls: 4,
    usage_total: { input_tokens: 40, output_tokens: 4 },
  });
  expect(answer.recovery).toBeUndefined();
  expect(runs()).toBe("run\n");
});

it("confirma a sintaxe depois da admissão marcada para corrigir falha funcional", async () => {
  literal += " functional";
  configure({ effect_limit: 3, functional_failure: true });
  writeFileSync(join(cwd, artifact), "71\n");
  model([terminal()], [save()], [terminal()]);
  const answer = await chat();
  expect(answer).toMatchObject({
    code: 0,
    completed: true,
    receipt: { attempts: 2, proof: "terminal" },
  });
  expect(answer.recovery).toBeUndefined();
  expect(shellSyntaxChecked()).toBe(true);
  expect(runs()).toBe("run\nrun\n");
  expect(artifactContent()).toBe("72\n");
});

it("mantém o comando equivalente comum sem comprovante", async () => {
  model([terminal({ command: equivalent, acceptance: undefined })]);
  const answer = await chat();
  expect(answer).toMatchObject({
    code: 1,
    error: "CHAT_VERIFY_MISSING_COMMAND",
    receipt: { attempts: 0, proof: null },
    recovery: { status: "pending" },
  });
  expect(runs()).toBe("run\n");
});

it("só anuncia a opção para o modelo no chat raiz com contrato simples", async () => {
  const definitions = vi.spyOn(ToolRegistry.prototype, "getDefinitions");
  const post = model();
  await chat();
  const verifiedRequests = post.mock.calls.map(([request]) => request.body).join("\n");
  expect(verifiedRequests).toContain('"acceptance"');
  expect(verifiedRequests).not.toContain(privateLiteral);
  expect(JSON.stringify(definitions.mock.results)).not.toContain('"acceptance"');

  post.mockClear();
  await chat([]);
  expect(post.mock.calls.map(([request]) => request.body).join("\n")).not.toContain('"acceptance"');
});
