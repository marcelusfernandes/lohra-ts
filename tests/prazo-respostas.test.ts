import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { expect, it } from "vitest";

import {
  NativeChatHttpPort,
  ResponsesClient,
  ResponsesTransport,
} from "../src/transports/index.js";

type Route = "http" | "fetch";
const timeoutMs = 700;
const cutOffMs = 8_000;
const lateMs = 3 * timeoutMs;
const heartbeatMs = 40;

function clientFor(route: Route, baseUrl: string) {
  return new ResponsesClient({
    baseUrl,
    token: "local",
    transport: new ResponsesTransport(),
    timeoutMs,
    ...(route === "http" ? {} : { http: new NativeChatHttpPort(fetch) }),
  });
}

async function local(
  reply: (res: ServerResponse, nth: number) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  let posts = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST" || req.url !== "/responses") {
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
  for (const mode of ["rápido", "silêncio", "comentários"] as const) {
    it.each([1, 2, 3])(
      `${route} com ${mode}, repetição %i`,
      async () => {
        let comments = 0;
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
                res.end(
                  completed([{ type: "message", content: [{ type: "output_text", text: "fim" }] }]),
                );
              },
              mode === "rápido" ? 20 : lateMs,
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
              const response = client.create({ model: "local", input: [] }, guard);
              if (mode === "rápido") {
                await expect(response).resolves.toMatchObject({ content: "fim", toolCalls: [] });
              } else {
                await expect(response).rejects.toMatchObject({ message: "REQUEST_TIMEOUT" });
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
