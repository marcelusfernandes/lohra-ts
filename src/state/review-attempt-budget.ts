import type {
  ReviewAttemptBudget,
  ReviewBudgetDenial,
  ReviewQuote,
  ReviewReservation,
} from "../review/budget-isolated.js";
import type { ReviewBudgetRepository, ReviewOwner, ReviewScope } from "./review-budget.js";

// The isolated adapter uses the same reservation protocol for either ledger.
export class DurableReviewAttempt implements ReviewAttemptBudget {
  private blocked: ReviewBudgetDenial | null = null;
  private reservationId: string | null = null;

  constructor(
    private readonly repository: ReviewBudgetRepository,
    private readonly scope: ReviewScope,
    private readonly owner: ReviewOwner,
    private readonly deadlineMs: number,
  ) {}

  remainingMs(): number {
    return Math.max(0, this.deadlineMs - Date.now());
  }

  denial(_quote: ReviewQuote): ReviewBudgetDenial | null {
    return this.remainingMs() === 0 ? "timeout" : this.blocked;
  }

  reserve(quote: ReviewQuote): ReviewReservation | null {
    const { repository, scope, owner } = this;
    const admission = repository.reserve(scope, owner, "reviewer", quote);
    if ("denial" in admission) {
      this.blocked = admission.denial;
      return null;
    }
    const { id } = admission;
    let sent = false;
    return {
      send: () => {
        this.blocked = repository.send(scope, owner, id);
        if (this.blocked !== null) return false;
        this.reservationId = id;
        sent = true;
        return true;
      },
      observe: (measurement) => {
        repository.recordMeasurement(scope, owner, id, measurement);
        repository.confirmSend(scope, owner, id);
      },
      finish: (measurement, confirmed = true, outcome = "failed") => {
        if (sent) repository.settle(scope, owner, id, { outcome, confirmed, measurement });
        else repository.refuse(scope, owner, id);
      },
    };
  }

  measuredDenial(): ReviewBudgetDenial | null {
    return this.repository.measuredDenial(this.scope, this.owner);
  }

  decision() {
    return this.reservationId
      ? this.repository.reviewDecision(this.scope, this.owner, this.reservationId)
      : "stale";
  }
}
