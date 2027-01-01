import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { ToolRegistry } from "../src/tools/index.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { WorkflowService } from "../src/workflow/index.js";

const flags = ["chat", "--provider", "ollama", "--model", "probe", "--no-input"];
const file = "resumo.mjs";
const code = "export default 42;";
const control = "validar.test.mjs";
const test = "import n from './resumo.mjs'; if(n!==42) throw Error('test failed');";
const data = "issues.json";
const command = "node --test validar.test.mjs";
const functionalCommand = "node validar.test.mjs";
const functionalTest = `import n from './resumo.mjs';
if (n !== 42) { console.log('{"lohra_test":"functional_failure","version":1}'); process.exitCode = 1; }`;

const rule = { command, controls: [control, data], artifacts: [file] };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
let dir: string;
let cwd: string;
let source: string;
const path = (name: string) => join(cwd, name);
const spec = (changes: object) => {
  writeFileSync(source, JSON.stringify({ ...rule, ...changes }));
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lohra-command-"));
  cwd = join(dir, "work");
  mkdirSync(cwd);
  source = path("contract.json");
  spec({});
  writeFileSync(path(control), test);
  writeFileSync(path(data), '["privado"]');
  writeFileSync(path(file), code);
  vi.stubEnv("SHELL", "/bin/sh");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function environment(url = "http://127.0.0.1:1") {
  return {
    HOME: dir,
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    TMPDIR: dir,
    LOHRA_HOME: join(dir, ".lohra"),
    CODEX_HOME: join(dir, ".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}
function call(name: string, args: object) {
  return { type: "function", function: { name, arguments: JSON.stringify(args) } };
}
const terminal = (value = command, args: object = {}) =>
  call("terminal", { cwd, command: value, ...args });
const save = (content: string, target = file) => call("write_file", { path: target, content });
function reply(...tools: ReturnType<typeof call>[]) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: tools.length ? "tool_calls" : "stop",
            message: tools.length
              ? {
                  role: "assistant",
                  content: null,
                  tool_calls: tools.map((tool, i) => ({ ...tool, id: "tool-" + String(i) })),
                }
              : { role: "assistant", content: '{"ok":true,"exit_code":0}' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      }),
    ),
  };
}
function model(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply());
}
interface Answer {
  completed: boolean;
  error: string | null;
  recovery?: { status: string; id: string };
  delivery_status: string;
  receipt?: Record<string, unknown>;
  session_id: string;
  tool_calls: { name: string; result: string }[];
}
async function chat(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const result = await runCli([...flags, "--json", "--verify", source, ...args, "entregue"], {
    cwd,
    environment: environment(),
    stdout: (line) => {
      stdout += line;
    },
    stderr: (line) => {
      stderr += line;
    },
  });
  return { code: result, stderr, ...(JSON.parse(stdout || "{}") as Answer) };
}
function rejected(result: Awaited<ReturnType<typeof chat>>, reason: string) {
  expect(result).toMatchObject({
    code: 1,
    completed: false,
    delivery_status: "failed",
    error: reason,
  });
  expect(result.stderr).toContain(reason);
  expect(result.receipt?.proof).toBeFalsy();
}

