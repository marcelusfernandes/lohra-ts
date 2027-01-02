import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

import { openStateForEnvironment, SessionRepository } from "../src/state/index.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const contract = "contrato-privado.json";
const source = "entrada-privada.txt";
const target = "saida-privada.txt";
const controller = "teste-privado.mjs";
const tally = "execucoes.txt";
const delivery = "total: 72\n";
const testCommand = `node ${controller}`;
const input = "Conclua a tarefa.\nPreserve  o pedido.";
const label = "Effects remaining: ";
const verify = ["--verify", contract];

interface Request {
  messages: { role: string; content: string | null }[];
}
interface Action {
  name: string;
  args: object;
}
type Reply = ReturnType<typeof action> | ReturnType<typeof finish> | null;

function action(...calls: Action[]) {
  return {
    finish_reason: "tool_calls",
    message: {
      role: "assistant",
      content: null,
      tool_calls: calls.map(({ name, args }, index) => ({
        id: `${name}-${String(index)}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      })),
    },
  };
}
const finish = (finish_reason = "stop") => ({
  finish_reason,
  message: { role: "assistant", content: "Trabalho concluído." },
});
const read = (path: string) => ({ name: "read_file", args: { path } });
const write = (content = delivery) => ({ name: "write_file", args: { path: target, content } });
const terminal = (command: string) => ({ name: "terminal", args: { command } });
const operator = (request: Request | undefined) =>
  request?.messages.findLast(({ role }) => role === "user")?.content ?? "";
const balance = (request: Request) => operator(request).match(/Effects remaining: (\d+)/u)?.[1];

let root: string;
let cwd: string;
let home: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-saldo-"));
  cwd = join(root, "work");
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
  writeFileSync(join(cwd, source), "Entrada intacta\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fileContract(effect_limit?: number, reread?: true) {
  writeFileSync(
    join(cwd, contract),
    JSON.stringify({
      artifact: target,
      sha256: createHash("sha256").update(delivery).digest("hex"),
      effect_limit,
      reread,
      required_inputs: [source],
    }),
  );
}

function commandContract(effect_limit?: number, functional_failure?: true) {
  writeFileSync(join(cwd, target), "total: 71\n");
  writeFileSync(
    join(cwd, controller),
    `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(tally)}, 'test\\n');
if (readFileSync(${JSON.stringify(target)}, 'utf8') !== ${JSON.stringify(delivery)}) {
  console.log('{"lohra_test":"functional_failure","version":1}');
  process.exitCode = 1;
}
`,
  );
  writeFileSync(
    join(cwd, contract),
    JSON.stringify({
      command: testCommand,
      controls: [controller],
      artifacts: [target],
      effect_limit,
      functional_failure,
    }),
  );
}

async function chat(steps: readonly Reply[], args = verify, prompt = input) {
  const requests: Request[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.end('{"models":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const reply = requests.length < steps.length ? steps[requests.length] : finish();
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Request);
      if (reply === null) {
        child.kill("SIGINT");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ choices: [reply], usage: { prompt_tokens: 10, completion_tokens: 1 } }),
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
      prompt,
    ],
    {
      cwd,
      env: {
        ...home,
        LOHRA_PROVIDER_BASE_URL: url + "/v1",
        LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
      },
      timeout: 22000,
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

function expectCalls(result: Awaited<ReturnType<typeof chat>>, sequence: string[]) {
  const calls = sequence.length;
  expect(result.requests).toHaveLength(calls);
  expect(result.answer).toMatchObject({
    api_calls: calls,
    usage_total: { input_tokens: calls * 10, output_tokens: calls },
  });
  expect(result.requests.map(balance)).toEqual(sequence);
}

it("conta admissão falha, descarta proposta recusada e reserva a última vaga para a escrita", async () => {
  fileContract(2);
  const result = await chat([
    action(read(source)),
    action(terminal(`printf 'effect\\n' >> ${tally}; exit 1`)),
    action(write("incorreto\n")),
    action(write()),
    finish(),
  ]);
  expectCalls(result, ["2", "2", "1", "1", "0"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.answer).toMatchObject({ delivery_status: "validated" });
  expect(readFileSync(join(cwd, source), "utf8")).toBe("Entrada intacta\n");
  expect(readFileSync(join(cwd, target), "utf8")).toBe(delivery);
  expect(readFileSync(join(cwd, tally), "utf8")).toBe("effect\n");
  const first = operator(result.requests[0]);
  expect(first.startsWith(input + "\n\n")).toBe(true);
  for (const secret of [root, contract, source, target]) expect(first).not.toContain(secret);

  const database = openStateForEnvironment(home);
  try {
    const sessions = new SessionRepository(database.database);
    expect(
      sessions.loadMessages(result.answer.session_id).filter(({ role }) => role === "user"),
    ).toEqual([{ role: "user", content: input }]);
    expect(sessions.getSession(result.answer.session_id)?.system_prompt).not.toContain(label);
  } finally {
    database.close();
  }
}, 26000);

it("orienta o teste literal na última vaga e comprova a execução física", async () => {
  commandContract(2);
  const result = await chat([action(read(target)), action(write()), action(terminal(testCommand))]);
  expectCalls(result, ["2", "2", "1", "0"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.answer).toMatchObject({
    delivery_status: "validated",
    receipt: { proof: "terminal" },
  });
  expect(readFileSync(join(cwd, target), "utf8")).toBe(delivery);
  expect(readFileSync(join(cwd, tally), "utf8")).toBe("test\n");
  const initial = operator(result.requests[0]);
  expect(initial).toContain("exact acceptance test command in the operator's request");
  for (const secret of [root, contract, target, controller, testCommand]) {
    expect(initial).not.toContain(secret);
  }
});

it.each(["file", "command"])(
  "distingue a cota máxima explícita da omitida em %s",
  async (kind) => {
    const configure = kind === "file" ? fileContract : commandContract;
    configure(Number.MAX_SAFE_INTEGER);
    const limited = await chat([]);
    expectCalls(limited, [String(Number.MAX_SAFE_INTEGER)]);
    configure();
    const implicit = await chat([]);
    expect(implicit.requests).toHaveLength(1);
    expect(operator(implicit.requests[0])).not.toContain(label);
    expect(existsSync(join(cwd, tally))).toBe(false);
  },
  26000,
);
