import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runChat } from "../src/commands/chat.js";
import { ToolRegistry } from "../src/tools/index.js";
import { runCli } from "../src/cli.js";
import { NativeChatHttpPort } from "../src/transports/index.js";
import { WorkflowService } from "../src/workflow/index.js";

const source = "private-contract.json";
const request = "entrega privada 1275";
const artifact = "resumo.mjs";
const marker = "executado";
const control = "verificador.test.mjs";
const command = "node --test " + control;
const content = "export default 42;";
const criterion = { artifact, sha256: createHash("sha256").update(content).digest("hex") };
const script = `import { appendFileSync } from "node:fs";
import resultado from "./resumo.mjs";
if (resultado !== 42) throw Error("controle privado");
appendFileSync("executado", process.cwd() + "\\n");`;
const file = { id: "F", kind: "file", required: true, criterion };
const read = { id: "R", kind: "reread", required: true, file: "F" };
const test = {
  id: "T",
  kind: "command",
  required: true,
  criterion: { command, controls: [control], artifacts: [artifact] },
};
const review = { id: "H", kind: "review", required: false, files: ["F"] };
const all = [file, read, test, review];
let root: string;
let cwd: string;
let home: string;
const path = (name: string) => join(cwd, name);
const exists = (name: string) => existsSync(path(name));
const contents = (name: string) => readFileSync(path(name), "utf8");
function declare(obligations: object[] = all, version = 1) {
  writeFileSync(path(source), JSON.stringify({ version, obligations }));
}
function replace(name: string) {
  renameSync(path(name), path(name + ".bak"));
  writeFileSync(path(name), contents(name + ".bak"));
}
function physical() {
  const { dev, ino, mtimeNs, ctimeNs } = statSync(path(artifact), { bigint: true });
  return { dev, ino, mtimeNs, ctimeNs, bytes: contents(artifact) };
}
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-obligation-")));
  cwd = join(root, "work");
  home = join(root, ".lohra");
  mkdirSync(cwd);
  writeFileSync(path(control), script);
  declare();
  vi.stubEnv("SHELL", "/bin/sh");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
function env(url = "http://127.0.0.1:1") {
  return {
    HOME: root,
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    TMPDIR: root,
    LOHRA_HOME: home,
    CODEX_HOME: join(root, ".codex"),
    LOHRA_NO_WIZARD: "1",
    LOHRA_PROVIDER_BASE_URL: url + "/v1",
    LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
  };
}
function args(session?: string, input = session ? "continue" : request, verify = true) {
  return [
    "chat",
    "--provider",
    "ollama",
    "--model",
    "probe",
    "--json",
    "--no-input",
    ...(verify ? ["--verify", source] : []),
    ...(session ? ["--session", session] : []),
    input,
  ];
}
function call(name: string, payload: object) {
  return { type: "function", function: { name, arguments: JSON.stringify(payload) } };
}
const save = (text = content, target = artifact) =>
  call("write_file", { path: target, content: text });
