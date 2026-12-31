export interface ChatWriteRequest {
  readonly cwd: string;
  readonly request: string;
  readonly contractDigest: string | null;
  readonly obligations: readonly ["write_file"] | readonly ["write_file", "read_file"];
}

export interface ChatWriteIntent extends Omit<ChatWriteRequest, "cwd"> {
  readonly version: 1;
  readonly sessionId: string;
  readonly pending: string;
  readonly root: string;
  readonly rootIdentity: string;
  readonly createdAtMs: number;
}

export type ChatIntentState =
  | { readonly status: "pending"; readonly intent: ChatWriteIntent }
  | { readonly status: "absent" | "expired" | "committed" };

export function reserveWrite(): never {
  throw new Error("not implemented: reserveWrite");
}

export function readIntent(): never {
  throw new Error("not implemented: readIntent");
}
