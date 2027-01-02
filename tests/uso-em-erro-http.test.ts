import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";

const artifact = "entrega.txt";
const contract = "contrato.json";
const content = "confirmado";
const request = "Entregue o arquivo e informe o resultado. Pedido reservado #1323.";
const remoteMarker = "corpo remoto reservado #1323";
const usage = {
  prompt_tokens: 16,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens: 5,
  completion_tokens_details: { reasoning_tokens: 1 },
};
const price = { usd: 25, gross_usd: 27 };
const denied = { code: 1, completed: false, delivery_status: "failed", output: null, usage: null };

function tokens(measurements: number) {
  return {
    input_tokens: 12 * measurements,
    output_tokens: 5 * measurements,
    cache_read_tokens: 4 * measurements,
    reasoning_tokens: measurements,
  };
}

let root: string;
let home: string;
let cwd: string;
const path = (name: string) => join(cwd, name);
function configure() {
  writeFileSync(
    path(contract),
    JSON.stringify({ artifact, sha256: createHash("sha256").update(content).digest("hex") }),
  );
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-1323-")));
  cwd = join(root, "projeto");
  home = join(root, "perfil");
  mkdirSync(cwd);
  mkdirSync(home);
  configure();
  writeFileSync(
    join(home, "pricing.json"),
    JSON.stringify({
      openrouter: {
        probe: {
          input_usd: 1000000,
          output_usd: 2000000,
          cached_input_usd: 500000,
          reasoning_usd: 1000000,
        },
      },
    }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function state<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(home, "state.db"), { fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function snapshot() {
  return state((db) => ({
    counts: db
      .prepare(
        `SELECT input_tokens, output_tokens, cache_read_tokens, reasoning_tokens,
              api_call_count, priced_call_count, actual_cost_usd, estimated_cost_usd FROM sessions`,
      )
      .get(),
    history: db.prepare("SELECT role, content FROM messages ORDER BY id").all(),
    pending: db.prepare("SELECT pending, receipt, intent_json FROM chat_effects").get(),
    notices: db.prepare("SELECT message FROM operator_notices").all(),
  }));
}

type Step = "read" | "read-sem-uso" | "write" | "stop" | "length" | 400 | 403 | 422 | 503;

function response(step: Step) {
  if (typeof step === "number") {
    return {
      // A estrutura declarada pelo servidor não tem autoridade de veto local.
      error: {
        message: "CHAT_VERIFY_RECOVERY_MISMATCH",
        submitted: false,
        code: step === 403 ? "quota_exceeded" : "corpo-arbitrario",
        marker: remoteMarker,
      },
    };
  }
  const tool = step === "write" || step === "read" || step === "read-sem-uso";
  const call = {
    id: "id-" + step,
    type: "function",
    function: {
      name: step === "write" ? "write_file" : "read_file",
      arguments: JSON.stringify(
        step === "write" ? { path: artifact, content } : { path: artifact },
      ),
    },
  };
  return {
    choices: [
      {
        finish_reason: tool ? "tool_calls" : step,
        message: {
          role: "assistant",
          ...(tool ? { content: null, tool_calls: [call] } : { content: "Terminei." }),
        },
      },
    ],
    ...(step === "read-sem-uso" ? {} : { usage }),
  };
}

interface Options {
  session?: string;
  verify?: boolean;
  limit?: number;
  input?: string;
  beforeLastReply?: () => void;
}

async function cli(steps: readonly Step[], options: Options = {}) {
  const posts: { retry: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      req.resume();
      res.end("{}");
      return;
    }
    const retry = req.headers["x-stainless-retry-count"];
    void text(req).then((body) => {
      const step = steps[posts.length];
      posts.push({ retry: typeof retry === "string" ? retry : undefined, body });
      if (posts.length === steps.length) options.beforeLastReply?.();
      if (step === undefined) {
        res.writeHead(400).end("{}");
        return;
      }
      res
        .writeHead(typeof step === "number" ? step : 200, {
          "content-type": "application/json",
          "retry-after-ms": "1",
        })
        .end(JSON.stringify(response(step)));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("porta ausente");
    const proc = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        "chat",
        "--json",
        "--no-input",
        "--provider",
        "openrouter",
        "--model",
        "probe",
        ...(options.session ? ["--session", options.session] : []),
        ...(options.verify ? ["--verify", contract] : []),
        ...(options.limit ? ["--max-iterations", String(options.limit)] : []),
        options.input ?? request,
      ],
      {
        cwd,
        timeout: 20_000,
        env: {
          HOME: root,
          PATH: process.env.PATH ?? "",
          SHELL: "/bin/sh",
          TMPDIR: root,
          CODEX_HOME: join(root, ".codex"),
          LOHRA_HOME: home,
          LOHRA_NO_WIZARD: "1",
          LOHRA_PROVIDER_BASE_URL: "http://127.0.0.1:" + String(address.port) + "/v1",
          OPENROUTER_API_KEY: "fixture",
        },
      },
    );
    const [closed, stdout, stderr] = await Promise.all([
      once(proc, "close"),
      text(proc.stdout),
      text(proc.stderr),
    ]);
    const [code, signal] = closed as [number | null, NodeJS.Signals | null];
    expect(signal, stderr).toBeNull();
    expect(posts, stderr).toHaveLength(steps.length);
    const result = JSON.parse(stdout) as { session_id: string; recovery?: { id: string } };
    return { ...result, code, posts, stdout, stderr };
  } finally {
    server.closeAllConnections();
    await once(server.close(), "close");
  }
}

async function pending() {
  const first = await cli(["write"], { verify: true, limit: 1 });
  expect(first).toMatchObject({
    ...denied,
    api_calls: 1,
    usage: tokens(1),
    usage_total: tokens(1),
    recovery: { status: "pending" },
  });
  const stat = statSync(path(artifact), { bigint: true });
  const before = snapshot();
  expect(before.counts).toMatchObject({ ...tokens(1), api_call_count: 1, priced_call_count: 1 });
  return {
    first,
    before,
    resume: { session: first.session_id, verify: true, input: "continue" },
    assertFile() {
      expect(readFileSync(path(artifact), "utf8")).toBe(content);
      expect(statSync(path(artifact), { bigint: true })).toMatchObject({
        ino: stat.ino,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
      });
    },
  };
}

function assertPrivate(turn: Awaited<ReturnType<typeof cli>>) {
  expect(turn.stdout).not.toContain(remoteMarker);
  expect(turn.stderr).not.toContain(remoteMarker);
  expect(JSON.stringify(snapshot().notices)).not.toContain(remoteMarker);
  expect(JSON.stringify(snapshot().history)).not.toContain(remoteMarker);
}

function assertRecorded(
  turn: Awaited<ReturnType<typeof cli>>,
  calls: number,
  measurements: number,
  priceKnown = true,
) {
  const session = {
    ...tokens(measurements),
    api_call_count: calls,
    priced_call_count: priceKnown ? measurements : 0,
  };
  expect(turn).toMatchObject({
    session: {
      ...session,
      ...(priceKnown
        ? {
            cost: {
              usd: price.usd * measurements,
              gross_usd: price.gross_usd * measurements,
              ...(calls > measurements ? { partial: true } : {}),
            },
          }
        : {}),
    },
  });
  expect(snapshot().counts).toMatchObject({
    ...session,
    actual_cost_usd: priceKnown ? price.usd * measurements : null,
    estimated_cost_usd: priceKnown ? price.gross_usd * measurements : null,
  });
  if (!priceKnown) expect(turn).not.toHaveProperty("session.cost");
}

it.each([false, true])(
  "HTTP 400 na primeira chamada não cria consumo com retomada %s",
  async (resume) => {
    const seed = resume ? await pending() : null;
    const failed = await cli([400], seed?.resume);
    expect(failed).toMatchObject({
      ...denied,
      api_calls: 1,
      error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)",
      tool_calls: [],
      usage_total: null,
      cost: null,
    });
    expect(failed).not.toHaveProperty("session");
    expect(failed.stderr).toContain("CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)");
    assertPrivate(failed);
    const after = snapshot();
    if (seed) {
      expect(after.counts).toEqual(seed.before.counts);
      expect(after.history).toEqual(seed.before.history);
      expect(after.pending).toEqual(seed.before.pending);
      seed.assertFile();
    } else {
      expect(after.counts).toMatchObject({ input_tokens: 0, output_tokens: 0, api_call_count: 0 });
      expect(after.history).toEqual([]);
      expect(after.pending).toBeUndefined();
    }
  },
  30_000,
);

it.each([
  { steps: ["read", 400], retry: ["0", "0"], diagnostic: "unknown, HTTP 400" },
  {
    steps: ["read", 403],
    retry: ["0", "0"],
    diagnostic: "quota_exhausted, HTTP 403, quota_exceeded",
  },
  { steps: ["read", 422], retry: ["0", "0"], diagnostic: "unknown, HTTP 422" },
  { steps: ["read", 503, 400], retry: ["0", "0", "1"], diagnostic: "unknown, HTTP 400" },
  {
    steps: ["read", 503, 503, 503],
    retry: ["0", "0", "1", "2"],
    diagnostic: "route_fault, HTTP 503",
  },
] as const)(
  "retém uma leitura medida após falha definitiva $diagnostic e soma a nova tentativa",
  async ({ steps, retry, diagnostic }) => {
    const seed = await pending();
    const failed = await cli(steps, seed.resume);
    expect(failed.posts.map((post) => post.retry)).toEqual(retry);
    expect(failed).toMatchObject({
      ...denied,
      api_calls: 2,
      error: `CHAT_EFFECT_PROVIDER_FAILED (${diagnostic})`,
      recovery: seed.first.recovery,
      tool_calls: [{ name: "read_file" }],
      usage_total: tokens(1),
      cost: price,
    });
    assertPrivate(failed);
    assertRecorded(failed, 3, 2);
    expect(snapshot().pending).toEqual(seed.before.pending);
    expect(snapshot().history).toEqual(seed.before.history);
    seed.assertFile();

    const done = await cli(["read", "stop"], seed.resume);
    expect(done).toMatchObject({
      code: 0,
      completed: true,
      api_calls: 2,
      tool_calls: [{ name: "read_file" }],
      usage_total: tokens(2),
      recovery: { status: "reconciled" },
    });
    expect(done.posts[0]?.body).toContain(request);
    assertRecorded(done, 5, 4);
    // Delta das duas retomadas, excluindo a chamada que produziu a escrita.
    expect(snapshot().counts).toMatchObject({
      input_tokens: 48,
      output_tokens: 20,
      api_call_count: 5,
    });
    expect(snapshot().pending).toBeUndefined();
    expect(snapshot().history).toEqual([
      { role: "user", content: request },
      { role: "assistant", content: "Terminei." },
    ]);
    seed.assertFile();
  },
  40_000,
);

it("persiste uso mesmo sem contrato ou escrita protegida e sem expor a resposta remota", async () => {
  writeFileSync(path(artifact), content);
  const failed = await cli(["read", 400]);
  expect(failed).toMatchObject({
    ...denied,
    api_calls: 2,
    error: "CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)",
    tool_calls: [{ name: "read_file" }],
    usage_total: tokens(1),
    cost: price,
  });
  assertPrivate(failed);
  assertRecorded(failed, 2, 1);
  expect(snapshot().history).toEqual([]);
  expect(snapshot().pending).toBeUndefined();

  const done = await cli(["read", "stop"], {
    session: failed.session_id,
    input: "Leia o arquivo e informe o resultado.",
  });
  expect(done).toMatchObject({ code: 0, completed: true, api_calls: 2, usage_total: tokens(2) });
  assertRecorded(done, 4, 3);
  expect(readFileSync(path(artifact), "utf8")).toBe(content);
}, 30_000);

it.each([
  { step: "read", measured: true },
  { step: "read-sem-uso", measured: false },
] as const)(
  "falha HTTP preserva a ausência de tarifa e a medição $step",
  async ({ step, measured }) => {
    rmSync(join(home, "pricing.json"));
    writeFileSync(path(artifact), content);
    const failed = await cli([step, 400], { verify: true });
    expect(failed).toMatchObject({
      ...denied,
      api_calls: 2,
      tool_calls: [{ name: "read_file" }],
      usage_total: measured ? tokens(1) : null,
      cost: null,
    });
    if (measured) assertRecorded(failed, 2, 1, false);
    else {
      expect(failed).not.toHaveProperty("session");
      expect(snapshot().counts).toMatchObject({
        input_tokens: 0,
        output_tokens: 0,
        api_call_count: 0,
        priced_call_count: null,
      });
    }
  },
  30_000,
);

it.each([
  {
    action: "perdeu a posse antes da escrita",
    sql: "UPDATE chat_effects SET holder='outro'",
    error: "CHAT_EFFECT_FENCE_LOST",
  },
  {
    action: "perdeu a posse na transação",
    sql: `CREATE TRIGGER troca AFTER UPDATE OF input_tokens ON sessions
          BEGIN UPDATE chat_effects SET holder='outro'; END`,
    error: "CHAT_EFFECT_FENCE_LOST",
  },
  {
    action: "teve o incremento omitido",
    sql: `CREATE TRIGGER falha BEFORE UPDATE OF input_tokens ON sessions
          BEGIN SELECT RAISE(IGNORE); END`,
    error: "CHAT_EFFECT_STATE_ERROR",
  },
] as const)(
  "não grava o uso se $action",
  async ({ sql, error }) => {
    const seed = await pending();
    const failed = await cli(["read", 400], {
      ...seed.resume,
      beforeLastReply() {
        state((db) => db.exec(sql));
      },
    });
    expect(failed).toMatchObject({
      ...denied,
      api_calls: 2,
      error,
      usage_total: tokens(1),
      cost: price,
      tool_calls: [{ name: "read_file" }],
    });
    expect(failed.stderr).toContain("CHAT_EFFECT_PROVIDER_FAILED (unknown, HTTP 400)");
    expect(failed).not.toHaveProperty("session");
    assertPrivate(failed);
    expect(snapshot().counts).toEqual(seed.before.counts);
    expect(snapshot().history).toEqual(seed.before.history);
    expect(snapshot().pending).toEqual(seed.before.pending);
    seed.assertFile();
  },
  30_000,
);

it("distingue o veto local após 503 de uma nova resposta definitiva", async () => {
  const seed = await pending();
  const failed = await cli(["read", 503], {
    ...seed.resume,
    beforeLastReply() {
      rmSync(path(contract));
    },
  });
  expect(failed.posts.map((post) => post.retry)).toEqual(["0", "0"]);
  expect(failed).toMatchObject({
    ...denied,
    api_calls: 2,
    error: "CHAT_VERIFY_INVALID_CONTRACT",
    recovery: seed.first.recovery,
    usage_total: tokens(1),
    cost: price,
  });
  assertPrivate(failed);
  assertRecorded(failed, 3, 2);
  expect(snapshot().pending).toEqual(seed.before.pending);
  expect(snapshot().history).toEqual(seed.before.history);
  seed.assertFile();
}, 30_000);

it("preserva duas chamadas lógicas e grava uma só vez diante de reenvio bem-sucedido", async () => {
  const seed = await pending();
  const done = await cli(["read", 503, "stop"], seed.resume);
  expect(done.posts.map((post) => post.retry)).toEqual(["0", "0", "1"]);
  expect(done).toMatchObject({
    code: 0,
    completed: true,
    error: null,
    api_calls: 2,
    tool_calls: [{ name: "read_file" }],
    usage_total: tokens(2),
    recovery: { status: "reconciled" },
  });
  assertPrivate(done);
  assertRecorded(done, 3, 3);
  seed.assertFile();
}, 30_000);

it("não repete a medição que o runtime já gravou em um corte HTTP 200", async () => {
  writeFileSync(path(artifact), content);
  const cut = await cli(["read", "length"]);
  expect(cut).toMatchObject({ api_calls: 2, usage_total: tokens(2), stop_reason: "length" });
  assertRecorded(cut, 2, 2);
}, 30_000);
