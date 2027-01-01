import type { ServerResponse } from "node:http";

export const privateText = "WATCH_PRIVADO_TAREFA_1321";
export interface ModelRequest {
  readonly at: number;
  readonly raw: string;
  readonly response: ServerResponse;
}

interface OfferedTool {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

export function call(name: string, args: object, id = privateText + "_ID") {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } } as const;
}

export function respond(
  request: ModelRequest | undefined,
  text = "WATCH_PRIVADO_RESPOSTA_1321",
  tools: readonly OfferedTool[] = [],
) {
  if (!request) throw new Error("sem solicitação do produtor");
  const { stream } = JSON.parse(request.raw) as { stream?: boolean };
  const finish_reason = tools.length ? "tool_calls" : "stop";
  const message = tools.length
    ? { role: "assistant", content: null, tool_calls: tools }
    : { role: "assistant", content: text };
  const usage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 };
  if (stream) {
    const delta = tools.length
      ? {
          role: "assistant",
          tool_calls: tools.map((tool, index) => ({ ...tool, index })),
        }
      : message;
    request.response.writeHead(200, { "Content-Type": "text/event-stream" });
    request.response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], usage })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }
  request.response.writeHead(200, { "Content-Type": "application/json" });
  request.response.end(JSON.stringify({ choices: [{ message, finish_reason }], usage }));
}

export function toolOutput(request: ModelRequest, name: string) {
  const { messages } = JSON.parse(request.raw) as {
    messages: readonly { role: string; name?: string; content: string; tool_call_id?: string }[];
  };
  return messages.findLast(
    (message) => message.role === "tool" && message.tool_call_id === privateText + name,
  )?.content;
}

export function valueFrom(content: string | undefined): unknown {
  if (content === undefined) throw new Error("falta saída da ferramenta controlada");
  return JSON.parse(content) as unknown;
}
