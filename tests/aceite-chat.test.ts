import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { runChat } from "../src/commands/chat.js";
import { WorkflowService } from "../src/workflow/index.js";
import { ToolRegistry } from "../src/tools/index.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { windowsAuthTimeout } from "./helpers/windows-auth-fixtures.js";

const artifact = "resultado.json";
const rules = {
  artifact,
  args: { itens: [{ n: 27, label: "privado" }, { n: 42 }] },
  checks: [
    { op: "count", input: "itens", node: "result", field: "total" },
    { op: "sum", input: "itens", node: "result", field: "soma", by: "n" },
  ],
};
const good = '{"total":2,"soma":69}';
const bad = '{"total":2,"soma":67}';
const flags = ["--provider", "ollama", "--model", "probe", "--no-input"];
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
let dir: string;
let cwd: string;
let file: string;
let contract: string;
function spec(data: unknown) {
  writeFileSync(contract, JSON.stringify(data));
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lohra-verify-"));
  cwd = join(dir, "work");
  mkdirSync(cwd);
  file = join(cwd, artifact);
  contract = join(dir, "rules.json");
  spec(rules);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function environment(url = "http://127.0.0.1:1") {
  return {
    HOME: dir,
    USERPROFILE: dir,
    PATH: process.env.PATH ?? "",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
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
const save = (content: string, path = artifact) => call("write_file", { path, content });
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
              : { role: "assistant", content: "tudo certo" },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      }),
    ),
  };
}
const failed = { ...reply(), status: 400, body: Buffer.from('{"error":{"message":"falha"}}') };
function model(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply());
}
interface Answer {
  completed: boolean;
  error: string | null;
  recovery?: { status: string; id: string };
  delivery_status?: string;
  receipt?: Record<string, unknown>;
  session_id: string;
  tool_calls: { name: string; result: string }[];
}
async function chat(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    ["chat", ...flags, "--json", "--verify", contract, ...args, "entregue"],
    {
      cwd,
      environment: environment(),
      stdout: (line) => {
        stdout += line;
      },
      stderr: (line) => {
        stderr += line;
      },
    },
  );
  return { code, stderr, ...(JSON.parse(stdout || "{}") as Answer) };
}
function rejected(result: Awaited<ReturnType<typeof chat>>) {
  expect(result.code).not.toBe(0);
  expect(result).toMatchObject({ completed: false, delivery_status: "failed" });
  expect(result.error).toBeTruthy();
  expect(result.stderr).toContain(result.error);
}

