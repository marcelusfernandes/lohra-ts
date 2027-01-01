import type { ChildToolDispatch } from "../orchestration/core.js";
import type { RegistryDispatch, ToolArguments, ToolKwargs } from "../tools/types.js";
import { bindToolActivity, toolActivity, ToolActivity } from "../tools/tool-activity.js";
import { observedFailure } from "./call-failure.js";
import type { WorkflowScope } from "./workflow-activity.js";

// Só entre o adaptador e a entrada do sandbox. Não altere os argumentos:
// o sandbox, a auditoria, o registro e o manifesto recebem o mesmo objeto.
// O vínculo atravessa a fila de capacidade por posição, mesmo com args iguais.
const operation = Symbol("workflowTool");
type Local = ToolKwargs & { readonly [operation]?: ToolActivity };

function create(scope: WorkflowScope, signal: AbortSignal): ToolActivity | undefined {
  const { producer, context } = scope;
  return producer.capture(
    () =>
      new ToolActivity(signal, (fact) => {
        producer.emit(context, fact);
      }),
  );
}

export function declineWorkflowTool(
  scope: WorkflowScope | undefined,
  phase: "failed" | "refused",
): void {
  if (scope) create(scope, new AbortController().signal)?.finish(phase);
}

/** A lista de ferramentas já admitiu a proposta sem agente. A montagem
 * falhou antes de existir o despacho que normalmente observaria a chamada. */
export function failWorkflowPreparation(
  scope: WorkflowScope | undefined,
  signal: AbortSignal,
): void {
  if (!scope) return;
  const tool = create(scope, signal);
  tool?.admit();
  tool?.finish("failed");
}

/** O vínculo de #1317 já existe quando o parser do laço entregou os args.
 * Sem laço, só o manipulador reconhecido pode comprovar started/completed.
 * Uma promessa opaca que devolve um envelope produz apenas returned. */
export function observeWorkflowTool(
  scope: WorkflowScope | undefined,
  dispatch: RegistryDispatch,
  signal?: AbortSignal,
): ChildToolDispatch {
  if (!scope) return dispatch;
  return (name, args) => {
    if (toolActivity(args)) return dispatch(name, args);
    const request = signal ?? new AbortController().signal;
    const tool = create(scope, request);
    if (!tool) return dispatch(name, args);
    tool.admit();
    const local: Local = { [operation]: tool };
    try {
      const work = dispatch(name, args, local);
      // O prazo de quem espera não encerra o despacho. Observe a promessa
      // original e devolva-a sem inserir outro await na corrida com o prazo.
      void work.then(
        () => {
          tool.finish("returned");
        },
        (error: unknown) => {
          tool.finish(observedFailure(error, request));
        },
      );
      return work;
    } catch (error) {
      tool.finish(observedFailure(error, request));
      throw error;
    }
  };
}

/** A entrada no registro é síncrona, tal como a ligação no parser do laço.
 * O registro captura a referência antes de aguardar o manipulador. Soltá-la
 * aqui permite reutilizar o mesmo argumento em duas operações sobrepostas. */
export function throughWorkflowSandbox<T>(
  args: ToolArguments,
  local: Local | undefined,
  run: () => T,
): T {
  const tool = local?.[operation];
  if (!tool) return run();
  const release = tool.dispatch(tool, () => bindToolActivity(tool, args));
  try {
    return run();
  } finally {
    release?.();
  }
}
