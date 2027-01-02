import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

import { createCodexReviewRoute } from "../../../src/orchestration/review-isolated.js";
import { usage } from "../../../src/pricing/usage.js";
import { CODEX_PROVIDER } from "../../../src/providers/registry.js";
import type { TaskReviewView } from "../../../src/review/task-review.js";
import { openStateDatabase } from "../../../src/state/connection.js";
import { LockRepository } from "../../../src/state/locks.js";
import { WorkflowRepository } from "../../../src/state/workflow-repository.js";
import type { HttpResponseData } from "../../../src/transports/types.js";
import { durableFromRow } from "../../../src/workflow/durable-view.js";
import { childIdentity, sealReceipt } from "../../../src/workflow/delivery-receipts.js";
import { currentVersion } from "../../../src/workflow/delivery-write.js";
import {
  openWorkflowReviewAccount,
  type WorkflowReviewAuthorization,
} from "../../../src/workflow/review-task.js";
import { digest } from "../../../src/workflow/resume-identity-json.js";
import { validateSpec } from "../../../src/workflow/schema.js";
import { isValidationError } from "../../../src/workflow/types.js";

export const file = "editor.mjs";
export const good = "export const count = (n) => n + 1;\n";
export const bad = "export const count = (n) => n + 2;\n";
const control = "controle.mjs";
const runId = "tarefa-1";
const holder = "host-real";
const node = "a";
const segment = "segment";
const spec = {
  meta: {
    name: "editor",
    contracts: { children: [{ node, path: file, required: true, verify: "text" }] },
  },
  nodes: [{ id: node, type: "agent", prompt: "HISTORICO_FICTICIO_PRIVADO" }],
};
const args = { label: "ARGUMENTO_FICTICIO_PRIVADO" };
export const request = "Confira a mudança na contagem de itens.";
const usageMarker = { input_tokens: 14, output_tokens: 6 };

function response(type: string, received: object): HttpResponseData {
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: Buffer.from("data: " + JSON.stringify({ type, response: received }) + "\n\n"),
  };
}
export function textReply(text: string, measured = true): HttpResponseData {
  return response("response.completed", {
    status: "completed",
    ...(measured ? { usage: usageMarker } : {}),
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
  });
}
export function completed(review: unknown, measured = true): HttpResponseData {
  return textReply(JSON.stringify(review), measured);
}
export function truncated(): HttpResponseData {
  return response("response.incomplete", { status: "incomplete", usage: usageMarker });
}

export type Post = (
  view: TaskReviewView,
  signal: AbortSignal,
) => HttpResponseData | Promise<HttpResponseData>;

