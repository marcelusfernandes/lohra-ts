import { describe, expect, it } from "vitest";

import * as collector from "../scripts/eval/candidate.js";
import * as runner from "../scripts/eval/runner.js";
import { CandidateError, prepareCandidate } from "../src/review/candidate.js";
import { authorizeCandidate } from "../src/review/candidate-comparison.js";

describe("comparador interno do produto e coletor do eval", () => {
  it("compartilham a implementação e a identidade dos erros", () => {
    expect(collector.prepareCandidate).toBe(prepareCandidate);
    expect(runner.authorizeCandidate).toBe(authorizeCandidate);
    expect(collector.CandidateError).toBe(CandidateError);
  });

  it("recusa escopo vazio e comando não autorizado antes de acessar a origem", async () => {
    const options: collector.CandidateOptions = {
      source: "",
      tempRoot: "",
      scope: [],
      reference: "a".repeat(40),
    };
    const comparison: runner.ComparisonOptions = {
      ...options,
      scope: ["controle.mjs"],
      command: "node controle.mjs && echo ok",
      timeoutMs: 5000,
      control: { expected: "ok", defective: "falha" },
    };

    const preparation = prepareCandidate(options);
    await expect(preparation).rejects.toBeInstanceOf(collector.CandidateError);
    await expect(preparation).rejects.toMatchObject({ code: "scope", cleanupFailed: false });
    const authorization = authorizeCandidate(comparison);
    await expect(authorization).rejects.toBeInstanceOf(collector.CandidateError);
    await expect(authorization).rejects.toMatchObject({ code: "command", cleanupFailed: false });
  });
});
