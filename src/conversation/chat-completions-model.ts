import { localCapacity } from "../orchestration/capacity-action.js";
import { projectMcpResults } from "../context/mcp-context.js";
import {
  ChatCompletionsClient,
  ChatCompletionsTransport,
  ProviderCallFailed,
} from "../transports/index.js";
import { observeChatFailureUsage } from "../transports/stream-integrity.js";
import { chatProgress, type ModelRequest, type ModelTransport } from "./types.js";

export class ChatCompletionsModel implements ModelTransport {
  private readonly adapter = new ChatCompletionsTransport();

  public constructor(
    private readonly client: ChatCompletionsClient,
    private readonly streaming = false,
  ) {}

  public complete(request: ModelRequest) {
    const progress = request[chatProgress];
    if (progress) progress.submitted = false;
    const onPost =
      progress &&
      (() => {
        progress.submitted = true;
      });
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
    const complete = () =>
      this.streaming
        ? this.client.stream(
            kwargs,
            request.onText ? { onText: request.onText } : {},
            request.signal,
            request[localCapacity],
            onPost,
          )
        : this.client.create(kwargs, request.signal, request[localCapacity], onPost);
    if (!progress) return complete();
    const { pending, failureUsage } = observeChatFailureUsage(complete);
    // Antes da sanitização numa escrita, observe só os contadores. Devolva a
    // promessa original para não consultar "then" da resposta duas vezes (#1357).
    void pending.then(
      () => undefined,
      (cause: unknown) => {
        if (!progress.submitted) return;
        if (cause instanceof ProviderCallFailed && cause.statusCode !== undefined)
          progress.httpFailure = true;
        else progress.failureUsage = failureUsage(cause);
      },
    );
    return pending;
  }

  public close(): Promise<void> {
    return this.client.close();
  }
}
