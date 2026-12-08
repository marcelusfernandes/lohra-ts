import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { readLearnFile } from "../src/learn/bounded.js";
import { runCli } from "../src/cli.js";
import { LockRepository, openStateDatabase, WorkflowRepository } from "../src/state/index.js";
import { readTemplateStats } from "../src/workflow/template-stats.js";
import { recommendRevision, type Revision } from "../src/workflow/template-recommendation.js";
import { launchOrigin, resolveTemplateLaunch, templateHash } from "../src/workflow/template-run.js";
import {
  readTemplateLibrary,
  templateLoader,
  workflowTemplatesHandler,
} from "../src/workflow/templates.js";

const roots: string[] = [];
const connections: ReturnType<typeof openStateDatabase>[] = [];
afterEach(() => {
  for (const c of connections.splice(0)) c.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const active = { state: "active", reason: "validated_streak", successes: 2, failures: 0 } as const;
const demoted = { state: "demoted", reason: "failed_streak", successes: 0, failures: 2 } as const;
const trial = {
  state: "trial",
  reason: "insufficient_evidence",
  successes: 0,
  failures: 0,
} as const;

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "lohra-recommend-"));
  roots.push(base);
  const home = join(base, "profiles", "alpha");
  const path = (ref: string) => join(home, "workflows", ref + ".json");
  mkdirSync(join(home, "workflows"), { recursive: true });
  const db = openStateDatabase(join(home, "state.db"));
  connections.push(db);
  const repo = new WorkflowRepository(db.database);
  const locks = new LockRepository(db.database);
  function save(ref: string, revises?: unknown, prompt = "answer", gate = true) {
    const meta = {
      name: ref,
      ...(gate ? { contracts: { output: { node: "x", schema: { type: "string" } } } } : {}),
      ...(revises ? { origin: { by: "agent", run_id: "source", revises } } : {}),
    };
    const raw = { meta, nodes: [{ type: "agent", id: "x", prompt }] };
    writeFileSync(path(ref), JSON.stringify(raw));
    return { ref, hash: templateHash(raw) };
  }
  let n = 0;
  function uses({ ref, hash }: { ref: string; hash: string }, status: "complete" | "failed") {
    for (let i = 0; i < 2; i++) {
      const run = "run-" + String(++n);
      const fence = locks.acquireRunLease(run, "host", 10, 20);
      if (fence === null) throw new Error("lease");
      expect(
        repo.putRunState(run, {
          name: ref,
          owner: "host",
          holder: "host",
          now: 10,
          updatedAt: 10,
          fence,
          status,
          pauseReason: null,
          pausePayloadJson: JSON.stringify({
            delivery_status: status === "complete" ? "validated" : "failed",
          }),
          templateRef: ref,
          templateHash: hash,
          specJson: readFileSync(path(ref), "utf8"),
          argsJson: "{}",
          tokenBudget: null,
          tainted: false,
          progressJson: null,
          auditSegmentId: null,
        }),
      ).toBe(true);
    }
  }
  const stats = () => readTemplateStats(repo);
  async function tool(name?: string, source = stats): Promise<Record<string, unknown>> {
    return JSON.parse(await workflowTemplatesHandler(home, source)({ name })) as Record<
      string,
      unknown
    >;
  }
  async function cli(...flags: string[]) {
    let out = "";
    const code = await runCli(["workflow", "templates", ...flags], {
      environment: { HOME: base, LOHRA_HOME: base, PATH: process.env.PATH ?? "" },
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        throw new Error(s);
      },
      probeOllama: () => Promise.resolve(false),
    });
    expect(code).toBe(0);
    return out;
  }
  const root = save("root");
  uses(root, "complete");
  const mid = save("mid", root);
  const leaf = save("leaf", mid);
  uses(leaf, "failed");
  return { save, uses, root, mid, leaf, cli, tool, repo, stats, home, path };
}

