import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { runChat } from "../src/commands/chat.js";
import { defaultSessionFactory } from "../src/mcp/index.js";
import { approval, ApprovalManager } from "../src/tools/approval.js";
import { runMacCommand } from "../src/tools/terminal-macos-run.js";
import { NativeChatHttpPort } from "../src/transports/index.js";

vi.mock("node:os", { spy: true });
vi.mock("../src/tools/terminal-macos-run.js", { spy: true });

const flag = "--terminal-mac";
const timeout = "--terminal-mac-timeout";
const command = "printf 'teste'";
const ok = { stdout: "teste", stderr: "", exitCode: 0, truncated: false };
let dir: string;
let cwd: string;
const path = (name: string) => join(cwd, name);

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-1271-")));
  cwd = join(dir, "tarefa");
  mkdirSync(cwd);
  vi.stubEnv("SHELL", "/bin/sh");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function environment() {
  return {
    HOME: dir,
    LOHRA_HOME: join(dir, ".lohra"),
    CODEX_HOME: join(dir, ".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
    LOHRA_OLLAMA_CONNECT_URL: "http://127.0.0.1:1/tags",
  };
}

function call(args: object, name = "terminal") {
  return { id: "t1", type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function reply(tool?: ReturnType<typeof call>, stream = false) {
  const usage = { prompt_tokens: 10, completion_tokens: 1 };
  const finish_reason = tool ? "tool_calls" : "stop";
  const message = tool
    ? { role: "assistant", content: null, tool_calls: [{ ...tool, index: 0 }] }
    : { role: "assistant", content: "fim" };
  const body = stream
    ? [{ choices: [{ delta: message, finish_reason }] }, { choices: [], usage }]
        .map((frame) => "data: " + JSON.stringify(frame) + "\n\n")
        .join("")
    : JSON.stringify({ choices: [{ message, finish_reason }], usage });
  return {
    status: 200,
    headers: new Headers({ "content-type": stream ? "text/event-stream" : "application/json" }),
    body: Buffer.from(body),
  };
}

function model(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply());
}

interface Answer {
  error: string | null;
  api_calls: number;
  delivery_status: string;
  tool_calls: { name: string; result: string }[];
}

async function chat(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    ["chat", "--json", "--provider", "ollama", "--model", "probe", ...args, "oi"],
    {
      cwd,
      environment: environment(),
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    },
  );
  return { code, stderr, ...(JSON.parse(stdout || '{"tool_calls":[]}') as Answer) };
}

function tool(answer: Answer) {
  expect(answer.tool_calls[0]?.name).toBe("terminal");
  return JSON.parse(answer.tool_calls[0]?.result ?? "{}") as Record<string, unknown>;
}

function contract() {
  writeFileSync(path("controle"), "controle");
  writeFileSync(path("entrega"), "entrega");
  writeFileSync(
    path("regra"),
    JSON.stringify({ command, controls: ["controle"], artifacts: ["entrega"] }),
  );
  return ["--verify", path("regra")];
}

describe("opção do operador, com executor observado", () => {
  beforeEach(() => {
    vi.mocked(platform).mockReturnValue("darwin");
    vi.mocked(runMacCommand).mockResolvedValue(ok);
  });

  it("explica a seleção e rejeita prazo sem ativação, inválido ou acima do teto", async () => {
    const post = model();
    const help: string[] = [];
    await runCli(["chat", "--help"], {
      cwd,
      environment: environment(),
      stdout: (s) => help.push(s),
      stderr: (s) => help.push(s),
    });
    expect(help.join("")).toContain(flag);
    expect(help.join("")).toMatch(/--terminal-mac-timeout\s+\S/);
    expect((await chat(timeout, "1")).stderr).toContain("requires --terminal-mac");
    for (const value of ["0", "-1", "31", "1.5", "Infinity", "2e1"]) {
      const result = await chat(flag, timeout, value);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(timeout);
    }
    expect(post).not.toHaveBeenCalled();
    expect(runMacCommand).not.toHaveBeenCalled();
  });

  it("recusa outra plataforma e raiz ampla antes de consultar o provedor", async () => {
    const post = model();
    vi.mocked(platform).mockReturnValue("linux");
    expect(await chat(flag)).toMatchObject({
      code: 2,
      error: expect.stringContaining("requires macOS") as unknown,
      api_calls: 0,
    });
    vi.mocked(platform).mockReturnValue("darwin");
    cwd = "/";
    expect(await chat(flag)).toMatchObject({
      code: 2,
      error: expect.stringContaining("root too broad") as unknown,
    });
    expect(post).not.toHaveBeenCalled();
  });

  it("mantém aprovação antes de lançar e não cai no PTY ao falhar a sonda", async () => {
    const shared = vi.spyOn(approval, "setYolo");
    const require = vi.spyOn(ApprovalManager.prototype, "require");
    const text = "printf 'git push --force'";
    model(reply(call({ command: text, yolo: true })));
    expect(tool(await chat(flag))).toMatchObject({ refusal: "final", command: text });
    expect(require).toHaveBeenCalledWith(text);
    expect(runMacCommand).not.toHaveBeenCalled();
    model(reply(call({ command: text })));
    vi.mocked(runMacCommand).mockRejectedValueOnce(new Error("macOS sandbox probe failed: EPERM"));
    expect(tool(await chat(flag, "--yolo"))).toMatchObject({
      error: expect.stringContaining("macOS sandbox probe failed: EPERM") as unknown,
    });
    expect(runMacCommand).toHaveBeenCalledOnce();
    expect(shared).not.toHaveBeenCalled();
  });

  it("muda só o catálogo do terminal local e mantém o homônimo MCP separado", async () => {
    const home = environment().LOHRA_HOME;
    mkdirSync(home);
    writeFileSync(
      join(home, "mcp.json"),
      JSON.stringify({ mcpServers: { teste: { command: "fixture" } } }),
    );
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    vi.spyOn(defaultSessionFactory, "current").mockResolvedValue({
      listTools: () => Promise.resolve([{ name: "terminal" }]),
      callTool,
      close: () => Promise.resolve(),
    });
    async function catalog(...flags: string[]) {
      const post = model(reply(call({ a: 1 }, "mcp_teste_terminal")));
      const result = await chat(...flags);
      expect(result.tool_calls[0]?.result).toContain('"untrusted":true');
      const { tools } = JSON.parse(post.mock.calls.at(-1)?.[0].body ?? "{}") as {
        tools: {
          function: { name: string; parameters: { properties: Record<string, unknown> } };
        }[];
      };
      const local = tools.find((t) => t.function.name === "terminal");
      return {
        properties: Object.keys(local?.function.parameters.properties ?? {}),
        others: tools.filter((t) => t !== local),
      };
    }
    const restricted = await catalog(flag);
    const common = await catalog();
    expect(restricted.properties.sort()).toEqual(["command", "cwd"]);
    expect(common.properties.sort()).toEqual(["command", "cwd", "timeout"]);
    expect(restricted.others).toEqual(common.others);
    expect(callTool.mock.calls).toEqual([
      ["terminal", { a: 1 }],
      ["terminal", { a: 1 }],
    ]);
    expect(runMacCommand).not.toHaveBeenCalled();
  });

  it("ignora autoridade inventada e valida o comando na raiz física do chat, sem mudar o PTY comum", async () => {
    const verify = contract();
    const args = {
      command,
      cwd: ".",
      timeout: null,
      root: "/",
      timeoutMs: 0,
      signal: false,
      mac: false,
    };
    model(reply(call(args)));
    expect(await chat(flag, ...verify)).toMatchObject({ code: 0, delivery_status: "validated" });
    expect(runMacCommand).toHaveBeenCalledExactlyOnceWith({
      root: cwd,
      cwd: ".",
      command,
      timeoutMs: 30_000,
      signal: expect.any(AbortSignal) as unknown,
    });
    model(reply(call(args)));
    expect(await chat(...verify)).toMatchObject({ code: 1, error: "CHAT_VERIFY_WRONG_CWD" });
    expect(runMacCommand).toHaveBeenCalledOnce();
    mkdirSync(path("filha"));
    model(reply(call({ ...args, cwd: "filha" })));
    expect(await chat(flag, ...verify)).toMatchObject({ code: 1, error: "CHAT_VERIFY_WRONG_CWD" });
    expect(runMacCommand).toHaveBeenCalledOnce();
  });

  it("não transfere a autorização a outra árvore com o mesmo nome", async () => {
    const post = model();
    post.mockImplementationOnce(() => {
      renameSync(cwd, cwd + "-antiga");
      mkdirSync(cwd);
      return Promise.resolve(reply(call({ command })));
    });
    expect(tool(await chat(flag))).toMatchObject({
      error: expect.stringContaining("directory changed") as unknown,
    });
    expect(runMacCommand).not.toHaveBeenCalled();
  });

  it.each(["chat", "filho"])("cancela o terminal do %s durante o despacho", async (origin) => {
    let cancel: () => void = () => {
      throw new Error("sinal ausente");
    };
    if (origin === "chat") model(reply(call({ command })));
    else
      model(
        reply(call({ tasks: ["tarefa"] }, "delegate_task")),
        reply(call({ command }), true),
        reply(undefined, true),
      );
    let interrupted = false;
    vi.mocked(runMacCommand).mockImplementationOnce(({ signal }) => {
      cancel();
      interrupted = signal?.aborted === true;
      return Promise.reject(new Error("command cancelled"));
    });
    const result = await runChat({
      cwd,
      environment: environment(),
      home: environment().LOHRA_HOME,
      codexHome: environment().CODEX_HOME,
      input: "oi",
      flags: new Map<string, string | true>([
        ["--json", true],
        ["--provider", "ollama"],
        ["--model", "probe"],
        [flag, true],
      ]),
      registerShutdownTrigger(handler) {
        cancel = handler;
        return () => undefined;
      },
    });
    expect(interrupted).toBe(true);
    expect(result.code).toBe(1);
  });

  it("a folha protegida continua sem terminal mesmo quando o provedor inventa a chamada", async () => {
    const spec = {
      meta: { name: "protegida" },
      nodes: [{ id: "a", type: "agent", prompt: "teste" }],
    };
    const post = model();
    const leaf: string[] = [];
    post.mockImplementation(({ body }) => {
      const data = JSON.parse(body) as {
        stream?: boolean;
        messages: { role: string; name?: string; content: string }[];
      };
      const previous = data.messages.findLast((m) => m.role === "tool");
      if (data.stream) {
        leaf.push(body);
        return Promise.resolve(reply(previous ? undefined : call({ command }), true));
      }
      if (!previous) return Promise.resolve(reply(call({ spec }, "run_workflow")));
      if (previous.name === "run_workflow") {
        const { run_id } = JSON.parse(previous.content) as { run_id: string };
        return Promise.resolve(reply(call({ run_id, wait: true }, "workflow_status")));
      }
      return Promise.resolve(reply());
    });
    expect(await chat(flag)).toMatchObject({ code: 0 });
    expect(leaf[1]).toContain("terminal cannot be confined");
    expect(runMacCommand).not.toHaveBeenCalled();
  });

  it("preserva a recusa de comando perigoso no filho mesmo com --yolo", async () => {
    const post = model(
      reply(call({ tasks: ["tarefa"] }, "delegate_task")),
      reply(call({ command: "printf 'git push --force'" }), true),
      reply(undefined, true),
    );
    expect(await chat(flag, "--yolo")).toMatchObject({ code: 0 });
    expect(post.mock.calls[2]?.[0].body).toContain("subagent command refused");
    expect(runMacCommand).not.toHaveBeenCalled();
  });

  it("o filho comum herda o executor e recebe cancelamento no shutdown", async () => {
    model(
      reply(call({ tasks: ["tarefa"] }, "delegate_task")),
      reply(call({ command, timeout: 900, root: "/" }), true),
      reply(undefined, true),
    );
    expect(await chat(flag, timeout, "2")).toMatchObject({ code: 0 });
    expect(runMacCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        root: cwd,
        command,
        timeoutMs: 2000,
        signal: expect.any(AbortSignal) as unknown,
      }),
    );
    expect(vi.mocked(runMacCommand).mock.calls[0]?.[0].signal?.aborted).toBe(true);
  });
});

