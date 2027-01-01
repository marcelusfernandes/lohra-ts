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

function testSpec(value = command, extra: object = {}) {
  spec({ command: value, controls: [control], artifacts: [app], ...extra });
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

async function chat(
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
    const result = await chat(
      [reply(run()), reply(save("export default 72;\n", app)), reply(run()), reply()],
      { useDefaultShell: true },
    );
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

describe("limites e intervenção comprovados de fora do modelo", () => {
  it.each([
    [1, "71\n", 1],
    [2, "71\n72\n", 3],
  ] as const)(
    "respeita o teto de %i efeitos incluindo o primeiro teste vermelho",
    async (effect_limit, observed, calls) => {
      testSpec(command, { effect_limit });
      const result = await chat([
        reply(run()),
        () => {
          writeFileSync(file(app), "export default 72;\n");
          return reply(run());
        },
        reply(),
      ]);
      expect(testsObserved()).toBe(observed);
      expect(result).toMatchObject({
        code: effect_limit === 1 ? 1 : 0,
        calls,
        receipt: { attempts: effect_limit },
        correction: {
          reason: effect_limit === 1 ? "limit" : "verified",
          used: { effects: effect_limit },
        },
      });
    },
    30000,
  );

  it("com teto dois, teste e escrita pelo chat impedem outro teste", async () => {
    testSpec(command, { effect_limit: 2 });
    const result = await chat([
      reply(run()),
      reply(save("export default 72;\n", app)),
      reply(run()),
      reply(),
    ]);
    expect(testsObserved()).toBe("71\n");
    expect(readFileSync(file(app), "utf8")).toBe("export default 72;\n");
    expect(result).toMatchObject({
      code: 1,
      calls: 3,
      receipt: { attempts: 1, proof: null },
      correction: { reason: "limit", used: { effects: 2 } },
      recovery: { status: "pending" },
    });
  }, 30000);

  it("recusa limites inválidos antes do modelo", async () => {
    for (const effect_limit of [0, -1, 1.5, "2", null]) {
      testSpec(command, { effect_limit });
      const result = await chat([reply(run())]);
      expect(result).toMatchObject({ code: 1, calls: 0, error: "CHAT_VERIFY_INVALID_CONTRACT" });
      expect(testsObserved()).toBe("");
    }
  }, 30000);

  it.each([
    [[71, 71], 1, 1],
    [[71, 71], 2, 1],
    [[71, 70, 71], 3, 2],
  ] as const)(
    "interrompe duplicatas e ciclos %j antes de admitir outra proposta",
    async (numbers, calls, attempts) => {
      dataSpec();
      const node = (soma: number) => save(JSON.stringify({ soma }));
      const steps =
        calls === 1
          ? [reply(...numbers.map(node))]
          : calls === 2
            ? [reply(node(71)), reply(node(71))]
            : numbers.map((soma) => reply(node(soma)));
      const result = await chat([...steps, reply(save('{"soma":72}'))]);
      expect(result).toMatchObject({
        code: 1,
        calls,
        receipt: { attempts },
        correction: { reason: "no-progress", used: { effects: 0 } },
      });
      expect(existsSync(file(artifact))).toBe(false);
    },
    30000,
  );

  it("interrompe na terceira recusa distinta e mantém o teto menor do turno", async () => {
    dataSpec();
    const proposals = [71, 70, 69, 72].map((soma) => reply(save(JSON.stringify({ soma }))));
    expect(await chat(proposals)).toMatchObject({ code: 1, calls: 3, receipt: { attempts: 3 } });
    expect(await chat(proposals, { args: ["--max-iterations", "1"] })).toMatchObject({
      code: 1,
      calls: 1,
    });
    expect(existsSync(file(artifact))).toBe(false);
  }, 30000);

  it("aceita a forma sintaticamente corrigida quando também é o teste literal autorizado", async () => {
    testSpec("node 'verificar.mjs'");
    writeFileSync(file(app), "export default 72;\n");
    const result = await chat([
      reply(run("node 'verificar.mjs")),
      reply(run("node 'verificar.mjs'")),
      reply(),
    ]);
    expect(testsObserved()).toBe("72\n");
    expect(result).toMatchObject({
      code: 0,
      calls: 3,
      receipt: { attempts: 1 },
      correction: { reason: "verified", used: { effects: 1 } },
    });
  }, 30000);

  it("não trata erro após efeito opaco como diagnóstico de sintaxe nem repete na retomada", async () => {
    testSpec();
    const marker = 'printf x >> marca-incerta\nsh -c "printf \'"';
    const first = await chat([reply(run(marker)), reply(run()), reply()]);
    expect(first).toMatchObject({
      code: 1,
      calls: 1,
      receipt: { attempts: 0 },
      correction: { reason: "uncertain-effect", action: "reconcile-effects" },
      recovery: { status: "pending" },
    });
    expect(readFileSync(file("marca-incerta"), "utf8")).toBe("x");
    const resumed = await chat([reply(run(marker))], {
      args: ["--session", first.session_id],
      prompt: "continue",
    });
    expect(resumed).toMatchObject({ code: 1, calls: 0, recovery: first.recovery });
    expect(existsSync(file("testes-observados"))).toBe(false);
    expect(readFileSync(file("marca-incerta"), "utf8")).toBe("x");
  }, 30000);

  it("distingue lote recusado antes da execução e chamada isolada literal", async () => {
    testSpec();
    writeFileSync(file(app), "export default 72;\n");
    const result = await chat([
      reply(run(), run("printf indevido >> marca-extra")),
      reply(run()),
      reply(),
    ]);
    expect(testsObserved()).toBe("72\n");
    expect(existsSync(file("marca-extra"))).toBe(false);
    expect(result).toMatchObject({
      code: 0,
      calls: 3,
      receipt: { attempts: 1 },
      delivery_signals: { tool_errors: 2 },
    });
  }, 30000);

  it("a ausência do teste literal continua diferente do teste funcional vermelho", async () => {
    testSpec();
    const result = await chat([reply(run("node -v")), reply()]);
    expect(testsObserved()).toBe("");
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      error: "CHAT_VERIFY_MISSING_COMMAND",
      receipt: { attempts: 0 },
      correction: { reason: "missing-test", action: "confirm-test" },
      recovery: { status: "pending" },
    });
  }, 30000);

  it.each(["content_filter", "length"])(
    "a interrupção %s não admite a correção na resposta nem na retomada curta",
    async (finish_reason) => {
      dataSpec();
      const proposed = reply(save('{"soma":72}'));
      const interrupted = {
        ...proposed,
        choices: proposed.choices.map((choice) => ({ ...choice, finish_reason })),
      };
      const first = await chat([
        reply(save('{"soma":71}')),
        interrupted,
        reply(save('{"soma":72}')),
      ]);
      expect(first).toMatchObject({
        code: 1,
        calls: 2,
        receipt: { attempts: 1 },
        correction: { reason: finish_reason === "length" ? "transport" : "refused" },
      });
      const next = await chat([reply(save('{"soma":72}'))], {
        args: ["--session", first.session_id],
        prompt: "continue",
      });
      expect(next).toMatchObject({ code: 1, calls: 0, error: "CHAT_VERIFY_RESEND_REQUEST" });
      expect(existsSync(file(artifact))).toBe(false);
    },
    30000,
  );

  it("indica a fonte exigida sem copiar dados e conserva o pedido elegível para retomada", async () => {
    const secretSource = "fonte-obrigatoria-privada.json";
    const secretRequest = "Leia a fonte e grave os totais do experimento privado.";
    const read = call("read_file", { path: secretSource });
    dataSpec({ required_inputs: [secretSource] });
    const first = await chat([reply(read), reply()], { prompt: secretRequest });
    expect(first).toMatchObject({
      code: 1,
      calls: 2,
      error: "CHAT_VERIFY_MISSING_WRITE",
      receipt: { attempts: 0 },
      correction: { reason: "missing-input", action: "supply-input" },
      delivery_signals: { tool_errors: 1 },
    });
    expect(first.recovery).toBeUndefined();
    const diagnostic = JSON.stringify(first.correction);
    expect(diagnostic).not.toContain(secretRequest);
    expect(diagnostic).not.toContain(secretSource);
    expect(existsSync(file(artifact))).toBe(false);
    writeFileSync(file(secretSource), '[{"n":31},{"n":41}]');
    const next = await chat([reply(read), reply(save('{"soma":72}')), reply()], {
      args: ["--session", first.session_id],
      prompt: "continue",
    });
    expect(next).toMatchObject({ code: 0, calls: 3, receipt: { attempts: 1 } });
    expect(next.requests[0]).toContain(secretRequest);
    expect(readFileSync(file(artifact), "utf8")).toBe('{"soma":72}');
  }, 30000);

  it("uma leitura exploratória ausente não vira falta de um insumo obrigatório", async () => {
    dataSpec();
    const result = await chat([
      reply(call("read_file", { path: "exploratorio" })),
      reply(save('{"soma":72}')),
      reply(),
    ]);
    expect(result).toMatchObject({
      code: 0,
      calls: 3,
      delivery_signals: { tool_errors: 1 },
      receipt: { attempts: 1 },
    });
    expect(result.correction).toBeUndefined();
    expect(readFileSync(file(artifact), "utf8")).toBe('{"soma":72}');
  }, 30000);

  it("uma falha em teste local não autoriza correção por filho", async () => {
    testSpec();
    const result = await chat([
      reply(run()),
      reply(call("spawn_session", { prompt: "continue corrigindo" })),
      reply(run()),
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      receipt: { attempts: 1 },
      correction: { reason: "delegated", action: "use-local-control", used: { effects: 1 } },
    });
    expect(testsObserved()).toBe("71\n");
  }, 30000);
});

