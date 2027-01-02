import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { runChat } from "../src/commands/chat.js";
import { deliverySignals } from "../src/conversation/delivery-signals.js";
import { errorEnvelope, successEnvelope } from "../src/conversation/envelope.js";
import { toolError, toolResult } from "../src/tools/envelope.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { WorkflowService } from "../src/workflow/index.js";
import { fixtureRoot, windowsAuthTimeout } from "./helpers/windows-auth-fixtures.js";

const zero = {
  tool_results: 0,
  failed_results: 0,
  tool_errors: 0,
  terminal_nonzero: 0,
  workflow_failures: 0,
  workflow_validated: 0,
  unassessed: 0,
};
const claim = "Tudo certo, entrega validada.";
const failure = { error: "privado", exit_code: 9, status: "failed", delivery_status: "failed" };
const flags = ["--provider", "ollama", "--model", "probe", "--no-input"];
let root: string;
beforeEach(() => {
  root = fixtureRoot("lohra-signals-");
});
afterEach(() => {
  vi.restoreAllMocks();
});

function environment(url = "http://127.0.0.1:1") {
  return {
    HOME: root,
    USERPROFILE: root,
    PATH: process.env.PATH ?? "",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    LOHRA_HOME: join(root, ".lohra"),
    CODEX_HOME: join(root, ".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}
function call(name: string, args: object) {
  return { type: "function", function: { name, arguments: JSON.stringify(args) } };
}
const read = call("read_file", { path: "privado" });
const save = (content: string) => call("write_file", { path: "entrega.txt", content });
function reply(
  tools: ReturnType<typeof call>[] = [],
  finish = tools.length ? "tool_calls" : "stop",
  stream = false,
  usage?: { prompt_tokens: number; completion_tokens: number },
) {
  const message = tools.length
    ? {
        role: "assistant",
        content: null,
        tool_calls: tools.map((tool, index) => ({ ...tool, index, id: "t" + String(index) })),
      }
    : { role: "assistant", content: claim };
  const body = JSON.stringify({
    choices: [{ finish_reason: finish, [stream ? "delta" : "message"]: message }],
    usage,
  });
  return {
    status: 200,
    headers: new Headers({ "content-type": stream ? "text/event-stream" : "application/json" }),
    body: Buffer.from(stream ? "data: " + body + "\n\ndata: [DONE]\n\n" : body),
  };
}
const refusedDiagnostic = "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)";
const refused = {
  ...reply(),
  status: 400,
  body: Buffer.from('{"error":{"message":"provider refused"}}'),
};
function provider(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply());
}

async function chat(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["chat", ...flags, "--json", ...args, "entregue"], {
    cwd: root,
    environment: environment(),
    stdout: (line) => {
      stdout += line;
    },
    stderr: (line) => {
      stderr += line;
    },
  });
  return {
    code,
    stderr,
    ...(JSON.parse(stdout) as {
      error: string | null;
      session_id: string;
      delivery_signals: object;
    }),
  };
}

describe("observações limitadas (#1178)", () => {
  it("não promove prosa, dados, chaves herdadas ou sinais de outro tipo de ferramenta", () => {
    const inherited = Object.create(failure) as object;
    const calls = [
      { name: "terminal", result: "{}" },
      { name: "read_file", result: toolResult(JSON.stringify(failure)) },
      {
        name: "terminal",
        result: toolResult(undefined, {
          exit_code: 0,
          stdout: JSON.stringify(failure),
          stderr: "failed",
        }),
      },
      { name: "terminal", result: toolResult(undefined, { exit_code: "7" }) },
      {
        name: "workflow_status",
        result: toolResult(undefined, {
          status: "running",
          outputs: failure,
          live_tail: { events: [failure] },
        }),
      },
      { name: "workflow_list", result: toolResult(undefined, { runs: [failure] }) },
      {
        name: "mcp_privado",
        result: toolResult(failure, {
          exit_code: 9,
          status: "failed",
          delivery_status: "validated",
        }),
      },
    ];
    vi.spyOn(JSON, "parse").mockReturnValueOnce(inherited);
    expect(deliverySignals(calls)).toEqual({ ...zero, tool_results: calls.length });
  });
  it("mantém contagem por resultado mesmo com sinais simultâneos e falhas de sinal do PTY", () => {
    const result = (name: string, data: Record<string, unknown>) => ({
      name,
      result: toolResult(undefined, data),
    });
    const signals = deliverySignals([
      { name: "terminal", result: toolError("privado", { command: "privado", signal: 15 }) },
      result("terminal", { exit_code: -1 }),
      result("workflow_status", { status: "failed", delivery_status: "failed" }),
      result("workflow_status", { status: "degraded" }),
      result("workflow_cancel", { status: "cancelled" }),
      result("workflow_status", { status: "complete", delivery_status: "failed" }),
      result("workflow_status", { status: "complete", delivery_status: "validated" }),
      result("workflow_status", { status: "paused", delivery_status: "unverified" }),
      { name: "mcp_privado", result: toolError("recusada", { untrusted: true }) },
    ]);
    expect(signals).toEqual({
      ...zero,
      tool_results: 9,
      failed_results: 7,
      tool_errors: 2,
      terminal_nonzero: 1,
      workflow_failures: 4,
      workflow_validated: 1,
    });
  });
  it("conta resultados não avaliados e respeita o limite em bytes UTF-8", () => {
    const exact = toolError("á".repeat(524282));
    expect(Buffer.byteLength(exact)).toBe(1048576);
    const unassessed = ["error", "null", "[]", '"erro"', exact + " "];
    expect(
      deliverySignals([...unassessed, exact].map((result) => ({ name: "read_file", result }))),
    ).toEqual({ ...zero, tool_results: 6, failed_results: 1, tool_errors: 1, unassessed: 5 });
  });
  it("limita o trabalho total sem omitir a quantidade não avaliada", () => {
    const result = toolError("x".repeat(1048576 - 12));
    const calls = Array.from({ length: 17 }, () => ({ name: "terminal", result }));
    expect(deliverySignals(calls)).toEqual({
      ...zero,
      tool_results: 17,
      failed_results: 16,
      tool_errors: 16,
      unassessed: 1,
    });
  });
  it("limita o número de resultados e não duplica erros sobrepostos", () => {
    const calls = Array.from({ length: 4097 }, () => ({
      name: "terminal",
      result: '{"ok":false,"exit_code":7}',
    }));
    expect(deliverySignals(calls)).toEqual({
      ...zero,
      tool_results: 4097,
      failed_results: 4096,
      tool_errors: 4096,
      unassessed: 1,
    });
  });
  it("não acrescenta sinais ou veredito aos envelopes de biblioteca sem a opção", () => {
    const common = {
      sessionId: "s",
      model: "m",
      apiCalls: 1,
      toolCalls: [{ name: "read_file", id: "1", arguments: "{}", result: toolError("ausente") }],
    };
    const ok = {
      ...common,
      temperature: null,
      input: "oi",
      response: {
        content: claim,
        finishReason: "stop" as const,
        toolCalls: [],
        reasoning: null,
        usage: null,
        providerData: null,
      },
      usageTotal: null,
      cost: null,
      sessionSummary: null,
    };
    const error = { ...common, prompt: "oi", error: "falhou" };
    expect(successEnvelope(ok, { auxCalls: 0 })).toBe(successEnvelope(ok));
    expect(errorEnvelope(error, { auxCalls: 0 })).toBe(errorEnvelope(error));
    for (const body of [successEnvelope(ok), errorEnvelope(error)]) {
      expect(body).not.toMatch(/"delivery_(signals|status)"/u);
    }
    const prior = { delivery: { status: "validated" as const, receipt: { attempts: 2 } } };
    expect(successEnvelope(ok, prior)).not.toContain("delivery_signals");
    const extra = { ...prior, deliverySignals: deliverySignals(common.toolCalls), auxCalls: 1 };
    for (const body of [
      successEnvelope(ok, { ...extra, recovery: { status: "pending", id: "p" } }),
      errorEnvelope(error, extra),
    ]) {
      expect(JSON.parse(body)).toMatchObject({
        aux_calls: 1,
        receipt: { attempts: 2 },
        delivery_status: "failed",
        delivery_signals: { failed_results: 1 },
      });
    }
  });
});

describe("chat JSON (#1178)", () => {
  it(
    "falha anterior ao turno mantém a causa e a ausência de resultados",
    async () => {
      const result = await runChat({
        input: "oi",
        flags: new Map<string, string | true>([
          ["--provider", "bogus"],
          ["--json", true],
        ]),
        cwd: root,
        environment: environment(),
        home: environment().LOHRA_HOME,
        codexHome: environment().CODEX_HOME,
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("unknown provider");
      expect(JSON.parse(result.stdout)).toMatchObject({
        api_calls: 0,
        completed: false,
        delivery_status: "failed",
        delivery_signals: zero,
      });
    },
    windowsAuthTimeout,
  );
  it(
    "não oculta a recusa do contrato ao encerrar sem correção",
    async () => {
      writeFileSync(
        join(root, "regra"),
        JSON.stringify({ artifact: "entrega.txt", sha256: "0".repeat(64) }),
      );
      provider(reply([save("privado")]));
      const answer = await chat("--verify", "regra");
      expect(answer).toMatchObject({
        code: 1,
        completed: false,
        delivery_status: "failed",
        delivery_signals: { tool_results: 1, failed_results: 1, tool_errors: 1 },
        receipt: { attempts: 1, proof: null },
      });
      expect(answer.error).toContain("CHAT_VERIFY_REJECTED");
    },
    windowsAuthTimeout,
  );
  it(
    "não confunde declaração de sucesso sem ferramentas com aceite",
    async () => {
      provider();
      expect(await chat()).toMatchObject({
        code: 0,
        completed: true,
        error: null,
        output: claim,
        delivery_status: "unverified",
        delivery_signals: zero,
      });
    },
    windowsAuthTimeout,
  );
  it(
    "não promove o aceite do workflow ao chat, nem perde a entrega recusada",
    async () => {
      const status = (run_id: string) => call("workflow_status", { run_id });
      provider(reply([status("1"), status("2"), status("3")]));
      vi.spyOn(WorkflowService.prototype, "status").mockImplementation((run_id) =>
        Promise.resolve({
          run_id,
          status: run_id === "3" ? "degraded" : "complete",
          delivery_status: run_id === "1" ? "validated" : "failed",
          outputs: failure,
        }),
      );
      const answer = await chat();
      expect(answer).toMatchObject({
        code: 0,
        completed: true,
        error: null,
        delivery_status: "unverified",
      });
      expect(answer.delivery_signals).toEqual({
        ...zero,
        tool_results: 3,
        failed_results: 2,
        workflow_failures: 2,
        workflow_validated: 1,
      });
    },
    windowsAuthTimeout,
  );
  it(
    "mantém prova do host e contabiliza a recusa mesmo depois de correção",
    async () => {
      writeFileSync(
        join(root, "regras.json"),
        JSON.stringify({
          artifact: "entrega.txt",
          sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        }),
      );
      provider(reply([save("privado")]), reply([save("abc")]));
      const answer = await chat("--verify", "regras.json");
      expect(answer).toMatchObject({
        code: 0,
        completed: true,
        error: null,
        delivery_status: "validated",
        receipt: { mode: "sha256", attempts: 2, proof: "write_file" },
      });
      expect(answer.delivery_signals).toEqual({
        ...zero,
        tool_results: 2,
        failed_results: 1,
        tool_errors: 1,
      });
      expect(readFileSync(join(root, "entrega.txt"), "utf8")).toBe("abc");
    },
    windowsAuthTimeout,
  );
  it(
    "preserva erro, pendência e contagem após falha de provedor, inclusive em nova tentativa",
    async () => {
      const post = provider(reply([read]), reply([save("x")]), reply([save("y")]), {
        ...refused,
        body: Buffer.from('{"error":{"message":"provider refused: entregue"}}'),
      });
      const first = await chat();
      expect(first).toMatchObject({
        code: 1,
        completed: false,
        delivery_status: "failed",
        recovery: { status: "pending" },
        delivery_signals: { tool_results: 3, tool_errors: 1 },
      });
      expect(first).toMatchObject({
        api_calls: 4,
        error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)",
        tool_calls: [{ name: "read_file" }, { name: "write_file" }, { name: "write_file" }],
      });
      expect(first.stderr).not.toMatch(/provider refused|entregue/u);
      expect(first.stderr).toContain("HTTP 400");
      const blocked = await chat("--session", first.session_id);
      expect(blocked).toMatchObject({
        code: 1,
        completed: false,
        delivery_status: "failed",
        recovery: { status: "pending" },
        delivery_signals: zero,
      });
      expect(blocked.error).toContain("CHAT_EFFECT");
      expect(post).toHaveBeenCalledTimes(4);
    },
    windowsAuthTimeout,
  );
  it(
    "em length preserva a causa e a contagem",
    async () => {
      provider(reply([read]), reply([], "length"));
      expect(await chat()).toMatchObject({
        code: 1,
        completed: false,
        error: "response truncated at the token limit (length)",
        delivery_status: "failed",
        delivery_signals: { tool_results: 1, tool_errors: 1 },
      });
    },
    windowsAuthTimeout,
  );
  it(
    "cancelamento preserva falhas já observadas",
    async () => {
      let cancel: (() => void) | undefined;
      vi.spyOn(NativeChatHttpPort.prototype, "post")
        .mockResolvedValueOnce(reply([read]))
        .mockImplementationOnce(() => {
          cancel?.();
          return Promise.resolve(reply());
        });
      const env = environment();
      const result = await runChat({
        input: "entregue",
        flags: new Map<string, string | true>([
          ["--provider", "ollama"],
          ["--model", "probe"],
          ["--json", true],
        ]),
        cwd: root,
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
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        completed: false,
        error: "conversation cancelled",
        delivery_status: "failed",
        delivery_signals: { tool_results: 1, tool_errors: 1 },
      });
    },
    windowsAuthTimeout,
  );
});

describe("janela de contexto antes da chamada seguinte (#1178)", () => {
  const measured = { prompt_tokens: 120, completion_tokens: 80 };
  const total = { input_tokens: 120, output_tokens: 80 };

  function batch(failure: boolean, stream = false) {
    writeFileSync(join(root, "grande"), "x".repeat(100000));
    if (!failure) writeFileSync(join(root, "privado"), "ok");
    const large = call("read_file", { path: "grande" });
    return reply([read, large, large, large], "tool_calls", stream, measured);
  }

  async function invoke(window: number, text = false) {
    let stdout = "",
      stderr = "";
    const code = await runCli(["chat", ...flags, ...(text ? [] : ["--json"]), "confira"], {
      cwd: root,
      environment: { ...environment(), LOHRA_CONTEXT_WINDOW: String(window) },
      stdout: (line) => {
        stdout += line;
      },
      stderr: (line) => {
        stderr += line;
      },
    });
    return { code, stdout, stderr };
  }

  it.each([true, false])(
    "JSON mantém o lote, a causa e o consumo medido (erro de leitura %s)",
    async (failure) => {
      const post = provider(batch(failure));
      const result = await invoke(100000);
      expect(post).toHaveBeenCalledOnce();
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("exceed the 100000-token window");
      const envelope = JSON.parse(result.stdout) as {
        tool_calls: { name: string; id: string; result: string }[];
        error: string;
      };
      expect(envelope.error).toContain("exceed the 100000-token window");
      expect(envelope).toMatchObject({
        completed: false,
        delivery_status: "failed",
        api_calls: 1,
        usage: null,
        usage_total: total,
        delivery_signals: {
          ...zero,
          tool_results: 4,
          tool_errors: Number(failure),
          failed_results: Number(failure),
        },
      });
      expect(envelope.tool_calls.map((t) => t.id)).toEqual(["t0", "t1", "t2", "t3"]);
      for (const [index, t] of envelope.tool_calls.entries()) {
        expect(t.name).toBe("read_file");
        expect(JSON.parse(t.result)).toHaveProperty(index === 0 && failure ? "error" : "data");
      }
    },
    windowsAuthTimeout,
  );

  it.each([true, false])(
    "texto só avisa se observou falha (erro de leitura %s)",
    async (failure) => {
      const post = provider(batch(failure, true));
      const result = await invoke(100000, true);
      expect(post).toHaveBeenCalledOnce();
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("exceed the 100000-token window");
      expect(result.stderr.match(/tool failures observed: 1/gu) ?? []).toHaveLength(
        Number(failure),
      );
      if (!failure) expect(result.stderr).not.toContain("tool failures");
      expect(result.stderr).not.toContain("privado");
    },
    windowsAuthTimeout,
  );

  it(
    "antes do primeiro POST, não inventa uma chamada nem consumo",
    async () => {
      const post = provider();
      const result = await invoke(1);
      expect(result.stderr).toContain("exceed the 1-token window");
      expect(post).not.toHaveBeenCalled();
      expect(JSON.parse(result.stdout)).toMatchObject({
        completed: false,
        delivery_status: "failed",
        api_calls: 0,
        usage_total: null,
        tool_calls: [],
        delivery_signals: zero,
      });
    },
    windowsAuthTimeout,
  );

  it(
    "com espaço para nova chamada, mantém os totais do provedor sem duplicar o lote",
    async () => {
      const post = provider(batch(true), refused);
      const result = await invoke(200000);
      expect(post).toHaveBeenCalledTimes(2);
      expect(result.stderr).toContain(refusedDiagnostic);
      expect(result.stderr + result.stdout).not.toContain("provider refused");
      expect(JSON.parse(result.stdout)).toMatchObject({
        completed: false,
        error: refusedDiagnostic,
        delivery_status: "failed",
        api_calls: 2,
        usage_total: total,
        delivery_signals: { ...zero, tool_results: 4, failed_results: 1, tool_errors: 1 },
      });
    },
    windowsAuthTimeout,
  );
});

it("CLI separada observa exit 7 e erro de leitura, preserva a resposta em texto e registra erro HTTP em JSON", async () => {
  writeFileSync(join(root, "dados"), JSON.stringify(failure));
  const command = process.platform === "win32" ? "exit /b 7" : "exit 7";
  const calls = [call("terminal", { command }), read, call("read_file", { path: "dados" })];
  const steps = [
    reply(calls),
    reply(),
    reply([read], "tool_calls", true),
    reply([], "stop", true),
    reply([read]),
    refused,
  ];
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    const step = steps.shift() ?? refused;
    res.writeHead(step.status, {
      "content-type": step.headers.get("content-type") ?? "application/json",
    });
    res.end(step.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    const env = environment("http://127.0.0.1:" + String(address.port));
    async function exec(...args: string[]) {
      const proc = spawn(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
          "chat",
          ...flags,
          ...args,
          "entregue",
        ],
        { cwd: root, env, timeout: 30000 },
      );
      let out = "",
        err = "";
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
      });
      proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        err += chunk;
      });
      const code = (await once(proc, "close"))[0] as number;
      return { code, out, err };
    }
    const json = await exec("--json");
    expect(json.code, json.err).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({
      completed: true,
      output: claim,
      error: null,
      delivery_status: "unverified",
      delivery_signals: {
        ...zero,
        tool_results: 3,
        failed_results: 2,
        tool_errors: 1,
        terminal_nonzero: 1,
      },
    });
    expect(json.err).not.toContain("tool failures");
    const text = await exec();
    expect(text.code, text.err).toBe(0);
    expect(text.out).toBe(claim + "\n");
    expect(text.err).toContain("tool failures observed: 1");
    expect(text.err).not.toContain("privado");
    const error = await exec("--json");
    expect(error.code, error.err).toBe(1);
    expect(JSON.parse(error.out)).toMatchObject({
      completed: false,
      error: refusedDiagnostic,
      delivery_status: "failed",
      delivery_signals: { tool_results: 1, tool_errors: 1 },
    });
    expect(error.err).toContain(refusedDiagnostic);
    expect(error.err + error.out).not.toContain("provider refused");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
}, 100000);