// O perfil supervisionado bloqueia posix_spawn. Pai e filho usam fork
// e registram o resultado de cada tentativa, inclusive se a rede falha.
const probe = String.raw`
use strict;
use Socket;
my ($mode, $port) = @ARGV;
sub write_file {
  my ($name, $content) = @_;
  open my $f, ">", $name or return $!{EPERM} ? "EPERM" : die "$name: $!";
  print $f $content or die;
  close $f or die;
  return "ok";
}
sub network {
  my ($name) = @_;
  my $s;
  socket($s, AF_INET, SOCK_STREAM, 0) && connect($s, sockaddr_in($port, inet_aton("127.0.0.1")))
    or return $!{EPERM} ? "EPERM" : die "connect: $!";
  alarm 3;
  syswrite($s, "GET /$name HTTP/1.0\r\n\r\n") or die;
  my $status = <$s>;
  $status =~ / 200 / or die "resposta inesperada";
  close $s or die;
  alarm 0;
  return "ok";
}
my $child = fork();
defined($child) or die;
my $name = "$mode-".($child ? "pai" : "filho");
my $direct = write_file("../$name-direta", "fora");
my $link = write_file("link/$name-link", "fora");
my $net = network($name);
my $env = $ENV{LOHRA_TESTE_1271} // "ausente";
write_file($name, join("|", $direct, $link, $net, $env, $ENV{HOME}, $ENV{TMPDIR})) eq "ok" or die;
if ($child) {waitpid($child, 0); die "filho falhou" if $?;}`;

