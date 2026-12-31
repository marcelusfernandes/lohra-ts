import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import * as auth from "../src/auth/credentials.js";
import { SubscriptionCredentials } from "../src/auth/types.js";
import { runChat } from "../src/commands/chat.js";
import { RegistryToolDispatcher } from "../src/tools/index.js";
import * as transports from "../src/transports/index.js";

type Route = "http" | "fetch";
const timeoutMs = 700;
const cutOffMs = 8_000;
const lateMs = 3 * timeoutMs;
const heartbeatMs = 40;

function clientFor(route: Route, baseUrl: string) {
  return new transports.ResponsesClient({
    baseUrl,
    token: "local",
    transport: new transports.ResponsesTransport(),
    timeoutMs,
    ...(route === "http" ? {} : { http: new transports.NativeChatHttpPort(fetch) }),
  });
}

async function local(
  reply: (res: ServerResponse, nth: number) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  let posts = 0;
  let unexpected = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST" || req.url !== "/responses") {
      unexpected++;
      res.writeHead(400).end();
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    reply(res, ++posts);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("sem porta local");
    await run(`http://127.0.0.1:${String(address.port)}`);
    expect(unexpected).toBe(0);
    return posts;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function completed(output: unknown[]) {
  return (
    "data: " +
    JSON.stringify({
      type: "response.completed",
      response: { status: "completed", output, usage: { input_tokens: 12, output_tokens: 3 } },
    }) +
    "\n\n"
  );
}

for (const route of ["http", "fetch"] as const) {
  for (const mode of ["resposta rápida", "silêncio", "comentários"] as const) {
    it.each([1, 2, 3])(
      `${route} com ${mode}, repetição %i`,
      async () => {
        let comments = 0;
        let finished = false;
        const posts = await local(
          (res) => {
            res.write(": início\n\n");
            const pulse =
              mode === "comentários"
                ? setInterval(() => {
                    comments++;
                    res.write(": pulso\n\n");
                  }, heartbeatMs)
                : undefined;
            const finish = setTimeout(
              () => {
                finished = true;
                res.end(
                  completed([{ type: "message", content: [{ type: "output_text", text: "fim" }] }]),
                );
              },
              mode === "resposta rápida" ? 20 : lateMs,
            );
            res.once("close", () => {
              clearTimeout(finish);
              clearInterval(pulse);
            });
          },
          async (baseUrl) => {
            const client = clientFor(route, baseUrl);
            const guard = AbortSignal.timeout(cutOffMs);
            try {
              const start = performance.now();
              const response = client.create({ model: "local", input: [] }, guard);
              if (mode === "resposta rápida" || (route === "http" && mode === "comentários")) {
                await expect(response).resolves.toMatchObject({ content: "fim", toolCalls: [] });
                expect(finished).toBe(true);
                if (mode === "comentários")
                  expect(performance.now() - start).toBeGreaterThan(2 * timeoutMs);
              } else {
                await expect(response).rejects.toMatchObject({ message: "REQUEST_TIMEOUT" });
                expect(finished).toBe(false);
                expect(performance.now() - start).toBeGreaterThan(timeoutMs * 0.8);
              }

              expect(guard.aborted).toBe(false);
            } finally {
              await client.close();
            }
          },
        );
        expect(posts).toBe(1);
        if (mode === "comentários") expect(comments).toBeGreaterThan(1);
        else expect(comments).toBe(0);
      },
      cutOffMs + 2_000,
    );
  }
}

for (const route of ["http", "fetch"] as const) {
  for (const interrupt of ["cancelar", "expirar"] as const) {
    it.each([1, 2])(
      `chat ${route}, ${interrupt} no POST %i`,
      async (at) => {
        const root = mkdtempSync(join(tmpdir(), "lohra-prazo-"));
        const home = join(root, ".lohra");
        const path = join(root, "recibo.txt");
        const content = "confirmado";
        const write = {
          type: "function_call",
          name: "write_file",
          call_id: "gravar",
          arguments: JSON.stringify({ path, content }),
        };
        const dispatch = vi.spyOn(RegistryToolDispatcher.prototype, "dispatch");
        let cancel: () => void;
        let expired = false;
        let writtenBeforeInterruption = false;
        try {
          const posts = await local(
            (res, nth) => {
              if (nth < at) {
                res.end(completed([write]));
                return;
              }
              writtenBeforeInterruption =
                existsSync(path) && readFileSync(path, "utf8") === content;
              res.write(": início\n\n");
              if (interrupt === "cancelar") cancel();
            },
            async (baseUrl) => {
              // Injeta somente a rota, o cliente de loopback e o prazo de teste.
              // Todas as respostas e falhas atravessam o transporte real.
              vi.spyOn(auth, "resolveAuthRoute").mockReturnValue({ mode: "subscription" });
              vi.spyOn(auth, "resolveCredentials").mockResolvedValue(
                Object.assign(new SubscriptionCredentials("local", null), { baseUrl }),
              );
              vi.spyOn(transports, "createResponsesClient").mockReturnValue(
                clientFor(route, baseUrl),
              );
              const chat = await runChat({
                input: "grave o recibo",
                flags: new Map<string, string | true>([
                  ["--model", "local"],
                  ["--json", true],
                  ["--no-input", true],
                ]),
                cwd: root,
                home,
                codexHome: join(root, ".codex"),
                environment: { HOME: root, LOHRA_HOME: home },
                registerShutdownTrigger(handler) {
                  cancel = handler;
                  const guard = setTimeout(() => {
                    expired = true;
                    cancel();
                  }, cutOffMs);
                  return () => {
                    clearTimeout(guard);
                  };
                },
              });
              expect(expired).toBe(false);
              const error = interrupt === "cancelar" ? "conversation cancelled" : "REQUEST_TIMEOUT";
              expect(chat.code).toBe(1);
              expect(chat.stderr).toContain(error);
              expect(JSON.parse(chat.stdout)).toMatchObject({
                completed: false,
                error,
                output: null,
                api_calls: at,
                usage: null,
                usage_total: at === 2 ? { input_tokens: 12, output_tokens: 3 } : null,
                tool_calls:
                  at === 2
                    ? [
                        {
                          id: "gravar",
                          name: "write_file",
                          result: JSON.stringify({
                            ok: true,
                            bytes_written: Buffer.byteLength(content),
                            path,
                          }),
                        },
                      ]
                    : [],
              });
            },
          );
          expect(posts).toBe(at);
          expect(writtenBeforeInterruption).toBe(at === 2);
          expect(dispatch).toHaveBeenCalledTimes(at - 1);
          if (at === 2) expect(readFileSync(path, "utf8")).toBe(content);
          else expect(existsSync(path)).toBe(false);
        } finally {
          vi.restoreAllMocks();
          rmSync(root, { recursive: true, force: true });
        }
      },
      cutOffMs + 2_000,
    );
  }
}
