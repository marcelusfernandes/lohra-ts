import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  OrchestrationCore,
  type ChildRunner,
  type CollectResult,
} from "../src/orchestration/core.js";
import { ActivityId, type PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer } from "../src/watch/producer.js";

const sucesso: CollectResult = {
  status: "complete",
  output: "resposta anterior",
  tokensIn: 7,
  tokensOut: 5,
  cacheReadTokens: 4,
  cacheWriteTokens: 3,
  reasoningTokens: 2,
  provider: "local",
  model: "teste",
  errorKind: null,
  retryAfter: null,
};
const causa = new Error("PRIVADO_DO_EXECUTOR");

function barreira() {
  let liberar!: (result: CollectResult) => void;
  let falhar!: (error: Error) => void;
  const promessa = new Promise<CollectResult>((resolve, reject) => {
    liberar = resolve;
    falhar = reject;
  });
  return { promessa, liberar, falhar };
}

function criar(runChild: ChildRunner, monitor = true) {
  const eventos: PublicActivity[] = [];
  const pai = {
    relation: "root",
    profile: new ActivityId("profile"),
    session: new ActivityId("session"),
    turn: new ActivityId("turn"),
    agent: new ActivityId("agent"),
    task: new ActivityId("task"),
    attemptId: new ActivityId("attempt"),
  } as const;
  const producer = new ActivityProducer({ publish: (event) => eventos.push(event) });
  let id = 0;
  const core = new OrchestrationCore({
    ...(monitor ? { activity: { producer, parent: () => pai } } : {}),
    maxSubsessions: 1,
    maxParallel: 1,
    runChild,
    idSource: () => String(++id),
    buildSubagentPrompt: () => "congelado",
  });
  const iniciar = () => core.spawn({ prompt: "início" }).subId;
  const fase = (phase: string) => eventos.filter((event) => event.phase === phase);
  return { core, iniciar, eventos, fase };
}

