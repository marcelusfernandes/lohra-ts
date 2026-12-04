// A separate, real JSON-lines peer. Deliberately independent of the client SDK.
import { writeFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";

const [, , marker, label] = process.argv;
let initialized = false;
process.on("exit", () => writeFileSync(marker, "closed"));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "notifications/initialized") {
    initialized = true;
    continue;
  }
  const reply = (body) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
  if (method === "initialize") {
    if (label === "reject") {
      reply({ error: { code: -32602, message: "incompatible version" } });
    } else {
      reply({
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "local", version: "1" },
        },
      });
    }
  } else if (initialized && method === "tools/list") {
    reply({ result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
  } else if (initialized && method === "tools/call" && params.name === "echo") {
    const text = [label, process.env.MCP_FIXTURE_LABEL, params.arguments.value].join(" ");
    reply({ result: { content: [{ type: "text", text }] } });
  } else {
    reply({ error: { code: -32601, message: "unexpected method" } });
  }
}
