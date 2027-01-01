import { resolve } from "node:path";

import { CHILD_EXCLUDED_TOOLS } from "../tools/child.js";
import { isCallTool } from "./call-tools.js";
import {
  childIdentity,
  MAX_CHILDREN,
  readChildReceipts,
  safeId,
  sameObligation,
} from "./delivery-receipts.js";
import { loadsOr } from "./jsonio.js";
import { strictResolve } from "./engine-utils.js";
import { ANSWER_NODE_TYPES } from "./nodes.js";
import { identityForSpec, type AuthorizedWorkflowPlan } from "./resume-diagnostic-plan.js";
import { MAX_RESUME_STEPS } from "./resume-identity.js";
import {
  digest,
  isRecord,
  readDecision,
  readResumePayload,
  ResumeInputError,
} from "./resume-identity-json.js";
import { sandboxDispatch, type SandboxPolicy } from "./sandbox.js";
import { validateSpec } from "./schema.js";
import type { TierMap } from "./tiers.js";
import { isValidationError, type JsonRecord, type Node, type WorkflowSpec } from "./types.js";

export interface ResumeHostScope {
  readonly sessionId: string;
  readonly home: string;
  readonly policy: SandboxPolicy;
  readonly toolNames: readonly string[];
  /** Taint from the current host, in addition to that carried by the row. */
  readonly tainted?: boolean;
}

type HostInput = {
  readonly row: JsonRecord;
  readonly tiers: TierMap;
  readonly host: ResumeHostScope;
};

export function resumeOrigin(host: ResumeHostScope): string {
  return digest("workflow_session", [resolve(host.home), host.sessionId]);
}

function missing(): never {
  throw new ResumeInputError("invalid_decision");
}