it("agrees across a profile's CLI, list and named tool on the current revision, history and nearest active ancestor", async () => {
  const { root, mid, leaf, tool, cli, uses } = fixture();
  const listing = await tool();
  expect(listing).toMatchObject({
    templates: [
      {
        ...leaf,
        lifecycle: demoted,
        fallback: root,
        stats: { runs: 2 },
        revisions: [{ template_hash: leaf.hash, stats: { failed: 2 } }],
      },
      { ...mid, lifecycle: trial },
      { ...root, lifecycle: active },
    ],
  });
  expect(JSON.parse(await cli("--profile", "alpha", "--json"))).toEqual({
    templates: listing.templates,
  });
  expect(JSON.parse(await cli("--json"))).toEqual({ templates: [] });
  const text = await cli("--profile", "alpha");
  expect(text).toContain(
    "current " +
      leaf.hash +
      "  demoted failed_streak  successes 0 failures 2  fallback root@" +
      root.hash,
  );
  expect(text).toContain(
    "current " + root.hash + "  active validated_streak  successes 2 failures 0",
  );
  expect(await tool("leaf")).toMatchObject({
    ...leaf,
    lifecycle: demoted,
    fallback: root,
    spec: { meta: { name: "leaf" } },
  });
  uses(mid, "complete");
  expect(await tool("leaf")).toMatchObject({ fallback: mid });
  expect(await tool("mid")).not.toHaveProperty("fallback");
});

it("an edit starts fresh even under the same ref and a link cannot follow the replacement", async () => {
  const { save, tool, root, leaf, uses } = fixture();
  const edit = save("root", undefined, "changed");
  expect(await tool("root")).toMatchObject({
    ...edit,
    lifecycle: trial,
    stats: { runs: 2 },
    revisions: [{ template_hash: root.hash }],
  });
  uses(edit, "complete");
  expect(await tool("leaf")).toMatchObject({
    ...leaf,
    lifecycle: demoted,
    fallback_error: "hash_mismatch",
  });
  expect(await tool("leaf")).not.toHaveProperty("fallback");
  const next = save("leaf", edit, "brand new", false);
  expect(await tool("leaf")).toMatchObject({ ...next, lifecycle: { ...trial, reason: "no_gate" } });
  expect(await tool("leaf")).not.toHaveProperty("fallback");
});

it.each(["missing", "broken", "invalid", "malformed", "traversal", "wrong-hop", "nested"] as const)(
  "refuses %s ancestry",
  async (kind) => {
    const { save, tool, uses, path, root } = fixture();
    let parent: unknown = root;
    if (kind === "missing") rmSync(path("root"));
    if (kind === "broken") writeFileSync(path("root"), "{");
    if (kind === "invalid") writeFileSync(path("root"), "{}");
    if (kind === "malformed") parent = { ...root, extra: "injected" };
    if (kind === "traversal") parent = { ...root, ref: "../root" };
    if (kind === "wrong-hop") parent = { ref: "mid", hash: root.hash };
    if (kind === "nested") {
      const raw = {
        meta: { name: "broken", contracts: { output: { node: "x", schema: { type: "string" } } } },
        nodes: [{ type: "workflow", id: "x", ref: "missing", args: {} }],
      };
      writeFileSync(path("broken"), JSON.stringify(raw));
      const nested = { ref: "broken", hash: templateHash(raw) };
      uses(nested, "complete");
      parent = nested;
    }
    const child = save("child", parent);
    uses(child, "failed");
    expect(await tool("child")).not.toHaveProperty("fallback");
    expect(await tool("child")).toHaveProperty("fallback_error");
  },
);

it("rejects cycles and caps a chain before a distant active revision", () => {
  const rev = (ref: string, next: string): Revision => ({
    ref,
    hash: "a".repeat(64),
    meta: { origin: { revises: { ref: next, hash: "a".repeat(64) } } },
  });
  const start = rev("start", "1");
  const read = ({ ref }: Revision) => (ref === "start" ? demoted : ref === "17" ? active : trial);
  expect(recommendRevision(start, (ref) => rev(ref, "start"), read)).toEqual({
    lifecycle: demoted,
    fallback_error: "cycle",
  });
  const lookup = vi.fn((ref: string) => rev(ref, String(Number(ref) + 1)));
  expect(recommendRevision(start, lookup, read)).toEqual({
    lifecycle: demoted,
    fallback_error: "depth_limit",
  });
  expect(lookup).toHaveBeenCalledTimes(16);
});

