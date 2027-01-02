import { once } from "node:events";
import { createServer, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createCodexReviewRoute,
  createIsolatedReview,
} from "../src/orchestration/review-isolated.js";
import { ReviewBudget, type ReviewLimits } from "../src/review/budget-isolated.js";
import type { Proof, TaskReviewView } from "../src/review/task-contract.js";
import { requestOpinion } from "../src/review/task-opinion.js";
import { NativeChatHttpPort } from "../src/transports/client.js";
import { ResponseTooLargeError } from "../src/transports/errors.js";
import { CODEX_PROVIDER } from "../src/providers/registry.js";

const view: TaskReviewView = {
  version: "a".repeat(64),
  request: "Confira o texto fictício.",
  path: "texto.txt",
  before: [{ line: 1, text: "uma ameixa" }],
  after: [{ line: 1, text: "duas ameixas" }],
  observation: { id: "b".repeat(64), changed: true },
};
const opinion = { version: view.version, decision: "approve" };
const marker = "MARCADOR_FICTICIO_PRIVADO";
const billed = { input_tokens: 14, output_tokens: 6, input_tokens_details: { cached_tokens: 4 } };
const unused = {
  calls: 0,
  rounds: 0,
  knownTokens: 0,
  estimatedCostMicros: 0,
  callsWithoutTokens: 0,
  callsWithoutCost: 0,
};
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

function budget(overrides: Partial<ReviewLimits> = {}, prior = unused) {
  return new ReviewBudget(
    { deadlineMs: Date.now() + 10_000, maxInFlight: 2, maxCalls: 3, maxRounds: 3, ...overrides },
    prior,
  );
}

function event(response: object, type = "response.completed") {
  return "data: " + JSON.stringify({ type, response }) + "\n\n";
}

function completed(text = JSON.stringify(opinion)) {
  return event({
    status: "completed",
    usage: billed,
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
  });
}

