import type { OwnershipStore } from "./service.js";
import type { ResumeIdentity } from "./resume-identity.js";

export interface ResumeEntry {
  readonly attempt: number;
  readonly identity: ResumeIdentity;
  readonly reason: null | "operator" | "route_envelope" | "new_evidence";
}

export type ResumeRecordResult =
  | {
      readonly status: "ok";
      readonly confirmed: ResumeEntry | null;
      readonly pending: ResumeEntry | null;
    }
  | { readonly status: "absent" | "unknown_version" }
  | { readonly status: "refused"; readonly reason: string };

export function readResumeRecord(_store: OwnershipStore, _runId: string): ResumeRecordResult {
  throw new Error("not implemented: readResumeRecord");
}

export function prepareResumeRecord(
  _store: OwnershipStore,
  _runId: string,
  _fence: number,
  _entry: ResumeEntry,
): ResumeRecordResult {
  throw new Error("not implemented: prepareResumeRecord");
}

export function confirmResumeRecord(
  _store: OwnershipStore,
  _runId: string,
  _fence: number,
  _entry: ResumeEntry,
): ResumeRecordResult {
  throw new Error("not implemented: confirmResumeRecord");
}
