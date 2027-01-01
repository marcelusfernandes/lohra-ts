import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";

const ceiling = {
  maxFiles: 1024,
  maxFileBytes: 4 * 1024 * 1024,
  maxBytes: 32 * 1024 * 1024,
  timeoutMs: 60000,
};
type Limits = typeof ceiling;

export interface CandidateOptions {
  source: string;
  tempRoot: string;
  reference: string;
  scope: readonly string[];
  limits?: Partial<Limits>;
  signal?: AbortSignal;
}

export class CandidateError extends Error {
  constructor(
    readonly code: string,
    readonly cleanupFailed = false,
  ) {
    super(code);
    this.name = "CandidateError";
  }
}

export function refuse(code: string): never {
  throw new CandidateError(code);
}

// Nenhum erro bruto do sistema, stderr ou argumento de processo sai no recibo.
export function fault(value: unknown, cleanupFailed = false) {
  if (value instanceof CandidateError)
    return new CandidateError(value.code, cleanupFailed || value.cleanupFailed);
  return new CandidateError("io", cleanupFailed);
}

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function overlaps(parent: string, child: string) {
  return child === parent || child.startsWith(parent + "/");
}

const sensitive =
  /^(?:\.git|\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|ecdsa|ed25519|dsa)|.*\.(?:pem|key|p12|pfx))$/iu;
export function checkedPath(path: string) {
  if (
    typeof path !== "string" ||
    isAbsolute(path) ||
    Buffer.byteLength(path) > 1024 ||
    Buffer.from(path).toString() !== path ||
    path.includes("\ufffd") ||
    path.includes("\\") ||
    path.normalize("NFC") !== path ||
    /\p{Cc}/u.test(path)
  )
    refuse("path");
  const parts = path.split("/");
  if (parts.length > 32 || parts.some((p) => !p || p === "." || p === "..")) refuse("path");
  if (parts.some((p) => sensitive.test(p))) refuse("sensitive");
  return path;
}

export function pin(options: CandidateOptions) {
  const { reference, scope, signal } = options;
  if (typeof reference !== "string" || !/^[0-9a-f]{40}$/u.test(reference)) refuse("reference");
  if (!Array.isArray(scope) || !scope.length || scope.length > 256) refuse("scope");
  const names = scope.map(checkedPath).sort();
  for (const [i, path] of names.entries()) {
    if (names.slice(i + 1).some((other) => overlaps(path, other))) refuse("scope");
  }
  const limits = {
    maxFiles: 256,
    maxFileBytes: 1024 * 1024,
    maxBytes: 8 * 1024 * 1024,
    timeoutMs: 15000,
    ...options.limits,
  };
  for (const name of Object.keys(limits) as (keyof Limits)[]) {
    const amount = limits[name];
    if (
      !Object.hasOwn(ceiling, name) ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > ceiling[name]
    )
      refuse("limits");
  }
  return { reference, scope: names, signal, limits };
}

export function budget(plan: ReturnType<typeof pin>) {
  const deadline = performance.now() + plan.limits.timeoutMs;
  function remaining() {
    if (plan.signal?.aborted) refuse("cancelled");
    const left = Math.ceil(deadline - performance.now());
    if (left <= 0) refuse("timeout");
    return left;
  }
  return { ...plan, remaining };
}
export type Budget = ReturnType<typeof budget>;

// Um orçamento independente para cada inventário, sem descontar blobs repetidos.
export function quota({ limits, remaining }: Budget) {
  let total = 0;
  let count = 0;
  return (size: number) => {
    remaining();
    if (++count > limits.maxFiles) refuse("file-count");
    if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxFileBytes) refuse("file-size");
    total += size;
    if (total > limits.maxBytes) refuse("volume");
  };
}
