import type { OrchestrationCore } from "./core.js";

// O host cria o núcleo por sessão. O plano e o modelo não podem escolher
// a sessão de origem de uma entrega.
const sessions = new WeakMap<OrchestrationCore, string>();

export function bindChildSession(core: OrchestrationCore, session: string): OrchestrationCore {
  if (sessions.has(core)) throw new Error("child session already bound");
  sessions.set(core, session);
  return core;
}

export function childSession(core: OrchestrationCore): string | undefined {
  return sessions.get(core);
}
