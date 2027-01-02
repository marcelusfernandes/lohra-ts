import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import "./fixtures/parecer-da-tarefa/send-order.js";

import { reviewWorkflowDelivery } from "../src/workflow/review-task.js";
import {
  bad,
  completed,
  file,
  good,
  request,
  scenario,
  textReply,
  truncated,
} from "./fixtures/parecer-da-tarefa/scenario.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

const mac = process.platform === "darwin";

const fixed = "export const count = (n) => 1 + n;\n";

function setup(maxCalls = 4, maxAgeMs = 40_000, tokenCap = 25_000, maxInFlight = 1) {
  const f = scenario(cleanup);
  const account = f.open();
  account.initialize({
    deadlineMs: Date.now() + maxAgeMs,
    maxCalls,
    maxRounds: 2,
    maxInFlight,
    tokens: { cap: tokenCap, mode: "estimated" },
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
      const resumedAccount = f.reopen();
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
      const again = await reviewWorkflowDelivery(
        f.delivery,
        f.options(resumedAccount, f.candidate(fixed, 3)),
      );
      expect(again.assess?.()).toMatchObject({
        verified: false,
        limitation: "budget",
        balance: { reviewer: { calls: 2, knownTokens: 40 } },
      });
      expect(f.sent).toHaveLength(2);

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

  it("recusa ativação tardia sem registro do consumo anterior do autor", async () => {
    const f = scenario(cleanup);
    const auth = f.candidate(fixed);
    const account = f.open();
    expect(() => {
      account.initialize({
        deadlineMs: Date.now() + 10_000,
        maxCalls: 2,
        maxRounds: 2,
        maxInFlight: 1,
      });
    }).toThrow("REVIEW_ACCOUNT");
    expect(
      (await reviewWorkflowDelivery(f.delivery, f.options(account, auth))).assess?.(),
    ).toMatchObject({ verified: false, limitation: "account" });
    expect(f.sent).toHaveLength(0);
  });

  it("não concilia débitos por igualdade de montantes e grava uma parcela uma vez", () => {
    const f = setup();
    const id = f.author(f.account, 30, false);
    expect(f.account.balance()).toMatchObject({
      workflowTokenDebit: 30,
      workflowAggregateTokenDebit: 60,
    });
    expect(() => {
      f.account.recordAuthorWorkflowDebit(id, () => f.writeWorkflowDebit(30));
    }).toThrow("REVIEW_ACCOUNTING");
    expect(() => {
      f.account.recordAuthorWorkflowDebit(id, () => f.writeWorkflowDebit(61));
    }).toThrow("REVIEW_ACCOUNTING");
    expect(f.reopen().balance()).toMatchObject({
      workflowTokenDebit: 30,
      workflowAggregateTokenDebit: 60,
    });
    const next = f.account.reserveAuthor({ rounds: 0, tokens: 20, costMicros: 10 });
    if ("denial" in next) throw new Error("author reservation missing");
    expect(f.account.sendAuthor(next.id)).toBeNull();
    f.account.measureAuthor(next.id, { tokens: 20, costMicros: 10 });
    f.account.settleAuthor(next.id, { outcome: "completed", confirmed: true, measurement: null });
    let writes = 0;
    const advance = () => {
      writes++;
      return f.writeWorkflowDebit(50);
    };
    f.account.recordAuthorWorkflowDebit(next.id, advance);
    f.reopen().recordAuthorWorkflowDebit(next.id, advance);
    expect(writes).toBe(1);
    expect(f.account.balance()).toMatchObject({
      workflowTokenDebit: 50,
      workflowAggregateTokenDebit: 80,
      author: { calls: 2, knownTokens: 50 },
    });
  });

  it("barra ampliação de escopo, aprovação do próprio autor e efeito incerto", async () => {
    const f = setup();
    const auth = f.candidate(fixed);
    const fake = { ...f.delivery, authorization: auth, opinion: { decision: "approve" } };
    expect(await reviewWorkflowDelivery(fake)).toEqual({ delivery: fake });
    const options = f.options(f.account, auth);
    for (const override of [
      { ...auth, node: "outro" },
      { ...auth, runId: "outro" },
      { ...auth, path: "alheio.txt" },
      {
        ...auth,
        comparison: { ...auth.comparison, scope: [...auth.comparison.scope, "alheio.txt"] },
      },
      { ...auth, readRun: () => ({ status: "complete" }) },
    ]) {
      const result = await reviewWorkflowDelivery(f.delivery, {
        ...options,
        authorization: override,
      });
      expect(result.assess?.()).toMatchObject({ verified: false, proof: { opinion: null } });
    }
    f.effect("uncertain");
    expect((await reviewWorkflowDelivery(f.delivery, options)).assess?.()).toMatchObject({
      verified: false,
      limitation: "effect",
      proof: { mandatory: "unverified", opinion: null },
    });
    expect(f.sent).toHaveLength(0);
    expect(readdirSync(f.tempRoot)).toEqual([]);
  });

  it.runIf(mac)(
    "expõe apenas o material necessário e rejeita um parecer de outra rodada",
    async () => {
      const f = setup();
      const auth = f.candidate(fixed);
      const first = await reviewWorkflowDelivery(f.delivery, f.options(f.account, auth));
      const version = first.assess?.().proof.version;
      expect(first.assess?.().verified).toBe(true);
      const second = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.account, { ...auth, comparison: { ...auth.comparison } }, () =>
          completed({ version, decision: "approve" }),
        ),
      );
      expect(second.assess?.()).toMatchObject({
        verified: false,
        limitation: "invalid",
        proof: { opinion: null, mandatory: "passed" },
        balance: { reviewer: { calls: 2, knownTokens: 40 } },
      });
      expect(first.assess?.()).toMatchObject({ verified: false, limitation: "stale" });
      expect(f.sent).toHaveLength(2);
      expect(f.sent[0]?.version).not.toBe(f.sent[1]?.version);
      expect(f.sent[0]).toEqual({
        version: expect.any(String) as string,
        request,
        path: file,
        before: [{ line: 1, text: good.trimEnd() }],
        after: [{ line: 1, text: fixed.trimEnd() }],
        observation: { id: expect.any(String) as string, changed: false },
      });
      const body = JSON.stringify(f.requestLog);
      for (const value of ["FICTICIO_PRIVADO", f.source, '"tools":', auth.checksum, auth.reference])
        expect(body).not.toContain(value);
    },
    20_000,
  );

  it.runIf(mac).each([
    ["truncado", (_version: string) => truncated(), "truncated"],
    [
      "ambíguo",
      (version: string) =>
        textReply(`{"version":"${version}","decision":"finding","decision":"approve"}`),
      "invalid",
    ],
    [
      "inválido",
      (version: string) => completed({ version, decision: "approve", proof: "passed" }),
      "invalid",
    ],
    [
      "sem evidência",
      (version: string) => completed({ version, decision: "finding", path: file, line: 1 }),
      "invalid",
    ],
  ] as const)(
    "rejeita parecer %s e mantém o débito confirmado",
    async (_name, answer, limitation) => {
      const f = setup();
      const result = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.account, f.candidate(fixed), ({ version }) => answer(version)),
      );
      expect(result.assess?.()).toMatchObject({
        verified: false,
        limitation,
        proof: { opinion: null, mandatory: "passed" },
        balance: { reviewer: { calls: 1, knownTokens: 20 }, unconfirmed: 0 },
      });
      expect(f.sent).toHaveLength(1);
    },
  );

  it.runIf(mac).each([
    [bad, "reproduced", "failed"],
    [fixed, "hypothesis", "passed"],
  ] as const)(
    "classifica o achado conforme a prova da candidata %s",
    async (change, finding, mandatory) => {
      const f = setup();
      const result = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.account, f.candidate(change), (view) =>
          completed({
            version: view.version,
            decision: "finding",
            path: view.path,
            line: 1,
            severity: "high",
            description: "DESCRICAO_FICTICIA_PRIVADA",
            evidence: {
              observation: view.observation.id,
              quote: change.trimEnd(),
              claim: "regression",
            },
          }),
        ),
      );
      expect(result.assess?.()).toMatchObject({ verified: false, proof: { finding, mandatory } });
      expect(JSON.stringify(result.assess?.())).not.toContain("DESCRICAO_FICTICIA_PRIVADA");
    },
  );

  it.runIf(mac)(
    "controle obrigatório ausente ou inconclusivo impede até o envio ao revisor",
    async () => {
      const f = setup();
      const auth = f.candidate(fixed);
      auth.comparison.control.expected = "outro resultado esperado";
      const result = await reviewWorkflowDelivery(f.delivery, f.options(f.account, auth));
      expect(result.assess?.()).toMatchObject({
        verified: false,
        limitation: "proof",
        proof: { mandatory: "unverified", verdict: "inconclusive", opinion: null },
      });
      expect(f.sent).toHaveLength(0);
    },
  );

  it.runIf(mac)("invalida a prova após troca no índice sem mudar os bytes da entrega", async () => {
    const f = setup();
    const result = await reviewWorkflowDelivery(
      f.delivery,
      f.options(f.account, f.candidate(fixed)),
    );
    expect(result.assess?.().verified).toBe(true);
    f.git("add", "--", file);
    expect(readFileSync(file, "utf8")).toBe(fixed);
    expect(result.assess?.()).toMatchObject({
      verified: false,
      limitation: "stale",
      proof: { opinion: null },
    });
    expect(readdirSync(f.tempRoot)).toEqual([]);
  });

  it.runIf(mac)(
    "respeita saldo ao retomar e não aceita parecer sem medição sob teto obrigatório para admissão",
    async () => {
      const f = setup(1);
      const auth = f.candidate(fixed);
      const result = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.account, auth, ({ version }) =>
          completed({ version, decision: "approve" }, false),
        ),
      );
      expect(result.assess?.()).toMatchObject({
        verified: false,
        limitation: "unverifiable",
        balance: { reviewer: { calls: 1, callsWithoutTokens: 1, callsWithoutCost: 1 } },
      });
      const next = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.reopen(), { ...auth, comparison: { ...auth.comparison } }),
      );
      expect(next.assess?.()).toMatchObject({ verified: false, limitation: "unverifiable" });
      expect(f.sent).toHaveLength(1);
    },
  );

  it.runIf(mac)("retém o menor teto do fluxo na leitura e em nova rodada", async () => {
    const f = setup();
    const auth = f.candidate(fixed);
    const first = await reviewWorkflowDelivery(f.delivery, f.options(f.account, auth));
    expect(first.assess?.().verified).toBe(true);
    f.writeWorkflowDebit(0, 19);
    expect(first.assess?.()).toMatchObject({ verified: false, limitation: "budget" });
    f.writeWorkflowDebit(0, 25_000);
    const second = await reviewWorkflowDelivery(
      f.delivery,
      f.options(f.reopen(), { ...auth, comparison: { ...auth.comparison } }),
    );
    expect(second.assess?.()).toMatchObject({
      verified: false,
      limitation: "budget",
      balance: { workflowCap: 19, reviewer: { calls: 1, knownTokens: 20 } },
    });
    expect(f.sent).toHaveLength(1);
  });

  it("recusa sem enviar se o prazo do saldo venceu", async () => {
    const f = setup(4, 0);
    const result = await reviewWorkflowDelivery(
      f.delivery,
      f.options(f.account, f.candidate(fixed)),
    );
    expect(result.assess?.()).toMatchObject({
      verified: false,
      limitation: "timeout",
      proof: { opinion: null },
    });
    expect(f.sent).toHaveLength(0);
  });

  it.runIf(mac)(
    "conserva a medição e a incerteza de encerramento junto com o cancelamento",
    async () => {
      const f = setup();
      const result = await reviewWorkflowDelivery(
        f.delivery,
        f.options(
          f.account,
          f.candidate(fixed),
          ({ version }) => completed({ version, decision: "approve" }),
          () => {
            f.ac.abort("CANCELAMENTO_FICTICIO_PRIVADO");
            throw new Error("ENCERRAMENTO_FICTICIO_PRIVADO");
          },
        ),
      );
      const assessed = result.assess?.();
      expect(assessed).toMatchObject({
        verified: false,
        limitation: "cancelled",
        cleanupFailed: true,
        proof: { opinion: null, mandatory: "unverified" },
        balance: { reviewer: { calls: 1, knownTokens: 20 }, unconfirmed: 1 },
      });
      expect(JSON.stringify(assessed)).not.toContain("FICTICIO_PRIVADO");
      expect(f.sent).toHaveLength(1);
      expect(readdirSync(f.tempRoot)).toEqual([]);
    },
  );
  it.runIf(mac)("preserva o cancelamento com encerramento confirmado e débito medido", async () => {
    const f = setup();
    const result = await reviewWorkflowDelivery(
      f.delivery,
      f.options(
        f.account,
        f.candidate(fixed),
        ({ version }) => completed({ version, decision: "approve" }),
        () => {
          f.ac.abort();
        },
      ),
    );
    expect(result.assess?.()).toMatchObject({
      verified: false,
      limitation: "cancelled",
      cleanupFailed: false,
      balance: { reviewer: { calls: 1, knownTokens: 20 }, inFlight: 0, unconfirmed: 0 },
    });
  });

  it.runIf(mac)(
    "preserva o tempo esgotado com encerramento confirmado e débito medido",
    async () => {
      const f = setup();
      const authorization = { ...f.candidate(fixed), timeoutMs: 250 };
      const result = await reviewWorkflowDelivery(
        f.delivery,
        f.options(
          f.account,
          authorization,
          ({ version }, signal) =>
            new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  resolve(completed({ version, decision: "approve" }));
                },
                { once: true },
              );
            }),
        ),
      );
      expect(result.assess?.()).toMatchObject({
        verified: false,
        limitation: "timeout",
        cleanupFailed: false,
        balance: { reviewer: { calls: 1, knownTokens: 20 }, inFlight: 0, unconfirmed: 0 },
      });
    },
  );
  it.runIf(mac)("caduca o parecer apenas quando começa a autoria reservada antes", async () => {
    const f = setup(4, 40_000, 25_000, 2);
    const author = f.account.reserveAuthor({ rounds: 0, tokens: 30, costMicros: 10 });
    if ("denial" in author) throw new Error("missing author reservation");
    const review = await reviewWorkflowDelivery(
      f.delivery,
      f.options(f.account, f.candidate(fixed)),
    );
    expect(review.assess?.()).toMatchObject({ verified: true, balance: { inFlight: 1 } });
    const resumedAccount = f.reopen();
    expect(resumedAccount.sendAuthor(author.id)).toBeNull();
    expect(review.assess?.()).toMatchObject({ verified: false, proof: { opinion: null } });
    const settlement = {
      outcome: "completed",
      confirmed: true,
      measurement: { tokens: 30, costMicros: 10 },
    } as const;
    resumedAccount.settleAuthor(author.id, settlement);
    expect(review.assess?.()).toMatchObject({
      verified: false,
      limitation: "stale",
      balance: { author: { calls: 1, knownTokens: 30 }, reviewer: { calls: 1, knownTokens: 20 } },
    });
    expect(f.sent).toHaveLength(1);
  });

  it.runIf(mac)(
    "mantém o parecer mais novo enquanto aguarda a conclusão da tentativa anterior",
    async () => {
      const f = setup(4, 40_000, 25_000, 2);
      const first = f.account.reserveAuthor({ rounds: 0, tokens: 30, costMicros: 10 });
      if ("denial" in first) throw new Error("missing author reservation");
      expect(f.account.sendAuthor(first.id)).toBeNull();
      const review = await reviewWorkflowDelivery(
        f.delivery,
        f.options(f.account, f.candidate(fixed)),
      );
      expect(review.assess?.()).toMatchObject({ verified: false, limitation: "unverifiable" });
      const resumedAccount = f.reopen();
      resumedAccount.settleAuthor(first.id, {
        outcome: "completed",
        confirmed: true,
        measurement: { tokens: 30, costMicros: 10 },
      });
      expect(review.assess?.()).toMatchObject({
        verified: true,
        proof: { mandatory: "passed", opinion: "approve" },
        balance: {
          author: { calls: 1, knownTokens: 30 },
          reviewer: { calls: 1, knownTokens: 20 },
          inFlight: 0,
        },
      });
      expect(f.sent).toHaveLength(1);
    },
  );
});
