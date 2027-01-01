import { resolve } from "node:path";
import type { WorkflowSpec, JsonRecord, Node } from "./types.js";
import { digest, isRecord, readResumePayload } from "./resume-identity-json.js";

export const MAX_CHILDREN = 8;

export interface ChildReceipt {
  readonly version: 1;
  readonly node: string;
  readonly required: boolean;
  readonly verify: "text" | "checks";
  readonly status: "validated" | "failed" | "cancelled" | "missing";
  readonly cost: "measured" | "unknown" | "reused";
  readonly run: string;
  readonly session: string;
  readonly profile: string;
  readonly objective: string;
  readonly material: string;
  readonly criterion: string;
  readonly destination: string;
  readonly segment: string;
  readonly source_segment: string;
  readonly sub_id: string | null;
  readonly attempt: number;
  readonly turn: number;
  readonly cell: string | null;
  readonly response: string | null;
  readonly physical: string | null;
  readonly sha256: string | null;
}

export type SealedReceipt = ChildReceipt & { readonly checksum: string };

// A comparação antes do registro e a emissão do recibo usam exatamente a
// mesma identidade. O segmento muda a cada aquisição e fica fora dela.
export function childIdentity(
  spec: WorkflowSpec,
  args: JsonRecord,
  session: string,
  home: string,
  runId: string,
) {
  const scope = {
    session: digest("sessionId", session),
    profile: digest("profile", resolve(home)),
    run: digest("runId", runId),
    material: digest("material", args),
    criterion: digest("criterion", spec.meta.contracts),
  };
  return (producer: Node, path: string) => ({
    ...scope,
    node: producer.id,
    objective: digest("obligation", [spec.name, producer.fields]),
    destination: digest("destination", resolve(path)),
  });
}

const binding = [
  "node",
  "session",
  "profile",
  "run",
  "objective",
  "material",
  "criterion",
  "destination",
  "required",
  "verify",
] as const;
export function sameObligation(
  row: SealedReceipt,
  expected: Readonly<Record<(typeof binding)[number], unknown>>,
): boolean {
  return binding.every((key) => row[key] === expected[key]);
}

export function rebind({ checksum: _, ...row }: SealedReceipt, segment: string): ChildReceipt {
  return { ...row, segment };
}

export function sealReceipt(data: ChildReceipt): SealedReceipt {
  return Object.freeze({ ...data, checksum: digest("childReceipt", data) });
}

export function safeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,64}$/u.test(value) &&
    value !== "prototype" &&
    !(value in Object.prototype)
  );
}

const ids = [
  "run",
  "session",
  "profile",
  "objective",
  "material",
  "criterion",
  "destination",
  "segment",
  "source_segment",
  "checksum",
];
const optional = ["cell", "response", "physical", "sha256"];
const fields = [
  ...ids,
  ...optional,
  "version",
  "node",
  "required",
  "verify",
  "status",
  "cost",
  "sub_id",
  "attempt",
  "turn",
];
function hash(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function counter(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function valid(value: unknown, run: string, segment: string): value is SealedReceipt {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !safeId(value.node) ||
    Object.keys(value).length !== fields.length ||
    !fields.every((key) => Object.hasOwn(value, key)) ||
    typeof value.required !== "boolean" ||
    (value.verify !== "checks" && value.verify !== "text") ||
    !["measured", "unknown", "reused"].some((cost) => value.cost === cost) ||
    !["validated", "failed", "cancelled", "missing"].some((status) => value.status === status) ||
    (value.sub_id !== null && !safeId(value.sub_id)) ||
    !counter(value.turn) ||
    !counter(value.attempt) ||
    !ids.every((key) => hash(value[key])) ||
    !optional.every((key) => value[key] === null || hash(value[key])) ||
    (value.status === "validated" &&
      (!value.sub_id || !optional.every((key) => hash(value[key])))) ||
    value.run !== digest("runId", run) ||
    value.segment !== digest("segmentId", segment)
  )
    return false;
  const { checksum, ...data } = value;
  return checksum === digest("childReceipt", data);
}

// O banco local é a fonte confiável. A soma detecta corrupção e o segmento
// impede transplantar uma confirmação anterior, mesmo para o mesmo run.
export function readChildReceipts(
  raw: unknown,
  run: string,
  segment: unknown,
): readonly SealedReceipt[] {
  if (typeof segment !== "string" || !segment) return [];
  try {
    const data = readResumePayload(raw);
    const rows: unknown = isRecord(data) ? data.child_receipts : undefined;
    if (!Array.isArray(rows) || rows.length > MAX_CHILDREN) return [];
    const result: SealedReceipt[] = [];
    for (const row of rows) {
      if (
        !valid(row, run, segment) ||
        result.some(
          (other) =>
            other.node === row.node || (row.sub_id !== null && other.sub_id === row.sub_id),
        )
      )
        return [];
      result.push(Object.freeze(row));
    }
    return Object.freeze(result);
  } catch {
    // Mesma recusa da leitura de uma versão desconhecida. Sem prova não há reuso.
    return [];
  }
}

export function childFields(rows: readonly SealedReceipt[] | undefined) {
  return rows?.length ? { child_receipts: rows } : {};
}

// O estado histórico informa o que foi confirmado naquele segmento. Não
// reabre arquivos ao consultar status. Na retomada há outra leitura real.
export function childrenOfRow(
  row: Readonly<Record<string, unknown>>,
  spec: unknown,
  args: unknown,
): { readonly rows: readonly SealedReceipt[]; readonly confirmed: boolean } {
  const contracts = isRecord(spec) && isRecord(spec.meta) ? spec.meta.contracts : null;
  if (!isRecord(contracts) || !Object.hasOwn(contracts, "children"))
    return { rows: [], confirmed: true };
  const rows = readChildReceipts(row.pause_payload_json, String(row.run_id), row.audit_segment_id);
  try {
    const declared = contracts.children;
    if (!Array.isArray(declared) || !declared.length || declared.length > MAX_CHILDREN)
      return { rows: [], confirmed: false };
    const criterion = digest("criterion", contracts);
    const material = digest("material", args);
    const matches = rows.filter(
      (receipt) =>
        receipt.criterion === criterion &&
        receipt.material === material &&
        declared.some(
          (item: unknown) =>
            isRecord(item) &&
            item.node === receipt.node &&
            item.required === receipt.required &&
            item.verify === receipt.verify,
        ),
    );
    return {
      rows: Object.freeze(matches),
      confirmed:
        matches.length === declared.length &&
        matches.some((r) => r.required) &&
        matches.every((r) => !r.required || r.status === "validated"),
    };
  } catch {
    return { rows: [], confirmed: false };
  }
}