it("mantém o teto e a leitura protegida de um contrato composto sem abrir a correção local", async () => {
  const criterion = {
    artifact,
    args: { itens: [{ n: 31 }, { n: 41 }] },
    checks: [{ op: "sum", input: "itens", node: "result", field: "soma", by: "n" }],
  };
  spec({ version: 1, obligations: [{ id: "F", kind: "file", required: true, criterion }] });
  const bad = reply(save('{"soma":71}'));
  const good = reply(save('{"soma":72}'));
  const blocked = await chat([bad, bad, bad, good]);
  expect(blocked).toMatchObject({ code: 1, calls: 3, receipt: { mode: "obligations" } });
  expect(blocked.correction).toBeUndefined();
  expect(existsSync(file(artifact))).toBe(false);

  const stopped = reply();
  const cutoff = {
    ...stopped,
    choices: stopped.choices.map((choice) => ({ ...choice, finish_reason: "length" })),
  };
  const first = await chat([good, cutoff]);
  expect(first).toMatchObject({ code: 1, calls: 2, recovery: { status: "pending" } });
  const resume = await chat([reply(save("Não altere", "indevido"))], {
    args: ["--session", first.session_id],
    prompt: "continue",
  });
  expect(resume).toMatchObject({ code: 1, recovery: first.recovery });
  expect(resume.correction).toBeUndefined();
  expect(readFileSync(file(artifact), "utf8")).toBe('{"soma":72}');
  expect(existsSync(file("indevido"))).toBe(false);
}, 30000);

