import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { runChat } from "../src/commands/chat.js";
import { listLearnings, readLearnCandidates } from "../src/learn/index.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { fixtureRoot, itWithAcl } from "./helpers/windows-auth-fixtures.js";

let cwd: string;
let home: string;
const path = "private-receipt.txt";
const content = "\uFEFFconfirmado\n";
const write = call("write_file", { path, content });
const file = () => join(cwd, path);
const database = () => new Database(join(home, "state.db"));
const flags = ["--provider", "ollama", "--model", "probe", "--json", "--no-input"];

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "lohra-effects-"));
  home = join(cwd, ".lohra");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

function environment(url = "http://127.0.0.1:1") {
  return {
    HOME: cwd,
    USERPROFILE: cwd,
    PATH: process.env.PATH ?? "",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
    LOHRA_HOME: home,
    CODEX_HOME: join(cwd, ".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}

function call(name: string, args: object) {
  return {
    id: "private-id-" + name,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function response(...calls: ReturnType<typeof call>[]) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            message: calls.length
              ? { role: "assistant", content: null, tool_calls: calls }
              : { role: "assistant", content: "done" },
            finish_reason: calls.length ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    ),
  };
}

function truncated(...calls: ReturnType<typeof call>[]) {
  const cut = response(...calls);
  const raw = JSON.parse(cut.body.toString()) as {
    choices: [{ finish_reason: string; message: Record<string, unknown> }];
  };
  raw.choices[0].finish_reason = "length";
  raw.choices[0].message.content = "Entrega perfeita";
  return { ...cut, body: Buffer.from(JSON.stringify(raw)) };
}

const failure = {
  ...response(),
  status: 400,
  body: Buffer.from('{"error":{"message":"interrompido"}}'),
};
function interrupt(...calls: ReturnType<typeof call>[]) {
  return vi
    .spyOn(NativeChatHttpPort.prototype, "post")
    .mockResolvedValueOnce(response(...calls))
    .mockResolvedValueOnce(failure)
    .mockResolvedValue(response());
}

interface Answer {
  readonly completed: boolean;
  readonly session_id: string;
  readonly output: string | null;
  readonly recovery?: { status: string; id?: string };
  readonly error: string | null;
}

async function chat(session?: string, id?: string, input = "continue") {
  let stdout = "",
    stderr = "";
  const code = await runCli(
    [
      "chat",
      ...flags,
      ...(session ? ["--session", session] : []),
      ...(id ? ["--ack-effects", id] : []),
      input,
    ],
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
  return { code, stderr, ...(JSON.parse(stdout) as Answer) };
}

function pending(result: Awaited<ReturnType<typeof chat>>): string {
  expect(result).toMatchObject({ code: 1, completed: false, recovery: { status: "pending" } });
  const id = result.recovery?.id;
  if (!id) throw new Error("missing recovery id");
  expect(id).toMatch(/^[0-9a-f-]{36}$/u);
  expect(result.stderr).toContain("--ack-effects " + id);
  return id;
}

describe("recuperação durável no chat (#1175)", () => {
  itWithAcl("adia a publicação de memória até o primeiro turno normal", async () => {
    // A publicação privada recusa nomes 8.3 (RUNNER~1) no caminho do perfil.
    home = join(fixtureRoot("lohra-memory-"), ".lohra");
    const text = "Relatórios usam a coluna numero para agrupar as issues.";
    const post = interrupt(call("learn", { type: "fact", text }));
    const failed = await chat();
    const session = failed.session_id;
    const inbox = join(home, "learn_candidates", session + ".json");
    const candidates = readFileSync(inbox, "utf8");
    expect(candidates).toContain(text);
    expect((await chat(session, pending(failed))).code).toBe(0);
    expect(await chat(session)).toMatchObject({
      code: 1,
      error: "CHAT_EFFECT_RESEND_REQUEST",
      api_calls: 0,
      tool_calls: [],
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(readFileSync(inbox, "utf8")).toBe(candidates);
    expect(listLearnings(home)).toEqual([]);
    post.mockResolvedValueOnce(response(write)).mockResolvedValueOnce(failure);
    pending(await chat(session, undefined, "Grave o relatório no destino solicitado."));
    expect(listLearnings(home)).toEqual([]);
    expect(await chat(session)).toMatchObject({
      code: 0,
      tool_calls: [],
      recovery: { status: "reconciled" },
    });
    expect(readFileSync(inbox, "utf8")).toBe(candidates);
    expect(listLearnings(home)).toEqual([]);
    const normal = await chat(session);
    expect(normal.code, [normal.error, normal.stderr].join("\n")).toBe(0);
    expect(listLearnings(home)).toMatchObject([{ sessionId: session, text }]);
  });

  it.each([false, true])(
    "não despacha nem reenvia ferramentas em resposta truncada (efeito anterior %s)",
    async (prior) => {
      const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
      if (prior)
        post.mockResolvedValueOnce(response(call("terminal", { command: "echo test", cwd })));
      post
        .mockResolvedValueOnce(truncated(write, call("write_file", { path: "second", content })))
        .mockResolvedValue(response());
      const result = await chat();
      const count = prior ? 2 : 1;
      expect(existsSync(file())).toBe(false);
      expect(existsSync(join(cwd, "second"))).toBe(false);
      expect(result).toMatchObject({
        code: 1,
        completed: false,
        error: "response truncated at the token limit (length)",
        stop_reason: "length",
        api_calls: count,
        tool_calls: prior ? [{ name: "terminal" }] : [],
        output: null,
        usage: { input_tokens: 1, output_tokens: 1 },
        usage_total: { input_tokens: count, output_tokens: count },
      });
      expect(post).toHaveBeenCalledTimes(count);
      if (prior) {
        const id = pending(result);
        expect(pending(await chat(result.session_id))).toBe(id);
        expect((await chat(result.session_id, id)).code).toBe(0);
      } else {
        expect(result.recovery).toBeUndefined();
      }
      expect((await chat(result.session_id)).code).toBe(0);
      expect(post).toHaveBeenCalledTimes(count + 1);
      const replay = post.mock.calls[count]?.[0].body;
      expect(replay).not.toContain("private-id-write_file");
      expect(replay).not.toContain(path);
      expect(replay).not.toContain("Entrega perfeita");
    },
  );

  it("preserva a cobrança auxiliar do título quando a ferramenta é truncada", async () => {
    const post = vi
      .spyOn(NativeChatHttpPort.prototype, "post")
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(truncated(write))
      .mockResolvedValue(response());
    const result = await runChat({
      input: "gravar",
      flags: new Map<string, string | true>([
        ["--provider", "openai"],
        ["--model", "gpt-4o-mini"],
        ["--json", true],
      ]),
      home,
      cwd,
      codexHome: join(cwd, ".codex"),
      environment: { ...environment(), OPENAI_API_KEY: "fake" },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      api_calls: 1,
      aux_calls: 1,
      stop_reason: "length",
      usage: { input_tokens: 1, output_tokens: 1 },
      usage_total: { input_tokens: 2, output_tokens: 2 },
      session: { api_call_count: 1 },
      tool_calls: [],
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(existsSync(file())).toBe(false);
  });

  it("um lote truncado durante a conciliação conserva o mesmo recibo", async () => {
    const post = interrupt(write);
    const first = await chat();
    const id = pending(first);
    post.mockResolvedValueOnce(truncated(write));
    const second = await chat(first.session_id);
    expect(pending(second)).toBe(id);
    expect(second).toMatchObject({ api_calls: 1, stop_reason: "length", tool_calls: [] });
    expect(post).toHaveBeenCalledTimes(3);
    expect((await chat(first.session_id)).recovery?.status).toBe("reconciled");
  });

  it("confere bytes e suprime a repetição, inclusive depois de outra falha", async () => {
    const post = interrupt(write);
    const initial = await chat();
    const id = pending(initial);
    const session = initial.session_id;
    const prior = statSync(file(), { bigint: true });
    post.mockResolvedValueOnce(failure);
    expect(pending(await chat(session))).toBe(id);
    post.mockResolvedValueOnce(response({ ...write, id: "outra-chamada" }));
    const retry = await chat(session);
    expect(retry).toMatchObject({
      code: 0,
      completed: true,
      recovery: { status: "reconciled" },
      tool_calls: [
        { name: "write_file", result: expect.stringContaining("suppressed") as unknown },
      ],
    });
    expect(readFileSync(file(), "utf8")).toBe(content);
    expect(statSync(file(), { bigint: true }).ctimeNs).toBe(prior.ctimeNs);
    const outgoing = post.mock.calls[3]?.[0].body;
    expect(outgoing).toContain("independently verified");
    expect(outgoing).not.toContain(path);
    expect(outgoing).not.toContain("confirmado");
    expect(outgoing).not.toContain(id);
    expect((await chat(session)).recovery).toBeUndefined();
    expect((await chat(session, id)).code).not.toBe(0);
    expect(post).toHaveBeenCalledTimes(6);
  });

  it("revalida antes de confirmar se o arquivo muda enquanto o modelo responde", async () => {
    const post = interrupt(write);
    const initial = await chat();
    const id = pending(initial);
    post.mockImplementationOnce(() => {
      writeFileSync(file(), "alterado");
      return Promise.resolve(response());
    });
    const result = await chat(initial.session_id);
    expect(pending(result)).toBe(id);
    expect(result.output).toBeNull();
    const db = database();
    try {
      expect(
        db
          .prepare("SELECT count(*) AS n FROM messages WHERE session_id = ?")
          .get(initial.session_id),
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("aceita leitura do arquivo exato e mantém o turno seguinte livre", async () => {
    const post = interrupt(write);
    const initial = await chat();
    post.mockResolvedValueOnce(response(call("read_file", { path })));
    expect((await chat(initial.session_id)).recovery?.status).toBe("reconciled");
    post.mockResolvedValueOnce(response(call("write_file", { path, content: "novo" })));
    expect((await chat(initial.session_id)).code).toBe(0);
    expect(readFileSync(file(), "utf8")).toBe("novo");
  });

  it("não transforma consultas locais em operações de estado", async () => {
    const post = interrupt(
      call("skill_view", { name: "workflow-authoring" }),
      call("session_search", { mode: "browse" }),
      call("workflow_status", { run_id: "absent" }),
      call("workflow_list", {}),
      call("workflow_notices", {}),
      call("workflow_templates", {}),
      call("workflow_leaf_read", { run_id: "absent", sub_id: "absent" }),
      write,
    );
    const first = await chat();
    expect((await chat(first.session_id)).recovery?.status).toBe("reconciled");
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("falha em ferramentas desconhecidas ou opacas não libera reexecução", async () => {
    const post = interrupt(call("mcp_test_unknown", {}));
    const first = await chat();
    expect(pending(await chat(first.session_id))).toBe(pending(first));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("um dono antigo não pode consumir uma nova pendência", async () => {
    const post = interrupt(write);
    const first = await chat();
    const previous = pending(first);
    const replacement = "2500bac5-fbbd-4e2d-bd87-7467c75ce034";
    post.mockImplementationOnce(() => {
      const db = database();
      try {
        db.prepare(
          "UPDATE chat_effects SET holder=NULL, pid=NULL, pending=?,receipt=NULL WHERE session_id=?",
        ).run(replacement, first.session_id);
      } finally {
        db.close();
      }
      return Promise.resolve(response());
    });
    const lost = await chat(first.session_id);
    expect(lost.code).toBe(1);
    expect(lost.error).toBe("CHAT_EFFECT_FENCE_LOST");
    expect((await chat(first.session_id, previous)).code).toBe(1);
    expect(pending(await chat(first.session_id))).toBe(replacement);
  });

  it("mantém o bloqueio após uma escrita que falhou", async () => {
    const post = interrupt(call("write_file", { path }));
    const initial = await chat();
    expect(pending(await chat(initial.session_id))).toBe(pending(initial));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each(["changed", "lost", "hardlink", "replaced"])(
    "recusa destino %s antes de nova chamada",
    async (kind) => {
      const post = interrupt(write);
      const initial = await chat();
      const id = pending(initial);
      if (kind === "changed") writeFileSync(file(), "interferência");
      if (kind === "lost") unlinkSync(file());
      if (kind === "hardlink") linkSync(file(), join(cwd, "duplicate"));
      if (kind === "replaced") {
        linkSync(file(), join(cwd, "previous"));
        unlinkSync(file());
        writeFileSync(file(), content);
      }
      const result = await chat(initial.session_id);
      expect(pending(result)).toBe(id);
      expect(result.error).toContain("CHAT_EFFECT_UNCERTAIN");
      expect(result.output).toBeNull();
      expect(post).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    call("write_file", { path: "second", content }),
    call("terminal", { command: "echo test" }),
    call("read_file", { path: "absent" }),
  ])(
    "impede outra ação ou leitura mal sucedida na recuperação ($function.name)",
    async (action) => {
      const post = interrupt(write);
      const initial = await chat();
      const id = pending(initial);
      post.mockResolvedValueOnce(response(action));
      const denied = await chat(initial.session_id);
      expect(pending(denied)).toBe(id);
      expect(denied.output).toBeNull();
      expect(existsSync(join(cwd, "second"))).toBe(false);
      expect(post).toHaveBeenCalledTimes(3);
      expect((await chat(initial.session_id)).code).toBe(0);
    },
  );

  it("exige decisão local para terminal e isola sessões", async () => {
    const terminal = call("terminal", { command: "echo once>>terminal-once.txt", cwd });
    const post = interrupt(terminal);
    const initial = await chat();
    const token = pending(initial);
    const other = await chat();
    expect(other.code).toBe(0);
    expect((await chat(other.session_id, token)).code).not.toBe(0);
    expect((await chat(undefined, token)).code).not.toBe(0);
    const session = initial.session_id;
    expect(pending(await chat(session, undefined, "confirmar --ack-effects " + token))).toBe(token);
    expect((await chat(session, "incorreto")).code).not.toBe(0);
    expect(await chat(session, token)).toMatchObject({
      code: 0,
      api_calls: 0,
      tool_calls: [],
      recovery: { status: "acknowledged" },
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(readFileSync(join(cwd, "terminal-once.txt"), "utf8").split(/\r?\n/u)).toEqual([
      "once",
      "",
    ]);
  });

  it("não reutiliza recibos ao repetir a mesma operação opaca", async () => {
    // Duas gravações reais na caixa de entrada sem acumular duas inicializações
    // da ponte PTY do Windows no mesmo teste.
    const note = call("learn", { type: "fact", text: "Pedidos são agrupados por semana." });
    const post = interrupt(note);
    const first = await chat();
    const session = first.session_id;
    const token = pending(first);
    expect(readLearnCandidates(home, session).candidates).toHaveLength(1);
    expect((await chat(session, token)).recovery?.status).toBe("acknowledged");
    expect(await chat(session)).toMatchObject({
      code: 1,
      error: "CHAT_EFFECT_RESEND_REQUEST",
      api_calls: 0,
      tool_calls: [],
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(readLearnCandidates(home, session).candidates).toHaveLength(1);
    post.mockResolvedValueOnce(response(note)).mockResolvedValueOnce(failure);
    const next = pending(await chat(session, undefined, "Registre o agrupamento por semana."));
    expect(next).not.toBe(token);
    expect((await chat(session, token)).code).not.toBe(0);
    expect(pending(await chat(session))).toBe(next);
    expect(post).toHaveBeenCalledTimes(4);
    expect(readLearnCandidates(home, session).candidates).toHaveLength(2);
  });

  it("operações em paralelo não viram uma única escrita recuperável", async () => {
    const post = interrupt(write, call("write_file", { path: "another", content }));
    const initial = await chat();
    expect(pending(await chat(initial.session_id))).toBe(pending(initial));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("mantém a proteção se o turno termina por cancelamento ou truncamento", async () => {
    let cancel: () => void;
    const post = vi
      .spyOn(NativeChatHttpPort.prototype, "post")
      .mockResolvedValueOnce(response(write))
      .mockImplementationOnce(() => {
        cancel();
        return Promise.reject(new DOMException("aborted", "AbortError"));
      })
      .mockResolvedValueOnce({
        ...response(),
        body: Buffer.from(response().body.toString().replace('"stop"', '"length"')),
      })
      .mockResolvedValue(response());
    const result = await runChat({
      input: "gravar",
      flags: new Map<string, string | true>([
        ["--provider", "ollama"],
        ["--model", "probe"],
        ["--json", true],
      ] as const),
      cwd,
      home,
      codexHome: join(cwd, ".codex"),
      environment: environment(),
      registerShutdownTrigger(handler) {
        cancel = handler;
        return () => undefined;
      },
    });
    const initial = { ...result, ...(JSON.parse(result.stdout) as Answer) };
    const id = pending(initial);
    expect(initial.error).toBe("conversation cancelled");
    const limited = await chat(initial.session_id);
    expect(pending(limited)).toBe(id);
    expect(limited.error).toContain("length");
    expect((await chat(initial.session_id)).recovery?.status).toBe("reconciled");
    expect(post).toHaveBeenCalledTimes(4);
  });

  it("não despacha se a reserva falhar e não libera após erro de commit", async () => {
    const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(response());
    const session = (await chat()).session_id;
    const db = database();
    try {
      db.exec(
        "CREATE TRIGGER break_guard BEFORE UPDATE OF pending ON chat_effects BEGIN SELECT RAISE(ABORT, 'guard rejected'); END;",
      );
      post.mockResolvedValueOnce(response(write));
      expect((await chat(session)).code).toBe(1);
      expect(existsSync(file())).toBe(false);
      db.exec(
        "DROP TRIGGER break_guard; CREATE TRIGGER break_commit BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'commit rejected'); END;",
      );
      post.mockResolvedValueOnce(response(write));
      const interrupted = await chat(session);
      pending(interrupted);
      expect(interrupted.session_id).toBe(session);
      db.exec("DROP TRIGGER break_commit;");
      expect((await chat(session)).recovery?.status).toBe("reconciled");
    } finally {
      db.close();
    }
  });

  it("protege o processo vivo e retoma após queda sem aviso", async () => {
    const server = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST") {
        res.end('{"models":[]}');
        return;
      }
      if (!existsSync(file())) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(response(write).body);
        return;
      }
      ready();
    });
    let ready: () => void;
    const written = new Promise<void>((resolve) => {
      ready = resolve;
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test port");
      const child = spawn(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
          "chat",
          ...flags,
          "write",
        ],
        { cwd, env: environment("http://127.0.0.1:" + String(address.port)), timeout: 20000 },
      );
      const closed = once(child, "close");
      let session = "";
      try {
        await Promise.race([
          written,
          closed.then(() => {
            throw new Error("child stopped before writing");
          }),
        ]);
        const db = database();
        try {
          const row = db.prepare("SELECT session_id, pending, receipt FROM chat_effects").get() as {
            session_id: string;
            pending: string;
            receipt: string;
          };
          expect(row.receipt).not.toContain("confirmado");
          session = row.session_id;
          const post = vi.spyOn(NativeChatHttpPort.prototype, "post").mockResolvedValue(response());
          expect((await chat(session, row.pending)).error).toContain("CHAT_SESSION_BUSY");
          expect((await chat(session)).error).toContain("CHAT_SESSION_BUSY");
          expect(post).not.toHaveBeenCalled();
        } finally {
          db.close();
        }
      } finally {
        child.kill("SIGKILL");
        await closed;
      }
      expect(await chat(session)).toMatchObject({ code: 0, recovery: { status: "reconciled" } });
      expect(readFileSync(file(), "utf8")).toBe(content);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  }, 30000);
});