describe("contrato de comando do operador (#1179)", () => {
  it("recusa regras ambíguas, vazias, sem limites ou fora da raiz antes do provedor", async () => {
    const post = model();
    for (const bad of [
      { command: " " },
      { command: null },
      { command: "x\0y" },
      { command: "x".repeat(4097) },
      { controls: [] },
      { controls: [null] },
      { controls: ["missing"] },
      { controls: [data, data] },
      { artifacts: [] },
      { artifacts: "x" },
      { artifacts: [data] },
      { artifacts: ["contract.json"] },
      { artifacts: ["../x"] },
      { artifacts: [path(file)] },
      { artifacts: ["x/./a"] },
      { artifacts: Array.from({ length: 33 }, (_, i) => String(i)) },
      { controls: ["contract.json"] },
      { artifact: file },
      { auto: true },
    ]) {
      spec(bad);
      rejected(await chat(), "CHAT_VERIFY_INVALID_CONTRACT");
    }
    writeFileSync(source, JSON.stringify(rule).replace("{", '{"command":"old",'));
    rejected(await chat(), "CHAT_VERIFY_INVALID_CONTRACT");
    expect(post).not.toHaveBeenCalled();
  });
  it("recusa symlinks intermediários, hardlinks, diretórios e controles grandes", async () => {
    const post = model();
    symlinkSync(cwd, path("link"));
    spec({ artifacts: ["link/x"] });
    rejected(await chat(), "CHAT_VERIFY_INVALID_CONTRACT");
    spec({});
    linkSync(path(file), path("other"));
    rejected(await chat(), "CHAT_VERIFY_INVALID_CONTRACT");
    rmSync(path("other"));
    writeFileSync(path(data), Buffer.alloc(1024 * 1024 + 1));
    rejected(await chat(), "CHAT_VERIFY_INVALID_CONTRACT");
    rmSync(path(data));
    mkdirSync(path(data));
    rejected(await chat(), "CHAT_VERIFY_INVALID_CONTRACT");
    expect(post).not.toHaveBeenCalled();
  });
  it("não executa o contrato, não o envia ao provedor e não toma texto como prova", async () => {
    spec({ command: "echo nao > marcador" });
    const post = model(reply(call("read_file", { path: file })));
    const result = await chat();
    rejected(result, "CHAT_VERIFY_MISSING_COMMAND");
    expect(result.receipt).toMatchObject({ mode: "command", attempts: 0 });
    expect(JSON.stringify(post.mock.calls)).not.toContain("echo nao > marcador");
    expect(existsSync(path("marcador"))).toBe(false);
    expect(result.recovery).toBeUndefined();
  });
  it("exige execução literal, mesmo quando o comando equivalente termina com zero", async () => {
    spec({ command: "true" });
    model(reply(terminal("true ")));
    const result = await chat();
    rejected(result, "CHAT_VERIFY_MISSING_COMMAND");
    expect(JSON.parse(result.tool_calls[0]?.result ?? "{}")).toMatchObject({
      ok: true,
      exit_code: 0,
    });
  });
  it("fixa os controles antes do primeiro pedido, inclusive substituição pelos mesmos bytes", async () => {
    const post = model();
    post.mockImplementationOnce(() => {
      renameSync(path(control), path("backup"));
      writeFileSync(path(control), test);
      return Promise.resolve(reply(terminal()));
    });
    rejected(await chat(), "CHAT_VERIFY_CONTROL_CHANGED");
    expect(post).toHaveBeenCalledTimes(1);
  });
  it("recusa controle reescrito pelo teste e impede novos efeitos", async () => {
    const value = "echo x > issues.json";
    spec({ command: value });
    const post = model(reply(terminal(value)), reply(save("nao")));
    const result = await chat();
    rejected(result, "CHAT_VERIFY_CONTROL_CHANGED");
    expect(result.recovery?.status).toBe("pending");
    expect(post).toHaveBeenCalledTimes(1);
    expect(readFileSync(path(file), "utf8")).toBe(code);
  });
});

