import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { reviewWorkflowDelivery } from "../src/workflow/review-task.js";
import {
  bad,
  completed,
  file,
  good,
  request,
  scenario,
} from "./fixtures/parecer-da-tarefa/scenario.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

const mac = process.platform === "darwin";

function setup(maxCalls = 4) {
  const f = scenario(cleanup);
  const account = f.open();
  account.initialize({
    deadlineMs: Date.now() + 40_000,
    maxCalls,
    maxRounds: 2,
    maxInFlight: 1,
    tokens: { cap: 25_000, mode: "estimated" },
  });
  return { ...f, account };
}

describe("parecer da tarefa no host do fluxo", () => {
  it("preserva a leitura antiga quando a revisão não foi solicitada", async () => {
    const original = Object.freeze({ status: "complete", output: "original", request: "review" });
    const result = await reviewWorkflowDelivery(original);
    expect(result).toEqual({ delivery: original });
    expect(result.delivery).toBe(original);
    expect(result.assess).toBeUndefined();
  });

  it.runIf(mac)(
    "preserva a falha obrigatória, confere uma correção e gasta uma vez no mesmo saldo",
    async () => {
      const f = setup();
      f.author(f.account);
      const first = await reviewWorkflowDelivery(f.delivery, f.options(f.account, f.candidate()));
      expect(first.assess?.()).toMatchObject({
        limitation: "proof",
        verified: false,
        proof: { mandatory: "failed", verdict: "regression", opinion: "approve" },
        balance: {
          workflowTokenDebit: 30,
          workflowAggregateTokenDebit: 50,
          reviewer: { calls: 1, knownTokens: 20 },
        },
      });
      expect(readFileSync(file, "utf8")).toBe(bad);
      f.author(f.account);
      const fixed = "export const count = (n) => 1 + n;\n";
      const resumedAccount = f.open();
      const second = await reviewWorkflowDelivery(
        f.delivery,
        f.options(resumedAccount, f.candidate(fixed, 2)),
      );
      expect(second.assess?.()).toMatchObject({
        verified: true,
        proof: { mandatory: "passed", opinion: "approve" },
        balance: {
          workflowTokenDebit: 60,
          workflowAggregateTokenDebit: 100,
          author: { calls: 2, knownTokens: 60 },
          reviewer: { calls: 2, knownTokens: 40 },
        },
      });
      expect(first.assess?.()).toMatchObject({ verified: false, proof: { opinion: null } });
      expect(f.sent).toHaveLength(2);
      expect(f.sent[0]?.version).not.toBe(f.sent[1]?.version);
      expect(f.authorSends).toEqual([30, 30]);
      expect(readFileSync(file, "utf8")).toBe(fixed);
      expect(readFileSync("alheio.txt", "utf8")).toBe("ARQUIVO_FICTICIO_PRIVADO");
      expect(readdirSync(f.tempRoot)).toEqual([]);
      expect(second.delivery).toBe(f.delivery);
      const privateReviewRows = f.con.database
        .prepare("SELECT * FROM workflow_review_reservations")
        .safeIntegers(false)
        .all();
      for (const value of [request, f.source, fixed, f.sent[1]?.version ?? "unavailable"])
        expect(JSON.stringify(privateReviewRows)).not.toContain(value);
    },
    20_000,
  );

  it.runIf(mac)(
    "descarta a aprovação na chegada se a candidata mudar, e conserva a medição",
    async () => {
      const f = setup();
      const auth = f.candidate("export const count = (n) => 1 + n;\n");
      const result = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.account, auth, ({ version }) => {
          writeFileSync(file, bad);
          return completed({ version, decision: "approve" });
        }),
      );
      expect(result.assess?.()).toMatchObject({
        verified: false,
        proof: { opinion: null },
        balance: { reviewer: { calls: 1, knownTokens: 20 } },
      });
      expect(f.sent).toHaveLength(1);
      expect(readdirSync(f.tempRoot)).toEqual([]);
    },
  );

  it.runIf(mac)(
    "confere novamente a entrega e a autorização no uso, mesmo com as cópias removidas",
    async () => {
      const f = setup();
      const auth = f.candidate("export const count = (n) => 1 + n;\n");
      const review = await reviewWorkflowDelivery(f.delivery, f.options(f.account, auth));
      expect(readdirSync(f.tempRoot)).toEqual([]);
      expect(review.assess?.().verified).toBe(true);
      f.allow(false);
      expect(review.assess?.()).toMatchObject({ verified: false, proof: { opinion: null } });
      f.allow(true);
      writeFileSync(file, good);
      expect(review.assess?.()).toMatchObject({ verified: false, proof: { opinion: null } });
      expect(f.sent).toHaveLength(1);
    },
  );
});
