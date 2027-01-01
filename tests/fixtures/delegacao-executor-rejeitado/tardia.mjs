import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { OrchestrationCore } from "../../../src/orchestration/core.ts";

for (const causa of [new Error("defeito privado"), null, undefined]) {
  for (const sincrono of [true, false]) {
    const core = new OrchestrationCore({
      maxParallel: 1,
      maxSubsessions: 1,
      idSource: () => "filho",
      buildSubagentPrompt: () => "sistema",
      runChild() {
        if (sincrono) throw causa;
        return Promise.reject(causa);
      },
    });
    const { subId } = core.spawn({ prompt: "tarefa" });
    await setImmediate();
    await setImmediate();
    for (const espera of [false, true]) {
      const [resultado] = await Promise.allSettled([core.collect(subId, espera)]);
      assert.equal(resultado.status, "rejected");
      assert.equal(resultado.reason, causa);
    }
  }
}

// Sem qualquer coleta, a remoção ou reabertura não pode apagar a causa.
for (const reabrir of [false, true]) {
  let chamadas = 0;
  let ids = 0;
  const causa = new Error("primeira causa");
  const segunda = new Error("segunda causa");
  const core = new OrchestrationCore({
    maxParallel: 1,
    maxSubsessions: 1,
    idSource: () => String(++ids),
    buildSubagentPrompt: () => "sistema",
    runChild() {
      throw ++chamadas === 1 ? causa : segunda;
    },
  });
  const iniciar = () => core.spawn({ prompt: "tarefa" }).subId;
  const id = iniciar();
  await setImmediate();
  if (reabrir) assert.deepEqual(core.steer(id, "reabrir"), { queued: false });
  else assert.notEqual(iniciar(), id);
  await setImmediate();
  assert.equal(core.size, 1);
  assert.equal(chamadas, 2);
  assert.throws(iniciar, (error) => error === causa);
  assert.equal(ids, reabrir ? 1 : 2);
  await assert.rejects(core.shutdown(""), (error) => error === segunda);
  assert.equal(chamadas, 2);
}
