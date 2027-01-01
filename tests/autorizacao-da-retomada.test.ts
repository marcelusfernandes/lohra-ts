import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { composeSessionTools, createSessionToolBase } from "../src/commands/session-tools.js";
import { runWithLearnSession } from "../src/learn/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { productionOwnershipStore } from "../src/workflow/ownership-store.js";
import { buildHostWorkflowIdentity } from "../src/workflow/resume-host.js";
import { confirmResumeRecord, prepareResumeRecord } from "../src/workflow/resume-record.js";
import { loadPolicy } from "../src/workflow/sandbox.js";
import { OPERATOR_POLICY_FILE, WorkflowService } from "../src/workflow/service.js";
import type { PreviewResult } from "../src/workflow/cache-preview.js";

const runId = "exemplo-previa";
const origin = "sessao-ficticia-origem";
const other = "sessao-ficticia-outra";
const marker = "dado-ficticio-confidencial";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "lohra-scope-preview-"));
  const file = join(home, "entrada.txt");
  const policyFile = join(home, OPERATOR_POLICY_FILE);
  writeFileSync(file, marker);
  setPolicy("ro");
  const connection = openStateDatabase(join(home, "estado.db"));
  cleanups.push(() => {
    connection.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { database } = connection;
  const sessions = new SessionRepository(database);
  sessions.createSession({ id: origin, cwd: home });
  sessions.createSession({ id: other, cwd: home });
  const now = 10;
  const store = productionOwnershipStore(database, { holder: "processo-ficticio", now: () => now });
  const fence = store.locks.acquireRunLease(runId, store.holder, now, store.ttl);
  if (fence === null) throw new Error("posse ausente");
  const spec = {
    meta: { name: "autorizacao" },
    nodes: [
      { id: "ler", type: "call", tool: "read_file", args: { path: "${args.path}" } },
      {
        id: "resumo",
        type: "agent",
        prompt: "${ler}",
        model: "modelo-ficticio",
        tool_less: true,
      },
      { id: "conferir", type: "checkpoint", prompt: marker, depends_on: ["resumo"] },
    ],
  };
  expect(
    store.repository.putRunState(runId, {
      name: "autorizacao",
      owner: store.holder,
      status: "paused",
      pauseReason: "manual",
      pausePayloadJson: JSON.stringify({ attempts: 1 }),
      specJson: JSON.stringify(spec),
      argsJson: JSON.stringify({ path: file }),
      tokenBudget: 200,
      tainted: false,
      progressJson: null,
      auditSegmentId: "segmento-ficticio",
      updatedAt: now,
      now,
      fence,
      holder: store.holder,
    }),
  ).toBe(true);
  const forbidden = () => {
    throw new Error("efeito real na prévia");
  };
  const runtime = {
    spawn: vi.fn(forbidden),
    collect: vi.fn(forbidden),
    steer: vi.fn(forbidden),
    cancel: vi.fn(forbidden),
    callTool: vi.fn(forbidden),
  };
  const workflow = new WorkflowService({ runtime, homeRoot: home });
  const base = createSessionToolBase(database, {});
  const tools = composeSessionTools({
    base,
    home,
    cwd: home,
    environment: {},
    sessions,
    workflowService: workflow,
    orchestrationHandlers: {},
    visionRunner: { complete: vi.fn(forbidden), close: vi.fn(forbidden) },
    visionModel: "visao-ficticia",
    supportsVision: false,
  });

  function setPolicy(mode: "ro" | "rw") {
    writeFileSync(policyFile, JSON.stringify({ fs_allow: [{ path: home, mode }] }));
  }
  function row() {
    const value = store.repository.getRunState(runId);
    if (!value) throw new Error("linha ausente");
    return value;
  }
  function confirm(sessionId = origin) {
    const host = { sessionId, home, policy: loadPolicy(policyFile), toolNames: tools.toolNames };
    const built = buildHostWorkflowIdentity({ row: row(), tiers: {}, host });
    if (!built.ok) throw new Error(built.reason);
    const entry = { identity: built.identity, attempt: 1, reason: null };
    expect(prepareResumeRecord(store, runId, fence as number, entry).status).toBe("ok");
    expect(confirmResumeRecord(store, runId, fence as number, entry).status).toBe("ok");
    expect(store.locks.releaseRunLeaseAtFence(runId, store.holder, fence as number)).toBe(true);
  }
  async function read(args: Readonly<Record<string, unknown>> = {}) {
    const raw = await tools.dispatch("workflow_preview", { run_id: runId, ...args });
    for (const value of [origin, other, marker, file, "modelo-ficticio"])
      expect(raw).not.toContain(value);
    return (JSON.parse(raw) as PreviewResult).resume_decision;
  }
  function unchanged(before: Buffer) {
    expect(database.serialize().equals(before)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(marker);
    for (const fn of Object.values(runtime)) expect(fn).not.toHaveBeenCalled();
  }
  return { confirm, database, read, setPolicy, unchanged };
}

describe("autorização de retomada na ferramenta da sessão #1377", () => {
  it("autoriza o pivô da sessão de origem e mantém o vínculo em turnos intercalados", async () => {
    const p = fixture();
    p.confirm();
    const before = p.database.serialize();
    let unblock: () => void = () => {
      throw new Error("barreira ausente");
    };
    const barrier = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const rightful = runWithLearnSession(origin, async () => {
      await barrier;
      return await p.read({ route: { model: "modelo-pivo" } });
    });
    const unbound = await p.read({ session_id: origin });
    const unrelated = await runWithLearnSession(other, () =>
      p.read({ session_id: origin, authorizationJson: { sessionId: origin } }),
    );
    unblock();
    expect(unbound).toMatchObject({ status: "insufficient", reason: "missing_authorization" });
    expect(unrelated).toMatchObject({ status: "insufficient", reason: "unverified_origin" });
    expect(await rightful).toMatchObject({
      status: "adapted",
      reason: "route",
      steps: [
        { status: "equivalent", recheck: false },
        { status: "adapted", reason: "route", recheck: true },
        { status: "equivalent", reason: "dependency", recheck: true },
      ],
    });
    p.unchanged(before);
  });

  it("distingue mudança de destino, permissão e plano sem afetar etapas independentes", async () => {
    const p = fixture();
    p.confirm();
    const preview = () => runWithLearnSession(origin, () => p.read());
    expect(await preview()).toMatchObject({ status: "equivalent" });

    p.setPolicy("rw");
    const afterPolicy = p.database.serialize();
    expect(await preview()).toMatchObject({
      status: "diverged",
      reason: "permissions",
      steps: [
        { reason: "permissions", recheck: true },
        { reason: "dependency", recheck: true },
        { reason: "dependency", recheck: true },
      ],
    });
    p.unchanged(afterPolicy);
    p.setPolicy("ro");

    p.database
      .prepare("UPDATE workflow_run_state SET args_json = ? WHERE run_id = ?")
      .run(JSON.stringify({ path: "destino-ficticio.txt" }), runId);
    const afterDestination = p.database.serialize();
    expect(await preview()).toMatchObject({ status: "diverged", reason: "destination" });
    p.unchanged(afterDestination);
  });
});
