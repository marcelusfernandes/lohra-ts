import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { runChat } from "../src/commands/chat.js";
import { RegistryToolDispatcher } from "../src/tools/index.js";

it.each([1, 2])(
  "preserva apenas efeitos e consumo anteriores ao cancelar no POST %i (#1147)",
  async (cancelAt) => {
    const root = mkdtempSync(join(tmpdir(), "lohra-cancelado-"));
    const path = join(root, "recibo.txt");
    const content = "12345678901234567890";
    const args = JSON.stringify({ path, content });
    const result = JSON.stringify({ ok: true, bytes_written: 20, path });
    const dispatch = vi.spyOn(RegistryToolDispatcher.prototype, "dispatch");
    const requests: string[] = [];
    let cancel: () => void;
    const server = createServer((request, response) => {
      if (request.method !== "POST") {
        response.end('{"models":[]}');
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push(Buffer.concat(chunks).toString("utf8"));
        if (requests.length === cancelAt) {
          cancel();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "gravar",
                      type: "function",
                      function: { name: "write_file", arguments: args },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          }),
        );
      });
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("sem porta local");
      const base = `http://127.0.0.1:${String(address.port)}`;
      const home = join(root, ".lohra");
      const chat = await runChat({
        input: "grave o recibo",
        flags: new Map<string, string | true>([
          ["--provider", "ollama"],
          ["--model", "local"],
          ["--json", true],
          ["--no-input", true],
        ]),
        cwd: root,
        home,
        codexHome: join(root, ".codex"),
        environment: {
          HOME: root,
          LOHRA_HOME: home,
          LOHRA_PROVIDER_BASE_URL: base + "/v1",
          LOHRA_OLLAMA_CONNECT_URL: base + "/api/tags",
        },
        registerShutdownTrigger(handler) {
          cancel = handler;
          return () => undefined;
        },
      });
      expect(requests).toHaveLength(cancelAt);
      expect(dispatch).toHaveBeenCalledTimes(cancelAt - 1);
      if (cancelAt === 2) {
        expect(readFileSync(path, "utf8")).toBe(content);
        const second = JSON.parse(requests[1] ?? "{}") as { messages: unknown[] };
        expect(second.messages.at(-1)).toMatchObject({ role: "tool", content: result });
      }
      expect(chat.code).toBe(1);
      expect(chat.stderr).toContain("conversation cancelled");
      expect(JSON.parse(chat.stdout)).toMatchObject({
        completed: false,
        error: "conversation cancelled",
        output: null,
        stop_reason: null,
        api_calls: cancelAt,
        usage: null,
        usage_total: cancelAt === 2 ? { input_tokens: 12, output_tokens: 3 } : null,
        tool_calls:
          cancelAt === 2 ? [{ id: "gravar", name: "write_file", arguments: args, result }] : [],
      });
    } finally {
      dispatch.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }
  },
);
