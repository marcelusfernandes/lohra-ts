import { createHash } from "node:crypto";

export type CapacityScope = "process" | "external";
export type CapacityStatus = "queued" | "reserved" | "active" | "uncertain";
export type CapacityCause = "expired" | "cleanup-unconfirmed" | "owner-gone" | "renewal-failed";

export interface CapacityReceipt {
  readonly tag: string;
  readonly generation: number;
  readonly secret: string;
}

export interface CapacityExecution {
  readonly holder: string;
  readonly tag: string;
  readonly generation: number;
  readonly phase: CapacityStatus;
  readonly owner_pid: number | null;
  readonly executor_scope: CapacityScope | null;
  readonly receipt_hash: string | null;
  readonly uncertainty: CapacityCause | null;
  readonly renewals: number;
}

type Presence = "owner-visible" | "owner-unverified" | "owner-gone";

export interface CapacityRecovery {
  readonly tag: string;
  readonly generation: number;
  readonly owner: string;
  readonly pid: number | null;
  readonly phase: CapacityStatus;
  readonly scope: CapacityScope | null;
  readonly cause: CapacityCause | null;
  readonly reason: Presence | "legacy" | "receipt-required";
  readonly next: "wait-owner" | "retry-probe" | "recover" | "verify-executor" | "contact-owner";
}

// No mesmo host e espaço de PIDs, ESRCH prova ausência. Nunca inferir
// identidade da presença de um número: pode ser outro processo, ou estar
// parado. A sonda não envia sinais nem consulta argumentos de terceiros.
export function capacityOwnerPresence(pid: number): Presence {
  try {
    process.kill(pid, 0);
    return "owner-visible";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "owner-gone";
    if (code === "EPERM") return "owner-unverified";
    throw error;
  }
}

function diagnosis(row: CapacityExecution): Pick<CapacityRecovery, "reason" | "next"> {
  if (row.owner_pid === null || row.executor_scope === null) {
    return { reason: "legacy", next: "contact-owner" };
  }
  const reason = capacityOwnerPresence(row.owner_pid);
  if (reason === "owner-visible") return { reason, next: "wait-owner" };
  if (reason === "owner-unverified") return { reason, next: "retry-probe" };
  if (
    (row.executor_scope === "external" || row.uncertainty === "cleanup-unconfirmed") &&
    (row.phase === "active" || row.phase === "uncertain")
  ) {
    return { reason: "receipt-required", next: "verify-executor" };
  }
  return { reason, next: "recover" };
}

export function inspectExecution(row: CapacityExecution): CapacityRecovery {
  return Object.freeze({
    tag: row.tag,
    generation: row.generation,
    owner: createHash("sha256").update(row.holder).digest("hex"),
    pid: row.owner_pid,
    phase: row.phase,
    scope: row.executor_scope,
    cause: row.uncertainty,
    ...diagnosis(row),
  });
}

export function receiptHash(receipt: CapacityReceipt): string {
  return createHash("sha256")
    .update(JSON.stringify([receipt.generation, receipt.tag, receipt.secret]))
    .digest("hex");
}

/** Só o diagnóstico refeito sob lock decide. A referência é pública e o
 * recibo privado é entregue pelo supervisor depois do término físico. */
export function canRecover(
  current: CapacityRecovery,
  expected: CapacityRecovery,
  hash: string | null,
  receipt?: CapacityReceipt,
): boolean {
  if (
    current.generation !== expected.generation ||
    current.tag !== expected.tag ||
    current.owner !== expected.owner ||
    current.pid !== expected.pid ||
    current.scope !== expected.scope ||
    (current.phase !== expected.phase &&
      !(expected.phase === "active" && current.phase === "uncertain"))
  )
    return false;
  if (current.reason === "owner-gone") return true;
  return (
    current.reason === "receipt-required" &&
    receipt?.generation === current.generation &&
    receipt.tag === current.tag &&
    typeof receipt.secret === "string" &&
    receipt.secret.length === 36 &&
    hash === receiptHash(receipt)
  );
}
