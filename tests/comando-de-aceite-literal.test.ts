import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const literal = "node  'aceite.mjs' 'entrega #1'";
const equivalent = 'node ./aceite.mjs "entrega #1"';
const artifact = "total.txt";
const correction = "72\n";
const input = `Corrija total.txt para 72 e comprove executando ${literal}.`;

function call(name: string, args: object) {
  return {
    finish_reason: "tool_calls",
    message: {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: name, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ],
    },
  };
}

interface ProviderRequest {
  messages: { role: string; content: string | null }[];
}

async function runCase(root: string, cwd: string, command: string | null) {
  const requests: ProviderRequest[] = [];
  const replies = [
    call("write_file", { path: artifact, content: correction }),
    ...(command === null ? [] : [call("terminal", { command, cwd })]),
  ];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const choice = replies[requests.length] ?? {
        finish_reason: "stop",
        message: { role: "assistant", content: "Entrega concluída." },
      };
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ProviderRequest);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ choices: [choice], usage: { prompt_tokens: 10, completion_tokens: 1 } }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("sem porta local");
    const url = `http://127.0.0.1:${String(address.port)}`;
    const child = spawn(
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
        input,
      ],
      {
        cwd,
        env: {
          HOME: root,
          PATH: process.env.PATH ?? "",
          SHELL: "/bin/sh",
          TMPDIR: root,
          LOHRA_HOME: join(root, ".lohra"),
          CODEX_HOME: join(root, ".codex"),
          LOHRA_NO_WIZARD: "1",
          LOHRA_PROVIDER_BASE_URL: url + "/v1",
          LOHRA_OLLAMA_CONNECT_URL: url + "/tags",
        },
        timeout: 15000,
      },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const [code] = (await once(child, "close")) as [number | null];
    const output = Buffer.concat(stdout).toString("utf8");
    const diagnostic = Buffer.concat(stderr).toString("utf8");
    expect(output, diagnostic).not.toBe("");
    return { code, answer: JSON.parse(output) as unknown, requests, diagnostic };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

it.each([
  { kind: "comando literal", command: literal, accepted: true, runs: "run\n" },
  { kind: "comando equivalente", command: equivalent, accepted: false, runs: "run\n" },
  { kind: "sem teste", command: null, accepted: false, runs: "" },
])(
  "compara a prova da CLI com o contador físico: $kind",
  async ({ command, accepted, runs }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lohra-aceite-literal-")));
    const cwd = join(root, "work");
    const counter = join(root, "execucoes");
    try {
      await mkdir(cwd);
      await writeFile(counter, "");
      await writeFile(join(cwd, artifact), "71\n");
      await writeFile(
        join(cwd, "aceite.mjs"),
        `import { strict as assert } from "node:assert";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "run\\n");
assert.equal(process.argv[2], "entrega #1");
assert.equal(readFileSync(${JSON.stringify(artifact)}, "utf8"), ${JSON.stringify(correction)});
`,
      );
      await writeFile(
        join(cwd, "contrato.json"),
        JSON.stringify({
          command: literal,
          controls: ["aceite.mjs"],
          artifacts: [artifact],
          effect_limit: 2,
        }),
      );

      const { code, answer, requests, diagnostic } = await runCase(root, cwd, command);
      expect(await readFile(counter, "utf8")).toBe(runs);
      expect(await readFile(join(cwd, artifact), "utf8")).toBe(correction);

      const calls = command === null ? 2 : 3;
      expect(requests).toHaveLength(calls);
      expect(code, diagnostic).toBe(accepted ? 0 : 1);
      expect(answer).toMatchObject({
        completed: accepted,
        delivery_status: accepted ? "validated" : "failed",
        error: accepted ? null : "CHAT_VERIFY_MISSING_COMMAND",
        receipt: { attempts: accepted ? 1 : 0, proof: accepted ? "terminal" : null },
        api_calls: calls,
        usage_total: { input_tokens: 10 * calls, output_tokens: calls },
      });
      if (command !== null) {
        const observed = requests[2]?.messages.findLast(({ role }) => role === "tool");
        expect(JSON.parse(observed?.content ?? "{}")).toMatchObject({ ok: true, exit_code: 0 });
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
  20000,
);
