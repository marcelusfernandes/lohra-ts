import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  OrchestrationCore,
  type ChildRunner,
  type ChildToolDispatch,
} from "../src/orchestration/core.js";
import { openStateDatabase, WorkflowRepository, LockRepository } from "../src/state/index.js";
import { readFileTool, writeFileTool } from "../src/tools/filesystem.js";
import { OrchestrationChildRuntime } from "../src/workflow/orchestration-runtime.js";
import { WorkflowService } from "../src/workflow/service.js";

import { durableFromRow, durableRollup } from "../src/workflow/durable-view.js";

describe("delivery status on durable runs (#1105)", () => {
  it.each([
    ["complete", "validated", "validated"],
    ["degraded", "failed", "failed"],
    ["complete", "failed", "failed"],
    ["failed", "failed", "failed"],
    ["complete", undefined, "unverified"],
    ["complete", "unknown", "unverified"],
    ["running", "validated", "unverified"],
    ["paused", "validated", "unverified"],
    ["cancelled", "validated", "unverified"],
    ["degraded", "validated", "unverified"],
  ])("reads %s with %s as %s", (status, delivery_status, expected) => {
    const view = durableFromRow({
      status,
      pause_payload_json: JSON.stringify({ delivery_status }),
    });
    expect(durableRollup(view, 0, false)).toHaveProperty("delivery_status", expected);
  });

  // Only the model is scripted. Real write/read tools, sandbox, fenced SQLite cache, new
  // runtime and service on every stretch. No process-wide cwd, env or policy mutation.
  it.each([
    "intact",
    "removed",
    "replaced",
    "denied",
    "wrong producer",
    "intact BOM",
    "intact double BOM",
    "added BOM",
    "removed BOM",
    "truncated BOM",
  ])("verifies a replayed write against the current file (%s)", async (scenario) => {
    const root = mkdtempSync(join(process.cwd(), ".delivery-"));
    const connection = openStateDatabase(join(root, "state.db"));
    try {
      const { database } = connection;
      const repository = new WorkflowRepository(database);
      const store = {
        database,
        repository,
        locks: new LockRepository(database),
        holder: "test",
        ttl: 900,
        ownershipOf: () => ({ holder: "test", now: 1000, fence: 0 }),
      };
      const policy = join(root, "workflow_policy.json");
      writeFileSync(policy, JSON.stringify({ fs_allow: [root] }));
      const path = basename(root) + "/report.csv";
      const csv = "amount\n5100\n";
      const bom = "\uFEFF";
      const data =
        scenario === "intact double BOM"
          ? bom + bom + csv
          : scenario === "truncated BOM"
            ? bom + csv + "x".repeat(100_000)
            : ["intact BOM", "removed BOM"].includes(scenario)
              ? bom + csv
              : csv;
      const dispatch = vi.fn<ChildToolDispatch>((name, args) =>
        Promise.resolve(name === "write_file" ? writeFileTool(args) : readFileTool(args)),
      );
      let seq = 0;
      const runChild = vi.fn<ChildRunner>(async (subId, config) => {
        if (config.prompt === "write")
          await config.wrapDispatch?.(dispatch, subId)("write_file", {
            path: resolve(path),
            content: data,
          });
        return {
          status: "complete",
          output: "done",
          tokensIn: 1,
          tokensOut: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          provider: "test",
          model: "test",
          errorKind: null,
          retryAfter: null,
        };
      });
      const service = () =>
        new WorkflowService({
          store,
          homeRoot: root,
          runtime: new OrchestrationChildRuntime(
            new OrchestrationCore({
              runChild,
              idSource: () => "leaf-" + String(++seq),
              maxSubsessions: 10,
              maxParallel: 2,
              buildSubagentPrompt: () => "SYS",
            }),
            dispatch,
          ),
        });
      const first = service();
      const node = scenario === "wrong producer" ? "other" : "writer";
      const started = first.start({
        meta: { name: "report", contracts: { artifacts: [{ node, path }] } },
        nodes: [
          { id: "writer", type: "agent", prompt: "write" },
          { id: "other", type: "agent", prompt: "idle" },
          { id: "cp", type: "checkpoint", prompt: "ok?", default: "yes" },
        ],
      });
      if ("error" in started) throw new Error(started.error);
      const id = started.run_id;
      expect(await first.status(id, true)).toMatchObject({
        status: "paused",
        delivery_status: "unverified",
      });
      expect(dispatch).toHaveBeenCalledOnce();
      const before = JSON.parse(readFileTool({ path })) as Record<string, unknown>;
      expect(before.data).toBe(data.replace(/^\uFEFF/u, "").slice(0, 100_000));
      expect(before.truncated).toBe(scenario === "truncated BOM");
      if (scenario === "added BOM") writeFileSync(path, bom + csv);
      if (scenario === "removed BOM") writeFileSync(path, csv);
      if (scenario === "removed") rmSync(path);
      if (scenario === "replaced") writeFileSync(path, "amount\n9999\n");
      if (scenario === "denied") writeFileSync(policy, "{}");

      const resumed = await service().runAndWait(
        null,
        {},
        {
          resumeRunId: id,
          checkpointAnswers: { cp: "yes" },
        },
      );
      const expected = ["intact", "intact BOM", "intact double BOM"].includes(scenario)
        ? { status: "complete", delivery_status: "validated" }
        : { status: "failed", delivery_status: "failed" };
      expect(resumed).toMatchObject(expected);
      expect(await service().status(id)).toMatchObject(expected);
      expect(runChild).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledTimes(
        ["wrong producer", "denied"].includes(scenario) ? 1 : 2,
      );
      expect(JSON.stringify(resumed)).not.toMatch(/amount\\n|delivery_receipts|sha256/u);
      if (data.startsWith(bom)) expect(before.utf8_bom).toBe(true);
      else expect(before).not.toHaveProperty("utf8_bom");
      const line = repository.getRunState(id);
      expect(String(line?.pause_payload_json)).not.toMatch(/5100\\n|9999\\n/u);
    } finally {
      connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
