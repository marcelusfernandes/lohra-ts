import type Database from "better-sqlite3";

import type {
  ChatSupervisionBudget,
  ChatSupervisionResult,
  ChatSupervisionUsage,
} from "./chat-supervision-budget.js";
import { SupervisionError } from "./chat-supervision-profile.js";

export type TaskKey = readonly [profileId: string, sessionId: string, taskId: string];

export interface AttemptKey {
  readonly task: TaskKey;
  readonly id: string;
  readonly fence: string;
  readonly revision: string;
  readonly quote: number;
}

interface AttemptRow {
  readonly started: bigint;
  readonly outcome: ChatSupervisionResult["outcome"] | null;
  readonly accepted: bigint | null;
  readonly usage_json: string | null;
}

export type Balance = Omit<ChatSupervisionBudget, "decision">;
export const emptyBalance: Balance = {
  restartsUsed: 0,
  knownTokens: 0,
  unknownUsage: 0,
  knownCostUsd: null,
  unknownPrice: 0,
  openAttempts: 0,
};

const taskMatch = "profile_id = ? AND session_id = ? AND task_id = ?";
const attemptMatch = taskMatch + " AND id = ? AND fence = ? AND revision = ? AND quoted_tokens = ?";

function parameters(key: AttemptKey) {
  return [...key.task, key.id, key.fence, key.revision, key.quote] as const;
}

export function attemptRow(database: Database.Database, key: AttemptKey): AttemptRow {
  const row = database
    .prepare(
      `SELECT started, outcome, accepted, usage_json FROM main.chat_supervision_attempts WHERE ${attemptMatch}`,
    )
    .get(...parameters(key)) as AttemptRow | undefined;
  if (!row) throw new SupervisionError("ATTEMPT");
  return row;
}

export function insertAttempt(database: Database.Database, key: AttemptKey): void {
  const { changes } = database
    .prepare(
      `INSERT INTO main.chat_supervision_attempts
       (profile_id, session_id, task_id, id, fence, revision, quoted_tokens, started, usage_complete, price_complete)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0)`,
    )
    .run(...parameters(key));
  if (changes !== 1) throw new SupervisionError("STATE");
  const row = attemptRow(database, key);
  if (row.started !== 0n || row.outcome !== null || row.usage_json !== null)
    throw new SupervisionError("STATE");
}

export function startAttempt(database: Database.Database, key: AttemptKey): void {
  const { changes } = database
    .prepare(
      `UPDATE main.chat_supervision_attempts SET started = 1
       WHERE ${attemptMatch} AND started = 0 AND outcome IS NULL`,
    )
    .run(...parameters(key));
  if (changes !== 1) throw new SupervisionError("ATTEMPT");
  const row = attemptRow(database, key);
  if (row.started !== 1n || row.outcome !== null) throw new SupervisionError("STATE");
}

// Withdrawal of existing consent may be committed while this exact attempt
// holds the chat fence. It does not adopt the chat or touch its pending effect.
export function ownsSupervisionAttempt(
  database: Database.Database,
  task: TaskKey,
  revision: string,
): boolean {
  const exists = database
    .prepare(
      "SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND name = 'chat_supervision_attempts' AND type = 'table'",
    )
    .get();
  if (!exists) return false;
  return Boolean(
    database
      .prepare(
        `SELECT 1 FROM main.chat_supervision_attempts a JOIN main.chat_effects c
           ON c.session_id = a.session_id AND c.pending = a.task_id AND c.holder = a.fence
         WHERE a.profile_id = ? AND a.session_id = ? AND a.task_id = ?
           AND a.revision = ? AND a.outcome IS NULL AND c.pid BETWEEN 1 AND 2147483647`,
      )
      .get(...task, revision),
  );
}

function count(value: bigint): number {
  const result = Number(value);
  if (typeof value !== "bigint" || !Number.isSafeInteger(result) || result < 0)
    throw new SupervisionError("STATE");
  return result;
}

export function attemptBalance(
  database: Database.Database,
  task: TaskKey,
  except?: string,
): Balance {
  const row = database
    .prepare(
      `SELECT count(*) AS restarts, coalesce(sum(tokens), 0) AS tokens, sum(cost_usd) AS cost,
         coalesce(sum(1 - usage_complete), 0) AS unmeasured,
         coalesce(sum(1 - price_complete), 0) AS unpriced,
         coalesce(sum(outcome IS NULL), 0) AS open
       FROM main.chat_supervision_attempts WHERE ${taskMatch} AND (? IS NULL OR id <> ?)`,
    )
    .get(...task, except ?? null, except ?? null) as {
    restarts: bigint;
    tokens: bigint;
    cost: number | null;
    unmeasured: bigint;
    unpriced: bigint;
    open: bigint;
  };
  if (row.cost !== null && !Number.isFinite(row.cost)) throw new SupervisionError("STATE");
  return {
    restartsUsed: count(row.restarts),
    knownTokens: count(row.tokens),
    knownCostUsd: row.cost,
    unknownUsage: count(row.unmeasured),
    unknownPrice: count(row.unpriced),
    openAttempts: count(row.open),
  };
}