describe.each([true, false])("falha excepcional com monitor=%s", (monitor) => {
  it.each([
    { anterior: false, sincrono: true },
    { anterior: false, sincrono: false },
    { anterior: true, sincrono: true },
    { anterior: true, sincrono: false },
  ])(
    "encerra uma vez, admite o próximo e libera o registro ($anterior, $sincrono)",
    async ({ anterior, sincrono }) => {
      const chamadas: string[] = [];
      const { core, iniciar, eventos, fase } = criar((id, config) => {
        chamadas.push(id);
        if (id !== "1" || (anterior && config.prompt === "início")) return Promise.resolve(sucesso);
        if (sincrono) throw causa;
        return Promise.reject(causa);
      }, monitor);
      const id = iniciar();
      if (anterior) {
        await core.collect(id, true);
        expect(core.steer(id, "reabrir")).toEqual({ queued: false });
      }
      const durante = core.collect(id, false);
      const bloqueante = core.collect(id, true);
      expect(await durante).toEqual(
        anterior ? { kind: "settled", result: sucesso } : { kind: "pending" },
      );
      await expect(bloqueante).rejects.toBe(causa);
      await expect(core.collect(id, false)).rejects.toBe(causa);
      await expect(core.collect(id, true)).rejects.toBe(causa);
      expect(core.cancel(id)).toBe(false);
      const proximo = iniciar();
      expect(core.size).toBe(1);
      expect(core.getSubagentPrompt(id)).toBeUndefined();
      expect(await core.collect(id, false)).toEqual({ kind: "not-found" });
      expect(await core.collect(proximo, true)).toEqual({ kind: "settled", result: sucesso });
      expect(chamadas).toEqual(anterior ? [id, id, proximo] : [id, proximo]);
      await setImmediate();
      if (!monitor) return;
      expect(JSON.stringify(eventos)).not.toContain(causa.message);
      expect(fase("failed")).toHaveLength(1);
      expect(fase("failed")[0]?.attemptId).toBe(fase("waiting").at(-2)?.childAttemptId);
      expect(fase("waiting")).toHaveLength(anterior ? 3 : 2);
      expect(fase("collected")).toHaveLength(anterior ? 3 : 1);
      expect(fase("cancel_requested")).toHaveLength(0);
    },
  );

  it("reabre só com instrução explícita, sem reusar a caixa ou duplicar o consumo", async () => {
    const falha = barreira(),
      nova = barreira();
    const entradas: string[] = [];
    const caixas: unknown[] = [];
    let drenarAntigo: Parameters<ChildRunner>[3] | undefined;
    let interruptorAntigo: Parameters<ChildRunner>[5];
    const { core, iniciar, fase, eventos } = criar(
      (_id, { prompt }, sistema, drenar, _sinal, interrupcoes) => {
        expect(sistema).toBe("congelado");
        entradas.push(prompt);
        if (prompt === "início") return Promise.resolve(sucesso);
        if (prompt === "defeito") {
          drenarAntigo = drenar;
          interruptorAntigo = interrupcoes;
          interrupcoes?.arm(() => {
            throw new Error("interrupção expirada");
          });
          return falha.promessa;
        }
        caixas.push(drenar());
        return nova.promessa;
      },
      monitor,
    );
    const id = iniciar();
    await core.collect(id, true);
    expect(core.steer(id, "defeito")).toEqual({ queued: false });
    expect(core.steer(id, "orientação vencida")).toEqual({ queued: true });
    await setImmediate();
    expect(await core.collect(id, false)).toEqual({ kind: "settled", result: sucesso });
    const resposta = core.collect(id, true);
    falha.falhar(causa);
    await expect(resposta).rejects.toBe(causa);
    await setImmediate();
    expect(entradas).toEqual(["início", "defeito"]);
    expect(core.steer(id, "nova")).toEqual({ queued: false });
    await expect(core.collect(id, false)).rejects.toBe(causa);
    interruptorAntigo?.arm(() => {
      throw new Error("tentativa antiga rearmada");
    });
    expect(core.steer(id, "vigente")).toEqual({ queued: true });
    expect(drenarAntigo?.()).toEqual([]);
    expect(caixas).toEqual([[]]);
    expect(core.drainInboxFor(id)).toEqual([
      { role: "user", content: "<system-reminder>\nvigente\n</system-reminder>" },
    ]);
    const atual = core.collect(id, true);
    nova.liberar({ ...sucesso, output: "resposta nova" });
    const total = {
      kind: "settled",
      result: {
        ...sucesso,
        output: "resposta nova",
        tokensIn: 14,
        tokensOut: 10,
        cacheReadTokens: 8,
        cacheWriteTokens: 6,
        reasoningTokens: 4,
      },
    };
    expect(await atual).toEqual(total);
    expect(await core.collect(id, false)).toEqual(total);
    expect(entradas).toEqual(["início", "defeito", "nova"]);
    await setImmediate();
    if (!monitor) return;
    const falhou = fase("failed")[0],
      concluiu = fase("completed").at(-1);
    expect(falhou?.attempt).toBe(1);
    expect(concluiu).toMatchObject({
      attempt: 2,
      agent: falhou?.agent,
      session: falhou?.session,
      task: falhou?.task,
    });
    expect(concluiu?.attemptId).not.toBe(falhou?.attemptId);
    expect(fase("collected")[1]?.childAttemptId).toBe(fase("assigned")[0]?.attemptId);
    expect(fase("collected").at(-1)?.childAttemptId).toBe(concluiu?.attemptId);
    expect(eventos.filter((e) => e.attemptId === falhou?.attemptId).map((e) => e.phase)).toEqual([
      "steered",
      "steered",
      "admitted",
      "started",
      "failed",
    ]);
    expect(JSON.stringify(eventos)).not.toContain(causa.message);
  });

  it("preserva o cancelamento cooperativo, a resposta de erro do provedor e a fila", async () => {
    const par = barreira();
    const entradas: string[] = [];
    const { core, iniciar, fase } = criar((id, _config, _prompt, _drenar, sinal) => {
      entradas.push(id);
      if (id === "1") throw causa;
      if (id === "2") {
        sinal.addEventListener("abort", () => {
          par.liberar({
            ...sucesso,
            status: "interrupted",
            errorKind: "cancelled",
            partial: true,
            usageUncertain: true,
          });
        });
        return par.promessa;
      }
      return Promise.resolve({ ...sucesso, status: "error", errorKind: "unknown" });
    }, monitor);
    const primeiro = iniciar(),
      segundo = iniciar(),
      terceiro = iniciar();
    await expect(core.collect(primeiro, true)).rejects.toBe(causa);
    await setImmediate();
    expect(entradas).toEqual([primeiro, segundo]);
    expect(await core.collect(segundo, false)).toEqual({ kind: "pending" });
    expect(core.cancel(segundo)).toBe(true);
    expect(await core.collect(segundo, true)).toEqual({
      kind: "settled",
      result: {
        ...sucesso,
        status: "interrupted",
        errorKind: "cancelled",
        partial: true,
        usageUncertain: true,
      },
    });
    expect(await core.collect(terceiro, true)).toEqual({
      kind: "settled",
      result: { ...sucesso, status: "error", errorKind: "unknown" },
    });
    expect(entradas).toEqual([primeiro, segundo, terceiro]);
    await setImmediate();
    if (!monitor) return;
    expect(fase("failed")[0]?.seq).toBeLessThan(Number(fase("admitted")[1]?.seq));
    expect(fase("cancel_requested")).toHaveLength(1);
    expect(fase("cancel_requested")[0]?.agent).toBe(fase("assigned")[1]?.agent);
  });
});

