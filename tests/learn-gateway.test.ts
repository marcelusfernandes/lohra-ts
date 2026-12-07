import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";

import Database from "better-sqlite3";
import { expect, vi } from "vitest";
import { WebSocket } from "ws";

import { runDashboard } from "../src/commands/dashboard.js";
import { CronStore } from "../src/cron/store.js";
import { listLearnings, readLearnCandidates } from "../src/learn/index.js";
import { registerProvider } from "../src/providers/registry.js";
import { fixtureRoot, itWithAcl, windowsAuthTimeout } from "./helpers/windows-auth-fixtures.js";

function event(delta: object, finish_reason: string | null): string {
  return "data: " + JSON.stringify({ choices: [{ delta, finish_reason }], usage: null }) + "\n\n";
}

function answer(note?: string): string {
  const call = {
    index: 0,
    id: "call-note",
    function: { name: "learn", arguments: JSON.stringify({ type: "lesson", text: note }) },
  };
  return (
    (note === undefined
      ? event({ content: "ok" }, null) + event({}, "stop")
      : event({ tool_calls: [call] }, null) + event({}, "tool_calls")) + "data: [DONE]\n\n"
  );
}

itWithAcl(
  "binds learn to the actual cron and WS sessions and refreshes only new dashboard sessions",
  async () => {
    const root = fixtureRoot("learn-dashboard-");
    const home = join(root, "home");
    const cron = "The scheduled export uses UTF-8.";
    const interactive = "The interactive export uses commas.";
    const prompts: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: { role: string; content: string }[];
        };
        prompts.push(messages.find((m) => m.role === "system")?.content ?? "");
        const last = messages.at(-1);
        const note =
          last?.role === "user"
            ? last.content === "scheduled"
              ? cron
              : last.content === "interactive"
                ? interactive
                : undefined
            : undefined;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(answer(note));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    let shutdown: (() => void) | undefined;
    let done: Promise<number> | undefined;
    let socket: WebSocket | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No port");
      const provider = "learn-dashboard-probe";
      registerProvider({
        name: provider,
        apiMode: "chat_completions",
        aliases: [],
        displayName: provider,
        description: "Local learning probe",
        signupUrl: "",
        envVars: [],
        baseUrl: "http://127.0.0.1:" + String(address.port) + "/v1",
        modelsUrl: "",
        requiresApiKey: false,
        supportsVision: false,
        fallbackModels: ["learn-probe"],
        defaultMaxTokens: 256,
        defaultAuxModel: "",
      });
      new CronStore(home).add({
        name: "learn",
        prompt: "scheduled",
        type: "once",
        value: Date.now() / 1000 - 10,
      });
      const lines: string[] = [];
      done = runDashboard({
        flags: new Map([
          ["--provider", provider],
          ["--model", "learn-probe"],
        ]),
        environment: { HOME: root, LOHRA_HOME: home, PATH: process.env.PATH ?? "" },
        home,
        codexHome: join(root, ".codex"),
        cwd: root,
        port: 0,
        stderr: (line) => lines.push(line),
        registerShutdownTrigger: (handler) => {
          shutdown = handler;
        },
      });
      const wait = { timeout: windowsAuthTimeout === undefined ? 3000 : 20000, interval: 10 };
      await vi.waitFor(() => {
        expect(listLearnings(home)).toHaveLength(1);
      }, wait);
      const cronId = listLearnings(home)[0]?.sessionId ?? "";
      const db = new Database(join(home, "state.db"), { readonly: true });
      try {
        expect(db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: cronId }]);
      } finally {
        db.close();
      }
      expect(readLearnCandidates(home, cronId).candidates[0]?.text).toBe(cron);
      const url = lines
        .find((line) => line.startsWith("WebSocket:"))
        ?.trim()
        .split(/\s+/u)[1];
      if (!url) throw new Error("No dashboard listener");
      const ws = new WebSocket(url);
      socket = ws;
      const frames: string[] = [];
      ws.on("message", (data: Buffer) => frames.push(data.toString("utf8")));
      const until = async (marker: string) => {
        await vi.waitFor(() => {
          expect(frames.some((line) => line.includes(marker))).toBe(true);
        }, wait);
        frames.length = 0;
      };
      await until("gateway.ready");
      const rpc = async (method: string, id: string, text?: string) => {
        ws.send(
          JSON.stringify({ jsonrpc: "2.0", id: method, method, params: { session_id: id, text } }),
        );
        await until(text === undefined ? "session.info" : "message.complete");
      };
      await rpc("session.create", "first");
      await rpc("prompt.submit", "first", "interactive");
      expect(readLearnCandidates(home, "first").candidates[0]?.text).toBe(interactive);
      expect(listLearnings(home)).toContainEqual(
        expect.objectContaining({ text: interactive, sessionId: "first" }),
      );
      await rpc("prompt.submit", "first", "again");
      expect(prompts.at(-1)).toContain(cron);
      expect(prompts.at(-1)).not.toContain(interactive);
      await rpc("session.create", "next");
      await rpc("prompt.submit", "next", "check");
      expect(prompts.at(-1)).toContain(cron);
      expect(prompts.at(-1)).toContain(interactive);
    } finally {
      socket?.close();
      shutdown?.();
      await done;
      server.close();
      await once(server, "close");
    }
  },
);
