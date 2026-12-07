export interface TemplateLifecycle {
  readonly state: "trial" | "active" | "demoted";
  readonly reason: "no_gate" | "insufficient_evidence" | "validated_streak" | "failed_streak";
  readonly successes: number;
  readonly failures: number;
}
