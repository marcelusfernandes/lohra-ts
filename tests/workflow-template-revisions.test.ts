import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { openStateDatabase, WorkflowRepository } from "../src/state/index.js";
import { readTemplateStats } from "../src/workflow/template-stats.js";
import { workflowTemplatesHandler } from "../src/workflow/templates.js";

const a = "a".repeat(64);
const b = "b".repeat(64);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "lohra-score-"));
  roots.push(base);
  const home = join(base, "profiles", "scores");
  mkdirSync(join(home, "workflows"), { recursive: true });
  const spec = { meta: { name: "demo" }, nodes: [{ type: "agent", id: "x", prompt: "x" }] };
  for (const ref of ["first", "second"]) {
    writeFileSync(join(home, "workflows", ref + ".json"), JSON.stringify(spec));
  }
  const connection = openStateDatabase(join(home, "state.db"));
  try {
    const state = connection.database.prepare(
      "INSERT INTO workflow_run_state (run_id, template_ref, template_hash, status, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    const cost = connection.database.prepare(
      "INSERT INTO workflow_run_spend (run_id, tokens_in, tokens_out, updated_at) VALUES (?, ?, ?, 1)",
    );
    state.run("1", "first", a, "complete", 40);
    state.run("2", "first", a, "complete", 20);
    state.run("3", "first", b, "complete", 30);
    state.run("4", "first", a, "failed", 10);
    state.run("5", "second", a, "running", 50);
    state.run("6", "second", null, "paused", 60);
    const verdict = connection.database.prepare(
      "UPDATE workflow_run_state SET pause_payload_json = ? WHERE run_id = ?",
    );
    verdict.run(JSON.stringify({ delivery_status: "validated" }), "1");
    verdict.run(JSON.stringify({ delivery_status: "failed" }), "4");
    cost.run("1", 8, 2);
    cost.run("2", 9, 2);
    cost.run("3", 95, 5);
    cost.run("4", 10, 0);
  } finally {
    connection.close();
  }
  return { base, home };
}

async function tool(home: string, limit?: number): Promise<unknown> {
  const connection = openStateDatabase(join(home, "state.db"));
  try {
    const repo = new WorkflowRepository(connection.database);
    return JSON.parse(
      await workflowTemplatesHandler(home, () => readTemplateStats(repo, limit))({}),
    );
  } finally {
    connection.close();
  }
}

async function cli(base: string, ...args: string[]): Promise<string> {
  let out = "";
  const code = await runCli(["workflow", "templates", ...args], {
    environment: { HOME: base, LOHRA_HOME: base, PATH: process.env.PATH ?? "" },
    stdout: (line) => {
      out += line;
    },
    stderr: (line) => {
      throw new Error(line);
    },
    probeOllama: () => Promise.resolve(false),
  });
  expect(code).toBe(0);
  return out;
}

it("groups by ref and hash, including legacy rows, without averaging averages", async () => {
  const { base, home } = fixture();
  const listing = await tool(home);
  expect(listing).toMatchObject({
    templates: [
      {
        ref: "first",
        stats: {
          runs: 4,
          complete: 3,
          failed: 1,
          last_used_at: 40,
          avg_tokens: 33,
          delivery: { validated: 1, failed: 1, unverified: 2 },
        },
        revisions: [
          {
            template_hash: a,
            stats: {
              runs: 3,
              complete: 2,
              failed: 1,
              last_used_at: 40,
              avg_tokens: 10,
              delivery: { validated: 1, failed: 1, unverified: 1 },
            },
          },
          {
            template_hash: b,
            stats: {
              runs: 1,
              complete: 1,
              last_used_at: 30,
              avg_tokens: 100,
              delivery: { validated: 0, failed: 0, unverified: 1 },
            },
          },
        ],
      },
      {
        ref: "second",
        stats: { runs: 2, last_used_at: 60 },
        revisions: [
          { template_hash: null, stats: { runs: 1, paused: 1 } },
          { template_hash: a, stats: { runs: 1, running: 1, avg_tokens: 0 } },
        ],
      },
    ],
  });
  const profiled = JSON.parse(await cli(base, "--profile", "scores", "--json")) as {
    templates: unknown;
  };
  expect(profiled.templates).toEqual((listing as { templates: unknown }).templates);
  expect(JSON.parse(await cli(base, "--json"))).toEqual({ templates: [] });
});

it("prints each revision under its ref, with explicit unknown provenance", async () => {
  const { base } = fixture();
  const lines = (await cli(base, "--profile", "scores")).trimEnd().split("\n");
  expect(lines).toHaveLength(6);
  expect(lines[0]).toContain("first  operator  4 runs");
  expect(lines[1]).toContain(a + "  3 runs  2 complete");
  expect(lines[2]).toContain(b + "  1 runs  1 complete");
  expect(lines[0]).toContain("delivery 1/1/2 validated/failed/unverified");
  expect(lines[1]).toContain("delivery 1/1/1 validated/failed/unverified");
  expect(lines[2]).toContain("delivery 0/0/1 validated/failed/unverified");
  expect(lines[3]).toContain("second  operator  2 runs");
  expect(lines[4]).toContain("unknown  1 runs");
  expect(lines[5]).toContain(a + "  1 runs");
});

it("limits revision rows independently so a busy ref cannot displace another ref's totals", async () => {
  const { home } = fixture();
  expect(await tool(home, 4)).toMatchObject({
    stats_truncated: true,
    templates: [
      { ref: "first", stats: { runs: 4 } },
      { ref: "second", stats: { runs: 2 }, revisions: [{ template_hash: null }] },
    ],
  });
});
