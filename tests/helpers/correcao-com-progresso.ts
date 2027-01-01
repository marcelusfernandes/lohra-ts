import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach } from "vitest";

export const artifact = "entrega.json";
export const app = "calcular.mjs";
export const control = "verificar.mjs";
export const command = "node verificar.mjs";
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

let root: string;
let cwd: string;
export const file = (name: string) => join(cwd, name);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-correcao-"));
  cwd = join(root, "tarefa");
  mkdirSync(cwd);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

export function spec(data: unknown) {
  writeFileSync(file("contrato.json"), JSON.stringify(data));
}

export function dataSpec(extra: object = {}) {
  spec({
    artifact,
    args: { itens: [{ n: 31 }, { n: 41 }] },
    checks: [{ op: "sum", input: "itens", node: "result", field: "soma", by: "n" }],
    ...extra,
  });
}

export const failureReceipt = '{"lohra_test":"functional_failure","version":1}';

export function testSpec(value = command, extra: object = {}, receipt = failureReceipt) {
  spec({
    command: value,
    controls: [control],
    artifacts: [app],
    functional_failure: true,
    ...extra,
  });
  writeFileSync(file(app), "export default 71;\n");
  writeFileSync(
    file(control),
    "import n from './calcular.mjs';\n" +
      "import {appendFileSync} from 'node:fs';\n" +
      "appendFileSync('testes-observados', String(n) + '\\n');\n" +
      `if (n !== 72) { console.log(${JSON.stringify(receipt)}); process.exitCode = 1; }\n`,
  );
}

export function call(name: string, args: object) {
  return { type: "function", function: { name, arguments: JSON.stringify(args) } };
}
export const save = (content: string, path = artifact) => call("write_file", { path, content });
export const run = (value = command) => call("terminal", { command: value });
export function reply(...tools: ReturnType<typeof call>[]) {
  return {
    choices: [
      {
        finish_reason: tools.length ? "tool_calls" : "stop",
        message: {
          role: "assistant",
          content: tools.length ? null : "A entrega está pronta",
          ...(tools.length > 0
            ? { tool_calls: tools.map((tool, i) => ({ ...tool, id: "tool-" + String(i) })) }
            : {}),
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  };
}

interface Answer {
  completed: boolean;
  error: string | null;
  receipt?: Record<string, unknown>;
  correction?: { reason: string; used: { effects: number } };
  recovery?: { status: string; id?: string };
  session_id: string;
}

function anthropic(response: ReturnType<typeof reply>, paused: boolean) {
  const message = response.choices[0]?.message;
  const tools = message?.tool_calls?.map((tool) => ({
    type: "tool_use",
    id: tool.id,
    name: tool.function.name,
    input: JSON.parse(tool.function.arguments) as unknown,
  }));
  return {
    id: "fixture-response",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: tools ?? [{ type: "text", text: message?.content ?? "pausa" }],
    stop_reason: paused ? "pause_turn" : tools ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  };
}

export async function chat(
  steps: readonly (ReturnType<typeof reply> | (() => ReturnType<typeof reply>))[],
  options: {
    args?: string[];
    prompt?: string;
    pauseAt?: number;
    rejectAt?: number;
    cancelAt?: number;
    useDefaultShell?: boolean;
  } = {},
) {
  const requests: string[] = [];
  const useAnthropic = options.pauseAt !== undefined;
  let cancel: (() => void) | undefined;
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      req.resume();
      res.end('{"models":[]}');
      return;
    }
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const request = JSON.parse(body) as { tools?: unknown[] };
      if (useAnthropic && !request.tools?.length) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(anthropic(reply(), false)));
        return;
      }
      const step = steps[requests.length];
      requests.push(body);
      if (options.cancelAt === requests.length) {
        cancel?.();
        return;
      }
      if (options.rejectAt === requests.length) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end('{"error":{"message":"excesso fixture"}}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      const result = typeof step === "function" ? step() : (step ?? reply());
      res.end(
        JSON.stringify(
          useAnthropic ? anthropic(result, options.pauseAt === requests.length) : result,
        ),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test address");
    const url = "http://127.0.0.1:" + String(address.port);
    const proc = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        cli,
        "chat",
        "--provider",
        useAnthropic ? "anthropic" : "ollama",
        "--model",
        useAnthropic ? "claude-sonnet-5-5" : "probe",
        "--json",
        "--no-input",
        "--verify",
        "contrato.json",
        ...(options.args ?? []),
        options.prompt ?? "Valide o projeto de laboratório.",
      ],
      {
        cwd,
        timeout: 20000,
        env: {
          HOME: root,
          USERPROFILE: root,
          PATH: process.env.PATH ?? "",
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          ...(options.useDefaultShell ? {} : { SHELL: "/bin/sh" }),
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          LOHRA_HOME: join(root, ".lohra"),
          CODEX_HOME: join(root, ".codex"),
          LOHRA_NO_WIZARD: "1",
          ...(useAnthropic ? { ANTHROPIC_API_KEY: "fixture-local" } : {}),
          LOHRA_PROVIDER_BASE_URL: url + "/v1",
          LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
        },
      },
    );
    cancel = () => {
      proc.kill("SIGINT");
    };
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [code] = (await once(proc, "close")) as [number | null];
    return {
      code,
      calls: requests.length,
      requests,
      stderr,
      ...(JSON.parse(stdout || "{}") as Answer),
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}

export function testsObserved() {
  return existsSync(file("testes-observados"))
    ? readFileSync(file("testes-observados"), "utf8")
    : "";
}
