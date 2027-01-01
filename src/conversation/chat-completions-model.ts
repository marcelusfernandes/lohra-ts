import { localCapacity } from "../orchestration/capacity-action.js";
import { projectMcpResults } from "../context/mcp-context.js";
import { ChatCompletionsClient, ChatCompletionsTransport } from "../transports/index.js";
import type { ModelRequest, ModelTransport } from "./types.js";

export class ChatCompletionsModel implements ModelTransport {
  private readonly adapter = new ChatCompletionsTransport();

  public constructor(
    private readonly client: ChatCompletionsClient,
    private readonly streaming = false,
  ) {}

  public complete(request: ModelRequest) {
    const base = this.adapter.buildKwargs({
      model: request.model,
      messages: projectMcpResults(request.messages),
      system: request.system,
      tools: request.tools,
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      effort: request.effort,
      toolChoice: request.toolChoice ?? null,
    });
    const kwargs = request.openRouterTrace ? { ...base, ...request.openRouterTrace } : base;
    return this.streaming
      ? this.client.stream(
          kwargs,
          request.onText ? { onText: request.onText } : {},
          request.signal,
          request[localCapacity],
        )
      : this.client.create(kwargs, request.signal, request[localCapacity]);
  }

  public close(): Promise<void> {
    return this.client.close();
  }
}