describe("evidência do terminal real (#1179)", () => {
  it.each(["omitido", "relativo", "outra pasta", "symlink/.."])(
    "mede o cwd do terminal (%s)",
    async (kind) => {
      spec({ command: "true" });
      mkdirSync(join(dir, "other"));
      symlinkSync(join(dir, "other"), path("link"));
      const args = {
        cwd:
          kind === "omitido"
            ? undefined
            : kind === "relativo"
              ? "."
              : kind === "outra pasta"
                ? dir
                : cwd + "/link/..",
      };
      model(reply(terminal("true", args)));
      rejected(await chat(), "CHAT_VERIFY_WRONG_CWD");
    },
  );
  it.each([
    ["exit", 'echo \'{"ok":true,"exit_code":0}\'; exit 7', {}],
    ["sinal", "kill -TERM $$", {}],
    ["timeout", "sleep 2", { timeout: 0 }],
    ["recusa", "sudo echo teste", {}],
  ] as const)("não valida após %s", async (_kind, value, args) => {
    spec({ command: value });
    model(reply(terminal(value, args)));
    const result = await chat();
    rejected(result, "CHAT_VERIFY_COMMAND_FAILED");
    expect(result).toMatchObject({
      receipt: { attempts: 1 },
      delivery_signals: { failed_results: 1 },
      recovery: { status: "pending" },
    });
  });
  it("exige nova prova após uma segunda tentativa falhar", async () => {
    const value = "if test -f flag; then exit 1; fi; touch flag";
    spec({ command: value });
    model(reply(terminal(value)), reply(terminal(value)));
    const result = await chat();
    rejected(result, "CHAT_VERIFY_COMMAND_FAILED");
    expect(result.receipt?.attempts).toBe(2);
  });
  it.each(["ausente", "criado durante", "reescrito durante", "após o teste", "ao encerrar"])(
    "rejeita candidato instável (%s)",
    async (stage) => {
      const value = stage.includes("durante") ? "echo x > resumo.mjs" : "true";
      if (stage === "ausente" || stage === "criado durante") rmSync(path(file));
      spec({ command: value });
      const post = model(reply(terminal(value)));
      function replace() {
        renameSync(path(file), path("old"));
        writeFileSync(path(file), code);
      }
      if (stage === "após o teste")
        post.mockImplementationOnce(() => {
          replace();
          return Promise.resolve(reply());
        });
      if (stage === "ao encerrar") {
        const close = vi.spyOn(WorkflowService.prototype, "shutdown");
        close.mockImplementationOnce(async function (this: WorkflowService) {
          close.mockRestore();
          await this.shutdown();
          replace();
        });
      }
      const result = await chat();
      rejected(
        result,
        stage === "ausente" || stage === "criado durante"
          ? "CHAT_VERIFY_ARTIFACT_UNAVAILABLE"
          : "CHAT_VERIFY_ARTIFACT_CHANGED",
      );
      expect(result.recovery?.status).toBe("pending");
      expect(result.tool_calls[0]?.name).toBe("terminal");
    },
  );
  it("invalida a prova após escrita de um segundo artefato", async () => {
    writeFileSync(path("extra"), "old");
    spec({ command: "true", artifacts: [file, "extra"] });
    model(reply(terminal("true")), reply(save("new", "extra")));
    rejected(await chat(), "CHAT_VERIFY_ARTIFACT_CHANGED");
  });
  it.each([true, false])(
    "barra todos os efeitos do lote concorrente antes de executar (teste primeiro %s)",
    async (first) => {
      const value = "echo ran > marcador";
      spec({ command: value });
      const writes = Array.from({ length: 9 }, () => save("troca"));
      const batch = first ? [terminal(value), ...writes] : [...writes, terminal(value)];
      model(reply(...batch));
      const registry = vi.spyOn(ToolRegistry.prototype, "dispatch");
      const result = await chat();
      rejected(result, "CHAT_VERIFY_CONCURRENT_COMMAND");
      expect(registry).not.toHaveBeenCalled();
      expect(readFileSync(path(file), "utf8")).toBe(code);
      expect(existsSync(path("marcador"))).toBe(false);
      expect(result.recovery).toBeUndefined();
    },
  );
  it("não deixa trabalhos em segundo plano competirem com o teste", async () => {
    const registry = vi.spyOn(ToolRegistry.prototype, "dispatch");
    model(
      reply(call("spawn_session", { prompt: "x" }), call("run_workflow", {})),
      reply(terminal()),
    );
    const result = await chat();
    expect(result).toMatchObject({
      code: 0,
      delivery_status: "validated",
      delivery_signals: { tool_errors: 2 },
    });
    expect(registry.mock.calls.map(([name]) => name)).toEqual(["terminal"]);
  });
  it("mantém nova entrega e reteste após falha e alteração posterior, com recibo limitado", async () => {
    rmSync(path(file));
    spec({ command: functionalCommand, functional_failure: true });
    writeFileSync(path(control), functionalTest);
    const post = model(
      reply(save("export default 1;")),
      reply(terminal(functionalCommand)),
      reply(save(code)),
      reply(terminal(functionalCommand)),
      reply(save(code + "\n")),
      reply(terminal(functionalCommand)),
    );
    const result = await chat();
    expect(result).toMatchObject({
      code: 0,
      completed: true,
      error: null,
      delivery_status: "validated",
      delivery_signals: { terminal_nonzero: 1 },
    });
    expect(result.receipt).toEqual({
      mode: "command",
      proof: "terminal",
      attempts: 3,
      command_sha256: sha(functionalCommand),
      controls_sha256: [sha(functionalTest), sha('["privado"]')],
      artifacts_sha256: [sha(code + "\n")],
    });
    expect(result.recovery).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(7);
    const next = await chat("--session", result.session_id);
    rejected(next, "CHAT_VERIFY_MISSING_COMMAND");
  }, 20000);
  it("preserva a pendência após falha opaca sem repetir o terminal", async () => {
    spec({ command: "exit 7" });
    const post = model(reply(terminal("exit 7")));
    const first = await chat();
    rejected(first, "CHAT_VERIFY_COMMAND_FAILED");
    expect(first).toMatchObject({
      delivery_signals: { terminal_nonzero: 1 },
      correction: { reason: "uncertain-effect", action: "reconcile-effects" },
    });
    expect(post).toHaveBeenCalledTimes(1);
    const next = await chat("--session", first.session_id);
    rejected(next, "CHAT_EFFECT_UNCERTAIN");
    expect(next.recovery).toEqual(first.recovery);
    expect(post).toHaveBeenCalledTimes(1);
  });
  it("não concilia um mero write_file como prova de comando", async () => {
    const post = model(reply(save(code)));
    const first = await chat();
    rejected(first, "CHAT_VERIFY_MISSING_COMMAND");
    const next = await chat("--session", first.session_id);
    rejected(next, "CHAT_VERIFY_RECOVERY_MISMATCH");
    expect(next.recovery).toEqual(first.recovery);
    expect(post).toHaveBeenCalledTimes(2);
  });
});

it("CLI isolada mede o cwd padrão e valida o teste corrigido pelo modelo", async () => {
  writeFileSync(path(file), "export default 0;");
  spec({ command: functionalCommand, functional_failure: true });
  writeFileSync(path(control), functionalTest);
  const run = call("terminal", { command: functionalCommand });
  const steps = [reply(run), reply(save(code)), reply(run), reply()];
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end((steps.shift() ?? reply()).body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test address");
    const proc = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        ...flags,
        "--json",
        "--verify",
        "contract.json",
        "entregue",
      ],
      {
        cwd,
        env: environment("http://127.0.0.1:" + String(address.port)),
        timeout: 25000,
      },
    );
    let out = "",
      err = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err += chunk;
    });
    expect((await once(proc, "close"))[0], err).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      completed: true,
      delivery_status: "validated",
      error: null,
      receipt: { attempts: 2, proof: "terminal" },
      api_calls: 4,
      delivery_signals: { terminal_nonzero: 1 },
    });
    expect(readFileSync(path(file), "utf8")).toBe(code);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}, 30000);