const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;

function money(value: number | null): void {
  if (value !== null && (!Number.isFinite(value) || value < 0))
    throw new SupervisionError("INVALID");
}

export function projectUsage(usage: ChatSupervisionUsage) {
  const {
    apiCalls,
    measuredCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    reasoningTokens = 0,
    realUsd = null,
    grossUsd = null,
  } = usage;
  const tokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (
    ![
      apiCalls,
      measuredCalls,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      tokens,
    ].every(integer) ||
    apiCalls === 0 ||
    measuredCalls > apiCalls ||
    (measuredCalls === 0 &&
      (tokens > 0 || reasoningTokens > 0 || realUsd !== null || grossUsd !== null))
  )
    throw new SupervisionError("INVALID");
  money(realUsd);
  money(grossUsd);
  const increment = {
    apiCalls,
    measuredCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    realUsd,
    grossUsd,
  };
  const complete = measuredCalls === apiCalls;
  return {
    increment,
    realUsd,
    raw: JSON.stringify(increment),
    tokens,
    complete,
    priceComplete: complete && realUsd !== null,
  };
}

// Only the local reconciliation path can supply this proof. A remote
// attempt still needs its measured provider calls through projectUsage.
export const localResultUsage = {
  raw: JSON.stringify({ mode: "local_result", apiCalls: 0 }),
  tokens: 0,
  complete: true,
  priceComplete: true,
  realUsd: 0,
} as const;

export function confirmedLocalResult(database: Database.Database, task: TaskKey) {
  const exists = database
    .prepare(
      "SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND name = 'chat_supervision_attempts' AND type = 'table'",
    )
    .get();
  if (!exists) return undefined;
  const rows = database
    .prepare(
      `SELECT id FROM main.chat_supervision_attempts WHERE ${taskMatch}
       AND started = 1 AND outcome = 'completed' AND accepted = 1
       AND usage_json = ? AND tokens = 0 AND usage_complete = 1 AND cost_usd = 0
       AND price_complete = 1 LIMIT 2`,
    )
    .pluck()
    .all(...task, localResultUsage.raw);
  const attempt = rows[0];
  if (
    rows.length !== 1 ||
    typeof attempt !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(attempt)
  )
    return undefined;
  return { outcome: "local_result_confirmed" as const, attempt };
}

type LedgerUsage = Pick<
  ReturnType<typeof projectUsage>,
  "raw" | "tokens" | "complete" | "priceComplete"
> & { readonly realUsd: number | null };

export function storeSettlement(
  database: Database.Database,
  key: AttemptKey,
  previous: AttemptRow,
  outcome: ChatSupervisionResult["outcome"],
  accepted: boolean,
  usage: LedgerUsage | undefined,
): void {
  const noDispatch = previous.started === 0n;
  const raw = usage?.raw ?? null;
  const tokens = usage?.tokens ?? null;
  const usageComplete = noDispatch || (usage?.complete ?? false);
  const cost = usage?.realUsd ?? null;
  const priceComplete = noDispatch || (usage?.priceComplete ?? false);
  const { changes } = database
    .prepare(
      `UPDATE main.chat_supervision_attempts SET outcome = ?, accepted = ?, usage_json = ?, tokens = ?,
         usage_complete = ?, cost_usd = ?, price_complete = ?
       WHERE ${attemptMatch} AND started = ? AND outcome IS ? AND usage_json IS NULL`,
    )
    .run(
      outcome,
      Number(accepted),
      raw,
      tokens,
      Number(usageComplete),
      cost,
      Number(priceComplete),
      ...parameters(key),
      previous.started,
      previous.outcome,
    );
  const saved = database
    .prepare(
      `SELECT 1 FROM main.chat_supervision_attempts WHERE ${attemptMatch} AND started = ?
        AND outcome = ? AND accepted = ? AND usage_json IS ? AND tokens IS ? AND usage_complete = ?
        AND cost_usd IS ? AND price_complete = ?`,
    )
    .get(
      ...parameters(key),
      previous.started,
      outcome,
      Number(accepted),
      raw,
      tokens,
      Number(usageComplete),
      cost,
      Number(priceComplete),
    );
  if (changes !== 1 || !saved) throw new SupervisionError("STATE");
}
