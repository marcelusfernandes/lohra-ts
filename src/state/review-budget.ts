import type Database from "better-sqlite3";

import type {
  ReviewBudgetDenial,
  ReviewLimits,
  ReviewMeasurement,
  ReviewQuote,
  ReviewSpend,
} from "../review/budget-isolated.js";

export interface ReviewScope {
  readonly runId: string;
  readonly taskId: string;
}

export interface ReviewOwner {
  readonly holder: string;
  readonly fence: number;
}

export type ReviewActor = "author" | "reviewer";
export type ReviewDisposition = "completed" | "failed" | "cancelled";

export interface ReviewSettlement {
  readonly outcome: ReviewDisposition;
  readonly confirmed: boolean;
  readonly measurement: ReviewMeasurement | null;
}

export type ReviewAdmission = { readonly id: string } | { readonly denial: ReviewBudgetDenial };

export interface ReviewBalance {
  readonly limits: ReviewLimits;
  readonly used: ReviewSpend;
  readonly author: ReviewSpend;
  readonly reviewer: ReviewSpend;
  readonly workflowTokenDebit: number;
  readonly inFlight: number;
  readonly unconfirmed: number;
  readonly reserved: ReviewMeasurement & {
    readonly calls: number;
    readonly rounds: number;
  };
}

export class ReviewBudgetRepository {
  public constructor(database: Database.Database, now: () => number = Date.now) {
    void database;
    void now;
  }

  public initialize(
    _scope: ReviewScope,
    _owner: ReviewOwner,
    _limits: ReviewLimits,
    _author: ReviewSpend,
  ): void {
    throw new Error("not implemented: initialize review balance");
  }

  public snapshot(_scope: ReviewScope): ReviewBalance | null {
    throw new Error("not implemented: read review balance");
  }

  public reserve(
    _scope: ReviewScope,
    _owner: ReviewOwner,
    _actor: ReviewActor,
    _quote: ReviewQuote,
  ): ReviewAdmission {
    throw new Error("not implemented: reserve review balance");
  }

  public send(_scope: ReviewScope, _owner: ReviewOwner, _id: string): ReviewBudgetDenial | null {
    throw new Error("not implemented: admit review send");
  }

  public refuse(_scope: ReviewScope, _owner: ReviewOwner, _id: string): boolean {
    throw new Error("not implemented: refuse before review send");
  }

  public settle(
    _scope: ReviewScope,
    _owner: ReviewOwner,
    _id: string,
    _settlement: ReviewSettlement,
  ): void {
    throw new Error("not implemented: settle review balance");
  }
}
