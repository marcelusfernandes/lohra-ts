import { appendFileSync, existsSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

const [, , ledger, barrier] = process.argv;

function write(label, phase) {
  appendFileSync(ledger, JSON.stringify({ label, phase, at: Date.now() }) + "\n");
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

async function work(id, { label, fail, value }) {
  write(label, "dispatch");
  const deadline = Date.now() + 7_000;
  while (!existsSync(barrier) && Date.now() < deadline) await pause(15);
  write(label, fail ? "failure" : "result");
  reply(id, { content: [{ type: "text", text: value }], isError: fail === true });
}

const pending = new Set();
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "watch-terminal-fixture", version: "1" },
    });
  } else if (method === "tools/list") {
    reply(id, { tools: [{ name: "act", inputSchema: { type: "object" } }] });
  } else if (method === "tools/call" && params.name === "act") {
    const action = work(id, params.arguments).finally(() => pending.delete(action));
    pending.add(action);
  }
}
await Promise.all(pending);
