import net from "node:net";

import { afterEach, assert, describe, expect, it, onTestFinished } from "vitest";

import {
  ChatCompletionsModel,
  ConversationRuntime,
  ConversationTurnFailedError,
  SqliteConversationRepository,
} from "../src/conversation/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { ChatCompletionsClient, ChatCompletionsTransport } from "../src/transports/index.js";

/** A raw TCP server that sends ONE valid content-delta chunk, waits long
 * enough for it to actually reach the client's HTTP parser (a write()
 * callback alone only confirms it left this process's userspace buffer,
 * not that the peer received it), then destroys the socket without the
 * terminating 0-length chunk — a connection reset mid-body, after a
 * partial delta, matching contract-t11 assertion 49's precondition
 * ("quebra de transporte após delta parcial"). */
function startTruncatingServerAfterDelta(
  chunked = true,
): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" +
            (chunked ? "Transfer-Encoding: chunked" : "Content-Length: 1024") +
            "\r\n\r\n",
        );
        const chunk =
          'data: {"id":"chatcmpl-fake","choices":[{"index":0,"delta":{"content":"partial-before-break"},"finish_reason":null}]}\n\n' +
          'data: {"usage":{"prompt_tokens":12.0,"completion_tokens":4e0}}\n\ndata: {"choices":';
        socket.write(
          chunked ? `${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n` : chunk,
          () => {
            setTimeout(() => socket.destroy(), 100);
          },
        );
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });
}

describe("ChatCompletionsClient.stream — mid-body truncation after a partial delta", () => {
  let close: (() => void) | undefined;

  afterEach(() => {
    close?.();
    close = undefined;
  });

  it("delivers the already-received delta via onText before rejecting (assertion 49)", async () => {
    const server = await startTruncatingServerAfterDelta();
    close = server.close;
    const client = new ChatCompletionsClient({
      baseUrl: `http://127.0.0.1:${String(server.port)}`,
      apiKey: "fake-key",
      transport: new ChatCompletionsTransport(),
    });

    const received: string[] = [];
    await expect(
      client.stream(
        { model: "m", messages: [{ role: "user", content: "hi" }] },
        { onText: (text) => received.push(text) },
      ),
    ).rejects.toThrow(/incomplete chunked read/u);

    expect(received.join("")).toBe("partial-before-break");
  });

  it.each([true, false])(
    "preserva medição no reset sem alterar a falha de transporte (chunked=%s)",
    async (chunked) => {
      const server = await startTruncatingServerAfterDelta(chunked);
      close = server.close;
      const client = new ChatCompletionsClient({
        baseUrl: `http://127.0.0.1:${String(server.port)}`,
        apiKey: "fake-key",
        transport: new ChatCompletionsTransport(),
      });
      const db = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
      onTestFinished(() => {
        db.close();
      });
      const sessions = new SessionRepository(db.database, () => 1000, db.ftsEnabled);
      const runtime = new ConversationRuntime({
        repository: new SqliteConversationRepository(sessions),
        transport: new ChatCompletionsModel(client, true),
        promptSnapshot: () => "sys",
        idSource: () => "reset",
        clock: () => 1000,
      });
      const failure: unknown = await runtime
        .runTurn({ input: "teste", model: "m", provider: "openai", cwd: "/tmp" })
        .catch((error: unknown) => error);
      assert.instanceOf(failure, ConversationTurnFailedError);
      const cause = failure.cause;
      assert.instanceOf(cause, Error);
      if (chunked) expect(cause.message).toContain("incomplete chunked read");
      else expect(cause).toMatchObject({ code: "ECONNRESET" });
      const measured = { inputTokens: 12, outputTokens: 4 };
      expect(failure.usageTotal).toMatchObject(measured);
      expect(sessions.usage("reset")).toMatchObject({ ...measured, apiCallCount: 1 });
      expect(sessions.loadMessages("reset")).toEqual([]);
      expect(JSON.stringify(cause)).not.toContain("partialBody");
    },
  );
});