export function authorizeWorkflowPlan(
  { row, tiers, host }: HostInput,
  spec: WorkflowSpec,
): AuthorizedWorkflowPlan & { readonly deliveryBound: boolean } {
  if (spec.nodes.length > MAX_RESUME_STEPS) throw new ResumeInputError("limit");
  const { sessionId, home, policy } = host;
  const { run_id: runId } = row;
  const args = readDecision(row.args_json);
  if (typeof runId !== "string" || !runId || !sessionId.trim() || !isRecord(args)) missing();
  const origin = resumeOrigin(host);
  const tainted = row.tainted === 1 || row.tainted === 1n || host.tainted === true;
  // The next acquisition owns a new scratch directory. For a fixed path
  // use only the explicit roots. Supplying an already allowed root as the
  // sandbox's implicit root keeps its check and avoids adding any authority.
  function admits(tool: string, toolArgs: JsonRecord): boolean {
    const root =
      tool === "web_fetch"
        ? home
        : policy.fsAllow.find((entry) => tool !== "write_file" || entry.writable)?.path;
    if (root === undefined) return false;
    try {
      return (
        sandboxDispatch(() => "ok", { workingRoot: root, policy, tainted })(tool, toolArgs) === "ok"
      );
    } catch {
      // Path errors from the host may contain the target in their message.
      throw new ResumeInputError("invalid_decision");
    }
  }
  const names = new Set(host.toolNames);
  const leafTools = [...names]
    .filter(
      (name) => name !== "terminal" && !(CHILD_EXCLUDED_TOOLS as readonly string[]).includes(name),
    )
    .sort();
  const capabilities = {
    leafTools,
    tainted,
    // Bound repeated data once. Keep only operator policy in this fingerprint.
    policy: digest("workflow_policy", policy),
  };
  const scope = {
    session: digest("sessionId", sessionId),
    profile: digest("profile", resolve(home)),
  };
  const payload =
    row.pause_payload_json === null ? null : readResumePayload(row.pause_payload_json);
  const receipts = readChildReceipts(row.pause_payload_json, runId, row.audit_segment_id);
  if (isRecord(payload) && Object.hasOwn(payload, "child_receipts") && receipts.length === 0)
    throw new ResumeInputError("invalid_completion");
  if (
    receipts.some(
      (receipt) => receipt.session !== scope.session || receipt.profile !== scope.profile,
    )
  )
    throw new ResumeInputError("invalid_completion");
  const byNode = new Map(receipts.map((receipt) => [receipt.node, receipt]));
  const contracts = isRecord(spec.meta.contracts) ? spec.meta.contracts : {};
  const children = contracts.children;
  const declared = new Map<string, JsonRecord>();
  if (children !== undefined) {
    if (!Array.isArray(children) || children.length < 1 || children.length > MAX_CHILDREN)
      missing();
    for (const item of children as unknown[]) {
      if (
        !isRecord(item) ||
        !safeId(item.node) ||
        declared.has(item.node) ||
        spec.node(item.node)?.type !== "agent" ||
        typeof item.path !== "string" ||
        !item.path ||
        item.path.length > 512 ||
        item.path.includes("\0") ||
        typeof item.required !== "boolean" ||
        (item.verify !== "text" && item.verify !== "checks")
      )
        missing();
      declared.set(item.node, item);
    }
  }
  const identifyDelivery = childIdentity(spec, args, sessionId, home, runId);
  const deliveryBound = receipts.every((receipt) => {
    const node = spec.node(receipt.node);
    const claim = declared.get(receipt.node);
    return (
      node !== null &&
      typeof claim?.path === "string" &&
      sameObligation(receipt, {
        ...identifyDelivery(node, claim.path),
        required: claim.required,
        verify: claim.verify,
      })
    );
  });
  function step(node: Node): JsonRecord {
    const expected = declared.get(node.id);
    const receipt = byNode.get(node.id);
    const path = expected?.path;
    // Planned slots do not pretend to be dispatched child ids. A real M07
    // assignment, when present, comes from the sealed row for this segment.
    const childId = digest("workflow_child", [origin, runId, node.id, receipt?.sub_id ?? null]);
    const attempt = receipt?.attempt ?? 1;
    let destination: string | null = null;
    let permissions: JsonRecord = {};
    if (typeof path === "string") {
      destination = resolve(path);
      permissions = {
        ...capabilities,
        read: names.has("read_file") && admits("read_file", { path }),
        write: names.has("write_file") && admits("write_file", { path }),
      };
    } else if (node.type === "call") {
      const tool = node.fields.tool;
      const resolved = strictResolve(node.fields.args ?? {}, { args });
      if (typeof tool !== "string" || !isCallTool(tool) || !isRecord(resolved)) missing();
      const target = tool === "read_file" ? resolved.path : resolved.url;
      if (typeof target !== "string" || !target || target.includes("\0")) missing();
      destination = tool === "read_file" ? resolve(target) : target;
      permissions = {
        allowed: names.has(tool) && admits(tool, resolved),
        tainted,
      };
    } else if (
      !ANSWER_NODE_TYPES.has(node.type) &&
      !(node.type === "agent" && node.fields.tool_less === true)
    ) {
      permissions = capabilities;
    }
    const delivery = typeof path === "string" ? identifyDelivery(node, path) : null;
    return {
      stepId: node.id,
      childId,
      attempt,
      destination,
      permissions,
      // The base spec is used once for both routes. Keep the receipt's source
      // and M07 obligation; a projected model pivot cannot mint new evidence.
      obligation: digest("workflow_obligation", {
        node: node.id,
        destination: delivery?.destination ?? null,
        required: expected?.required ?? null,
        verify: expected?.verify ?? null,
        receipt: receipt
          ? {
              origin: receipt.source_segment,
              objective: receipt.objective,
              turn: receipt.turn,
              cell: receipt.cell,
              response: receipt.response,
              physical: receipt.physical,
              hash: receipt.sha256,
            }
          : null,
      }),
    };
  }
  return {
    row,
    tiers,
    origin,
    deliveryBound,
    grants: new Map(spec.nodes.map((node) => [node.id, step(node)])),
  };
}

/** Build the base identity for a host-owned decision, without registering it. */
export function buildHostWorkflowIdentity(input: HostInput) {
  const spec = validateSpec(loadsOr(input.row.spec_json, null));
  if (isValidationError(spec))
    return { ok: false, reason: "invalid_decision", stepId: null } as const;
  try {
    const context = authorizeWorkflowPlan(input, spec);
    if (!context.deliveryBound) throw new ResumeInputError("invalid_completion");
    return identityForSpec(context, spec);
  } catch (error) {
    if (!(error instanceof ResumeInputError)) throw error;
    return { ok: false, reason: error.reason, stepId: error.stepId } as const;
  }
}
