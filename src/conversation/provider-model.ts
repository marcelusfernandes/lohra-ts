import { localCapacity } from "../orchestration/capacity-action.js";
import { projectMcpResults } from "../context/mcp-context.js";
import {
  AnthropicMessagesClient,
  AnthropicMessagesTransport,
  ResponsesClient,
  ResponsesTransport,
  type NormalizedResponse,
} from "../transports/index.js";
import { observeAnthropicRead } from "../transports/anthropic-stream.js";
import { ProviderCallFailed } from "../transports/errors.js";
import { chatProgress, type ModelRequest, type ModelTransport } from "./types.js";

export class AnthropicMessagesModel implements ModelTransport {
  private readonly adapter = new AnthropicMessagesTransport();

  public constructor(
    private readonly client: AnthropicMessagesClient,
    private readonly streaming = false,
  ) {}

  public async complete(request: ModelRequest): Promise<NormalizedResponse> {
    const progress = request[chatProgress];
    if (progress) progress.submitted = false;
    const onPost =
      progress &&
      (() => {
        progress.submitted = true;
      });
    const kwargs = this.adapter.buildKwargs({
      model: request.model,
      messages: projectMcpResults(request.messages),
      system: request.system,
      tools: request.tools,
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      effort: request.effort,
      toolChoice: request.toolChoice ?? null,
    });
    const send = () => {
      if (this.streaming)
        return this.client.stream(
          kwargs,
          request.onText ? { onText: request.onText } : {},
          request.signal,
          request[localCapacity],
          onPost,
        );
      return this.client.create(kwargs, request.signal, request[localCapacity], onPost);
    };
    if (!progress) return send();
    const { pending, failureUsage } = observeAnthropicRead(send);
    try {
      return await pending;
    } catch (error) {
      if (error instanceof ProviderCallFailed && error.statusCode !== undefined)
        progress.httpFailure = true;
      else progress.failureUsage = failureUsage(error);
      throw error;
    }
  }

  public close(): Promise<void> {
    return this.client.close();
  }
}

export class ResponsesModel implements ModelTransport {
  private readonly adapter = new ResponsesTransport();

  public constructor(private readonly client: ResponsesClient) {}

  public complete(request: ModelRequest): Promise<NormalizedResponse> {
    return this.client.create(
      this.adapter.buildKwargs({
        model: request.model,
        messages: projectMcpResults(request.messages),
        system: request.system,
        tools: request.tools,
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        effort: request.effort,
        toolChoice: request.toolChoice ?? null,
      }),
      request.signal,
      request[localCapacity],
    );
  }

  public close(): Promise<void> {
    return this.client.close();
  }
}