describe("interrupções e falhas após o envio (#1177)", () => {
  it.each(["primeira resposta", "resposta final", "despacho", "encerramento"])(
    "cancelamento impede novos efeitos e aceite mesmo com resposta resolvida (%s)",
    async (phase) => {
      let cancel: (() => void) | undefined;
      const prior = phase !== "primeira resposta";
      const post = model();
      if (prior) post.mockResolvedValueOnce(reply(save(good)));
      if (phase === "despacho") {
        const run = vi.spyOn(ToolRegistry.prototype, "dispatch");
        run.mockImplementationOnce(async function (this: ToolRegistry, ...args) {
          run.mockRestore();
          const result = await this.dispatch(...args);
          cancel?.();
          return result;
        });
      } else if (phase === "encerramento") {
        const close = vi.spyOn(WorkflowService.prototype, "shutdown");
        close.mockImplementationOnce(async function (this: WorkflowService) {
          cancel?.();
          close.mockRestore();
          await this.shutdown();
        });
      } else {
        post.mockImplementationOnce(() => {
          cancel?.();
          return Promise.resolve(prior ? reply() : reply(save(good)));
        });
      }
      const env = environment();
      const result = await runChat({
        input: "entregue",
        flags: new Map<string, string | true>([
          ["--provider", "ollama"],
          ["--model", "probe"],
          ["--json", true],
          ["--verify", contract],
        ]),
        cwd,
        environment: env,
        home: env.LOHRA_HOME,
        codexHome: env.CODEX_HOME,
        registerShutdownTrigger(handler) {
          cancel = handler;
          return () => {
            cancel = undefined;
          };
        },
      });
      const response = JSON.parse(result.stdout) as Answer;
      const count = prior && phase !== "despacho" ? 2 : 1;
      expect(result.code).toBe(1);
      expect(existsSync(file)).toBe(prior);
      expect(response).toMatchObject({
        error: "conversation cancelled",
        completed: false,
        delivery_status: "failed",
        api_calls: count,
        usage_total: { input_tokens: 10 * count, output_tokens: count },
      });
      expect(response.tool_calls.map((t) => t.name)).toEqual(prior ? ["write_file"] : []);
      expect(response.recovery?.status).toBe(prior ? "pending" : undefined);
      expect(post).toHaveBeenCalledTimes(count);
    },
    windowsAuthTimeout,
  );
  it.each([true, false])(
    "lote incompleto após escrita preserva o uso total e as ferramentas (última medição %s)",
    async (measured) => {
      const incomplete = reply();
      incomplete.body = Buffer.from(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: { role: "assistant", tool_calls: [], content: null },
            },
          ],
          ...(measured ? { usage: { prompt_tokens: 5, completion_tokens: 2 } } : {}),
        }),
      );
      model(reply(save(good)), incomplete);
      const result = await chat();
      rejected(result);
      expect(result).toMatchObject({
        error: "provider returned incomplete tool_calls",
        api_calls: 2,
        recovery: { status: "pending" },
        tool_calls: [{ name: "write_file" }],
        usage_total: { input_tokens: measured ? 15 : 10, output_tokens: measured ? 3 : 1 },
        usage: measured ? { input_tokens: 5, output_tokens: 2 } : null,
      });
      expect(readFileSync(file, "utf8")).toBe(good);
    },
    windowsAuthTimeout,
  );
  it(
    "mantém o uso e o resultado da leitura anterior à recusa de outra operação na retomada",
    async () => {
      const read = call("read_file", { path: artifact });
      const post = model(reply(save(good)), failed, reply(read), reply(save(bad)));
      const first = await chat();
      const second = await chat("--session", first.session_id);
      rejected(second);
      expect(second).toMatchObject({
        error: "CHAT_EFFECT_READ_ONLY",
        api_calls: 2,
        recovery: first.recovery,
        usage_total: { input_tokens: 20, output_tokens: 2 },
        tool_calls: [{ name: "read_file" }],
      });
      expect(JSON.parse(second.tool_calls[0]?.result ?? "{}")).toMatchObject({
        ok: true,
        data: good,
      });
      expect(readFileSync(file, "utf8")).toBe(good);
      expect(post).toHaveBeenCalledTimes(4);
    },
    windowsAuthTimeout,
  );
  it.each([0, 2])(
    "não inicia a leitura em fila depois da terceira recusa (anteriores %i)",
    async (prior) => {
      writeFileSync(file, "NÃO LER");
      const registry = vi.spyOn(ToolRegistry.prototype, "dispatch");
      const incorrect = (soma: number) => save(JSON.stringify({ total: 2, soma }));
      const pending = Array.from({ length: prior ? 1 : 16 }, (_, i) => incorrect(i + prior));
      const post = model(
        ...Array.from({ length: prior }, (_, i) => reply(incorrect(i))),
        reply(...pending, call("read_file", { path: artifact })),
      );
      const result = await chat();
      rejected(result);
      expect(result).toMatchObject({ api_calls: prior + 1, receipt: { attempts: 3 } });
      expect(registry.mock.calls.map((args) => args[0])).not.toContain("read_file");
      expect(result.tool_calls.map((t) => t.name)).toEqual([
        "write_file",
        "write_file",
        "write_file",
      ]);
      expect(post).toHaveBeenCalledTimes(prior + 1);
    },
    windowsAuthTimeout,
  );
  it(
    "uma terceira proposta válida ainda pode ser conferida",
    async () => {
      model(
        reply(save(bad)),
        reply(save('{"total":2,"soma":68}')),
        reply(save(good)),
        reply(call("read_file", { path: artifact })),
      );
      const result = await chat();
      expect(result).toMatchObject({
        code: 0,
        delivery_status: "validated",
        receipt: { attempts: 3 },
      });
      expect(result.tool_calls.at(-1)?.name).toBe("read_file");
    },
    windowsAuthTimeout,
  );
});

