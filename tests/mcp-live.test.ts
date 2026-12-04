import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerConfiguredMcpServers } from "../src/mcp/index.js";
import { toolError, toolResult } from "../src/tools/envelope.js";
import { ToolRegistry } from "../src/tools/registry.js";

let root: string;
const fixture = fileURLToPath(new URL("./fixtures/mcp/server.mjs", import.meta.url));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp local á "));
});
afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

function open(registry: ToolRegistry, spec: object) {
  const configPath = join(root, "mcp.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: { local: spec } }));
  return registerConfiguredMcpServers(registry, { configPath });
}

function stdio(label: string) {
  return {
    command: process.execPath,
    args: [fixture, join(root, "exit.txt"), label],
    env: { MCP_FIXTURE_LABEL: "via env" },
  };
}

interface Request {
  readonly id?: number;
  readonly method: string;
  readonly params?: {
    readonly protocolVersion?: string;
    readonly cursor?: string;
    readonly name?: string;
    readonly arguments?: { readonly value: string };
  };
}

// Loopback only. Test the wire, not a stub SessionFactory or SDK mock.
async function remote(mode: "normal" | "repeat" | "endless" | "contracts") {
  const events: string[] = [];
  let pages = 0;
  const server = createServer((req, res) => {
    if (req.method === "DELETE") {
      events.push("delete " + String(req.headers["mcp-session-id"]));
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (s: string) => {
      raw += s;
    });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(raw) as Request;
      events.push(method);
      if (method !== "initialize" && req.headers["mcp-session-id"] !== "fixture-session") {
        res.writeHead(400).end();
        return;
      }
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (result: object) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      };
      if (method === "initialize") {
        res.setHeader("mcp-session-id", "fixture-session");
        reply({
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "remote", version: "1" },
        });
      } else if (method === "tools/list") {
        pages++;
        if (mode === "contracts" && pages === 1) {
          const inputSchema = { type: "object" };
          const outputSchema = {
            type: "object",
            properties: { expected: { type: "string" } },
            required: ["expected"],
          };
          reply({
            tools: [
              { name: "checked", inputSchema, outputSchema },
              { name: "task", inputSchema, execution: { taskSupport: "required" } },
            ],
            nextCursor: "next",
          });
          return;
        }
        const last = (mode === "normal" || mode === "contracts") && params?.cursor === "next";
        const name = last ? "refuse" : "echo";
        reply({
          tools: [{ name, inputSchema: { type: "object" } }],
          ...(last ? {} : { nextCursor: mode === "endless" ? String(pages) : "next" }),
        });
      } else if (method === "tools/call") {
        if (params?.arguments?.value === "rpc") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "invalid parameters" },
            }),
          );
          return;
        }
        if (params?.name === "checked") {
          const value = params.arguments?.value;
          reply({
            content: [{ type: "text", text: "example" }],
            isError: value === "error",
            ...(value === "valid" ? { structuredContent: { expected: "ok" } } : {}),
            ...(value === "invalid" ? { structuredContent: { expected: 12 } } : {}),
          });
          return;
        }
        const isError = params?.name === "refuse";
        reply({
          isError,
          content: [{ type: "text", text: isError ? "denied" : params?.arguments?.value }],
        });
      } else {
        res.writeHead(400).end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing loopback address");
  return {
    events,
    spec: { url: "http://127.0.0.1:" + String(address.port) + "/mcp" },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

describe("default MCP session", () => {
  it("runs a child with exact argv and env, dispatches and waits for EOF on shutdown", async () => {
    const registry = new ToolRegistry();
    const manager = await open(registry, stdio("space & á"));
    try {
      expect(registry.namesInToolset("mcp-local")).toEqual(["mcp_local_echo"]);
      expect(await registry.dispatch("mcp_local_echo", { value: "ok" })).toBe(
        toolResult(undefined, { content: "space & á via env ok", untrusted: true }),
      );
    } finally {
      await manager?.shutdown();
    }
    expect(registry.namesInToolset("mcp-local")).toEqual([]);
    expect(readFileSync(join(root, "exit.txt"), "utf8")).toBe("closed");
  });

  it("closes the child when initialize fails and retains the protocol error", async () => {
    const registry = new ToolRegistry();
    await expect(open(registry, stdio("reject"))).rejects.toThrow(/incompatible version/u);
    expect(registry.namesInToolset("mcp-local")).toEqual([]);
    expect(readFileSync(join(root, "exit.txt"), "utf8")).toBe("closed");
  });

  it("initializes HTTP, follows cursors, preserves untrusted errors and terminates the session", async () => {
    const peer = await remote("normal");
    const registry = new ToolRegistry();
    try {
      const manager = await open(registry, peer.spec);
      try {
        expect(registry.namesInToolset("mcp-local")).toEqual([
          "mcp_local_echo",
          "mcp_local_refuse",
        ]);
        expect(await registry.dispatch("mcp_local_echo", { value: "ok" })).toBe(
          toolResult(undefined, { content: "ok", untrusted: true }),
        );
        expect(await registry.dispatch("mcp_local_refuse", {})).toBe(
          toolError("denied", { untrusted: true }),
        );
      } finally {
        await manager?.shutdown();
      }
      expect(registry.namesInToolset("mcp-local")).toEqual([]);
      expect(peer.events).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/list",
        "tools/list",
        "tools/call",
        "tools/call",
        "delete fixture-session",
      ]);
    } finally {
      peer.close();
    }
  });

  async function dispatchContract(name: string, value: string) {
    const peer = await remote("contracts");
    const registry = new ToolRegistry();
    try {
      const manager = await open(registry, peer.spec);
      try {
        const result = await registry.dispatch("mcp_local_" + name, { value });
        return { result, events: peer.events };
      } finally {
        await manager?.shutdown();
      }
    } finally {
      peer.close();
    }
  }

  function expectUntrustedError(result: string, pattern: RegExp) {
    const envelope = JSON.parse(result) as { error?: unknown };
    expect(envelope.error).toMatch(pattern);
    expect(envelope).toEqual({ error: envelope.error, untrusted: true });
  }

  it.each(["missing", "invalid", "valid", "error"] as const)(
    "checks %s output against the first page's schema after reading the last page",
    async (value) => {
      const { result } = await dispatchContract("checked", value);
      if (value === "valid") {
        expect(result).toBe(toolResult(undefined, { content: "example", untrusted: true }));
      } else if (value === "error") {
        expect(result).toBe(toolError("example", { untrusted: true }));
      } else {
        expectUntrustedError(
          result,
          value === "missing" ? /did not return structured content/u : /output schema.*string/u,
        );
      }
    },
  );

  it("refuses task-only tools on earlier pages without sending tools/call", async () => {
    const { result, events } = await dispatchContract("task", "unexpected");
    expectUntrustedError(result, /requires task-based execution/u);
    expect(events).not.toContain("tools/call");
  });

  it("keeps a rejected JSON-RPC call's code, message and untrusted origin", async () => {
    const { result } = await dispatchContract("refuse", "rpc");
    expectUntrustedError(result, /-32602.*invalid parameters/u);
  });

  it.each(["repeat", "endless"] as const)(
    "rejects %s pagination before registry mutation",
    async (mode) => {
      const peer = await remote(mode);
      const registry = new ToolRegistry();
      try {
        await expect(open(registry, peer.spec)).rejects.toThrow(
          mode === "repeat" ? /cursor/u : /page limit/u,
        );
        expect(peer.events.filter((e) => e === "tools/list")).toHaveLength(
          mode === "repeat" ? 2 : 32,
        );
        expect(peer.events.at(-1)).toBe("delete fixture-session");
        expect(registry.namesInToolset("mcp-local")).toEqual([]);
      } finally {
        peer.close();
      }
    },
  );
});
