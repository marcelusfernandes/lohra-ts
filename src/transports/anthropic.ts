import type { BuildKwargsOptions } from "./types.js";

// IDs exatos da reserva. As mensagens públicas do workflow só podem conter
// texto desta lista, nunca o nome de uma ferramenta ou outro dado do pedido.
const automaticOnly = ["claude-sonnet-5-5", "claude-sonnet-5-6", "claude-opus-5-5"];
const forcedErrors = new Map(
  automaticOnly.map((model) => [
    model,
    `${model} não aceita tool_choice obrigatório. Use claude-haiku-5-5 ou claude-opus-4-8.`,
  ]),
);
export const ANTHROPIC_TOOL_DIAGNOSTICS = Object.freeze([...forcedErrors.values()]);

export function anthropicToolChoiceError(model: string): string | undefined {
  return forcedErrors.get(model);
}

// anthropic-version 2023-06-01 (client.ts) ainda aceita o valor padrão 1.
// Ao mudar a versão, rever a tabela em docs/anthropic-ferramentas.md.
const fixedTemperature = new Set([...automaticOnly, "claude-haiku-5-5", "claude-opus-4-8"]);

export function validateAnthropicRequest({
  model,
  toolChoice,
  temperature,
}: BuildKwargsOptions): void {
  if (toolChoice != null) {
    const error = anthropicToolChoiceError(model);
    if (error !== undefined) throw new Error(error);
  }
  if (temperature != null && temperature !== 1 && fixedTemperature.has(model)) {
    throw new Error(
      `${model} aceita apenas temperature 1. Omita --temperature para usar o padrão.`,
    );
  }
}
