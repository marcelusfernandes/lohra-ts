import { describe, expect, it } from "vitest";

import { formatProviderFailureMessage } from "../src/serialization/provider-error-message.js";
import {
  ChatCompletionsTransport,
  classifyProviderError,
  createChatCompletionsClient,
  ProviderCallFailed,
  publicCauseMessage,
  type ChatHttpRequest,
} from "../src/transports/index.js";

const schema = {
  type: "object",
  properties: { approved: { type: "boolean" } },
  required: ["approved"],
};
const tool = { type: "function", function: { name: "StructuredOutput", parameters: schema } };
const options = {
  model: "fixture/reviewer",
  messages: [{ role: "user", content: "PRIVATE_PROMPT" }],
  system: "Check the input",
  temperature: 0,
  maxTokens: 512,
  tools: [tool],
};

describe("OpenRouter tool_choice (#1080)", () => {
  it("changes only the choice, keeps the declared synthetic tool and rejects without retry or raw data", async () => {
    const requests: ChatHttpRequest[] = [];
    const client = createChatCompletionsClient(
      "openrouter",
      { OPENROUTER_API_KEY: "PRIVATE_KEY" },
      {
        http: {
          post: (request) => {
            requests.push(request);
            const forced = Object.hasOwn(JSON.parse(request.body) as object, "tool_choice");
            const payload = forced
              ? {
                  error: {
                    message: "Provider returned error",
                    metadata: {
                      raw: JSON.stringify({
                        error: {
                          message: "tool_choice is not supported by this model",
                          request: request.body,
                        },
                      }),
                    },
                    headers: request.headers,
                    private: "PRIVATE_BODY",
                  },
                }
              : { choices: [{ finish_reason: "stop", message: { content: "free" } }] };
            return Promise.resolve({
              status: forced ? 400 : 200,
              headers: new Headers({ "x-test": "PRIVATE_HEADER" }),
              body: new TextEncoder().encode(JSON.stringify(payload)),
            });
          },
        },
      },
    );
    const transport = new ChatCompletionsTransport();
    const free = await client.create(transport.buildKwargs(options));
    expect(free.content).toBe("free");
    const error: unknown = await client
      .create(transport.buildKwargs({ ...options, toolChoice: "StructuredOutput" }))
      .catch((e: unknown) => e);
    expect(requests).toHaveLength(2);
    const control = JSON.parse(requests[0]?.body ?? "") as Record<string, unknown>;
    expect(control).not.toHaveProperty("tool_choice");
    expect(control.tools).toEqual([tool]);
    expect(JSON.parse(requests[1]?.body ?? "")).toEqual({
      ...control,
      tool_choice: { type: "function", function: { name: "StructuredOutput" } },
    });
    expect(error).toBeInstanceOf(ProviderCallFailed);
    expect(classifyProviderError(error)).toBe("tool_choice_unsupported");
    const outer = new Error("turn failed", { cause: error });
    for (const message of [
      formatProviderFailureMessage(outer),
      publicCauseMessage(outer),
      String(error),
    ]) {
      expect(message).toContain("tool_choice");
      expect(message).toContain("choose a compatible route");
      expect(message).not.toMatch(/PRIVATE|metadata|raw|authorization|headers/iu);
    }
    await client.close();
  });

  it.each([
    "tool_choice is not supported",
    "This model does not support `tool_choice`.",
    "Thinking may not be enabled when tool_choice forces tool use.",
    "Unsupported parameter: 'tool_choice'",
  ])("recognizes explicit refusal %s", (message) => {
    const cause = new ProviderCallFailed(message, {
      statusCode: 400,
      payload: { error: { message }, prompt: "PRIVATE" },
    });
    expect(classifyProviderError(cause)).toBe("tool_choice_unsupported");
    expect(formatProviderFailureMessage(new Error("failed", { cause }))).not.toContain("PRIVATE");
  });

  it.each([
    "bad request",
    "Invalid tool_choice: missing function.name",
    "tool_choice is supported, schema is not supported",
    "The model does not support temperature. Check tool_choice.",
    "Prompt: tool_choice is not supported",
  ])("does not infer a capability failure from %s", (message) => {
    const cause = new ProviderCallFailed(message, {
      statusCode: 400,
      payload: {
        error: { message, metadata: { raw: '{"prompt":"tool_choice is not supported"}' } },
        prompt: "tool_choice is not supported",
      },
    });
    expect(classifyProviderError(cause)).toBe("unknown");
    expect(cause.message).toBe(message);
  });

  it("preserves other status codes and generic unparseable diagnostics", () => {
    const message = "tool_choice is not supported";
    expect(classifyProviderError(new ProviderCallFailed(message, { statusCode: 500 }))).toBe(
      "route_fault",
    );
    for (const raw of ["{broken", "a".repeat(100_000) + message]) {
      const cause = new ProviderCallFailed("Provider returned error", {
        statusCode: 400,
        payload: { error: { metadata: { raw } } },
      });
      expect(classifyProviderError(cause)).toBe("unknown");
    }
  });
});