it("sinal de pausa no transporte encerra a correção sem chamada nova", async () => {
  dataSpec();
  const first = await chat([reply(save('{"soma":71}')), reply(), reply(save('{"soma":72}'))], {
    pauseAt: 2,
  });
  expect(first).toMatchObject({
    code: 1,
    calls: 2,
    correction: { reason: "paused" },
    receipt: { attempts: 1 },
  });
  const resume = await chat([reply(save('{"soma":72}'))], {
    args: ["--session", first.session_id],
    prompt: "continue",
  });
  expect(resume).toMatchObject({ code: 1, calls: 0, error: "CHAT_VERIFY_RESEND_REQUEST" });
  expect(existsSync(file(artifact))).toBe(false);
}, 30000);

it("não refaz a requisição que falhou durante a correção e mantém custo ausente desconhecido", async () => {
  dataSpec();
  const result = await chat([reply(save('{"soma":71}')), reply(), reply(save('{"soma":72}'))], {
    rejectAt: 2,
  });
  expect(result).toMatchObject({
    code: 1,
    calls: 2,
    receipt: { attempts: 1 },
    correction: {
      reason: "transport",
      action: "check-transport",
      used: { effects: 0, costMicros: null },
    },
  });
  expect(existsSync(file(artifact))).toBe(false);
}, 30000);

it("cancelamento do processo durante correção mantém o pedido descartado", async () => {
  dataSpec();
  const first = await chat([reply(save('{"soma":71}')), reply(save('{"soma":72}'))], {
    cancelAt: 2,
  });
  expect(first).toMatchObject({
    code: 1,
    calls: 2,
    correction: { reason: "cancelled" },
    receipt: { attempts: 1 },
  });
  const resume = await chat([reply(save('{"soma":72}'))], {
    args: ["--session", first.session_id],
    prompt: "continue",
  });
  expect(resume).toMatchObject({ code: 1, calls: 0, error: "CHAT_VERIFY_RESEND_REQUEST" });
  expect(existsSync(file(artifact))).toBe(false);
}, 30000);