export function scenario(cleanup: (() => void)[]) {
  const previous = process.cwd();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lohra-parecer-")));
  const source = join(root, "origem");
  const tempRoot = join(root, "provas");
  mkdirSync(source);
  mkdirSync(tempRoot);
  const databasePath = join(root, "estado.db");
  const con = openStateDatabase(databasePath, { environment: {} });
  cleanup.push(() => {
    process.chdir(previous);
    con.close();
    rmSync(root, { recursive: true, force: true });
  });
  const repository = new WorkflowRepository(con.database);
  const locks = new LockRepository(con.database);
  const now = () => Date.now() / 1000;
  const fence = locks.acquireRunLease(runId, holder, now(), 120);
  if (fence === null) throw new Error("no fixture lease");
  const owner = { holder, fence };
  const controlled = validateSpec(spec);
  if (isValidationError(controlled)) throw new Error("invalid fixture spec");
  const producer = controlled.node(node);
  if (!producer) throw new Error("no fixture node");
  const ac = new AbortController();
  const sent: TaskReviewView[] = [];
  const requestLog: unknown[] = [];
  const authorSends: number[] = [];
  let effects: ReturnType<WorkflowReviewAuthorization["effects"]> = "settled";
  let allowed = true;
  let cap = 25_000;
  let debit = 0;

  process.chdir(source);
  const identity = childIdentity(controlled, args, "sessao-ficticia", root, runId)(producer, file);
  const git = (...gitArgs: string[]) =>
    execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Teste",
        "-c",
        "user.email=t@example.invalid",
        ...gitArgs,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    ).trim();
  git("init", "-q", "--template=", "-b", "main");
  writeFileSync(file, good);
  writeFileSync(
    control,
    'import { count } from "./editor.mjs";\nconsole.log("CONTROLE_FICTICIO_PRIVADO:" + count(41));\n',
  );
  git("add", "--", file, control);
  git("commit", "-qm", "referência");
  const reference = git("rev-parse", "HEAD");
  writeFileSync("alheio.txt", "ARQUIVO_FICTICIO_PRIVADO");

  function open() {
    return openWorkflowReviewAccount({ database: con.database, runId, node, owner });
  }

  function writeWorkflowDebit(value: number, ceiling = cap) {
    return repository.putRunSpend(runId, ceiling, value, 0, 0, 0, 0, { ...owner, now: now() });
  }

  function setWorkflowDebit(value: number, ceiling = cap) {
    expect(writeWorkflowDebit(value, ceiling)).toBe(true);
    cap = ceiling;
    debit = value;
  }

  function author(account: ReturnType<typeof open>, tokens = 30, reconcile = true) {
    const reserved = account.reserveAuthor({ rounds: 0, tokens, costMicros: 10 });
    if ("denial" in reserved) throw new Error("unexpected author denial: " + reserved.denial);
    expect(account.sendAuthor(reserved.id)).toBeNull();
    authorSends.push(tokens);
    account.settleAuthor(reserved.id, {
      outcome: "completed",
      confirmed: true,
      measurement: { tokens, costMicros: 10 },
    });
    if (reconcile) {
      const next = debit + tokens;
      account.recordAuthorWorkflowDebit(reserved.id, () => writeWorkflowDebit(next));
      debit = next;
    } else {
      setWorkflowDebit(debit + tokens);
    }
    return reserved.id;
  }

  function candidate(content = bad, turn = 1): WorkflowReviewAuthorization {
    writeFileSync(file, content);
    const receipt = sealReceipt({
      ...identity,
      version: 1,
      required: true,
      verify: "text",
      status: "validated",
      cost: "measured",
      segment: digest("segmentId", segment),
      source_segment: digest("segmentId", segment),
      sub_id: "filho",
      attempt: 1,
      turn,
      cell: digest("cell", [node, turn]),
      response: digest("response", "ok"),
      physical: currentVersion(file),
      sha256: createHash("sha256").update(content).digest("hex"),
    });
    const spent = usage({ inputTokens: debit });
    const entries = [{ node, phase: "collected", cost: "measured", usage: spent }];
    const child_receipts = [receipt];
    expect(
      repository.putRunState(runId, {
        ...owner,
        now: now(),
        status: "complete",
        pauseReason: null,
        pausePayloadJson: JSON.stringify({
          delivery_status: "validated",
          child_receipts,
          child_recovery: {
            entries,
            spent,
            checksum: digest("childRecovery", [child_receipts, entries, spent]),
          },
        }),
        name: "editor",
        owner: "sessao-ficticia",
        specJson: JSON.stringify(spec),
        argsJson: JSON.stringify(args),
        tokenBudget: cap,
        tainted: false,
        progressJson: null,
        auditSegmentId: segment,
        updatedAt: now(),
      }),
    ).toBe(true);
    const row = repository.getRunState(runId);
    if (!row) throw new Error("fixture row missing");
    const durable = durableFromRow(row);
    expect(durable).toMatchObject({
      delivery_status: "validated",
      child_receipts,
      child_recovery: { entries },
    });
    expect(row.run_id).toBe(runId);
    expect(receipt.destination).toBe(digest("destination", join(source, file)));
    expect(receipt.physical).toBe(currentVersion(file));
    const parsed = validateSpec(durable.spec);
    if (isValidationError(parsed)) throw new Error("fixture durable spec is invalid");
    expect(receipt.objective).toBe(digest("obligation", [parsed.name, parsed.node(node)?.fields]));
    return {
      request,
      path: file,
      node,
      runId,
      checksum: receipt.checksum,
      reference,
      timeoutMs: 3_000,
      comparison: {
        source,
        tempRoot,
        scope: [control, file],
        reference,
        command: "node controle.mjs",
        timeoutMs: 5_000,
        control: {
          expected: "CONTROLE_FICTICIO_PRIVADO:42\n",
          defective: "CONTROLE_FICTICIO_PRIVADO:43\n",
        },
        signal: ac.signal,
      },
      effects: () => effects,
    };
  }

  function options(
    account: ReturnType<typeof open>,
    authorization: WorkflowReviewAuthorization,
    post: Post = ({ version }) => completed({ version, decision: "approve" }),
    close?: () => void | Promise<void>,
  ) {
    const route = createCodexReviewRoute(
      "gpt-5.5",
      {
        baseUrl: CODEX_PROVIDER.baseUrl,
        token: "CREDENCIAL_FICTICIA_PRIVADA",
        accountId: null,
      },
      () => ({
        async post(message) {
          const body = JSON.parse(message.body) as { input: [{ content: string }] };
          requestLog.push(body);
          const view = JSON.parse(body.input[0].content) as TaskReviewView;
          sent.push(view);
          return await post(view, message.signal ?? new AbortController().signal);
        },
        ...(close ? { close } : {}),
      }),
    );
    return { account, authorization, route, isAuthorized: () => allowed };
  }

  const delivery = Object.freeze({ status: "complete", delivery_status: "validated" });
  return {
    ac,
    author,
    authorSends,
    candidate,
    con,
    databasePath,
    delivery,
    git,
    locks,
    open,
    options,
    owner,
    requestLog,
    runId,
    sent,
    source,
    tempRoot,
    setWorkflowDebit,
    writeWorkflowDebit,
    reopen: () => {
      const fresh = openStateDatabase(databasePath, { environment: {} });
      cleanup.push(() => {
        fresh.close();
      });
      return openWorkflowReviewAccount({ database: fresh.database, runId, node, owner });
    },
    allow: (state: boolean) => {
      allowed = state;
    },
    effect: (state: typeof effects) => {
      effects = state;
    },
  };
}