describe("aceite do chat (#1177)", () => {
  it(
    "não aceita decimal arredondado pelo parser nas entradas ou no arquivo",
    async () => {
      const post = model(reply(save(good)));
      writeFileSync(contract, JSON.stringify(rules).replace("27", "27.00000000000000001"));
      rejected(await chat());
      expect(post).not.toHaveBeenCalled();
    },
    windowsAuthTimeout,
  );
  it(
    "confere os números exatos e chaves únicas do JSON de entrega",
    async () => {
      model(
        reply(save('{"total":2,"soma":69.00000000000000001}')),
        reply(save('{"total":2,"soma":0,"s\\u006fma":69}')),
        reply(save('{"total":2.0,"soma":6.900e1}')),
      );
      expect(await chat()).toMatchObject({
        code: 0,
        delivery_status: "validated",
        receipt: { attempts: 3 },
      });
      expect(readFileSync(file, "utf8")).toContain("6.900e1");
    },
    windowsAuthTimeout,
  );
  it(
    "distingue arredondamento para zero de uma soma exata",
    async () => {
      spec({ ...rules, args: { itens: [{ n: 0 }, { n: 0 }] } });
      model(reply(save('{"total":2,"soma":1e-999}')));
      rejected(await chat());
      expect(existsSync(file)).toBe(false);
    },
    windowsAuthTimeout,
  );
  it(
    "mantém o chat comum sem bloqueio em arquivo com múltiplos links físicos",
    async () => {
      writeFileSync(file, "anterior");
      linkSync(file, join(cwd, "outro"));
      model(reply(save(good)));
      const env = environment();
      const result = await runChat({
        input: "escrever",
        flags: new Map<string, string | true>([
          ["--provider", "ollama"],
          ["--model", "probe"],
          ["--json", true],
        ]),
        cwd,
        environment: env,
        home: env.LOHRA_HOME,
        codexHome: env.CODEX_HOME,
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ completed: true, error: null });
      expect(readFileSync(file, "utf8")).toBe(good);
    },
    windowsAuthTimeout,
  );
  it.each([
    { ...rules, checks: [] },
    { ...rules, args: {} },
    { ...rules, checks: [{ ...rules.checks[0], node: "parent" }] },
    { ...rules, command: "true" },
    { ...rules, sha256: sha(good) },
    { artifact, sha256: "1".repeat(63) },
    { artifact },
    ...["", ".", "../dest", "a/../dest", "./dest", "/dest", "C:\\dest", "a//b", "dest/"].map(
      (value) => ({ ...rules, artifact: value }),
    ),
  ])("recusa contrato inválido %# antes da rede", async (input) => {
    spec(input);
    const post = model(reply(save(good)));
    const result = await chat();
    rejected(result);
    expect(result).toMatchObject({ api_calls: 0 });
    expect(post).not.toHaveBeenCalled();
  });
  it("recusa contrato ausente, enorme, com UTF-8 inválido, JSON inválido ou desconhecidos próprios", async () => {
    const post = model();
    for (const raw of [
      Buffer.from([255]),
      "{",
      " ".repeat(1048577),
      JSON.stringify(rules).replace("{", '{"__proto__":{},'),
    ]) {
      writeFileSync(contract, raw);
      rejected(await chat());
    }
    rmSync(contract);
    rejected(await chat());
    expect(post).not.toHaveBeenCalled();
  });
  it("protege diretório, múltiplos links físicos e o próprio contrato", async () => {
    const post = model();
    mkdirSync(file);
    rejected(await chat());
    rmSync(file, { recursive: true });
    linkSync(contract, file);
    rejected(await chat());
    rmSync(file);
    contract = file;
    spec(rules);
    rejected(await chat());
    expect(post).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform === "win32")(
    "rejeita symlinks inclusive diretório e troca logo antes de gravar",
    async () => {
      const original = join(dir, "externo");
      writeFileSync(original, "preservado");
      const post = model();
      symlinkSync(original, file);
      rejected(await chat());
      rmSync(file);
      symlinkSync(dir, join(cwd, "sub"));
      spec({ ...rules, artifact: "sub/externo" });
      rejected(await chat());
      expect(post).not.toHaveBeenCalled();
      spec(rules);
      post.mockImplementationOnce(() => {
        symlinkSync(original, file);
        return Promise.resolve(reply(save(good)));
      });
      rejected(await chat());
      expect(readFileSync(original, "utf8")).toBe("preservado");
    },
  );
  it(
    "nem o arquivo correto preexistente nem a alegação vazia provam a entrega",
    async () => {
      model();
      rejected(await chat());
      writeFileSync(file, good);
      rejected(await chat());
    },
    windowsAuthTimeout,
  );
  it(
    "mantém o critério original, corrige sem gravar o erro e preserva o gasto",
    async () => {
      writeFileSync(file, "anterior");
      const post = model(reply(save(bad)));
      post
        .mockImplementationOnce(() => {
          expect(readFileSync(file, "utf8")).toBe("anterior");
          spec({ ...rules, args: { itens: [{ n: 25 }, { n: 42 }] } });
          return Promise.resolve(reply(call("read_file", { path: artifact })));
        })
        .mockResolvedValueOnce(reply(save(good)));
      const result = await chat();
      expect(result).toMatchObject({
        code: 0,
        error: null,
        completed: true,
        delivery_status: "validated",
        api_calls: 4,
        usage_total: { input_tokens: 40 },
        receipt: { mode: "checks", checks: 2, attempts: 2, proof: "write_file" },
      });
      expect(JSON.stringify(result.receipt)).not.toMatch(/privado|itens|soma|resultado|69|67/u);
      expect(result.tool_calls).toHaveLength(3);
      const fault = JSON.parse(result.tool_calls[0]?.result ?? "{}") as { error: string };
      expect(fault.error).toContain("check 1");
      expect(fault.error).not.toMatch(/privado|69|67/u);
      expect(post.mock.calls[1]?.[0].body).toContain("check 1");
      expect(readFileSync(file, "utf8")).toBe(good);
    },
    windowsAuthTimeout,
  );
  it(
    "encerra na terceira recusa com uso e sem reserva, mesmo com envio correto na fila",
    async () => {
      const post = model(
        reply(save("{")),
        reply(save(bad)),
        reply(save('{"total":2,"soma":68}')),
        reply(save(good)),
      );
      const result = await chat();
      rejected(result);
      expect(post).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({
        api_calls: 3,
        usage_total: { input_tokens: 30 },
        receipt: { attempts: 3 },
      });
      expect(result.tool_calls).toHaveLength(3);
      expect(result.recovery).toBeUndefined();
      expect(existsSync(file)).toBe(false);
    },
    windowsAuthTimeout,
  );
  it(
    "respeita o limite menor do turno",
    async () => {
      const post = model(reply(save(bad)), reply(save(good)));
      const result = await chat("--max-iterations", "1");
      rejected(result);
      expect(post).toHaveBeenCalledTimes(1);
      expect(existsSync(file)).toBe(false);
    },
    windowsAuthTimeout,
  );
  it(
    "recusa byte extra mesmo em texto não JSON e aceita SHA-256 exato",
    async () => {
      const text = "\uFEFFoi\n";
      spec({ artifact, sha256: sha(text) });
      model(reply(save(text + " ")), reply(save(text)));
      expect(await chat()).toMatchObject({
        code: 0,
        delivery_status: "validated",
        receipt: { mode: "sha256", attempts: 2 },
      });
      expect(readFileSync(file, "utf8")).toBe(text);
    },
    windowsAuthTimeout,
  );
  it.each(["remove", "altera", "mesmos bytes"])(
    "invalida se terceiro %s o destino antes do fim",
    async (action) => {
      const post = model(reply(save(good)));
      post.mockImplementationOnce(() => {
        rmSync(file);
        if (action !== "remove") writeFileSync(file, action === "altera" ? bad : good);
        return Promise.resolve(reply());
      });
      const result = await chat();
      rejected(result);
      expect(result).toMatchObject({
        api_calls: 2,
        usage_total: { input_tokens: 20 },
        recovery: { status: "pending" },
      });
      expect(result.tool_calls).toHaveLength(1);
    },
    windowsAuthTimeout,
  );
  it(
    "mantém pendente após queda, recusa --ack-effects e reconcilia exatamente sem gravar",
    async () => {
      const post = model(reply(save(good)), failed);
      const first = await chat();
      rejected(first);
      const prior = statSync(file, { bigint: true }).ctimeNs;
      const sid = ["--session", first.session_id];
      const id = first.recovery?.id ?? "";
      expect(id).toBeTruthy();
      rejected(await chat(...sid, "--ack-effects", id));
      spec({ ...rules, artifact: "other" });
      rejected(await chat(...sid));
      spec({ artifact, sha256: sha(bad) });
      rejected(await chat(...sid));
      expect(post).toHaveBeenCalledTimes(2);
      spec(rules);
      post.mockResolvedValueOnce(reply(save(good)));
      expect(await chat(...sid)).toMatchObject({
        code: 0,
        delivery_status: "validated",
        recovery: { status: "reconciled" },
        receipt: { proof: "reconciled", attempts: 0 },
      });
      expect(statSync(file, { bigint: true }).ctimeNs).toBe(prior);
      rejected(await chat(...sid));
    },
    windowsAuthTimeout,
  );
  it(
    "não libera aceite após truncamento ou cancelamento",
    async () => {
      const cut = reply();
      cut.body = Buffer.from(cut.body.toString().replace('"stop"', '"length"'));
      const post = model(reply(save(good)), cut);
      const result = await chat();
      rejected(result);
      expect(result.error).toContain("length");
      expect(result.recovery?.status).toBe("pending");
      let cancel: () => void;
      post.mockResolvedValueOnce(reply(save(good))).mockImplementationOnce(() => {
        cancel();
        return Promise.reject(new DOMException("aborted", "AbortError"));
      });
      const env = environment();
      const interrupted = await runChat({
        input: "teste",
        flags: new Map<string, string | true>([
          ["--provider", "ollama"],
          ["--model", "probe"],
          ["--json", true],
          ["--verify", contract],
        ]),
        cwd,
        environment: env,
        home: env.LOHRA_HOME,
        codexHome: env.CODEX_HOME,
        registerShutdownTrigger(handler) {
          cancel = handler;
          return () => undefined;
        },
      });
      expect(JSON.parse(interrupted.stdout)).toMatchObject({
        completed: false,
        error: "conversation cancelled",
        delivery_status: "failed",
        recovery: { status: "pending" },
      });
    },
    windowsAuthTimeout,
  );
  it(
    "aceita preparação opaca uma vez, impede que se repita durante a correção",
    async () => {
      const action = call("terminal", { command: "echo x >> count", cwd });
      model(reply(action), reply(save(bad)), reply(action), reply(save(good)));
      const result = await chat();
      expect(result.code).toBe(0);
      expect(JSON.parse(result.tool_calls[2]?.result ?? "{}")).toHaveProperty("error");
      expect(readFileSync(join(cwd, "count"), "utf8").trim()).toBe("x");
      expect(readFileSync(file, "utf8")).toBe(good);
    },
    windowsAuthTimeout,
  );
  it(
    "barra outro destino e um lote com efeito antes da proposta",
    async () => {
      const other = join(cwd, "outro");
      const action = call("terminal", { command: "echo x > outro", cwd });
      model(reply(action, save(good)), reply(save("wrong", "outro")));
      rejected(await chat());
      expect(existsSync(other)).toBe(false);
      expect(existsSync(file)).toBe(false);
    },
    windowsAuthTimeout,
  );
});

it("CLI exige prova em texto, exibe a alegação validada em SSE e aceita a correção em JSON", async () => {
  const steps = [reply(save(bad)), reply(save(good)), reply()];
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const response = (steps.shift() ?? reply()).body;
      if (!(JSON.parse(body) as { stream?: boolean }).stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(response);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frame = response.toString().replace('"message":', '"delta":');
      res.end("data: " + frame + "\n\ndata: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test address");
    const env = environment("http://127.0.0.1:" + String(address.port));
    contract = join(cwd, "contract.json");
    spec(rules);
    async function exec(...options: string[]) {
      const proc = spawn(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
          "chat",
          ...flags,
          ...options,
          "--verify",
          "contract.json",
          "entregue",
        ],
        { cwd, env, timeout: 20000 },
      );
      let out = "";
      let err = "";
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
      });
      proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        err += chunk;
      });
      const code = (await once(proc, "close"))[0] as number;
      return { code, out, err };
    }
    const success = await exec("--json");
    expect(success.code, success.err).toBe(0);
    expect(JSON.parse(success.out)).toMatchObject({
      completed: true,
      delivery_status: "validated",
      api_calls: 3,
    });
    expect(readFileSync(file, "utf8")).toBe(good);
    const failure = await exec();
    expect(failure.code).toBe(1);
    expect(failure.err).toContain("CHAT_VERIFY");
    expect(failure.out).not.toContain("tudo certo");
    rmSync(file);
    steps.push(reply(save(good)), reply());
    const validated = await exec();
    expect(validated.code, validated.err).toBe(0);
    expect(validated.out).toContain("tudo certo");
    expect(readFileSync(file, "utf8")).toBe(good);
    expect(steps).toHaveLength(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}, 50000);
