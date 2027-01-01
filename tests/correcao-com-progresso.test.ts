import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const artifact = "entrega.json";
const app = "calcular.mjs";
const control = "verificar.mjs";
const command = "node verificar.mjs";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

let root: string;
let cwd: string;
const file = (name: string) => join(cwd, name);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lohra-correcao-"));
  cwd = join(root, "tarefa");
  mkdirSync(cwd);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function spec(data: unknown) {
  writeFileSync(file("contrato.json"), JSON.stringify(data));
}

function dataSpec(extra: object = {}) {
  spec({
    artifact,
    args: { itens: [{ n: 31 }, { n: 41 }] },
    checks: [{ op: "sum", input: "itens", node: "result", field: "soma", by: "n" }],
    ...extra,
  });
}

function testSpec(value = command) {
  spec({ command: value, controls: [control], artifacts: [app] });
  writeFileSync(file(app), "export default 71;\n");
  writeFileSync(
    file(control),
    "import n from './calcular.mjs';\n" +
      "import {appendFileSync} from 'node:fs';\n" +
      "appendFileSync('testes-observados', String(n) + '\\n');\n" +
      "if (n !== 72) process.exitCode = 1;\n",
  );
}

function call(name: string, args: object) {
  return { type: "function", function: { name, arguments: JSON.stringify(args) } };
}
const save = (content: string, path = artifact) => call("write_file", { path, content });
const run = (value = command) => call("terminal", { command: value });
function reply(...tools: ReturnType<typeof call>[]) {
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
  session_id: string;
}

async function chat(
  steps: readonly (ReturnType<typeof reply> | (() => ReturnType<typeof reply>))[],
  options: { args?: string[]; limits?: Record<string, string>; prompt?: string } = {},
) {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    const step = steps[calls++];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(typeof step === "function" ? step() : (step ?? reply())));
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
        "ollama",
        "--model",
        "probe",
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
          SHELL: "/bin/sh",
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          LOHRA_HOME: join(root, ".lohra"),
          CODEX_HOME: join(root, ".codex"),
          LOHRA_NO_WIZARD: "1",
          LOHRA_PROVIDER_BASE_URL: url + "/v1",
          LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
          ...options.limits,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [code] = (await once(proc, "close")) as [number | null];
    return { code, calls, stderr, ...(JSON.parse(stdout || "{}") as Answer) };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}

function testsObserved() {
  return existsSync(file("testes-observados"))
    ? readFileSync(file("testes-observados"), "utf8")
    : "";
}

describe("correção por evidência no processo da CLI", () => {
  it("confirma a correção de 71 para 72 sem gravar o total errado", async () => {
    let beforeCorrection = "";
    dataSpec();
    writeFileSync(file(artifact), "anterior");
    const result = await chat([
      reply(save('{"soma":71}')),
      () => {
        beforeCorrection = readFileSync(file(artifact), "utf8");
        return reply(save('{"soma":72}'));
      },
      reply(),
    ]);
    expect(beforeCorrection).toBe("anterior");
    expect(readFileSync(file(artifact), "utf8")).toBe('{"soma":72}');
    expect(result).toMatchObject({
      code: 0,
      calls: 3,
      receipt: { attempts: 2, proof: "write_file" },
    });
  }, 30000);

  it("bloqueia uma proposta cosmética antes de outra admissão ou chamada", async () => {
    dataSpec();
    const result = await chat([
      reply(save('{"soma":71,"extra":"primeiro"}')),
      reply(save('{ "extra": "segundo", "soma": 71 }')),
      reply(save('{"soma":72}')),
    ]);
    expect(existsSync(file(artifact))).toBe(false);
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      receipt: { attempts: 1 },
      correction: { decision: "stop", reason: "no-progress", action: "supply-new-evidence" },
    });
  }, 30000);

  it("executa o teste falho uma vez e aceita o segundo com edição confirmada", async () => {
    testSpec();
    const result = await chat([
      reply(run()),
      reply(save("export default 72;\n", app)),
      reply(run()),
      reply(),
    ]);
    expect(testsObserved()).toBe("71\n72\n");
    expect(result).toMatchObject({
      code: 0,
      calls: 4,
      delivery_status: "validated",
      receipt: { attempts: 2, proof: "terminal" },
    });
  }, 30000);

  it("não repete o teste falho quando a versão material continua igual", async () => {
    testSpec();
    const result = await chat([
      reply(run()),
      reply(run()),
      reply(save("export default 72;\n", app)),
    ]);
    expect(testsObserved()).toBe("71\n");
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      receipt: { attempts: 1 },
      correction: { decision: "stop", reason: "no-progress" },
      recovery: { status: "pending" },
    });
  }, 30000);

  it("para variantes do mesmo erro de sintaxe sem executar o comando", async () => {
    testSpec();
    const result = await chat([
      reply(run("head -n 80 'verificar.mjs")),
      reply(run("head  -n 60  'verificar.mjs")),
      reply(run()),
    ]);
    expect(testsObserved()).toBe("");
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      receipt: { attempts: 0 },
      correction: { decision: "stop", reason: "no-progress" },
    });
  }, 30000);
});