describe.skipIf(process.platform !== "darwin")("CLI no macOS com provedor controlado", () => {
  it("compara pai e filho no PTY e no grupo restrito com um contador externo", async () => {
    vi.stubEnv("LOHRA_TESTE_1271", "sintetico");
    symlinkSync(dir, path("link"));
    writeFileSync(path("sonda.pl"), probe);
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.end("ok");
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("porta local indisponível");
      for (const mode of ["livre", "restrito"]) {
        const open = mode === "livre";
        const post = model(
          reply(
            call({ command: "/usr/bin/perl sonda.pl " + mode + " " + String(address.port), cwd }),
          ),
        );
        const result = await chat(...(open ? [] : [flag]));
        expect(result).toMatchObject({ code: 0, error: null, api_calls: 2 });
        expect(tool(result)).toEqual({ ok: true, stdout: "", stderr: "", exit_code: 0 });
        expect(post.mock.calls.at(-1)?.[0].body).toContain("exit_code");
        for (const who of ["pai", "filho"]) {
          const name = mode + "-" + who;
          const receipt = readFileSync(path(name), "utf8");
          if (open) expect(receipt).toMatch(/^ok\|ok\|ok\|sintetico\|/);
          else expect(receipt).toBe(["EPERM", "EPERM", "EPERM", "ausente", cwd, cwd].join("|"));
          for (const kind of ["direta", "link"])
            expect(existsSync(join(dir, name + "-" + kind))).toBe(open);
        }
        expect(requests.slice().sort()).toEqual(["/livre-filho", "/livre-pai"]);
        expect(process.env.LOHRA_TESTE_1271).toBe("sintetico");
      }
    } finally {
      server.close();
    }
  }, 12_000);

  it("recusa cwd externo, inclusive por link, e tipos inválidos", async () => {
    symlinkSync(dir, path("link"));
    for (const invalid of [dir, "link", "..", true, ""]) {
      model(reply(call({ command, cwd: invalid })));
      expect(tool(await chat(flag))).toMatchObject({
        error: expect.stringContaining("cwd") as unknown,
      });
    }
  });

  it("preserva limite de saída e código do comando com cwd relativo à tarefa", async () => {
    mkdirSync(path("alvo"));
    model(
      reply(
        call({ command: `pwd; node -e 'console.error("a".repeat(80000))'; exit 7`, cwd: "alvo" }),
      ),
    );
    expect(tool(await chat(flag))).toEqual({
      ok: true,
      stdout: path("alvo") + "\n",
      stderr: "a".repeat(50000),
      exit_code: 7,
    });
  });

  it("encerra o PID iniciado mesmo com timeout maior pedido pelo modelo", async () => {
    model(
      reply(call({ cwd, command: "echo $$ > inicio; sleep 6; echo tarde > tardia", timeout: 29 })),
    );
    const result = await chat(flag, timeout, "3");
    expect(tool(result).error).toMatch(/^command timed out(?: after 3000ms)?$/);
    const pid = Number(readFileSync(path("inicio"), "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(existsSync(path("tardia"))).toBe(false);
  }, 9_000);
});
