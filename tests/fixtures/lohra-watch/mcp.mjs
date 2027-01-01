import { appendFileSync, existsSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

const [, , ledger, barrier] = process.argv;

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  if (method === "initialize") {
    reply({
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "watch-mcp-fixture", version: "1" },
    });
  } else if (method === "tools/list") {
    reply({ tools: [{ name: "read_file", inputSchema: { type: "object" } }] });
  } else if (method === "tools/call" && params.name === "read_file") {
    appendFileSync(ledger, "entrada\n");
    const deadline = Date.now() + 7_000;
    while (!existsSync(barrier) && Date.now() < deadline) await pause(15);
    appendFileSync(ledger, "saída\n");
    reply({
      content: [{ type: "text", text: params.arguments.value }],
      isError: params.arguments.fail === true,
    });
  }
}