async function provider(
  answer: (res: ServerResponse) => void = (res) => res.end(completed()),
  status = 200,
  headers: OutgoingHttpHeaders = {},
) {
  const bodies: Record<string, unknown>[] = [];
  const physical: string[] = [];
  const ephemeral = vi.fn();
  const receive = vi.fn();
  const post = vi.fn();
  const failures: unknown[] = [];
  const server = createServer((req, res) => {
    physical.push(req.url ?? "");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
      res.writeHead(status, { "content-type": "text/event-stream", ...headers });
      receive();
      answer(res);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((done) => {
        server.close(() => {
          done();
        });
        server.closeAllConnections();
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing test server");
  const url = `http://127.0.0.1:${String(addr.port)}/responses`;
  const close = vi.fn();
  function route(model = "gpt-5.5") {
    return createCodexReviewRoute(
      model,
      { baseUrl: CODEX_PROVIDER.baseUrl, token: marker, accountId: null },
      () => {
        ephemeral();
        const native = new NativeChatHttpPort();
        return {
          async post(request, track) {
            post();
            expect(request.url).toBe(CODEX_PROVIDER.baseUrl + "/responses");
            try {
              return await native.post({ ...request, url }, track);
            } catch (error) {
              failures.push(error);
              throw error;
            }
          },
          close,
        };
      },
    );
  }
  return { route, close, bodies, physical, receive, ephemeral, post, failures, url };
}

function invoke(
  account: ReviewBudget,
  route: ReturnType<typeof createCodexReviewRoute>,
  timeoutMs = 2500,
  canSend = () => true,
) {
  return createIsolatedReview({ budget: account, route, canSend, timeoutMs });
}

describe("revisor isolado", () => {
  it("envia apenas a visão dentro de uma única chamada sem histórico e fecha o cliente", async () => {
    const port = await provider();
    const ledger = budget();
    const review = invoke(ledger, port.route());
    const signal = new AbortController().signal;
    const directory = await mkdtemp(join(tmpdir(), "revisor-isolado-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const previous = process.cwd();
    process.chdir(directory);
    try {
      await expect(review.reviewer(view, signal)).resolves.toEqual(opinion);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      process.chdir(previous);
    }
    await expect(review.reviewer(view, signal)).rejects.toThrow("REVIEW_REFUSED");
    expect(port.physical).toEqual(["/responses"]);
    expect(port.ephemeral).toHaveBeenCalledTimes(1);
    expect(port.close).toHaveBeenCalledTimes(1);
    const body = port.bodies[0];
    expect(body).toEqual({
      model: "gpt-5.5",
      store: false,
      input: [{ role: "user", content: JSON.stringify(view) }],
      stream: true,
      instructions: expect.any(String) as string,
    });
    expect(JSON.stringify(body)).not.toContain(marker);
    expect(ledger.snapshot()).toMatchObject({
      inFlight: 0,
      used: { calls: 1, rounds: 1, knownTokens: 20, callsWithoutTokens: 0, callsWithoutCost: 0 },
    });
    expect(review.outcome()).toEqual({ reason: null, sent: true, cleanupFailed: false });
    await expect(review.settled()).resolves.toBe(review.outcome());
  });

  it("recusa rota, autorização, prazo e orçamento antes de construir cliente", async () => {
    const port = await provider();
    expect(
      createCodexReviewRoute("gpt-5.5", {
        baseUrl: "https://example.invalid",
        token: marker,
        accountId: null,
      }),
    ).toBeNull();
    const previous = { ...unused, calls: 1, rounds: 1, knownTokens: 20 };
    const cases = [
      [invoke(budget(), null), "unavailable"],
      [invoke(budget(), port.route(), 1000, () => false), "authorization"],
      [invoke(budget({ deadlineMs: Date.now() - 1 }), port.route()), "timeout"],
      [invoke(budget({ maxCalls: 1 }, previous), port.route()), "budget"],
      [invoke(budget({ maxRounds: 1 }, previous), port.route()), "budget"],
      [
        invoke(budget({ tokens: { cap: 999_999, mode: "required" } }), port.route()),
        "unverifiable",
      ],
      [
        invoke(budget({ costMicros: { cap: 999_999, mode: "required" } }), port.route()),
        "unverifiable",
      ],
      [
        invoke(
          budget({ costMicros: { cap: 999_999, mode: "estimated" } }),
          port.route("unknown-price"),
        ),
        "unverifiable",
      ],
    ] as const;
    for (const [review, reason] of cases) {
      await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
        "REVIEW_REFUSED",
      );
      expect(review.outcome()).toMatchObject({ reason, sent: false });
    }
    expect(port.ephemeral).not.toHaveBeenCalled();
    expect(port.physical).toEqual([]);
  });

  it("reconfere autorização imediatamente antes de enviar e libera a reserva", async () => {
    const port = await provider();
    const ledger = budget({ maxCalls: 1 });
    const policy = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const review = invoke(ledger, port.route(), 1000, policy);
    await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(review.outcome()).toMatchObject({ reason: "authorization", sent: false });
    expect(port.physical).toEqual([]);
    expect(port.close).toHaveBeenCalledOnce();
    expect(ledger.snapshot()).toMatchObject({ inFlight: 0, used: unused });
  });

  it.each([true, false])(
    "recusa antes da reserva quando a primeira autorização demora e responde %s",
    async (allowed) => {
      const port = await provider();
      const ledger = budget({ maxCalls: 1 });
      const reserve = vi.spyOn(ledger, "reserve");
      const authorizationGate = new Int32Array(new SharedArrayBuffer(4));
      const policy = vi
        .fn(() => true)
        .mockImplementationOnce(() => {
          Atomics.wait(authorizationGate, 0, 0, 100);
          return allowed;
        });
      const review = invoke(ledger, port.route(), 50, policy);
      await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
        /^REVIEW_REFUSED$/u,
      );
      expect(review.outcome()).toEqual({ reason: "timeout", sent: false, cleanupFailed: false });
      expect(policy).toHaveBeenCalledOnce();
      expect(reserve).not.toHaveBeenCalled();
      expect(port.ephemeral).not.toHaveBeenCalled();
      expect(port.post).not.toHaveBeenCalled();
      expect(port.physical).toEqual([]);
      expect(ledger.snapshot()).toMatchObject({ inFlight: 0, used: unused });
    },
  );

  it("recusa antes do envio quando a segunda autorização termina após o prazo local", async () => {
    const port = await provider();
    const ledger = budget({ maxCalls: 1 });
    const authorizationGate = new Int32Array(new SharedArrayBuffer(4));
    const policy = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockImplementationOnce(() => {
        // A consulta síncrona impede que o callback do timer rode.
        Atomics.wait(authorizationGate, 0, 0, 100);
        return true;
      });
    const review = invoke(ledger, port.route(), 50, policy);
    await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(policy).toHaveBeenCalledTimes(2);
    expect(review.outcome()).toEqual({ reason: "timeout", sent: false, cleanupFailed: false });
    expect(port.post).not.toHaveBeenCalled();
    expect(port.physical).toEqual([]);
    expect(port.close).toHaveBeenCalledOnce();
    expect(ledger.snapshot()).toMatchObject({ inFlight: 0, used: unused });
  });

  it.each(["inicial", "final"])(
    "respeita o prazo de quem pediu a revisão durante a autorização %s",
    async (phase) => {
      const port = await provider();
      const ledger = budget();
      const reserve = vi.spyOn(ledger, "reserve");
      const authorizationGate = new Int32Array(new SharedArrayBuffer(4));
      const slow = () => {
        Atomics.wait(authorizationGate, 0, 0, 100);
        return true;
      };
      const policy = vi.fn(() => true);
      if (phase === "final") policy.mockReturnValueOnce(true);
      policy.mockImplementationOnce(slow);
      const review = invoke(ledger, port.route(), 2500, policy);

      await expect(requestOpinion(view, {} as Proof, review.reviewer, 50)).resolves.toEqual({
        opinion: null,
        finding: "insufficient",
        reason: "timeout",
      });
      await expect(review.settled()).resolves.toEqual({
        reason: "timeout",
        sent: false,
        cleanupFailed: false,
      });
      const expected = phase === "inicial" ? 0 : 1;
      expect(policy).toHaveBeenCalledTimes(expected + 1);
      expect(reserve).toHaveBeenCalledTimes(expected);
      expect(port.close).toHaveBeenCalledTimes(expected);
      expect(port.post).not.toHaveBeenCalled();
      expect(port.physical).toEqual([]);
      expect(ledger.snapshot()).toMatchObject({ inFlight: 0, used: unused });
    },
  );

  it("aceita uma tentativa dentro do prazo externo da revisão", async () => {
    const port = await provider();
    const ledger = budget();
    const review = invoke(ledger, port.route());
    await expect(requestOpinion(view, {} as Proof, review.reviewer, 1000)).resolves.toEqual({
      opinion: "approve",
      finding: "none",
      reason: null,
    });
    await expect(review.settled()).resolves.toEqual({
      reason: null,
      sent: true,
      cleanupFailed: false,
    });
    expect(port.physical).toEqual(["/responses"]);
    expect(ledger.snapshot()).toMatchObject({
      inFlight: 0,
      used: { calls: 1, rounds: 1, knownTokens: 20, callsWithoutTokens: 0 },
    });
  });

  it("preserva o cancelamento de quem pediu a revisão durante a autorização", async () => {
    const port = await provider();
    const ledger = budget();
    const parent = new AbortController();
    const policy = vi.fn(() => {
      parent.abort(new Error(marker));
      return true;
    });
    const review = invoke(ledger, port.route(), 2500, policy);
    await expect(
      requestOpinion(view, {} as Proof, review.reviewer, 1000, parent.signal),
    ).resolves.toEqual({ opinion: null, finding: "insufficient", reason: "cancelled" });
    await expect(review.settled()).resolves.toEqual({
      reason: "cancelled",
      sent: false,
      cleanupFailed: false,
    });
    expect(port.ephemeral).not.toHaveBeenCalled();
    expect(port.post).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({ inFlight: 0, used: unused });
  });

  it("recusa cancelamento prévio e material com campos que fogem da visão", async () => {
    const port = await provider();
    const ledger = budget();
    const abort = new AbortController();
    abort.abort(new Error(marker));
    const cancelled = invoke(ledger, port.route());
    const malformed = invoke(ledger, port.route());
    const impureView = { ...view, history: marker };
    await expect(cancelled.reviewer(view, abort.signal)).rejects.toThrow(/^REVIEW_REFUSED$/u);
    await expect(malformed.reviewer(impureView, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(cancelled.outcome()).toMatchObject({ reason: "cancelled", sent: false });
    expect(malformed.outcome()).toMatchObject({ reason: "invalid", sent: false });
    expect(port.ephemeral).not.toHaveBeenCalled();
  });

  it("vê reservas do autor e mantém o saldo anterior quando duas revisões disputam a última chamada", async () => {
    let pending: ServerResponse | undefined;
    const port = await provider((res) => {
      pending = res;
    });
    const ledger = budget(
      { maxCalls: 3 },
      { ...unused, calls: 1, rounds: 1, knownTokens: 9, estimatedCostMicros: 40 },
    );
    const author = ledger.reserve({ rounds: 0, tokens: 30, costMicros: 80 });
    expect(author).not.toBeNull();
    const winner = invoke(ledger, port.route());
    const loser = invoke(ledger, port.route());
    const admitted = Promise.resolve(winner.reviewer(view, new AbortController().signal));
    await vi.waitFor(() => {
      expect(port.receive).toHaveBeenCalledTimes(1);
    });
    await expect(loser.reviewer(view, new AbortController().signal)).rejects.toThrow(
      "REVIEW_REFUSED",
    );
    expect(loser.outcome()).toMatchObject({ reason: "budget", sent: false });
    expect(ledger.snapshot()).toMatchObject({ inFlight: 2, used: { calls: 2, knownTokens: 9 } });
    expect(author?.send()).toBe(true);
    author?.finish({ tokens: 12, costMicros: 9 });
    pending?.end(completed());
    await expect(admitted).resolves.toEqual(opinion);
    expect(ledger.snapshot()).toMatchObject({
      inFlight: 0,
      used: { calls: 3, rounds: 2, knownTokens: 41, callsWithoutTokens: 0 },
    });
    expect(port.physical).toEqual(["/responses"]);
  });

  it.each([
    [
      "tools",
      event({
        status: "completed",
        usage: billed,
        output: [{ type: "function_call", name: "terminal", arguments: marker }],
      }),
    ],
    [
      "refused",
      event({ status: "completed", usage: billed, output: [{ type: "refusal", refusal: marker }] }),
    ],
    ["truncated", event({ status: "incomplete", usage: billed }, "response.incomplete")],
    [
      "invalid",
      completed(`{"version":"${view.version}","decision":"${marker}","dec\\u0069sion":"approve"}`),
    ],
    ["invalid", completed(JSON.stringify({ ...opinion, command: marker }))],
    [
      "transport",
      event({ status: "failed", usage: billed, error: { message: marker } }, "response.failed"),
    ],
  ])("conserva medição em %s e não devolve texto ou nova ação", async (reason, wire) => {
    const port = await provider((res) => res.end(wire));
    const ledger = budget();
    const review = invoke(ledger, port.route());
    await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(review.outcome()).toEqual({ reason, sent: true, cleanupFailed: false });
    expect(JSON.stringify(review.outcome())).not.toContain(marker);
    expect(port.physical).toEqual(["/responses"]);
    expect(port.close).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot()).toMatchObject({
      inFlight: 0,
      used: { knownTokens: 20, callsWithoutTokens: 0 },
    });
  });

  it.each(["timeout", "cancelled"])(
    "preserva %s após medição sem aprovação ou vazamento",
    async (reason) => {
      const port = await provider((res) => {
        res.write(completed());
      });
      const ledger = budget();
      const review = invoke(ledger, port.route(), reason === "timeout" ? 350 : 2500);
      const abort = new AbortController();
      const expectFailure = expect(review.reviewer(view, abort.signal)).rejects.toThrow(
        /^REVIEW_REFUSED$/u,
      );
      await vi.waitFor(() => {
        expect(port.receive).toHaveBeenCalledTimes(1);
      });
      if (reason === "cancelled") abort.abort(new Error(marker));
      await expectFailure;
      expect(review.outcome()).toEqual({ reason, sent: true, cleanupFailed: false });
      expect(port.close).toHaveBeenCalledTimes(1);
      expect(ledger.snapshot()).toMatchObject({ inFlight: 0, used: { calls: 1, knownTokens: 20 } });
    },
  );

  it("preserva medição recebida antes de queda da conexão sem aproveitar o texto", async () => {
    const port = await provider((res) => {
      res.write(completed());
      setTimeout(() => {
        res.destroy();
      }, 50);
    });
    const ledger = budget();
    const review = invoke(ledger, port.route());
    await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(review.outcome()).toEqual({ reason: "transport", sent: true, cleanupFailed: false });
    expect(ledger.snapshot()).toMatchObject({ used: { calls: 1, knownTokens: 20 } });
    expect(port.physical).toEqual(["/responses"]);
  });

  it.each([
    {
      scenario: "delimitado",
      delimited: true,
      status: 200,
      knownTokens: 20,
      callsWithoutTokens: 0,
    },
    {
      scenario: "sem delimitador",
      delimited: false,
      status: 200,
      knownTokens: 0,
      callsWithoutTokens: 1,
    },
    {
      scenario: "com status HTTP de erro",
      delimited: true,
      status: 429,
      knownTokens: 0,
      callsWithoutTokens: 1,
    },
  ])(
    "trata evento terminal $scenario quando cai uma resposta com Content-Length",
    async ({ delimited, status, knownTokens, callsWithoutTokens }) => {
      const prefix = event({ text: marker }, "response.in_progress");
      const terminal = completed();
      const wire = prefix + (delimited ? terminal : terminal.slice(0, -1));
      const port = await provider(
        (res) => {
          res.write(wire);
          setTimeout(() => {
            res.destroy();
          }, 50);
        },
        status,
        { "content-length": Buffer.byteLength(wire) + 90 },
      );
      const ledger = budget();
      const review = invoke(ledger, port.route());
      await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
        /^REVIEW_REFUSED$/u,
      );
      expect(review.outcome()).toEqual({ reason: "transport", sent: true, cleanupFailed: false });
      expect(port.physical).toEqual(["/responses"]);
      expect(port.close).toHaveBeenCalledOnce();
      expect(port.failures).toHaveLength(1);
      expect(port.failures[0]).toMatchObject({ message: "aborted", code: "ECONNRESET" });
      expect(port.failures[0]).not.toHaveProperty("partialBody");
      expect(JSON.stringify(port.failures[0])).not.toContain(marker);
      expect(ledger.snapshot()).toMatchObject({
        inFlight: 0,
        used: { calls: 1, rounds: 1, knownTokens, callsWithoutTokens },
      });
    },
  );

  it("mantém a falha nativa fora de uma tentativa de revisão", async () => {
    const wire = completed();
    const port = await provider(
      (res) => {
        res.write(wire);
        setTimeout(() => {
          res.destroy();
        }, 50);
      },
      200,
      { "content-length": Buffer.byteLength(wire) + 90 },
    );
    const native = new NativeChatHttpPort();
    const result = native.post({
      url: port.url,
      headers: {},
      body: "{}",
      timeoutMs: 2500,
      maxBytes: 128 * 1024,
      signal: new AbortController().signal,
    });
    await expect(result).rejects.toMatchObject({ message: "aborted", code: "ECONNRESET" });
    await expect(result).rejects.not.toHaveProperty("partialBody");
    expect(port.physical).toEqual(["/responses"]);
  });

  describe.each([true, false])("limite de 128 KiB com Content-Length = %s", (declared) => {
    const limit = 128 * 1024;
    const terminal = `:${marker}\n${completed()}`;
    const excess = `:${marker}${"x".repeat(limit)}\n\n`;
    const padding = (size: number) => `:${"x".repeat(size - 3)}\n\n`;

    it.each([
      {
        scenario: "evento completo separado do bloco excedente",
        prefix: terminal,
        tail: excess,
        knownTokens: 20,
      },
      {
        scenario: "evento completo junto com excesso e delimitador no último byte permitido",
        prefix: padding(limit - Buffer.byteLength(terminal)),
        tail: terminal + excess,
        knownTokens: 20,
      },
      {
        scenario: "delimitador depois do limite",
        prefix: padding(limit - Buffer.byteLength(terminal) + 1),
        tail: terminal + excess,
        knownTokens: 0,
      },
      {
        scenario: "evento sem delimitador antes do excesso",
        prefix: terminal.slice(0, -1),
        tail: excess,
        knownTokens: 0,
      },
      {
        scenario: "evento completo em resposta HTTP de erro",
        prefix: terminal,
        tail: excess,
        status: 429,
        knownTokens: 0,
      },
    ])("mantém a falha do tamanho com $scenario", async ({ prefix, tail, status, knownTokens }) => {
      const headers = declared ? { "content-length": Buffer.byteLength(prefix + tail) } : {};
      const port = await provider(
        (res) => {
          res.write(prefix);
          setTimeout(() => res.end(tail), 50);
        },
        status,
        headers,
      );
      const ledger = budget();
      const review = invoke(ledger, port.route());
      await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
        /^REVIEW_REFUSED$/u,
      );
      expect(review.outcome()).toEqual({ reason: "transport", sent: true, cleanupFailed: false });
      expect(port.post).toHaveBeenCalledOnce();
      expect(port.physical).toEqual(["/responses"]);
      expect(port.close).toHaveBeenCalledOnce();
      expect(port.failures).toHaveLength(1);
      expect(port.failures[0]).toBeInstanceOf(ResponseTooLargeError);
      expect(port.failures[0]).toMatchObject({
        code: "RESPONSE_TOO_LARGE",
        limitBytes: limit,
        observedBytesAtLeast: expect.any(Number) as number,
      });
      expect((port.failures[0] as ResponseTooLargeError).observedBytesAtLeast).toBeGreaterThan(
        limit,
      );
      expect(port.failures[0]).not.toHaveProperty("partialBody");
      expect(JSON.stringify(port.failures[0])).not.toContain(marker);
      expect(JSON.stringify(review.outcome())).not.toContain(marker);
      expect(ledger.snapshot()).toMatchObject({
        inFlight: 0,
        used: { calls: 1, rounds: 1, knownTokens, callsWithoutTokens: knownTokens === 0 ? 1 : 0 },
      });
    });
  });

  it("mantém a vaga ocupada se a limpeza do cliente falhar junto com o cancelamento", async () => {
    const port = await provider((res) => {
      res.write(completed());
    });
    port.close.mockRejectedValueOnce(new Error(marker));
    const ledger = budget({ maxInFlight: 1 });
    const review = invoke(ledger, port.route());
    const controller = new AbortController();
    const failure = expect(review.reviewer(view, controller.signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    await vi.waitFor(() => {
      expect(port.receive).toHaveBeenCalledOnce();
    });
    controller.abort(new Error(marker));
    await failure;
    expect(review.outcome()).toEqual({ reason: "cancelled", sent: true, cleanupFailed: true });
    expect(ledger.snapshot()).toMatchObject({
      inFlight: 1,
      unconfirmed: 1,
      used: { calls: 1, knownTokens: 20 },
    });
    const later = invoke(ledger, port.route());
    await expect(later.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(later.outcome()).toMatchObject({ reason: "budget", sent: false });
    expect(port.physical).toEqual(["/responses"]);
  });

  it("considera as reservas de tokens e estimativas de custo do autor", async () => {
    const port = await provider();
    for (const limits of [
      { tokens: { cap: 50_000, mode: "estimated" } },
      { costMicros: { cap: 400_000, mode: "estimated" } },
    ] as const) {
      const ledger = budget(limits, {
        ...unused,
        calls: 1,
        knownTokens: 300,
        estimatedCostMicros: 1_000,
      });
      const author = ledger.reserve({ rounds: 0, tokens: 49_700, costMicros: 399_000 });
      expect(author).not.toBeNull();
      const review = invoke(ledger, port.route());
      await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
        /^REVIEW_REFUSED$/u,
      );
      expect(review.outcome()).toMatchObject({ reason: "budget", sent: false });
      expect(ledger.snapshot()).toMatchObject({
        reserved: { calls: 1, tokens: 49_700, costMicros: 399_000 },
      });
      author?.finish(null);
    }
    expect(port.physical).toEqual([]);
  });

  it("conta erro HTTP transitório uma vez, mantém lacunas e recusa novos envios sob estimativa", async () => {
    const port = await provider((res) => res.end(marker), 429);
    const route = port.route();
    const ledger = budget({ tokens: { cap: 999_999, mode: "estimated" } });
    const review = invoke(ledger, route);
    await expect(review.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(review.outcome()).toEqual({ reason: "transport", sent: true, cleanupFailed: false });
    expect(ledger.snapshot()).toMatchObject({
      used: { calls: 1, callsWithoutTokens: 1, callsWithoutCost: 1 },
    });
    const later = invoke(ledger, route);
    await expect(later.reviewer(view, new AbortController().signal)).rejects.toThrow(
      /^REVIEW_REFUSED$/u,
    );
    expect(later.outcome()).toMatchObject({ reason: "unverifiable", sent: false });
    expect(port.physical).toEqual(["/responses"]);
  });
});
