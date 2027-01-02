import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openStateForEnvironment, SessionRepository } from "../src/state/index.js";

const advice = "exact acceptance test command in the operator's request";
const candidate = "fechamento.mjs";
const control = "controle-privado.test.mjs";
const command = `node ${control}`;
const original = "export const total = 71;\n";
const corrected = "export const total = 72;\n";
const requested = `Corrija o fechamento de 71 para 72. Prove com exatamente ${command}.`;
const contractFile = "regra-privada.json";
const testSource = (counter: string, functional: boolean) => `
import { appendFileSync } from 'node:fs';
import { total } from './${candidate}';
appendFileSync(${JSON.stringify(counter)}, 'run\\n');
if (total !== 72) {
  ${functional ? `console.log('{"lohra_test":"functional_failure","version":1}');` : ""}
  process.exitCode = 1;
}
`;
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const verify = ["--verify", contractFile];
const tokens = (calls: number) => ({ input_tokens: 10 * calls, output_tokens: calls });

let root: string;
let cwd: string;
let counter: string;
let home: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-obrigatorio-"));
  cwd = join(root, "work");
  counter = join(root, "execucoes");
  home = {
    HOME: root,
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    TMPDIR: root,
    LOHRA_HOME: join(root, ".lohra"),
    CODEX_HOME: join(root, ".codex"),
    LOHRA_NO_WIZARD: "1",
  };
  mkdirSync(cwd);
  writeFileSync(join(cwd, candidate), original);
  configure();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function configure(options: { functional_failure?: true; effect_limit?: number } = {}) {
  writeFileSync(join(cwd, control), testSource(counter, options.functional_failure === true));
  writeFileSync(
    join(cwd, contractFile),
    JSON.stringify({ command, controls: [control], artifacts: [candidate], ...options }),
  );
}

interface Request {
  messages: { role: string; content: string | null }[];
}
type Reply = { message: object; finish_reason: string };
function action(name: string, args: object): Reply {
  return {
    message: {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: name, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ],
    },
    finish_reason: "tool_calls",
  };
}
const say = (content = "Corrigi e o teste passou.", finish_reason = "stop"): Reply => ({
  message: { role: "assistant", content },
  finish_reason,
});
const write = () => action("write_file", { path: candidate, content: corrected });
const terminal = (value = command) => action("terminal", { command: value });
const operatorMessage = (request: Request | undefined) =>
  request?.messages.findLast(({ role }) => role === "user")?.content ?? "";

