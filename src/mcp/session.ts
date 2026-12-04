import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import type { MCPServerConfig } from "./config.js";

export interface MCPSession {
  listTools(): Promise<readonly unknown[]>;
  callTool(name: string, args: Readonly<Record<string, unknown>>): Promise<unknown>;
  close(): Promise<void>;
}

export type SessionFactory = (config: MCPServerConfig) => Promise<MCPSession>;

const REQUEST_MS = 30_000;
const MAX_PAGES = 32;
const MAX_TOOLS = 1_024;

// Client.listTools replaces the SDK's output and task metadata on each page.
// Read pages via the same SDK schema, then publish one complete contract map.
async function discover(client: Client): Promise<readonly Tool[]> {
  const { ListToolsResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const seen = new Set<string>();
  const tools: Tool[] = [];
  const signal = AbortSignal.timeout(REQUEST_MS);
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await client.request(
      { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
      ListToolsResultSchema,
      { signal, timeout: REQUEST_MS },
    );
    if (tools.length + result.tools.length > MAX_TOOLS) throw new Error("MCP tool limit exceeded");
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (cursor === undefined) return tools;
    if (seen.has(cursor)) throw new Error("MCP repeated tools/list cursor");
    seen.add(cursor);
  }
  throw new Error("MCP tools/list page limit exceeded");
}

interface ToolContract {
  readonly requiresTask: boolean;
  readonly validate: JsonSchemaValidator<unknown> | undefined;
}

async function contractsFor(tools: readonly Tool[]): Promise<ReadonlyMap<string, ToolContract>> {
  const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
  const validator = new AjvJsonSchemaValidator();
  return new Map(
    tools.map((tool) => [
      tool.name,
      {
        requiresTask: tool.execution?.taskSupport === "required",
        // ListToolsResultSchema already validated the JSON. Its Zod type permits
        // explicit undefined on optional fields, which JSON cannot represent.
        validate: tool.outputSchema && validator.getValidator(tool.outputSchema as JsonSchemaType),
      },
    ]),
  );
}

// Keep the SDK out of the startup path for users without configured servers.
async function start(transport: Transport, terminate?: () => Promise<void>): Promise<MCPSession> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { McpError, ErrorCode } = await import("@modelcontextprotocol/sdk/types.js");
  // On an initialization error the SDK starts close() without waiting for it.
  // Join that same operation so the caller never races an exiting child.
  class SessionClient extends Client {
    #closing?: Promise<void>;
    override close(): Promise<void> {
      return (this.#closing ??= this.#shutdown());
    }
    async #shutdown(): Promise<void> {
      try {
        await terminate?.();
      } finally {
        await super.close();
      }
    }
  }
  const client = new SessionClient({ name: "lohra-ts", version: "1" });
  let timer: NodeJS.Timeout | undefined;
  try {
    // The SDK request deadline alone does not cover transport startup or the
    // final notifications/initialized write.
    await Promise.race([
      client.connect(transport, { timeout: REQUEST_MS }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("MCP initialization timed out"));
        }, REQUEST_MS);
      }),
    ]);
  } catch (error) {
    try {
      await client.close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "MCP initialization and cleanup failed", {
        cause: cleanup,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  let contracts: ReadonlyMap<string, ToolContract> = new Map();
  return {
    async listTools() {
      const tools = await discover(client);
      contracts = await contractsFor(tools);
      return tools;
    },
    async callTool(name, args) {
      const contract = contracts.get(name);
      try {
        if (contract?.requiresTask)
          throw new McpError(
            ErrorCode.InvalidRequest,
            "Tool " + name + " requires task-based execution",
          );
        const result = await client.callTool({ name, arguments: { ...args } }, undefined, {
          timeout: REQUEST_MS,
        });
        if (contract?.validate) {
          if (!result.structuredContent) {
            if (!result.isError)
              throw new McpError(
                ErrorCode.InvalidRequest,
                "Tool " + name + " has an output schema but did not return structured content",
              );
          } else {
            const check = contract.validate(result.structuredContent);
            if (!check.valid)
              throw new McpError(
                ErrorCode.InvalidParams,
                "Structured content does not match the tool's output schema: " + check.errorMessage,
              );
          }
        }
        return result;
      } catch (error) {
        // JSON-RPC errors can carry text from the peer. Route them through
        // wrapCallResult just like the server's explicit isError responses.
        const text = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: "text", text }] };
      }
    },
    close: () => client.close(),
  };
}

export async function connectStdioSession(config: MCPServerConfig): Promise<MCPSession> {
  if (!config.command) throw new Error("MCP stdio requires a command");
  const args = config.args.map((arg) => {
    if (typeof arg !== "string") throw new Error("MCP stdio args must be strings");
    return arg;
  });
  const env = Object.fromEntries(
    Object.entries(config.env).map(([key, value]) => {
      if (typeof value !== "string") throw new Error("MCP stdio env values must be strings");
      return [key, value] as const;
    }),
  );
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  return start(new StdioClientTransport({ command: config.command, args, env }));
}

export async function connectHttpSession(config: MCPServerConfig): Promise<MCPSession> {
  const url = config.url && URL.canParse(config.url) ? new URL(config.url) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("MCP requires an HTTP(S) URL without embedded credentials");
  }
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: (input, init) => {
      // An optional GET stream stays open for notifications until close().
      if (init?.method === "GET") return fetch(input, init);
      const deadline = AbortSignal.timeout(init?.method === "DELETE" ? 5_000 : REQUEST_MS);
      const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
      return fetch(input, { ...init, signal });
    },
  });
  return start(transport, () => transport.terminateSession());
}

export interface ConnectSessionOptions {
  readonly stdio?: (config: MCPServerConfig) => Promise<MCPSession>;
  readonly http?: (config: MCPServerConfig) => Promise<MCPSession>;
}

/** Route a config to the connector for its transport and reject unknown
 * runtime values explicitly, mirroring the oracle instead of falling through
 * to HTTP when an untyped caller constructs a config by hand. */
export function connectSession(
  config: MCPServerConfig,
  options: ConnectSessionOptions = {},
): Promise<MCPSession> {
  const stdio = options.stdio ?? connectStdioSession;
  const http = options.http ?? connectHttpSession;
  const transport: unknown = config.transport;
  if (transport === "stdio") return stdio(config);
  if (transport === "http") return http(config);
  const cited = transport === undefined ? "undefined" : JSON.stringify(transport);
  return Promise.reject(new Error(`MCP transport ${cited} not supported`));
}

/**
 * Mutable indirection point `registerConfiguredMcpServers` reads its default
 * `sessionFactory` from. ES module named exports are read-only bindings from
 * outside the defining module, so a harness cannot reassign `connectSession`
 * itself the way the oracle's `mcp_fixture.py` reassigns
 * `lohra.mcp.session.connect_session` as a plain module attribute. A
 * `node --import <loader>` script can still mutate this object's `current`
 * property before `dist/cli.js` runs, since both resolve the same cached
 * module instance -- the same "patch shared state before construction, never
 * touch product source" precedent as T18's `t18-mutant-loader.mjs`.
 */
export const defaultSessionFactory: { current: SessionFactory } = {
  current: connectSession,
};
