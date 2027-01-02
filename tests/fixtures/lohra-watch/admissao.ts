import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";

import { ConversationRuntime } from "../../../src/conversation/runtime.js";
import type { ModelTransport } from "../../../src/conversation/types.js";
import { RequestRepository } from "../../../src/server/request-repository.js";
import { openStateForEnvironment } from "../../../src/state/connection.js";
import { openActivityHost, observeTurn } from "../../../src/watch/host-integration.js";

const endpoint = process.argv[2];
if (!endpoint) throw new Error("provedor controlado ausente");
const connection = openStateForEnvironment(process.env);
const activity = openActivityHost(connection, process.env);
const transport: ModelTransport = {
  async complete() {
    // A barreira pertence ao adaptador controlado, fora do observador.
    process.send?.("aguardando admissão local");
    await Promise.race([
      once(process, "message"),
      pause(6_000, undefined, { ref: false }).then(() => {
        throw new Error("prazo de admissão controlada");
      }),
    ]);
    const response = await fetch(endpoint, { method: "POST", body: "{}" });
    if (!response.ok) throw new Error("provedor controlado falhou");
    await response.text();
    return {
      content: "WATCH_PRIVADO_RESPOSTA",
      toolCalls: [],
      finishReason: "stop",
      reasoning: null,
      providerData: null,
      usage: null,
    };
  },
  close: () => undefined,
};
try {
  const runtime = new ConversationRuntime({
    idSource: () => "sessao-controlada",
    clock: () => Date.now() / 1000,
    promptSnapshot: () => "WATCH_PRIVADO_SISTEMA",
    repository: new RequestRepository([]),
    transport,
    ...(activity ? { activity: activity.conversation } : {}),
  });
  await observeTurn(activity, "sessao-controlada", () =>
    runtime.runTurn({
      input: "WATCH_PRIVADO_PEDIDO",
      provider: "openrouter",
      model: "openai/gpt-4o-mini",
      cwd: process.cwd(),
    }),
  );
} finally {
  await activity?.close();
  connection.close();
  process.disconnect?.();
}