it("fails closed for unavailable totals, partial rows and lifecycle errors, retaining the raw named file", async () => {
  const { tool, repo, leaf } = fixture();
  const unavailable = () => {
    throw new Error("locked");
  };
  const truncated = () => readTemplateStats(repo, 1);
  for (const source of [unavailable, truncated]) {
    const named = await tool("leaf", source);
    expect(named).toMatchObject({
      ...leaf,
      spec: { meta: { name: "leaf" } },
      ...(source === unavailable ? { stats_error: "locked" } : { stats_truncated: true }),
    });
    for (const response of [named, await tool(undefined, source)]) {
      expect(JSON.stringify(response)).not.toContain('"lifecycle"');
      expect(JSON.stringify(response)).not.toContain('"fallback"');
    }
  }
  vi.spyOn(repo, "templateLifecycle").mockImplementation((ref) => {
    if (ref === "root") throw new Error("busy");
    return ref === "leaf" ? demoted : trial;
  });
  const output = await tool("leaf");
  expect(output).toMatchObject({ ...leaf, stats_error: "busy" });
  expect(output).not.toHaveProperty("fallback");
});

it("bounds the context listing and never substitutes a fallback into a launch or resume", async () => {
  const { tool, stats, home, leaf, root, path } = fixture();
  const before = readFileSync(path("leaf"), "utf8");
  const partial = readTemplateLibrary(home, stats, { limit: 1 });
  expect(partial.templates).toHaveLength(1);
  expect(partial.library_truncated).toBe(true);
  expect(await tool("leaf")).toMatchObject({ fallback: root });
  expect(resolveTemplateLaunch(templateLoader(home), "leaf", undefined, undefined)).toMatchObject({
    origin: leaf,
    raw: JSON.parse(before) as unknown,
  });
  expect(launchOrigin(null, false, { template_ref: leaf.ref, template_hash: leaf.hash })).toEqual(
    leaf,
  );
  expect(readFileSync(path("leaf"), "utf8")).toBe(before);
});

it("bounds automatic session reads even if an operator file dwarfs the saved-template limit", () => {
  const { home, stats, path } = fixture();
  writeFileSync(
    path("large"),
    JSON.stringify({
      meta: { name: "large", description: "x".repeat(256001) },
      nodes: [{ type: "agent", id: "x", prompt: "answer" }],
    }),
  );
  const hints = readTemplateLibrary(home, stats, { limit: 10 });
  expect(hints.templates.find((row) => row.ref === "large")?.error).toContain("could not be read");
  expect(hints.templates.find((row) => row.ref === "root")?.lifecycle).toEqual(active);
});

it.each([false, true])(
  "a UTF-8 BOM cannot make an unlaunchable fallback look valid in the session (nested=%s)",
  async (nested) => {
    const { home, stats, path, save, uses, tool, root } = fixture();
    let source = root;
    if (nested) {
      const raw = {
        meta: { name: "parent", contracts: { output: { node: "x", schema: { type: "string" } } } },
        nodes: [{ type: "workflow", id: "x", ref: "root", args: {} }],
      };
      writeFileSync(path("parent"), JSON.stringify(raw));
      source = { ref: "parent", hash: templateHash(raw) };
      uses(source, "complete");
    }
    const child = save("child", source);
    uses(child, "failed");
    const current = () =>
      readTemplateLibrary(home, stats, { limit: 10 }).templates.find(
        (entry) => entry.ref === "child",
      );
    expect(current()?.fallback).toEqual(source);
    const original = readFileSync(path("root"), "utf8");
    writeFileSync(path("root"), "\uFEFF" + original);
    expect(readLearnFile(path("root"), 256_000)).toEqual(original);
    expect(() => templateLoader(home)("root")).toThrow(/not valid JSON/);
    expect(await tool("child")).not.toHaveProperty("fallback");
    expect(current()).not.toHaveProperty("fallback");
    expect(current()?.fallback_error).toContain("not valid JSON");
    const broken = readTemplateLibrary(home, stats, { limit: 10 }).templates.find(
      (entry) => entry.ref === "root",
    );
    expect(broken?.error).toContain("not valid JSON");
    expect(broken).not.toHaveProperty("lifecycle");
  },
);