it("preserva a pendência e o uso efetivo quando o teste composto falha após escrever", async () => {
  const literal = "printf x >> execucoes && cmp -s entrega.txt referencia.txt";
  spec({ command: literal, artifacts: ["entrega.txt"], controls: ["referencia.txt"] });
  writeFileSync(file("referencia.txt"), "ok");
  const result = await chat([reply(save("erro", "entrega.txt")), reply(run(literal)), reply()]);
  expect(readFileSync(file("execucoes"), "utf8")).toBe("x");
  expect(result).toMatchObject({
    code: 1,
    calls: 2,
    api_calls: 2,
    usage_total: { input_tokens: 20, output_tokens: 2 },
    error: "CHAT_VERIFY_COMMAND_FAILED",
    receipt: { attempts: 1, proof: null },
    recovery: { status: "pending" },
    correction: { reason: "uncertain-effect", used: { effects: 2 } },
  });
  const resumed = await chat([reply(run(literal))], {
    args: ["--session", result.session_id],
    prompt: "continue",
  });
  expect(resumed).toMatchObject({ code: 1, calls: 0, recovery: result.recovery });
  expect(readFileSync(file("execucoes"), "utf8")).toBe("x");
}, 30000);

it.each([
  ["file", { effect_limit: 1 }],
  ["file", { required_inputs: ["fonte.json"] }],
  ["command", { effect_limit: 1 }],
] as const)(
  "rejeita opção de correção fora do contrato simples (%s, %j)",
  async (kind, correctionOptions) => {
    testSpec();
    const criterion =
      kind === "file"
        ? { artifact, sha256: "0".repeat(64) }
        : { command, controls: [control], artifacts: [app] };
    spec({
      version: 1,
      obligations: [
        { id: "F", kind, required: true, criterion: { ...criterion, ...correctionOptions } },
      ],
    });
    const result = await chat([reply(run())]);
    expect(result).toMatchObject({ code: 1, calls: 0, error: "CHAT_VERIFY_INVALID_CONTRACT" });
    expect(testsObserved()).toBe("");
    expect(existsSync(file(artifact))).toBe(false);
  },
  30000,
);

describe("regressões da segunda revisão", () => {
  it.each([71, 72])(
    "barra escrita equivalente ou volta a %i antes da reserva",
    async (n) => {
      testSpec();
      const edit = (value: number) => reply(save(`export default ${String(value)};\n`, app));
      const result = await chat([reply(run()), edit(72), edit(n), reply(run())]);
      expect(result).toMatchObject({
        code: 1,
        calls: 3,
        receipt: { attempts: 1, proof: null },
        correction: { reason: "no-progress", used: { effects: 2, proposals: 0 } },
        recovery: { status: "pending" },
      });
      expect(testsObserved()).toBe("71\n");
      expect(readFileSync(file(app), "utf8")).toBe("export default 72;\n");
    },
    30000,
  );
  it("interrompe a sequência quando o próprio teste altera o artefato", async () => {
    testSpec();
    writeFileSync(
      file(control),
      "import n from './calcular.mjs';\nimport {writeFileSync} from 'node:fs';\n" +
        "if(n===71) process.exitCode=1; else writeFileSync('calcular.mjs','export default 73;\\n');\n",
    );
    const result = await chat([
      reply(run()),
      reply(save("export default 72;\n", app)),
      reply(run()),
      reply(save("export default 74;\n", app)),
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 3,
      error: "CHAT_VERIFY_ARTIFACT_CHANGED",
      receipt: { attempts: 2, proof: null },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect", action: "reconcile-effects", used: { effects: 3 } },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 73;\n");
  }, 30000);
  it("interrompe a sequência quando uma prova válida perde seu material entre chamadas", async () => {
    testSpec();
    writeFileSync(file(app), "export default 72;\n");
    const result = await chat([
      reply(run()),
      () => {
        writeFileSync(file(app), "export default 73;\n");
        return reply(save("export default 74;\n", app));
      },
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 2,
      error: "CHAT_VERIFY_ARTIFACT_CHANGED",
      receipt: { attempts: 1, proof: null },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect", action: "reconcile-effects", used: { effects: 1 } },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 73;\n");
  }, 30000);
  it("uma exceção de entrada antes do teste mantém a pendência e não abre correção", async () => {
    testSpec();
    writeFileSync(file(control), "import fs from 'node:fs'; fs.readFileSync('ausente.json');");
    const result = await chat([
      reply(run()),
      reply(save("export default 72;\n", app)),
      reply(run()),
    ]);
    expect(result).toMatchObject({
      code: 1,
      calls: 1,
      receipt: { attempts: 1, proof: null },
      recovery: { status: "pending" },
      correction: { reason: "uncertain-effect", action: "reconcile-effects", used: { effects: 1 } },
    });
    expect(readFileSync(file(app), "utf8")).toBe("export default 71;\n");
  }, 30000);
});
