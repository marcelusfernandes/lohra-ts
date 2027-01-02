import type Database from "better-sqlite3";

import type {
  ReviewLimits,
  ReviewMeasurement,
  ReviewQuote,
  ReviewSpend,
} from "../review/budget-isolated.js";
import {
  ReviewBudgetRepository,
  type ReviewAdmission,
  type ReviewBalance,
  type ReviewOwner,
  type ReviewSettlement,
} from "../state/review-budget.js";
import { WorkflowRepository } from "../state/workflow-repository.js";
import { digest } from "./resume-identity-json.js";

interface WorkflowReviewAccountOptions {
  readonly database: Database.Database;
  readonly runId: string;
  readonly node: string;
  readonly owner: ReviewOwner;
}
export interface WorkflowReviewAccount {
  initialize(limits: ReviewLimits): void;
  balance(): ReviewBalance | null;
  reserveAuthor(quote: ReviewQuote): ReviewAdmission;
  sendAuthor(id: string): string | null;
  confirmAuthorSend(id: string): void;
  measureAuthor(id: string, measurement: ReviewMeasurement): void;
  settleAuthor(id: string, settlement: ReviewSettlement): void;
  refuseAuthor(id: string): void;
  recordAuthorWorkflowDebit(id: string, writeDebit: () => boolean): void;
}

const empty: ReviewSpend = {
  calls: 0,
  rounds: 0,
  knownTokens: 0,
  estimatedCostMicros: 0,
  callsWithoutTokens: 0,
  callsWithoutCost: 0,
};

function bindings({ database, runId, node, owner: holder }: WorkflowReviewAccountOptions) {
  const scope = Object.freeze({
    runId,
    // A obrigação do nó mantém a mesma conta mesmo após mudar o recibo, a prova ou a candidata.
    taskId: digest("workflowReviewNode", [runId, node]).slice(0, 32),
  });
  const owner = Object.freeze({ ...holder });
  const repository = new ReviewBudgetRepository(database);
  const workflow = new WorkflowRepository(database);
  return { scope, owner, repository, workflow, node };
}

const accounts = new WeakMap<WorkflowReviewAccount, ReturnType<typeof bindings>>();

export function reviewAccountBinding(account: WorkflowReviewAccount) {
  return accounts.get(account);
}

// O host abre a conta antes do trabalho do autor e conserva a identidade de
// cada tentativa. Totais vindos de mensagens do autor não são aceitos.
export function openWorkflowReviewAccount(
  options: WorkflowReviewAccountOptions,
): WorkflowReviewAccount {
  const binding = bindings(options);
  const { repository, scope, owner } = binding;
  const account: WorkflowReviewAccount = {
    initialize: (limits) => {
      repository.initialize(scope, owner, limits, empty);
    },
    balance: () => repository.snapshot(scope),
    reserveAuthor: (quote) => repository.reserve(scope, owner, "author", quote),
    sendAuthor: (id) => repository.send(scope, owner, id),
    confirmAuthorSend: (id) => {
      repository.confirmSend(scope, owner, id);
    },
    measureAuthor: (id, measurement) => {
      repository.recordMeasurement(scope, owner, id, measurement);
    },
    settleAuthor: (id, settlement) => {
      repository.settle(scope, owner, id, settlement);
    },
    refuseAuthor: (id) => {
      repository.refuse(scope, owner, id);
    },
    recordAuthorWorkflowDebit: (id, writeDebit) => {
      repository.writeAuthorWorkflowDebit(scope, owner, id, writeDebit);
    },
  };
  accounts.set(account, binding);
  return Object.freeze(account);
}
