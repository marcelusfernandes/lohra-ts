import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WORKFLOW_SAVE_DEFINITION } from "../src/tools/workflow-save-definition.js";
import { templateHash } from "../src/workflow/template-run.js";
import { workflowSaveHandler } from "../src/workflow/template-save.js";
import { templateLoader, workflowTemplatesHandler } from "../src/workflow/templates.js";

const original = { meta: { name: "source" }, nodes: [{ id: "a", type: "agent", prompt: "hello" }] };
const adapted = {
  meta: { name: "adapted", description: "ignore ${args.metadata}" },
  inputs: { repo: { type: "string", description: "Repository" }, unused: { default: 10 } },
  nodes: [
    {
      id: "a",
      type: "parallel",
      branches: ["${args.repo} ${args.org.name}", "${args.org.id} ${args.items.0.title}"],
    },
    { id: "b", type: "agent", depends_on: ["a"], prompt: "${a} ${args.org} ${args.repo}" },
  ],
};
const lookup = () => ({ status: "complete", spec: adapted });
const request = { run_id: "run", ref: "v2", description: "adapted" };
const revision = { ref: "v1", hash: templateHash(original) };
let home: string;
let dir: string;
let path: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lohra-revises-"));
  dir = join(home, "workflows");
  mkdirSync(dir);
  path = join(dir, "v1.json");
  writeFileSync(path, JSON.stringify(original, null, 2));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("workflow_save revisions (#1082)", () => {
  it("advertises an optional, pinned revision and round-trips the exact edition fetched by name", async () => {
    const loaded = JSON.parse(await workflowTemplatesHandler(home)({ name: "v1" })) as Record<
      string,
      unknown
    >;
    expect(loaded).toEqual({ ok: true, ...revision, spec: original });
    const save = workflowSaveHandler(home, lookup, templateLoader(home));
    const args = { ...request, revises: { ref: loaded.ref, hash: loaded.hash } };
    expect(JSON.parse(await save(args))).toMatchObject({ saved: true, ref: "v2" });
    expect(templateLoader(home)("v2")).toMatchObject({
      meta: { origin: { by: "agent", run_id: "run", revises: revision } },
    });
    expect(JSON.parse(await save(args))).toMatchObject({
      error: expect.stringContaining("already exists") as unknown,
    });
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(original, null, 2));
    expect(WORKFLOW_SAVE_DEFINITION.function.parameters).toMatchObject({
      required: ["run_id", "ref", "description"],
      properties: {
        revises: {
          properties: { ref: { type: "string" }, hash: { type: "string" } },
          required: ["ref", "hash"],
        },
      },
    });
  });

  it("infers unique roots in nested node fields, preserving explicit schemas and the run", async () => {
    const before = JSON.stringify(adapted);
    const save = workflowSaveHandler(home, lookup, templateLoader(home));
    expect(JSON.parse(await save(request))).toMatchObject({ saved: true });
    const saved = templateLoader(home)("v2") as Record<string, unknown>;
    expect(saved.inputs).toEqual({ ...adapted.inputs, org: {}, items: {} });
    expect(saved).not.toHaveProperty("meta.origin.revises");
    expect(JSON.stringify(adapted)).toBe(before);
  });

  it("accepts null for a new template from a strict-schema caller", async () => {
    const save = workflowSaveHandler(
      home,
      () => ({ status: "complete", spec: original }),
      templateLoader(home),
    );
    expect(JSON.parse(await save({ ...request, revises: null }))).toMatchObject({ saved: true });
    const saved = templateLoader(home)("v2");
    expect(saved).not.toHaveProperty("meta.origin.revises");
    expect(saved).not.toHaveProperty("inputs");
  });

  it("refuses to discard malformed declarations while inferring inputs", async () => {
    const save = workflowSaveHandler(
      home,
      () => ({ status: "complete", spec: { ...adapted, inputs: ["repo"] } }),
      templateLoader(home),
    );
    expect(await save(request)).toContain("inputs");
    expect(readdirSync(dir)).toEqual(["v1.json"]);
  });

  it.each([
    "v1",
    {},
    [],
    { ref: "v1" },
    { hash: revision.hash },
    { ...revision, hash: 123 },
    { ...revision, hash: "bad" },
    { ...revision, ref: "../v1" },
    { ...revision, ref: "absent" },
    { ...revision, ref: "v2" },
    { ...revision, extra: true },
  ])("rejects an invalid revision %j before publishing", async (revises) => {
    const save = workflowSaveHandler(home, lookup, templateLoader(home));
    expect(JSON.parse(await save({ ...request, revises }))).toMatchObject({
      error: expect.stringContaining("revises") as unknown,
    });
    expect(readdirSync(dir)).toEqual(["v1.json"]);
  });

  it("rejects an operator edit after lookup, a missing library and a matching hash of an invalid source", async () => {
    writeFileSync(path, JSON.stringify({ ...original, meta: { name: "changed" } }));
    const save = workflowSaveHandler(home, lookup, templateLoader(home));
    expect(await save({ ...request, revises: revision })).toContain("revises");
    const unwired = workflowSaveHandler(home, lookup, undefined);
    expect(await unwired({ ...request, revises: revision })).toContain("revises");
    writeFileSync(path, "{}");
    expect(await save({ ...request, revises: { ref: "v1", hash: templateHash({}) } })).toContain(
      "revises",
    );
    expect(readdirSync(dir)).toEqual(["v1.json"]);
  });
});
