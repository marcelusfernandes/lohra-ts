import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ConversationTurnFailedError } from "../src/conversation/errors.js";
import { formatProviderFailureMessage } from "../src/serialization/provider-error-message.js";
import { AuditRepository, openStateDatabase } from "../src/state/index.js";
import { ProviderCallFailed } from "../src/transports/errors.js";
import { auditedChildRuntime } from "../src/workflow/audit-runtime.js";
import { AuditTrail } from "../src/workflow/audit-trail.js";
import { WorkflowEngine, validateSpec, type ChildResult } from "../src/workflow/index.js";

const prompt = "Send payroll to Alice";
const privateData = /PRIVATE|sk-fake|authorization|bearer|x-internal|raw_body/iu;

async function run(outcome: ChildResult, retry = false) {
  const spec = validateSpec({
    meta: { name: "diagnostic" },
    nodes: [
      {
        id: "a",
        type: "agent",
        prompt,
        retries: 0,
        schema: { type: "object", required: ["ok"] },
      },
    ],
  });
  if ("issues" in spec) throw new Error(spec.message);
  const dir = mkdtempSync(join(tmpdir(), "leaf-diagnostics-"));
  const connection = openStateDatabase(join(dir, "state.db"));
  try {
    const audit = new AuditRepository(connection.database);
    const trail = new AuditTrail(audit);
    let collections = 0;
    const runtime = auditedChildRuntime(
      {
        spawn: () => "leaf-1",
        collect: () => {
          collections += 1;
          return retry && collections === 1 ? { status: "complete", output: "{}" } : outcome;
        },
        steer: () => undefined,
        steerOutcome: () => ({ queued: false }),
        cancel: () => undefined,
      },
      {
        trail,
        ownershipOf: () => null,
        durable: false,
        warn: (message) => {
          throw new Error(message);
        },
      },
    );
    const live: string[] = [];
    const engine = new WorkflowEngine({
      runtime,
      onEvent: (event) => {
        if (event.kind === "fault") live.push(event.text ?? "");
      },
    });
    const result = await engine.run(spec);
    expect(collections).toBe(retry ? 2 : 1);
    expect(await trail.flush()).toBe(true);
    const events = audit.query({ runId: engine.runId, limit: 20 }).events;
    expect(events.map((event) => event.event_type)).toContain("leaf.started");
    expect(JSON.stringify(events)).not.toMatch(privateData);
    expect(JSON.stringify(events)).not.toContain(prompt);
    expect(live).toEqual(result.faults);
    return { result, events };
  } finally {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function providerFailure(prefix: string) {
  const payload = {
    error: {
      message: prefix + " tool_choice is not supported",
      metadata: { raw: "raw_body PRIVATE" },
    },
    prompt,
    headers: { authorization: "Bearer sk-fake-PRIVATE", "x-internal": "PRIVATE" },
  };
  const cause = new ProviderCallFailed("bad request", { statusCode: 400, payload });
  return formatProviderFailureMessage(new Error("turn failed", { cause }));
}

describe("leaf diagnostics (#1051)", () => {
  it.each([false, true])(
    "omits a prompt echoed by a provider without HTTP status (retry=%s)",
    async (retry) => {
      const cause = new ProviderCallFailed(prompt);
      const output = formatProviderFailureMessage(
        new ConversationTurnFailedError("x", prompt, cause),
      );
      expect(output).toBe(prompt);
      const { result, events } = await run(
        { status: "failed", output, errorKind: "unknown" },
        retry,
      );
      expect(result.faults).toEqual(["a: leaf failed (unknown): [details omitted]"]);
      expect(result.validationRetries).toBe(retry ? 1 : 0);
      expect(events.map((event) => event.event_type)).toContain(
        retry ? "leaf.steered" : "leaf.failed",
      );
    },
  );

  it.each([false, true])(
    "keeps safe status and late hint without the payload (retry=%s)",
    async (retry) => {
      const { result, events } = await run(
        { status: "failed", output: providerFailure("PRIVATE ".repeat(100)), errorKind: "unknown" },
        retry,
      );
      expect(result.status).toBe("failed");
      expect(result.validationRetries).toBe(retry ? 1 : 0);
      expect(result.faults).toHaveLength(1);
      expect(result.faults[0]).toMatch(/leaf failed \(unknown\).*400.*tool_choice.*truncated/u);
      expect(result.faults[0]).not.toMatch(privateData);
      expect(result.faults[0]?.length).toBeLessThanOrEqual(200);
      expect(events.map((event) => event.event_type)).toContain(
        retry ? "leaf.steered" : "leaf.failed",
      );
    },
  );

  it("bounds huge provider failures while preserving the hint at the tail", async () => {
    const { result } = await run({
      status: "failed",
      output: providerFailure("a".repeat(1_000_000)),
    });
    expect(result.faults[0]).toMatch(/400.*tool_choice.*truncated/u);
    expect(result.faults[0]?.length).toBeLessThanOrEqual(200);
  });

  it.each([
    "connection closed Alice",
    "Alice",
    "Please send confidential records",
    "Authorization: Bearer sk-fake-PRIVATE",
    "X-Internal: PRIVATE",
    "prompt=PRIVATE_PROMPT",
    "sk-fake-PRIVATE",
    "Error code: 422 - raw_body PRIVATE",
    { status: 400, headers: { authorization: "PRIVATE" }, body: "raw_body", prompt },
  ])("omits private input %# even when short", async (output) => {
    const { result } = await run({ status: "failed", output });
    expect(result.faults[0]).not.toMatch(privateData);
    expect(result.faults[0]).toContain("omitted");
  });

  it("keeps short local errors readable", async () => {
    const { result } = await run({ status: "failed", output: "connection closed" });
    expect(result.faults).toEqual(["a: leaf failed: connection closed"]);
  });

  it("repassa somente a orientação local exata da Anthropic (#1150)", async () => {
    const diagnostic =
      "claude-sonnet-5-5 não aceita tool_choice obrigatório. Use claude-haiku-5-5 ou claude-opus-4-8.";
    const outcome = { status: "failed", errorKind: "tool_choice_unsupported" } as const;
    const { result } = await run({ ...outcome, output: diagnostic });
    expect(result.faults).toEqual([`a: leaf failed (tool_choice_unsupported): ${diagnostic}`]);
    const echoed = await run({ ...outcome, output: `${diagnostic} PRIVATE` });
    expect(echoed.result.faults[0]).toContain("details omitted");
    expect(echoed.result.faults[0]).not.toMatch(/PRIVATE|haiku/u);
  });

  it("does not alter success or route pauses", async () => {
    const ok = await run({ status: "complete", output: '{"ok":true}' });
    expect(ok.result.status).toBe("complete");
    expect(ok.result.faults).toEqual([]);
    const paused = await run({ status: "failed", errorKind: "auth_failed", output: "PRIVATE" });
    expect(paused.result.status).toBe("paused");
    expect(paused.result.pauseReason).toBe("route_fault");
    expect(paused.result.faults).toEqual(["route fault 'a' (auth_failed)"]);
  });
});