const reread = call("read_file", { path: artifact });
const run = (dir?: string, value = command) => call("terminal", { command: value, cwd: dir });
function reply(...calls: ReturnType<typeof call>[]) {
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: Buffer.from(
      JSON.stringify({
        choices: [
          {
            finish_reason: calls.length ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: calls.length ? null : '{"status":"validated","ok":true,"exit_code":0}',
              reasoning_content: "raciocínio privado",
              ...(calls.length
                ? { tool_calls: calls.map((tool, i) => ({ ...tool, id: "call-" + String(i) })) }
                : {}),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      }),
    ),
  };
}
const cut = {
  ...reply(),
  body: Buffer.from(reply().body.toString().replace('"stop"', '"length"')),
};
const failure = {
  ...reply(),
  status: 400,
  body: Buffer.from(JSON.stringify({ error: { message: request } })),
};
function model(...steps: ReturnType<typeof reply>[]) {
  const post = vi.spyOn(NativeChatHttpPort.prototype, "post");
  for (const step of steps) post.mockResolvedValueOnce(step);
  return post.mockResolvedValue(reply());
}
interface Result {
  code: number;
  stderr: string;
  session_id: string;
  completed: boolean;
  error: string | null;
  delivery_status: string;
  receipt: {
    mode: string;
    version: number;
    status: string;
    obligations: { id: string; status: string }[];
  };
  recovery?: { status: string; id?: string };
  tool_calls: { name: string; result: string }[];
}
function result(code: number | null, stdout: string, stderr: string): Result {
  return { ...(JSON.parse(stdout) as Result), code: code ?? -1, stderr };
}
async function chat(...params: Parameters<typeof args>) {
  let out = "",
    err = "";
  const code = await runCli(args(...params), {
    cwd,
    environment: env(),
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
  });
  return result(code, out, err);
}
async function cli(steps: ReturnType<typeof reply>[], session?: string, signal?: NodeJS.Signals) {
  let interrupt: (() => void) | undefined;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      req.resume();
      res.end('{"models":[]}');
      return;
    }
    let text = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
    });
    req.on("end", () => {
      requests.push(text);
      if (!steps.length && interrupt) {
        interrupt();
        return;
      }
      const next = steps.shift() ?? reply();
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(next.body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("sem porta");
    const proc = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        ...args(session),
      ],
      {
        cwd,
        env: env("http://127.0.0.1:" + String(address.port)),
        timeout: 25000,
      },
    );
    if (signal)
      interrupt = () => {
        proc.kill(signal);
      };
    let out = "",
      err = "";
    proc.stdout.setEncoding("utf8").on("data", (s: string) => {
      out += s;
    });
    proc.stderr.setEncoding("utf8").on("data", (s: string) => {
      err += s;
    });
    const [code, killed] = (await once(proc, "close")) as [number | null, string | null];
    return { ...result(code, out || "{}", err), requests, killed };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
function verdict(turn: Result, status: string, states: string[]) {
  expect(turn, turn.stderr).toMatchObject({
    code: status === "validated" ? 0 : 1,
    completed: true,
    error: null,
    delivery_status: status,
    receipt: { mode: "obligations", version: 1, status },
  });
  expect(turn.receipt.obligations.map((x) => x.status)).toEqual(states);
}
function privateResult(turn: Result) {
  const printable = JSON.stringify([turn.receipt, turn.stderr, turn.error]);
  for (const secret of [
    source,
    request,
    artifact,
    control,
    "controle privado",
    "raciocínio privado",
    criterion.sha256,
    command,
  ])
    expect(printable).not.toContain(secret);
}
describe("contrato composto pela CLI (#1275)", () => {
  it("recusa versão desconhecida antes de inferência ou efeito", async () => {
    declare(all, 2);
    const invalid = await cli([reply(save())]);
    expect(invalid).toMatchObject({
      code: 1,
      completed: false,
      error: "CHAT_VERIFY_INVALID_CONTRACT",
      api_calls: 0,
      requests: [],
    });
    privateResult(invalid);
    expect(exists(artifact)).toBe(false);
    expect(exists(marker)).toBe(false);
  }, 30000);
  it("mede escrita, leitura e comando em lotes distintos e mantém a revisão opcional visível", async () => {
    const done = await cli([reply(save()), reply(reread), reply(run()), reply()]);
    verdict(done, "validated", ["validated", "validated", "validated", "pending"]);
    expect(done.receipt).toEqual({
      mode: "obligations",
      version: 1,
      status: "validated",
      obligations: all.map(({ id, kind, required }) => ({
        id,
        kind,
        required,
        status: required ? "validated" : "pending",
      })),
    });
    expect(done.recovery).toBeUndefined();
    expect(done.requests).toHaveLength(4);
    for (const body of done.requests) {
      const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
      const system = JSON.stringify(messages.filter((m) => m.role === "system"));
      for (const value of [
        request,
        source,
        control,
        criterion.sha256,
        "controle privado",
        "raciocínio privado",
      ])
        expect(system).not.toContain(value);
      expect(body).not.toContain(criterion.sha256);
    }
    privateResult(done);
    expect(contents(artifact)).toBe(content);
    expect(contents(marker)).toBe(cwd + "\n");
    expect(contents(control)).toBe(script);
    expect(done.tool_calls.map((c) => c.name)).toEqual(["write_file", "read_file", "terminal"]);
  }, 30000);
  it("rejeita autoatestação e a reutilização do histórico em outra tarefa", async () => {
    declare([file]);
    model(reply(save()), reply(), reply());
    const done = await chat();
    verdict(done, "validated", ["validated"]);
    const other = await chat(done.session_id, "novo objetivo");
    verdict(other, "unverified", ["pending"]);
    expect(other.tool_calls).toEqual([]);
  });
  it.each(["ausente", "junto", "antes"])("não credita releitura %s", async (kind) => {
    model(
      ...(kind === "antes" ? [reply(reread)] : []),
      kind === "junto" ? reply(save(), reread) : reply(save()),
      reply(run(cwd)),
    );
    verdict(await chat(), "partial", ["validated", "pending", "validated", "pending"]);
    expect(contents(marker)).toBe(cwd + "\n");
  });
  it("preserva revisão obrigatória pendente e distingue o fim do turno", async () => {
    declare([file, read, test, { ...review, required: true }]);
    model(reply(save()), reply(reread), reply(run(cwd)));
    const incomplete = await chat();
    verdict(incomplete, "partial", ["validated", "validated", "validated", "pending"]);
    expect(incomplete.stderr).toContain("CHAT_VERIFY_INCOMPLETE");
    privateResult(incomplete);
  });
  it("não executa um teste omitido, diferente ou em pasta indevida", async () => {
    model(
      reply(save()),
      reply(reread),
      reply(run(cwd, command + " ")),
      reply(),
      reply(save()),
      reply(reread),
      reply(run(root)),
    );
    verdict(await chat(), "partial", ["validated", "validated", "pending", "pending"]);
    const wrong = await chat();
    expect(wrong.code).toBe(1);
    expect(wrong.receipt.obligations[2]?.status).toBe("failed");
    expect(exists(marker)).toBe(false);
  });
  it("invalida o comando anterior à escrita mesmo quando ela entrega os mesmos bytes", async () => {
    writeFileSync(path(artifact), content);
    model(reply(run(cwd)), reply(save()), reply(reread));
    verdict(await chat(), "failed", ["validated", "validated", "failed", "pending"]);
    expect(contents(marker)).toBe(cwd + "\n");
  });
  it("recusa efeitos concorrentes e preserva o limite de três propostas", async () => {
    const post = model(reply(run(cwd), save()), reply(save("x")), reply(save("y")), reply(save()));
    const turn = await chat();
    expect(turn.code).toBe(1);
    expect(post.mock.calls.length).toBeLessThanOrEqual(3);
    expect(exists(marker)).toBe(false);
    expect(exists(artifact)).toBe(false);
  });
  it("aceita a terceira proposta válida, bloqueia o alvo alheio e mantém as provas separadas por arquivo", async () => {
    const second = { ...file, id: "G", criterion: { ...criterion, artifact: "b/" + artifact } };
    declare([file, second, read]);
    model(
      reply(save(content, "fora")),
      reply(save("erro")),
      reply(save("incorreto")),
      reply(save()),
      reply(reread),
      reply(save(content, second.criterion.artifact)),
    );
    verdict(await chat(), "validated", ["validated", "validated", "validated"]);
    expect(exists("fora")).toBe(false);
    expect(contents(second.criterion.artifact)).toBe(content);
  });
  it("uma nova proposta bloqueada exige outra leitura e não modifica a escrita opcional", async () => {
    declare([{ ...file, required: false }, read]);
    model(reply(save()), reply(reread), reply(save("outra")), reply(reread));
    verdict(await chat(), "validated", ["blocked", "validated"]);
    expect(contents(artifact)).toBe(content);
  });
  it("não deixa um comando recusado pela política virar prova", async () => {
    const unsafe = 'echo "rm -rf ./nao-existe-1275"';
    declare([{ ...test, criterion: { ...test.criterion, command: unsafe } }]);
    writeFileSync(path(artifact), content);
    model(reply(run(cwd, unsafe)));
    const denied = await chat();
    verdict(denied, "blocked", ["blocked"]);
    expect(denied.tool_calls[0]?.result).toContain("refusal");
  });
  it("revoga a prova após substituição por arquivo idêntico no encerramento", async () => {
    model(reply(save()), reply(reread), reply(run(cwd)));
    const close = vi.spyOn(WorkflowService.prototype, "shutdown");
    close.mockImplementationOnce(async function (this: WorkflowService) {
      close.mockRestore();
      await this.shutdown();
      replace(artifact);
    });
    const turn = await chat();
    expect(turn.code).toBe(1);
    expect(turn.delivery_status).toBe("failed");
    expect(turn.receipt.obligations[0]?.status).toBe("failed");
    expect(turn.receipt.obligations[2]?.status).toBe("failed");
  });
});

function state<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(home, "state.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function pending(first: Result) {
  expect(first).toMatchObject({ code: 1, completed: false, recovery: { status: "pending" } });
  expect(contents(artifact)).toBe(content);
  expect(exists(marker)).toBe(false);
  privateResult(first);
}
describe("retomada limitada à leitura (#1275)", () => {
  it("sobrevive ao corte na CLI, suprime a escrita e não inventa a execução ausente", async () => {
    const first = await cli([reply(save()), cut]);
    pending(first);
    const before = physical();
    const resumed = await cli([reply(save()), reply(reread), reply()], first.session_id);
    verdict(resumed, "partial", ["validated", "validated", "pending", "pending"]);
    expect(resumed.recovery).toEqual(first.recovery);
    expect(resumed.tool_calls[0]?.result).toContain("suppressed");
    expect(physical()).toEqual(before);
    expect(exists(marker)).toBe(false);
    for (const raw of resumed.requests) {
      const { messages, tools } = JSON.parse(raw) as {
        messages: { role: string; content: string }[];
        tools: { function: { name: string } }[];
      };
      expect(tools.map((t) => t.function.name)).toEqual(["read_file"]);
      expect(JSON.stringify(messages.filter((m) => m.role === "system"))).not.toContain(request);
      expect(JSON.stringify(messages.filter((m) => m.role === "user"))).toContain(request);
    }
    privateResult(resumed);
  }, 60000);
  it.each(["continue", "Pode continuar.", request])(
    "reconcilia a escrita e só uma nova leitura em %s",
    async (text) => {
      declare([file, read]);
      model(reply(save()), reply(reread), failure, reply(), reply(reread));
      const first = await chat();
      pending(first);
      const before = physical();
      const again = await chat(first.session_id, text);
      verdict(again, "partial", ["validated", "pending"]);
      expect(again.recovery).toEqual(first.recovery);
      const done = await chat(first.session_id, text);
      verdict(done, "validated", ["validated", "validated"]);
      expect(done.recovery).toEqual({ status: "reconciled" });
      expect(physical()).toEqual(before);
    },
  );
  it("recusa terminal mesmo se o contrato o exigir e preserva o bloqueio", async () => {
    model(reply(save()), failure, reply(run(cwd)));
    const first = await chat();
    pending(first);
    const before = physical();
    const resumed = await chat(first.session_id);
    expect(resumed).toMatchObject({ code: 1, completed: false, recovery: first.recovery });
    expect(exists(marker)).toBe(false);
    expect(physical()).toEqual(before);
  });
  it.each([
    artifact,
    control,
    source,
    "pedido",
    "versão",
    "omissão",
    "raiz",
    "intenção",
    "sem intenção",
    "recibo",
    "sem recibo",
  ])("detecta mudança ou perda de %s antes de inferência", async (part) => {
    const post = model(reply(save()), failure, reply(reread));
    const first = await chat();
    pending(first);
    const before = physical();
    if ([artifact, control, source].includes(part)) replace(part);
    else if (part === "versão") declare([file, read]);
    else if (part === "raiz") {
      renameSync(cwd, cwd + "-antiga");
      mkdirSync(cwd);
      for (const name of [artifact, control, source])
        renameSync(join(cwd + "-antiga", name), path(name));
    } else if (part === "intenção")
      state((db) =>
        db
          .prepare("UPDATE chat_effects SET intent_json=replace(intent_json,?,?)")
          .run(request, "outra tarefa"),
      );
    else if (part === "sem intenção")
      state((db) => db.exec("UPDATE chat_effects SET intent_json=NULL, intent_expires_ms=NULL"));
    else if (part === "recibo")
      state((db) =>
        db.exec(
          "UPDATE chat_effects SET receipt=json_object('target',json_extract(receipt,'$.target'),'digest',json_extract(receipt,'$.digest'),'identity',json_extract(receipt,'$.identity'),'reread',json('true'))",
        ),
      );
    else if (part === "sem recibo") state((db) => db.exec("UPDATE chat_effects SET receipt=NULL"));
    const denied = await chat(
      first.session_id,
      part === "pedido" ? "continue o novo objetivo" : "continue",
      part !== "omissão",
    );
    expect(denied).toMatchObject({
      code: 1,
      completed: false,
      recovery: first.recovery,
      api_calls: 0,
    });
    expect(post).toHaveBeenCalledTimes(2);
    if (part !== artifact && part !== "raiz") expect(physical()).toEqual(before);
    privateResult(denied);
  });
  it("não reutiliza o recibo de outra sessão sobre o mesmo destino físico", async () => {
    const post = model(reply(save()), failure, reply(save()), failure);
    const a = await chat();
    const b = await chat();
    pending(a);
    pending(b);
    state((db) =>
      db
        .prepare(
          "UPDATE chat_effects SET receipt=(SELECT receipt FROM chat_effects WHERE session_id=?) WHERE session_id=?",
        )
        .run(b.session_id, a.session_id),
    );
    const denied = await chat(a.session_id);
    expect(denied).toMatchObject({ code: 1, completed: false, recovery: a.recovery, api_calls: 0 });
    expect(post).toHaveBeenCalledTimes(4);
  });
  it("não transforma múltiplos efeitos em prova de uma escrita após corte", async () => {
    const post = model(reply(save()), reply(run(cwd)), failure);
    const a = await chat();
    expect(a).toMatchObject({ code: 1, completed: false, recovery: { status: "pending" } });
    const denied = await chat(a.session_id);
    expect(denied).toMatchObject({
      code: 1,
      error: "CHAT_EFFECT_UNCERTAIN",
      recovery: a.recovery,
      api_calls: 0,
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(contents(marker)).toBe(cwd + "\n");
  });
});

const reservation = () =>
  state(
    (db) =>
      db
        .prepare(
          "SELECT session_id, receipt, intent_json FROM chat_effects WHERE pending IS NOT NULL",
        )
        .get() as { session_id: string; receipt: string | null; intent_json: string | null },
  );
const notices = () =>
  state(
    (db) =>
      db.prepare("SELECT kind,message FROM operator_notices ORDER BY id").all() as {
        kind: string;
        message: string;
      }[],
  );
describe("veto durável da escrita conciliável (#1352)", () => {
  it.each([true, false])(
    "preserva a negativa até após SIGKILL, escrita obrigatória %s",
    async (required) => {
      declare([{ ...file, required }, read]);
      const dead = await cli(
        [reply(save()), reply(reread), reply(save("outra"), reread), reply(save("nova"))],
        undefined,
        "SIGKILL",
      );
      expect(dead.killed).toBe("SIGKILL");
      const before = physical();
      const { session_id, receipt } = reservation();
      expect(receipt).toBeTruthy();
      expect(receipt).not.toContain(request);
      model(reply(), reply(reread));
      const missing = await chat(session_id);
      verdict(missing, required ? "blocked" : "unverified", ["blocked", "pending"]);
      const done = await chat(session_id);
      verdict(done, required ? "blocked" : "validated", [
        "blocked",
        required ? "pending" : "validated",
      ]);
      expect(physical()).toEqual(before);
    },
    30000,
  );
  it.each([true, false])(
    "mantém o veto com leitura obrigatória %s e turno normal",
    async (required) => {
      declare([file, { ...read, required }]);
      model(reply(save()), reply(save("outra")), reply(), reply(reread));
      const first = await chat();
      verdict(first, "blocked", ["blocked", "pending"]);
      const done = await chat(first.session_id);
      verdict(done, "blocked", ["blocked", "pending"]);
      expect(done.recovery).toEqual(first.recovery);
    },
  );
  it("recusa também a substituição pedida na retomada, preservando o veto", async () => {
    declare([file, read]);
    model(reply(save()), failure, reply(save("mude")), reply(reread));
    const first = await chat();
    const rejected = await chat(first.session_id);
    expect(rejected).toMatchObject({ code: 1, completed: false, recovery: first.recovery });
    verdict(await chat(first.session_id), "blocked", ["blocked", "pending"]);
  });
  it("negação de outro destino não invalida o único arquivo escrito", async () => {
    const second = {
      ...file,
      id: "G",
      required: false,
      criterion: { ...criterion, artifact: "outro" },
    };
    declare([file, read, second]);
    model(reply(save()), reply(save("erro", "outro")), failure, reply(reread));
    const first = await chat();
    verdict(await chat(first.session_id), "validated", ["validated", "validated", "pending"]);
    expect(exists("outro")).toBe(false);
  });
  it.each(["retirado", "falso", "extra"])("rejeita recibo com marcador %s", async (part) => {
    declare([file, read]);
    model(reply(save()), reply(save("outra")), reply(), reply(reread));
    const first = await chat();
    const marker = JSON.parse(reservation().receipt ?? "{}") as Record<string, unknown>;
    if (part === "retirado") delete marker.blocked;
    else if (part === "falso") marker.blocked = false;
    else marker.extra = true;
    state((db) => db.prepare("UPDATE chat_effects SET receipt=?").run(JSON.stringify(marker)));
    expect(await chat(first.session_id)).toMatchObject({ code: 1, api_calls: 0 });
  });
  it("não restaura o recibo quando o terminal já invalidou a intenção", async () => {
    model(reply(save()), reply(run(cwd)), reply(save("outra")), failure);
    const first = await chat();
    expect(reservation()).toMatchObject({ receipt: null, intent_json: null });
    expect(await chat(first.session_id)).toMatchObject({
      code: 1,
      error: "CHAT_EFFECT_UNCERTAIN",
      api_calls: 0,
    });
  });
  it.each(["recibo", "intenção", "posse", "persistência", "ignorado"])(
    "para antes do próximo envio se perder %s ao gravar o veto",
    async (part) => {
      declare([file, read]);
      const post = model(reply(save()));
      post.mockImplementationOnce(() => {
        state((db) =>
          db.exec(
            {
              recibo: "UPDATE chat_effects SET receipt='trocado'",
              intenção:
                "UPDATE chat_effects SET intent_json=replace(intent_json,'entrega privada 1275','nova revisão')",
              posse: "UPDATE chat_effects SET holder='outro', receipt='novo'",
              persistência:
                "CREATE TRIGGER veto BEFORE UPDATE OF receipt ON chat_effects BEGIN SELECT RAISE(ABORT,'entrega privada 1275'); END",
              ignorado:
                "CREATE TRIGGER veto BEFORE UPDATE OF receipt ON chat_effects BEGIN SELECT RAISE(IGNORE); END",
            }[part] ?? "",
          ),
        );
        return Promise.resolve(reply(save("outra")));
      });
      const failed = await chat();
      expect(failed.code).toBe(1);
      expect(failed.error).toMatch(/CHAT_EFFECT_/);
      privateResult(failed);
      expect(post).toHaveBeenCalledTimes(2);
      const row = reservation();
      if (part === "posse") expect(row.receipt).toBe("novo");
      else if (part === "recibo") expect(row.receipt).toBe("trocado");
      else if (part === "intenção") expect(row.intent_json).toContain("nova revisão");
      else {
        state((db) => db.exec("DROP TRIGGER veto"));
        expect(await chat(failed.session_id)).toMatchObject({ code: 1, api_calls: 0 });
      }
    },
  );
});

describe("privacidade dos avisos do composto (#1352)", () => {
  it("preserva o aviso de dois cancelamentos e não copia o pedido nem um nome de ferramenta livre", async () => {
    declare([file, read]);
    const first = await cli([reply(call("NOME_PRIVADO", {})), reply(save())], undefined, "SIGINT");
    pending(first);
    const again = await cli([reply(reread)], first.session_id, "SIGTERM");
    pending(again);
    const done = await cli([reply(reread), reply()], first.session_id);
    expect(notices().filter((n) => n.kind === "cancelled")).toHaveLength(2);
    expect(again).toMatchObject({ session_notices: [{ kind: "cancelled" }] });
    expect(done).toMatchObject({ session_notices: [{ kind: "cancelled" }, { kind: "cancelled" }] });
    const printed = JSON.stringify([
      notices(),
      again.stderr,
      done.stderr,
      Reflect.get(again, "session_notices"),
      Reflect.get(done, "session_notices"),
    ]);
    for (const secret of [
      request,
      "NOME_PRIVADO",
      content,
      "raciocínio privado",
      "controle privado",
      artifact,
    ])
      expect(printed).not.toContain(secret);
    expect(printed).toContain("CONVERSATION_CANCELLED");
    expect(printed).toContain("effects");
    expect(done.code).toBe(0);
  }, 60000);
  it("registra ação em curso sem conteúdo da ferramenta nem do controle", async () => {
    declare([file, read]);
    model(reply(save()));
    let cancel = () => {};
    const dispatch = vi.spyOn(ToolRegistry.prototype, "dispatch");
    dispatch.mockImplementationOnce(async function (this: ToolRegistry, ...params) {
      dispatch.mockRestore();
      cancel();
      return this.dispatch(...params);
    });
    const failed = await runChat({
      input: request,
      cwd,
      home,
      codexHome: join(root, ".codex"),
      environment: env(),
      flags: new Map<string, string | true>([
        ["--json", true],
        ["--provider", "ollama"],
        ["--model", "probe"],
        ["--verify", source],
      ]),
      registerShutdownTrigger(handler) {
        cancel = handler;
        return () => {};
      },
    });
    expect(failed.code).toBe(1);
    const raw = JSON.stringify(notices());
    expect(raw).toContain("in flight");
    expect(raw).not.toContain(request);
    expect(raw).not.toContain(content);
  });
  it("apresenta aviso antigo sem o trecho privado e preserva o registro", async () => {
    declare([file, read]);
    model(reply(save()), failure, reply(reread));
    const first = await chat();
    state((db) =>
      db.prepare("UPDATE operator_notices SET kind='cancelled',message=?").run(request),
    );
    const done = await chat(first.session_id);
    expect(done).toMatchObject({ code: 0, session_notices: [{ kind: "cancelled" }] });
    expect(JSON.stringify(Reflect.get(done, "session_notices"))).not.toContain(request);
    expect(done.stderr).not.toContain(request);
    expect(notices()[0]?.message).toBe(request);
  });
  it("omite nomes livres também de avisos de falha após ferramenta", async () => {
    model(reply(call("NOME_PRIVADO", {})), failure);
    expect((await chat()).code).toBe(1);
    expect(JSON.stringify(notices())).not.toContain("NOME_PRIVADO");
  });
});
