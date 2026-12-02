// B1 (#1008, part of #949): `lohra workflow <templates|list|audit|watch|notices>
// --profile X` is parsed against the child spec. Help already lists `--profile`
// (it lives on WORKFLOW_SPEC via COMMON_FLAGS), but the child specs did not,
// so the flag died as an unexpected argument (rc 2) before LOHRA_PROFILE was
// set. These tests seed a template, a run, an audit event and a notice ONLY
// in profile X's home and require the flag to read that home. The environment
// never sets LOHRA_PROFILE — the flag is the only selector.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliIo } from "../src/cli.js";
import {
  AuditRepository,
  NoticesRepository,
  openStateDatabase,
  WorkflowRepository,
} from "../src/state/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RUN_ID = "profonly";
const TEMPLATE_REF = "only-in-x";
const RUN_NAME = "only-in-profile-x";
const NOTICE = "only-in-profile-x-notice";

function seedProfile(base: string): void {
  const profileHome = join(base, "profiles", "X");
  mkdirSync(join(profileHome, "workflows"), { recursive: true });
  writeFileSync(
    join(profileHome, "workflows", `${TEMPLATE_REF}.json`),
    JSON.stringify({
      meta: { name: TEMPLATE_REF },
      nodes: [{ id: "a", type: "agent", prompt: "x" }],
    }),
    "utf8",
  );
  const connection = openStateDatabase(join(profileHome, "state.db"));
  try {
    const wrote = new WorkflowRepository(connection.database).putRunState(RUN_ID, {
      name: RUN_NAME,
      owner: null,
      status: "complete",
      pauseReason: null,
      pausePayloadJson: null,
      specJson: null,
      argsJson: null,
      tokenBudget: null,
      tainted: false,
      progressJson: null,
      auditSegmentId: null,
      templateRef: TEMPLATE_REF,
      updatedAt: 1,
      fence: null,
      holder: null,
      now: 1,
      requireUnleased: true,
    });
    if (!wrote) throw new Error("putRunState refused the profile run");
    const event = new AuditRepository(connection.database).append(RUN_ID, {
      event_type: "leaf.started",
      node_id: RUN_NAME,
      created_at: 1,
    });
    if (event === null) throw new Error("audit append refused the profile event");
    const notice = new NoticesRepository(connection.database).append("global", {
      kind: "unknown",
      message: NOTICE,
    });
    if (notice === null) throw new Error("notice append refused the profile notice");
  } finally {
    connection.close();
  }
}

function home(): string {
  const base = mkdtempSync(join(tmpdir(), "lohra-workflow-profile-"));
  roots.push(base);
  seedProfile(base);
  return base;
}

async function invoke(
  argv: readonly string[],
  base: string,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: CliIo = {
    environment: { LOHRA_HOME: base, HOME: base, PATH: process.env.PATH ?? "" },
    stdout: (value) => {
      out += value;
    },
    stderr: (value) => {
      err += value;
    },
  };
  const code = await runCli(argv, io);
  return { code, out, err };
}

describe("lohra workflow --profile (B1, #1008)", () => {
  it("lists a template and its scoreboard only from the named profile", async () => {
    const base = home();
    const profiled = await invoke(["workflow", "templates", "--profile", "X"], base);
    expect(profiled.code).toBe(0);
    expect(profiled.out).toContain(TEMPLATE_REF);
    expect(profiled.out).toContain("1 runs");
    expect(profiled.out).toContain("1 complete");
    const bare = await invoke(["workflow", "templates"], base);
    expect(bare.code).toBe(0);
    expect(bare.out).toBe(`no workflow templates in ${join(base, "workflows")}\n`);
    expect(bare.out).not.toContain(TEMPLATE_REF);
  });

  it("lists a run only from the named profile", async () => {
    const base = home();
    const profiled = await invoke(["workflow", "list", "--profile", "X"], base);
    expect(profiled.code).toBe(0);
    expect(profiled.out).toContain(RUN_ID);
    expect(profiled.out).toContain(RUN_NAME);
    const bare = await invoke(["workflow", "list"], base);
    expect(bare.code).toBe(0);
    expect(bare.out).toBe("no workflow runs\n");
    expect(bare.out).not.toContain(RUN_NAME);
  });

  it("audits an event only from the named profile", async () => {
    const base = home();
    const profiled = await invoke(["workflow", "audit", "--profile", "X", RUN_ID], base);
    expect(profiled.code).toBe(0);
    expect(profiled.out).toContain("leaf.started");
    expect(profiled.out).toContain(RUN_NAME);
    const bare = await invoke(["workflow", "audit", RUN_ID], base);
    expect(bare.code).toBe(0);
    expect(bare.out).toContain('"availability": "unavailable"');
    expect(bare.out).not.toContain("leaf.started");
    expect(bare.out).not.toContain(RUN_NAME);
  });

  it("follows the profile's run for watch --profile X", async () => {
    const base = home();
    const byLast = await invoke(["workflow", "watch", "--profile", "X", "--last"], base);
    expect(byLast.code).toBe(0);
    expect(byLast.err).not.toContain("unexpected argument");
    expect(byLast.out).toContain(RUN_NAME);
    const byId = await invoke(["workflow", "watch", "--profile", "X", RUN_ID], base);
    expect(byId.code).toBe(0);
    expect(byId.out).toContain(RUN_NAME);
    const bareLast = await invoke(["workflow", "watch", "--last"], base);
    expect(bareLast.out).not.toContain(RUN_NAME);
    const bareId = await invoke(["workflow", "watch", RUN_ID], base);
    expect(bareId.code).toBe(1);
    expect(bareId.err).toContain(`no workflow run '${RUN_ID}'`);
    expect(bareId.out).not.toContain(RUN_NAME);
  });

  it("lists a notice only from the named profile", async () => {
    const base = home();
    const profiled = await invoke(["workflow", "notices", "--profile", "X"], base);
    expect(profiled.code).toBe(0);
    expect(profiled.err).not.toContain("unexpected argument");
    expect(profiled.out).toContain(NOTICE);
    const withCommon = await invoke(["workflow", "notices", "--profile", "X", "--no-input"], base);
    expect(withCommon.code).toBe(0);
    expect(withCommon.out).toContain(NOTICE);
    const bare = await invoke(["workflow", "notices"], base);
    expect(bare.code).toBe(0);
    expect(bare.out).toBe("no notices\n");
    expect(bare.out).not.toContain(NOTICE);
  });

  it("still rejects a flag the specs do not declare", async () => {
    const base = home();
    const bad = await invoke(["workflow", "templates", "--profile", "X", "--not-a-flag"], base);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('unexpected argument "--not-a-flag"');
  });
});