it("permite a primeira coleta tardia sob rejeições estritas, inclusive sem causa preenchida", () => {
  const arquivo = join(import.meta.dirname, "fixtures/delegacao-executor-rejeitado/tardia.mjs");
  const filho = spawnSync(
    process.execPath,
    ["--unhandled-rejections=strict", "--import", "tsx", arquivo],
    { timeout: 10_000, encoding: "utf8" },
  );
  expect(filho.error).toBeUndefined();
  expect(filho.status, filho.stderr).toBe(0);
});

it.each(["delegate", "shutdown"])(
  "%s drena os pares antes de propagar a causa",
  async (operacao) => {
    const home = mkdtempSync(join(tmpdir(), "defeito-executor-"));
    try {
      const par = barreira();
      let sinal: AbortSignal | undefined;
      const { core, iniciar } = criar((id, _config, _prompt, _drenar, signal) => {
        if (id === "1") throw causa;
        sinal = signal;
        return par.promessa;
      });
      const iniciarDrenagem = async () => {
        if (operacao === "delegate") return core.delegate(["defeito", "par"]);
        const primeiro = iniciar();
        iniciar();
        await expect(core.collect(primeiro, true)).rejects.toBe(causa);
        await setImmediate();
        return core.shutdown(home);
      };
      let fim = false;
      const pendente = iniciarDrenagem().finally(() => {
        fim = true;
      });
      const resultado = Promise.allSettled([pendente]);
      await setImmediate();
      await setImmediate();
      const terminouAntesDoPar = fim;
      const abortou = sinal?.aborted;
      par.liberar({ ...sucesso, status: "interrupted", errorKind: "cancelled" });
      expect(await resultado).toEqual([{ status: "rejected", reason: causa }]);
      expect(terminouAntesDoPar).toBe(false);
      expect(abortou).toBe(operacao === "shutdown");
      if (operacao === "shutdown") {
        const log = readFileSync(join(home, "logs/orchestration.log"), "utf8");
        expect(log).toContain('"subId":"2"');
        expect(log).not.toContain(causa.message);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it("propaga as duas causas em ordem no lote", async () => {
  const segunda = new Error("outra causa");
  const { core } = criar((id) => Promise.reject(id === "1" ? causa : segunda));
  await expect(core.delegate(["um", "dois"])).rejects.toMatchObject({ errors: [causa, segunda] });
});

it.each(["remoção", "reabertura", "reabertura com consulta"])(
  "shutdown conserva a causa até a primeira observação após %s",
  async (modo) => {
    const home = mkdtempSync(join(tmpdir(), "causa-retida-"));
    try {
      const nova = barreira();
      let chamadas = 0;
      const { core, iniciar } = criar(() => {
        if (++chamadas === 1) throw causa;
        return nova.promessa;
      });
      const id = iniciar();
      await setImmediate();
      const segundo = modo === "remoção" ? iniciar() : id;
      if (modo !== "remoção") expect(core.steer(id, "nova")).toEqual({ queued: false });
      if (modo === "reabertura com consulta")
        await expect(core.collect(id, false)).rejects.toBe(causa);
      nova.liberar(sucesso);
      expect(await core.collect(segundo, true)).toEqual({ kind: "settled", result: sucesso });
      expect(core.size).toBe(1);
      if (modo === "reabertura com consulta")
        await expect(core.shutdown(home)).resolves.toBeUndefined();
      else await expect(core.shutdown(home)).rejects.toBe(causa);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
