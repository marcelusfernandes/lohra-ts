type Message = Readonly<Record<string, unknown>>;

export const MCP_RESULT_MAX_BYTES = 8192;

export function projectMcpResults(_messages: readonly Message[]): readonly Message[] {
  throw new Error("not implemented: projectMcpResults");
}
