import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openStateDatabase } from "../src/state/index.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { compareResumeIdentities as compare } from "../src/workflow/resume-comparison.js";
import { digest } from "../src/workflow/resume-identity-json.js";
import { buildResumeIdentity } from "../src/workflow/resume-identity.js";
import {
  prepareResumeRecord as prepare,
  confirmResumeRecord as confirm,
  readResumeRecord as read,
  type ResumeEntry,
} from "../src/workflow/resume-record.js";
import type { OwnershipStore } from "../src/workflow/service.js";

const marker = "sintetico-privado";
const run = marker + "-run";
const pivot = { channel: "operator", provider: "local" };
const pause =
  '{"checkpoint":{"x":9007199254740993,"y":1.0},"attempts":1,"pivots":[' +
  JSON.stringify(pivot) +
  "]}";

function decision(changes: Record<string, unknown> = {}, runId = run) {
  const step = {
    stepId: marker + "-step",
    childId: marker + "-child",
    attempt: 1,
    obligation: marker + "-goal",
    operation: "call",
    tool: "write_file",
    parameters: { prompt: marker, credential: marker, error: marker },
    destination: marker + "-file",
    permissions: [marker],
    dependsOn: [],
    route: { provider: marker },
    ...changes,
  };
  const { stepId, childId, attempt } = step;
  const result = buildResumeIdentity(
    JSON.stringify({
      version: 1,
      runId,
      steps: [step],
      completions: [{ runId, stepId, childId, attempt, evidence: marker + "-proof" }],
    }),
  );
  if (!result.ok) throw new Error(result.reason);
  return result.identity;
}

const first: ResumeEntry = { attempt: 1, identity: decision(), reason: null };
const second: ResumeEntry = {
  attempt: 2,
  identity: decision({ route: { provider: "next" } }),
  reason: "operator",
};
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function database(payload: string | null = pause) {
  const root = mkdtempSync(join(tmpdir(), "lohra-registro-"));
  cleanup.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  let now = 100;
  function connect(holder: string) {
    const connection = openStateDatabase(join(root, "state.db"));
    cleanup.push(() => {
      if (connection.database.open) connection.close();
    });
    return productionOwnershipStore(connection.database, {
      holder,
      now: () => now,
      warning: () => undefined,
    });
  }
  const store = connect("A");
  const fence = store.locks.acquireRunLease(run, store.holder, now, store.ttl);
  if (fence === null) throw new Error("lease");
  function put(pausePayloadJson: string | null, status = "paused") {
    return store.repository.putRunState(run, {
      name: "workflow",
      owner: "owner",
      status,
      pauseReason: "reason",
      pausePayloadJson,
      specJson: '{"spec":true}',
      argsJson: '{"arg":1}',
      tokenBudget: 500,
      tainted: true,
      progressJson: '{"progress":3}',
      auditSegmentId: "segment",
      templateRef: "r",
      templateHash: "h",
      updatedAt: now,
      fence,
      holder: store.holder,
      now,
    });
  }
  expect(put(payload)).toBe(true);
  function seed(raw: string, id = run) {
    store.database
      .prepare("UPDATE workflow_run_state SET pause_payload_json = ? WHERE run_id = ?")
      .run(raw, id);
  }
  return {
    store,
    fence,
    connect,
    put,
    seed,
    expire: () => {
      now += store.ttl;
    },
  };
}

function raw(store: OwnershipStore) {
  return store.repository.getRunState(run)?.pause_payload_json as string;
}

function record(store: OwnershipStore) {
  return (JSON.parse(raw(store)) as { resume_record: Record<string, unknown> }).resume_record;
}

function establish(store: OwnershipStore, fence: number) {
  expect(prepare(store, run, fence, first).status).toBe("ok");
  expect(confirm(store, run, fence, first)).toMatchObject({
    status: "ok",
    confirmed: first,
    pending: null,
  });
}

