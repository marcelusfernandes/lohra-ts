import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { expect } from "vitest";
import { call, privateText, respond, toolOutput, valueFrom, type ModelRequest } from "./modelo.js";

type Cleanups = (() => void | Promise<void>)[];
export type Scenario = "raiz" | "avulsas" | "workflow" | "mista";

async function until<T>(read: () => T, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 6_000;
  for (;;) {
    const value = read();
    if (matches(value)) return value;
    if (Date.now() > deadline) throw new Error("a barreira do produtor não foi atingida");
    await pause(15);
  }
}

async function provider(cleanup: Cleanups) {
  const requests: ModelRequest[] = [];
  const server = createServer((incoming, response) => {
    let raw = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => {
      raw += chunk;
    });
    incoming.on("end", () => requests.push({ at: Date.now(), raw, response }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("provedor da prova sem endereço");
  return { requests, url: "http://127.0.0.1:" + String(address.port) + "/v1" };
}

export async function terminalProducer(home: string, cleanup: Cleanups) {
  const fake = await provider(cleanup);
  const path = join(home, "WATCH_PRIVADO_WORKFLOW");
  const content = "WATCH_PRIVADO_RESULTADO_\u202e\x1b[2J";
  writeFileSync(path, content);
  writeFileSync(join(home, "workflow_policy.json"), JSON.stringify({ fs_allow: [path] }));
  const ledger = join(home, "mcp-ledger");
  const barrier = join(home, "mcp-release");
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        WATCH_PRIVADO_SERVIDOR: {
          command: process.execPath,
          args: [
            join(process.cwd(), "tests/fixtures/lohra-watch/terminal-mcp.mjs"),
            ledger,
            barrier,
          ],
        },
      },
    }),
  );
  const effects = () =>
    existsSync(ledger)
      ? readFileSync(ledger, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                label: string;
                phase: string;
                at: number;
              },
          )
      : [];
  const waitForDispatch = (count: number) =>
    until(effects, (rows) => rows.filter((effect) => effect.phase === "dispatch").length === count);

  const startedAt = Date.now();
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "chat",
      "--json",
      "--provider",
      "openrouter",
      "--max-parallel",
      "3",
      privateText,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        LOHRA_HOME: home,
        LOHRA_PROVIDER_BASE_URL: fake.url,
        OPENROUTER_API_KEY: "WATCH_PRIVADO_CREDENCIAL_1322",
        LOHRA_WATCH: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const done = once(child, "close");
  cleanup.push(async () => {
    child.kill("SIGKILL");
    await done;
  });

  let index = 0;
  async function next() {
    const result = await until(
      () => fake.requests[index],
      (request) => request !== undefined,
    );
    if (result === undefined) throw new Error("provedor da prova sem solicitação");
    index++;
    return result;
  }

  const offer = (label: string, fail = false) =>
    call("mcp_watch_privado_servidor_act", { label, value: content, fail }, privateText + label);

  async function root(onDispatch: (count: number) => Promise<void>) {
    respond(await next(), "", [offer("root_1"), offer("root_2", true)]);
    await waitForDispatch(2);
    await onDispatch(2);
    writeFileSync(barrier, "");
    const final = await next();
    expect(toolOutput(final, "root_1")).toContain("WATCH_PRIVADO_RESULTADO");
    expect(toolOutput(final, "root_2")).toContain("WATCH_PRIVADO_RESULTADO");
    return final;
  }

  async function direct(entry: ModelRequest, onDispatch: (count: number) => Promise<void>) {
    const tasks = ["WATCH_PRIVADO_FILHO_1", "WATCH_PRIVADO_FILHO_2", "WATCH_PRIVADO_FILHO_3"];
    respond(entry, "", [call("delegate_task", { tasks }, privateText + "avulsas")]);
    const requests = [await next(), await next(), await next()];
    const labels = requests.map(({ raw }) => tasks.findIndex((task) => raw.includes(task)) + 1);
    expect([...labels].sort()).toEqual([1, 2, 3]);
    for (const [position, request] of requests.entries()) {
      const label = labels[position];
      respond(request, "", [offer("direct_" + String(label), label === 3)]);
    }
    await waitForDispatch(3);
    await onDispatch(3);
    writeFileSync(barrier, "");
    const completions = [await next(), await next(), await next()];
    for (const request of completions) {
      if (request.raw.includes(tasks[2] ?? "")) {
        request.response.writeHead(400, { "Content-Type": "application/json" });
        request.response.end(JSON.stringify({ error: { message: "WATCH_PRIVADO_FALHA_FILHO" } }));
      } else respond(request);
    }
    const final = await next();
    expect(toolOutput(final, "avulsas")).toBeDefined();
    return final;
  }

  async function workflow(entry: ModelRequest, onDispatch: (count: number) => Promise<void>) {
    const flow = {
      meta: { name: "WATCH_PRIVADO_FLUXO" },
      nodes: [
        { id: "agent", type: "agent", prompt: "WATCH_PRIVADO_FILHO_DO_FLUXO" },
        { id: "file", type: "call", tool: "read_file", args: { path }, depends_on: ["agent"] },
      ],
    };
    respond(entry, "", [call("run_workflow", { spec: flow }, privateText + "launch")]);
    const a = await next();
    const b = await next();
    const [leaf, continuation] = a.raw.includes('"stream":true') ? [a, b] : [b, a];
    const { run_id } = valueFrom(toolOutput(continuation, "launch")) as { run_id: string };
    expect(run_id).toEqual(expect.any(String));
    await onDispatch(0);
    // A chamada de status deixa o pai esperando o fluxo enquanto a folha termina.
    respond(continuation, "", [
      call("workflow_status", { run_id, wait: true }, privateText + "status"),
    ]);
    respond(leaf);
    const final = await next();
    expect(toolOutput(final, "status")).toContain('"status":"complete"');
    expect(final.raw).toContain("WATCH_PRIVADO_RESULTADO");
    return final;
  }

  return {
    child,
    effects,
    startedAt,
    async run(scenario: Scenario, onDispatch: (count: number) => Promise<void>) {
      const entry = scenario === "raiz" ? await root(onDispatch) : await next();
      const afterDirect =
        scenario === "avulsas" || scenario === "mista" ? await direct(entry, onDispatch) : entry;
      const final =
        scenario === "workflow" || scenario === "mista"
          ? await workflow(afterDirect, onDispatch)
          : afterDirect;
      respond(final);
      expect(await done, stderr).toEqual([0, null]);
      const result = JSON.parse(stdout) as { error: unknown; usage_total: unknown };
      expect(result.error).toBeNull();
      expect(fake.requests).toHaveLength(index);
      return { usage: result.usage_total, providerRequests: index, effects: effects() };
    },
  };
}