async function chat(
  input: string,
  steps: readonly ((request: Request) => Reply | null)[],
  args = verify,
) {
  const requests: Request[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.end('{"models":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Request;
      const step = steps[requests.length];
      requests.push(body);
      const choice = step ? step(body) : say();
      if (choice === null) {
        child.kill("SIGINT");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ choices: [choice], usage: { prompt_tokens: 10, completion_tokens: 1 } }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sem porta local");
  const url = `http://127.0.0.1:${String(address.port)}`;
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      cli,
      "chat",
      "--provider",
      "ollama",
      "--model",
      "probe",
      "--json",
      "--no-input",
      ...args,
      input,
    ],
    {
      cwd,
      env: {
        ...home,
        LOHRA_PROVIDER_BASE_URL: url + "/v1",
        LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
      },
      timeout: 25000,
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (value: string) => (stdout += value));
  child.stderr.setEncoding("utf8").on("data", (value: string) => (stderr += value));
  try {
    const [code] = (await once(child, "close")) as [number | null];
    expect(stdout, stderr).not.toBe("");
    const answer = JSON.parse(stdout) as Record<string, unknown> & { session_id: string };
    return { code, answer, requests, stderr };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}

const missing = {
  completed: false,
  error: "CHAT_VERIFY_MISSING_COMMAND",
  delivery_status: "failed",
  receipt: { attempts: 0, proof: null },
  correction: { reason: "missing-test", action: "confirm-test" },
};

function expectNotice(request: Request | undefined, input: string, limited = false) {
  const message = operatorMessage(request);
  expect(message.slice(0, input.length + 2)).toBe(input + "\n\n");
  const notice = message.slice(input.length + 2);
  expect(notice).toMatch(/^After (?:the )?final edit/u);
  expect(notice).toContain("terminal.command");
  if (limited) {
    expect(notice).toContain("Save one for the test");
    return;
  }
  for (const text of [
    advice,
    "must pass as a separate effect",
    "Copy it unchanged into the terminal.command field",
    "no added prefix, chain or wrapper",
    "chat directory (set cwd if needed)",
    "If no literal, ask the operator for it",
    "If unsure it ran, ask before retrying",
    "Respect refusals and limits",
  ])
    expect(notice).toContain(text);
}

const onlyRealTestRuns = () => {
  expect(readFileSync(counter, "utf8")).toBe("run\n");
};

describe("aviso transitório do contrato simples de comando (#1392)", () => {
  it("orienta antes de agir, permite uma edição e comprova uma única execução", async () => {
    const result = await chat(requested, [
      () => write(),
      (request) => (operatorMessage(request).includes(advice) ? terminal() : say()),
    ]);
    expectNotice(result.requests[0], requested);
    expectNotice(result.requests[1], requested);
    expect(result.code, result.stderr).toBe(0);
    expect(result.answer).toMatchObject({
      input: requested,
      completed: true,
      receipt: { attempts: 1, proof: "terminal" },
      delivery_status: "validated",
      api_calls: 3,
      usage_total: tokens(3),
      tool_calls: [{ name: "write_file" }, { name: "terminal" }],
    });
    expect(result.requests).toHaveLength(3);
    expect(readFileSync(join(cwd, candidate), "utf8")).toBe(corrected);
    expect(readFileSync(join(cwd, control), "utf8")).toBe(testSource(counter, false));
    onlyRealTestRuns();

    const database = openStateForEnvironment(home);
    try {
      const sessions = new SessionRepository(database.database);
      const history = sessions.loadMessages(result.answer.session_id);
      expect(history.filter(({ role }) => role === "user")).toEqual([
        { role: "user", content: requested },
      ]);
      const prompt = sessions.getSession(result.answer.session_id)?.system_prompt;
      expect(typeof prompt).toBe("string");
      expect(prompt).not.toContain(advice);
    } finally {
      database.close();
    }
    const next = await chat(
      "Relate o trabalho anterior.",
      [],
      ["--session", result.answer.session_id],
    );
    expect(next.code, next.stderr).toBe(0);
    expect(JSON.stringify(next.requests)).not.toContain(advice);
    expect(next.requests[0]?.messages.filter(({ role }) => role === "system")).toEqual(
      result.requests[0]?.messages.filter(({ role }) => role === "system"),
    );
    onlyRealTestRuns();
  }, 20000);

  it.each(["texto", "outro comando"])(
    "pede esclarecimento sem expor o contrato e recusa %s como prova",
    async (kind) => {
      const input = "Corrija o fechamento e comprove a entrega.";
      const result = await chat(input, [kind === "texto" ? () => say() : () => terminal("true")]);
      expectNotice(result.requests[0], input);
      expect(result.code).toBe(1);
      expect(result.answer).toMatchObject({
        ...missing,
        api_calls: result.requests.length,
        usage_total: tokens(result.requests.length),
      });
      const wire = JSON.stringify(result.requests);
      for (const secret of [control, command, candidate, contractFile, counter])
        expect(wire).not.toContain(secret);
      expect(result.requests).toHaveLength(kind === "texto" ? 1 : 2);
      expect(existsSync(counter)).toBe(false);
      if (kind === "outro comando") {
        const observation = result.requests[1]?.messages.find(({ role }) => role === "tool");
        expect(JSON.parse(observation?.content ?? "{}")).toMatchObject({ ok: true, exit_code: 0 });
      }
    },
  );

  it("mantém o padrão sem contrato", async () => {
    const result = await chat(requested, [], []);
    expect(result.code, result.stderr).toBe(0);
    expect(operatorMessage(result.requests[0])).toBe(requested);
    expect(result.requests).toHaveLength(1);
    expect(existsSync(counter)).toBe(false);
  });

  it("preserva a conciliação somente leitura de uma edição pendente", async () => {
    const first = await chat(requested, [() => write()]);
    expectNotice(first.requests[0], requested);
    expect(first.answer).toMatchObject({ ...missing, recovery: { status: "pending" } });
    const resume = ["--session", first.answer.session_id];
    const mismatch = await chat("Continue", [], [...verify, ...resume]);
    expect(mismatch.requests).toHaveLength(0);
    expect(mismatch.answer).toMatchObject({
      error: "CHAT_VERIFY_RECOVERY_MISMATCH",
      recovery: first.answer.recovery,
    });
    const reconciled = await chat(
      "Relate a correção anterior.",
      [() => say("A edição foi conciliada.")],
      resume,
    );
    expect(reconciled.code, reconciled.stderr).toBe(0);
    expect(reconciled.answer).toMatchObject({
      delivery_status: "unverified",
      recovery: { status: "reconciled" },
    });
    expect(operatorMessage(reconciled.requests[0])).toContain("This turn is read-only");
    expect(JSON.stringify(reconciled.requests)).not.toContain(advice);
    expect(readFileSync(join(cwd, candidate), "utf8")).toBe(corrected);
    expect(existsSync(counter)).toBe(false);
  }, 20000);

  it.each([
    [
      "recusa",
      (): Reply => say("Pedido recusado", "content_filter"),
      "refused",
      "provider refused the response (content_filter)",
      1,
    ],
    ["cancelamento", (): null => null, "cancelled", "conversation cancelled", 0],
  ] as const)("não prolonga o turno após %s", async (_label, step, reason, error, measured) => {
    const result = await chat(requested, [step]);
    expectNotice(result.requests[0], requested);
    expect(result.code).toBe(1);
    expect(result.requests).toHaveLength(1);
    expect(result.answer).toMatchObject({
      error,
      completed: false,
      delivery_status: "failed",
      correction: { reason },
      api_calls: 1,
      usage_total: measured ? tokens(measured) : null,
      receipt: { attempts: 0, proof: null },
    });
    expect(readFileSync(join(cwd, candidate), "utf8")).toBe(original);
    expect(existsSync(counter)).toBe(false);
  });

  it.each([
    ["efeito incerto", {}, 1, "uncertain-effect", "CHAT_VERIFY_COMMAND_FAILED"],
    [
      "limite",
      { functional_failure: true, effect_limit: 1 },
      1,
      "limit",
      "CHAT_CORRECTION_STOPPED",
    ],
    [
      "ausência de progresso",
      { functional_failure: true },
      2,
      "no-progress",
      "CHAT_CORRECTION_STOPPED",
    ],
  ] as const)("não admite outro teste após %s", async (_label, config, calls, reason, error) => {
    configure(config);
    const result = await chat(requested, [() => terminal(), () => terminal()]);
    expectNotice(result.requests[0], requested, "effect_limit" in config);
    expect(result.code).toBe(1);
    expect(result.requests).toHaveLength(calls);
    expect(result.answer).toMatchObject({
      error,
      completed: false,
      delivery_status: "failed",
      correction: { reason, used: { effects: 1, calls, tokens: 11 * calls } },
      api_calls: calls,
      usage_total: tokens(calls),
      receipt: { attempts: 1, proof: null },
      recovery: { status: "pending" },
    });
    expect(readFileSync(join(cwd, candidate), "utf8")).toBe(original);
    onlyRealTestRuns();
  });
});