describe("decisões na retomada #1310", () => {
  it("recupera o preparo aberto sem promover o monitor e confirma só a proposta exata", () => {
    const { store, fence } = database();
    expect(read(store, run)).toEqual({ status: "absent" });
    expect(confirm(store, run, fence, first).status).toBe("refused");
    expect(prepare(store, run, fence, first)).toMatchObject({
      status: "ok",
      confirmed: null,
      pending: first,
    });
    const before = raw(store);
    for (const wrong of [
      { ...first, attempt: 2 },
      { ...first, reason: "new_evidence" as const },
      { ...first, identity: decision({ destination: "wrong" }) },
      { ...first, identity: decision({}, "other") },
    ]) {
      expect(confirm(store, run, fence, wrong).status).toBe("refused");
      expect(prepare(store, run, fence, wrong).status).toBe("refused");
      expect(raw(store)).toBe(before);
    }
    expect(read(store, run)).toMatchObject({ status: "ok", confirmed: null, pending: first });
    expect(confirm(store, run, fence, first).status).toBe("ok");
    expect(prepare(store, run, fence, { ...second, attempt: 1 }).status).toBe("refused");
  });

  it("reabre com outra conexão, preserva o vínculo da rota e da prova e retoma sob nova posse", () => {
    const { store, fence, connect, expire } = database();
    establish(store, fence);
    expect(prepare(store, run, fence, second)).toMatchObject({ confirmed: first, pending: second });
    store.database.close();
    expire();
    const next = connect("B");
    const restored = read(next, run);
    if (restored.status !== "ok" || !restored.confirmed || !restored.pending)
      throw new Error("registro");
    const identity = restored.confirmed.identity;
    expect(compare(identity, decision()).status).toBe("equivalent");
    expect(
      compare(identity, decision({ childId: "outro", attempt: 2 })).changes.map((c) => c.field),
    ).toEqual(["childId", "attempt"]);
    expect(compare(identity, restored.pending.identity).changes.map((c) => c.field)).toEqual([
      "route",
    ]);
    expect(compare(JSON.parse(JSON.stringify(identity)), identity).status).toBe("insufficient");
    expect(Object.isFrozen(identity.steps[0])).toBe(true);
    const newFence = next.locks.acquireRunLease(run, next.holder, next.ownershipOf().now, next.ttl);
    if (newFence === null) throw new Error("lease");
    expect(confirm(next, run, newFence, restored.pending)).toMatchObject({
      confirmed: second,
      pending: null,
    });
    expect(prepare(next, run, newFence, first).status).toBe("refused");
  });

  it("repetições idênticas sob posse não escrevem de novo nem reabrem uma decisão confirmada", () => {
    const { store, fence } = database(null);
    expect(store.repository.getRunState(run)?.pause_payload_json).toBeNull();
    expect(prepare(store, run, fence, first).status).toBe("ok");
    const block = () =>
      store.database.exec(
        "CREATE TRIGGER block BEFORE UPDATE ON workflow_run_state BEGIN SELECT RAISE(ABORT,'no'); END",
      );
    block();
    expect(prepare(store, run, fence, { ...first, identity: decision() })).toMatchObject({
      pending: first,
    });
    store.database.exec("DROP TRIGGER block");
    expect(confirm(store, run, fence, first).status).toBe("ok");
    block();
    expect(confirm(store, run, fence, first)).toMatchObject({ confirmed: first, pending: null });
    expect(prepare(store, run, fence, first)).toMatchObject({ confirmed: first, pending: null });
    expect(confirm(store, run, fence + 1, first).status).toBe("refused");
  });

  it("preserva resumo, pivôs, números do estado e todas as colunas, sem dados privados na chave nova", () => {
    const { store, fence, put } = database();
    const prior = store.repository.getRunState(run);
    expect(raw(store)).toBe(pause);
    establish(store, fence);
    expect(store.repository.getRunState(run)).toEqual({ ...prior, pause_payload_json: raw(store) });
    expect(raw(store)).toContain('"x":9007199254740993,"y":1.0');
    expect(raw(store)).toContain(JSON.stringify(pivot));
    const snapshot = record(store);
    expect(JSON.stringify(snapshot)).not.toContain(marker);
    expect(put(null, "running")).toBe(true);
    expect(record(store)).toEqual(snapshot);
    expect(raw(store)).toContain(JSON.stringify(pivot));
    expect(put('{"pivots":[]}')).toBe(false);
    expect(put(pause)).toBe(true);
    expect(record(store)).toEqual(snapshot);
    expect(raw(store)).toContain(JSON.stringify(pivot));
    expect(put('{"checkpoint":"done"}', "complete")).toBe(true);
    expect(read(store, run)).toMatchObject({ confirmed: first, pending: null });
    expect(raw(store)).toContain('"checkpoint":"done"');
  });

  it("não aceita projeções públicas, motivos livres, tentativas inválidas nem cópia de outro run", () => {
    const { store, fence } = database();
    for (const invalid of [
      { ...first, identity: JSON.parse(JSON.stringify(first.identity)) as ResumeEntry["identity"] },
      { ...first, identity: decision({}, "outro") },
      { ...first, reason: marker as ResumeEntry["reason"] },
      { ...first, attempt: 0 },
      { ...first, attempt: 1.2 },
      { ...first, attempt: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(prepare(store, run, fence, invalid).status).toBe("refused");
    expect(raw(store)).toBe(pause);
    establish(store, fence);
    store.database
      .prepare(
        "INSERT INTO workflow_run_state(run_id,status,updated_at,pause_payload_json) VALUES ('other','paused',1,?)",
      )
      .run(raw(store));
    expect(read(store, "other").status).toBe("refused");
    expect(read(store, "missing").status).toBe("refused");
  });

  it("distingue legado, versão desconhecida e corrupção, sem corrigir por cima dos dados", () => {
    const { store, fence, seed } = database('{"monitor":{"confirmed":true},"pivots":[]}');
    expect(read(store, run)).toEqual({ status: "absent" });
    establish(store, fence);
    const good = record(store);
    seed(JSON.stringify({ resume_record: { ...good, version: 2 } }));
    expect(read(store, run)).toEqual({ status: "unknown_version" });
    expect(prepare(store, run, fence, second).status).toBe("unknown_version");
    for (const malformed of [
      raw(store).slice(0, -3),
      "[]",
      '{"resume_record":null}',
      '{"resume_record":{"confirmed":true}}',
      JSON.stringify({ resume_record: { ...good, confirmed: null } }),
      JSON.stringify({ resume_record: { ...good, pending: good.confirmed, confirmed: null } }),
      JSON.stringify({ resume_record: { ...good, extra: marker } }),
      JSON.stringify({ resume_record: { ...good, confirmed: first } }),
      JSON.stringify({ resume_record: good }).replace(/"[a-f0-9]{64}"/u, '"ab"'),
      '{"resume_record":null,"resume_record":' + JSON.stringify(good) + "}",
      JSON.stringify({ resume_record: { ...good, extra: "x".repeat(1024 * 1024) } }),
    ]) {
      seed(malformed);
      expect(read(store, run).status).toBe("refused");
      expect(prepare(store, run, fence, second).status).toBe("refused");
      expect(confirm(store, run, fence, first).status).toBe("refused");
      expect(raw(store)).toBe(malformed);
    }
  });

  it("revalida o conteúdo mesmo quando há checksum e bloqueia promoção pelo resumo", () => {
    const { store, fence, seed, put } = database();
    expect(prepare(store, run, fence, first).status).toBe("ok");
    const original = raw(store);
    const pending = record(store).pending as {
      identity: { steps: readonly Record<string, unknown>[] };
    };
    const step = pending.identity.steps[0];
    if (!step) throw new Error("step");
    const seal = (confirmed: unknown) => {
      const body = { version: 1, confirmed, pending: null };
      return JSON.stringify({
        resume_record: { ...body, checksum: digest("resume_record", body) },
      });
    };
    expect(put(seal(pending))).toBe(false);
    expect(put('{"resume_record":{}}')).toBe(false);
    expect(raw(store)).toBe(original);
    const steps = (...list: unknown[]) => ({
      ...pending,
      identity: { ...pending.identity, steps: list },
    });
    for (const invalid of [
      first,
      { ...pending, reason: marker },
      { ...pending, attempt: 0 },
      steps(),
      steps(step, step),
      steps({ ...step, dependsOn: [step.stepId] }),
      steps({ ...step, dependsOn: ["a".repeat(64)] }),
      steps({ ...step, evidenceDigest: "partial" }),
      steps({ ...step, routeDigest: "partial" }),
      steps({ ...step, tool: marker }),
      steps({ ...step, parameters: [] }),
      steps({ ...step, extra: marker }),
    ]) {
      seed(seal(invalid));
      expect(read(store, run).status).toBe("refused");
      expect(put(null)).toBe(false);
      expect(raw(store)).toBe(seal(invalid));
    }
  });

  it("recusa entrada adulterada no repositório e faz rollback se a posse expira antes do commit", () => {
    const { store, fence, expire } = database();
    const ownership = () => ({ ...store.ownershipOf(), fence });
    const invalid = { ...first, reason: marker as ResumeEntry["reason"] };
    expect(() => store.repository.changeResumeRecord(run, "prepare", invalid, ownership)).toThrow();
    expect(raw(store)).toBe(pause);
    store.database.function("expire", () => {
      expire();
      return 1;
    });
    store.database.exec(
      "CREATE TRIGGER clock AFTER UPDATE ON workflow_run_state BEGIN SELECT expire(); END",
    );
    expect(prepare(store, run, fence, first)).toEqual({ status: "refused", reason: "ownership" });
    expect(raw(store)).toBe(pause);
  });

  it.each([
    "DELETE FROM workflow_run_locks",
    "UPDATE workflow_run_state SET pause_payload_json = NULL",
  ])("não perde a referência ao substituir o resumo (%s)", (sql) => {
    const { store, fence, put } = database();
    establish(store, fence);
    expect(prepare(store, run, fence, second).status).toBe("ok");
    const prior = store.repository.getRunState(run);
    store.database.exec(
      "CREATE TRIGGER disturb AFTER INSERT ON workflow_run_state BEGIN " + sql + "; END",
    );
    expect(put(null, "running")).toBe(false);
    expect(store.repository.getRunState(run)).toEqual(prior);
    expect(store.locks.runLeaseExpiry(run, 100)).not.toBeNull();
  });

  it("recusa fence velha e dono errado mesmo quando a confirmação seria repetida", () => {
    const { store, fence, connect, expire } = database();
    establish(store, fence);
    const other = connect("B");
    const prior = raw(store);
    expect(prepare(other, run, fence, second).status).toBe("refused");
    expire();
    expect(prepare(store, run, fence, second).status).toBe("refused");
    const current = other.locks.acquireRunLease(
      run,
      other.holder,
      other.ownershipOf().now,
      other.ttl,
    );
    expect(current).not.toBe(fence);
    expect(confirm(store, run, fence, first).status).toBe("refused");
    expect(prepare(store, run, Number(current), second).status).toBe("refused");
    expect(raw(other)).toBe(prior);
  });

  it.each([
    "SELECT RAISE(ABORT,'" + marker + "')",
    "SELECT RAISE(IGNORE)",
    "DELETE FROM workflow_run_locks",
    "UPDATE workflow_run_fence SET fence = fence + 1",
    "UPDATE workflow_run_locks SET expires_at = 100",
    "UPDATE workflow_run_state SET pause_payload_json = NULL",
    "UPDATE workflow_run_state SET owner = 'other'",
  ])("desfaz a confirmação e o gatilho se falhar durante a escrita (%s)", (sql) => {
    const { store, fence, connect } = database();
    establish(store, fence);
    expect(prepare(store, run, fence, second).status).toBe("ok");
    const prior = store.repository.getRunState(run);
    const observer = connect("B");
    store.database.exec(
      "CREATE TRIGGER disturb " +
        (sql.includes("IGNORE") ? "BEFORE" : "AFTER") +
        " UPDATE ON workflow_run_state BEGIN " +
        sql +
        "; END",
    );
    const result = confirm(store, run, fence, second);
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(observer.repository.getRunState(run)).toEqual(prior);
    expect(observer.locks.runFenceOf(run)).toBe(fence);
    expect(observer.locks.runLeaseExpiry(run, 100)).not.toBeNull();
    expect(read(observer, run)).toMatchObject({ confirmed: first, pending: second });
  });
});

describe("fronteiras do registro serializado #1310", () => {
  const limit = { status: "refused", reason: "limit" };

  it.each([524287, 524288, 524289, 525312])(
    "mede o valor original com %i bytes, inclusive espaços internos",
    (bytes) => {
      const { store, fence, seed, put } = database(null);
      expect(prepare(store, run, fence, first).status).toBe("ok");
      const value = JSON.stringify(record(store));
      const name = bytes === 525312 ? "resum\\u0065_record" : "resume_record";
      const padded = value.slice(0, -1) + " ".repeat(bytes - Buffer.byteLength(value)) + "}";
      const actual = '{"checkpoint":" } \\" { ","' + name + '" : \t' + padded + ' \n , "tail":1}';
      expect(Buffer.byteLength(padded)).toBe(bytes);
      seed(actual);
      const before = store.repository.getRunState(run);
      if (bytes <= 524288) {
        expect(read(store, run)).toMatchObject({ status: "ok", pending: first });
        expect(prepare(store, run, fence, first).status).toBe("ok");
        expect(store.repository.getRunState(run)).toEqual(before);
        expect(confirm(store, run, fence, first)).toMatchObject({ status: "ok", confirmed: first });
      } else {
        expect(read(store, run)).toEqual(limit);
        expect(prepare(store, run, fence, first)).toEqual(limit);
        expect(confirm(store, run, fence, first)).toEqual(limit);
        expect(put(null)).toBe(false);
        expect(store.repository.getRunState(run)).toEqual(before);
      }
    },
  );

  it("conta escapes na chave real e no valor e não perde o limite ao substituir o resumo", () => {
    const { store, fence, seed, put } = database(null);
    expect(prepare(store, run, fence, first).status).toBe("ok");
    const value = JSON.stringify(record(store));
    const key = '"resum\\u0065_record"';
    const encoded = value.replace('"attempt"', '"\\u0061ttempt"');
    const actual = "{" + key + ":" + encoded + "}";
    seed(actual);
    expect(read(store, run)).toMatchObject({ status: "ok", pending: first });
    const tooLong = actual.replace(":{", ":{" + " ".repeat(524288 - Buffer.byteLength(value)));
    expect(put(tooLong)).toBe(false);
    expect(raw(store)).toBe(actual);
    seed(tooLong);
    expect(read(store, run)).toEqual(limit);
    expect(confirm(store, run, fence, first)).toEqual(limit);
    expect(raw(store)).toBe(tooLong);
  });

  it("mede bytes UTF-8 na pausa completa antes de compactar o registro", () => {
    const { store, fence, seed } = database(null);
    expect(prepare(store, run, fence, first).status).toBe("ok");
    const prefix = raw(store).slice(0, -1) + ',"nota":"á"';
    const max = prefix + " ".repeat(1024 * 1024 - Buffer.byteLength(prefix) - 1) + "}";
    expect(Buffer.byteLength(max)).toBe(1024 * 1024);
    seed(max);
    expect(read(store, run)).toMatchObject({ status: "ok", pending: first });
    seed(max + " ");
    expect(read(store, run)).toEqual(limit);
    expect(confirm(store, run, fence, first)).toEqual(limit);
    expect(raw(store)).toBe(max + " ");
  });

  it.each([
    ["normal", '"ok"'],
    ["nome literal", '"resume_record"'],
    ["escape de controle", '"\\u0000"'],
    ["imitação", JSON.stringify('{"resume_record":{"v":10}}')],
    ["objeto aninhado", '{"resume_record":"somente texto"}'],
    ["combinação", '{"resum\\u0065_record":"{ } \\"resume_record\\" }"}'],
    ["nota longa", '"resume_record' + "x".repeat(1024 * 1024) + '"'],
  ])("não aplica os limites novos ao legado profundo sem chave própria (%s)", (_label, note) => {
    const { store, put } = database(null);
    const nested = "[".repeat(31) + "null" + "]".repeat(31);
    const legacy =
      '{"checkpoint":{"note":' +
      note +
      ',"nested":' +
      nested +
      '},"pivots":[' +
      JSON.stringify(pivot) +
      "]}";
    expect(put(legacy)).toBe(true);
    expect(raw(store)).toBe(legacy);
    expect(read(store, run)).toEqual({ status: "absent" });
    expect(put(null)).toBe(true);
    expect(store.repository.getRunState(run)?.pause_payload_json).toBeNull();
  });

  it("preserva objetos legados mais profundos que o limite do JSON de SQLite e recusa sufixo NUL", () => {
    const { store, put, seed } = database(null);
    const nested = "[".repeat(1500) + "null" + "]".repeat(1500);
    const legacy = '{"alias":"resume_record","nested":' + nested + "}";
    expect(put(legacy)).toBe(true);
    expect(read(store, run)).toEqual({ status: "absent" });
    expect(put(null)).toBe(true);
    const corrupt = '{}\0{"resume_record":null}';
    seed(corrupt);
    expect(read(store, run).status).toBe("refused");
    expect(put(null)).toBe(false);
    expect(raw(store)).toBe(corrupt);
  });

  it("não disfarça registro truncado, duplicado ou profundo como ausência", () => {
    const { store, seed, put, fence } = database();
    const nested = "[".repeat(40) + "null" + "]".repeat(40);
    const prefix = '{"checkpoint":{"note":"resume_record","resume_record":null},';
    for (const suffix of [
      '"resume_record":',
      '"resum\\u0065_record":{',
      '"resume_record":null,"resum\\u0065_record":{}}',
      '"nested":' + nested + ',"resum\\u0065_record":null}',
      '"resum\\u0065_record":null,"nested":' + nested + "}",
    ]) {
      const invalid = prefix + suffix;
      seed(invalid);
      expect(read(store, run).status).toBe("refused");
      expect(prepare(store, run, fence, first).status).toBe("refused");
      expect(put(null)).toBe(false);
      expect(raw(store)).toBe(invalid);
    }
  });
});
