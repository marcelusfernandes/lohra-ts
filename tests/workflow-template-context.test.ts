import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { runCli } from "../src/cli.js";
import { runDashboard } from "../src/commands/dashboard.js";
import { systemPromptText } from "../src/context/system-prompt.js";
import { ChatCompletionsModel } from "../src/conversation/index.js";
import { openStateDatabase, WorkflowRepository } from "../src/state/index.js";
import { templateContext } from "../src/workflow/template-context.js";
import { templateHash } from "../src/workflow/template-run.js";
import { response } from "./gateway/prompt-submit.fixture.js";
import { fixtureRoot, itWithAcl, windowsAuthTimeout } from "./helpers/windows-auth-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const secret = "PRIVATE_DO_NOT_ANNOUNCE";
function save(home: string, ref: string, revises?: { ref: string; hash: string }) {
  const raw = {
    meta: {
      name: "private-name",
      description: secret,
      origin: { by: "agent", run_id: "private-id", ...(revises ? { revises } : {}) },
    },
    nodes: [{ type: "agent", id: "x", prompt: secret }],
  };
  mkdirSync(join(home, "workflows"), { recursive: true });
  writeFileSync(join(home, "workflows", ref + ".json"), JSON.stringify(raw));
  return { ref, hash: templateHash(raw) };
}
function fixture() {
  const home = fixtureRoot("template-context-");
  const db = openStateDatabase(join(home, "state.db"));
  const warn = vi.fn<(message: string) => void>();
  return { home, db, warn, read: () => templateContext(home, db.database, warn) };
}

it("projects only revision identifiers, host verdicts and verified alternatives", () => {
  const { home, db, warn, read } = fixture();
  try {
    const source = save(home, "stable");
    const leaf = save(home, "candidate", source);
    vi.spyOn(WorkflowRepository.prototype, "templateLifecycle").mockImplementation((ref) =>
      ref === "stable"
        ? { state: "active", reason: "validated_streak", successes: 2, failures: 0 }
        : { state: "demoted", reason: "failed_streak", successes: 0, failures: 2 },
    );
    const text = read();
    expect(text).toContain(JSON.stringify({ ...leaf, state: "demoted", fallback: source }));
    expect(text).toContain(JSON.stringify({ ...source, state: "active" }));
    expect(text).toMatch(/workflow_templates.*ref.*hash/);
    expect(text).toMatch(/explicit.*active.*trial.*fail.*escalat.*demoted.*fallback/);
    expect(text).toMatch(/complete.*validated/);
    expect(text).not.toMatch(/PRIVATE|private-name|private-id/);
    expect(text).not.toContain(home);
    expect(warn).not.toHaveBeenCalled();
    save(home, "stable", leaf);
    expect(read()).not.toContain('"fallback":');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fallback"));
  } finally {
    db.close();
  }
});

it("omits malformed files, hostile names, broken nested dependencies and private diagnostics", () => {
  const { home, db, warn, read } = fixture();
  try {
    expect(read()).toBe("");
    expect(warn).not.toHaveBeenCalled();
    save(home, "invalid name");
    writeFileSync(join(home, "workflows", "bad.json"), "{" + secret);
    writeFileSync(
      join(home, "workflows", "nested.json"),
      JSON.stringify({
        meta: { name: "nested" },
        nodes: [{ id: "call", type: "workflow", ref: "missing", args: {} }],
      }),
    );
    expect(read()).toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid"));
    const valid = save(home, "usable");
    expect(read()).toContain(JSON.stringify({ ...valid, state: "trial", reason: "no_gate" }));
    expect(read()).not.toMatch(/nested|invalid name|"bad"|PRIVATE/);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(home);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
  } finally {
    db.close();
  }
});

it("diagnoses missing evidence and unreadable directories without rendering guesses or paths", () => {
  const { home, db, warn, read } = fixture();
  try {
    writeFileSync(join(home, "workflows"), "not a directory");
    expect(read()).toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("library"));
  } finally {
    db.close();
  }
  const other = fixture();
  try {
    save(other.home, "current");
    vi.spyOn(WorkflowRepository.prototype, "templateScoreboardRows").mockImplementation(() => {
      throw new Error(secret);
    });
    expect(other.read()).toBe("");
    expect(other.warn).toHaveBeenCalledWith(expect.stringContaining("statistics"));
    expect(JSON.stringify(other.warn.mock.calls)).not.toContain(secret);
  } finally {
    other.db.close();
  }
});

it("bounds reads, count and bytes, without cutting an identifier", () => {
  const { home, db, warn, read } = fixture();
  try {
    for (let i = 0; i < 40; i++) save(home, String(i).padStart(64, "x"));
    const spy = vi.spyOn(WorkflowRepository.prototype, "templateLifecycle");
    const text = read();
    expect(spy.mock.calls.length).toBeLessThanOrEqual(16);
    const rows = text.split("\n").filter((s) => s.startsWith("{"));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(8);
    for (const row of rows)
      expect(JSON.parse(row)).toMatchObject({
        ref: expect.stringMatching(/^[a-z0-9]{64}$/) as unknown,
        state: "trial",
      });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
    expect(text.endsWith("</workflow-revisions>")).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("partial"));
  } finally {
    db.close();
  }
});

it("keeps incomplete statistics out of the host verdicts", () => {
  const { home, db, warn, read } = fixture();
  try {
    save(home, "current");
    vi.spyOn(WorkflowRepository.prototype, "templateScoreboardRows").mockImplementation(
      (limit) => ({
        totals: Array.from({ length: limit }, () => ({
          template_ref: "current",
          status: "complete",
          runs: 1,
          last_used_at: 1,
          tokens: 1,
        })),
        revisions: [],
      }),
    );
    expect(read()).toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("truncated"));
  } finally {
    db.close();
  }
});

it("cuts a list of long alternatives between whole ref/hash pairs even before the row cap", () => {
  const { home, db, warn, read } = fixture();
  try {
    const source = save(home, "a".repeat(64));
    for (let i = 0; i < 7; i++) save(home, "z".repeat(63) + String(i), source);
    vi.spyOn(WorkflowRepository.prototype, "templateLifecycle").mockImplementation((ref) =>
      ref === source.ref
        ? { state: "active", reason: "validated_streak", successes: 2, failures: 0 }
        : { state: "demoted", reason: "failed_streak", successes: 0, failures: 2 },
    );
    const text = read();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
    const rows = text.split("\n").filter((s) => s.startsWith("{"));
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.length).toBeLessThan(8);
    for (const row of rows.slice(1)) expect(JSON.parse(row)).toMatchObject({ fallback: source });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("partial"));
  } finally {
    db.close();
  }
});

function observe() {
  const prompts: string[] = [];
  vi.spyOn(ChatCompletionsModel.prototype, "complete").mockImplementation((request) => {
    prompts.push(systemPromptText(request.system));
    return Promise.resolve(response());
  });
  return prompts;
}
itWithAcl(
  "chat reads only its profile at creation, preserves the resumed snapshot and skips --no-tools",
  async () => {
    const root = fixtureRoot("template-chat-");
    const home = join(root, "home");
    const prompts = observe();
    async function chat(profile: string, ...args: string[]) {
      let out = "",
        err = "";
      const code = await runCli(
        [
          "chat",
          "--profile",
          profile,
          "--provider",
          "ollama",
          "--model",
          "probe",
          "--json",
          "--no-input",
          ...args,
          "check",
        ],
        {
          cwd: root,
          environment: { HOME: root, LOHRA_HOME: home, PATH: process.env.PATH ?? "" },
          stdout: (s) => {
            out += s;
          },
          stderr: (s) => {
            err += s;
          },
        },
      );
      expect(code, err + out).toBe(0);
      return (JSON.parse(out) as { session_id: string }).session_id;
    }
    const alpha = join(home, "profiles", "alpha");
    const original = save(alpha, "first");
    const other = save(join(home, "profiles", "beta"), "other");
    const session = await chat("alpha");
    expect(prompts.at(-1)).toContain(original.hash);
    expect(prompts.at(-1)).not.toContain('"ref":"other"');
    const later = save(alpha, "later");
    const stats = vi.spyOn(WorkflowRepository.prototype, "templateScoreboardRows");
    await chat("alpha", "--session", session);
    expect(prompts.at(-1)).not.toContain('"ref":"later"');
    expect(prompts.at(-1)).toContain('"ref":"first"');
    await chat("alpha", "--no-tools");
    expect(prompts.at(-1)).not.toContain("<workflow-revisions>");
    expect(stats).not.toHaveBeenCalled();
    await chat("alpha");
    expect(prompts.at(-1)).toContain('"ref":"' + later.ref + '"');
    await chat("beta");
    expect(prompts.at(-1)).toContain('"ref":"' + other.ref + '"');
    expect(prompts.at(-1)).not.toContain('"ref":"first"');
  },
);

itWithAcl("a dashboard refreshes hints only when it creates another session", async () => {
  const root = fixtureRoot("template-dashboard-");
  const home = join(root, "home");
  const prompts = observe();
  const lines: string[] = [];
  const wait = { timeout: windowsAuthTimeout === undefined ? 3000 : 20000, interval: 10 };
  let shutdown: (() => void) | undefined;
  let socket: WebSocket | undefined;
  const done = runDashboard({
    flags: new Map([
      ["--provider", "ollama"],
      ["--model", "probe"],
    ]),
    environment: { HOME: root, LOHRA_HOME: home, PATH: process.env.PATH ?? "" },
    home,
    codexHome: join(root, ".codex"),
    cwd: root,
    port: 0,
    stderr: (line) => lines.push(line),
    registerShutdownTrigger: (fn) => {
      shutdown = fn;
    },
  });
  try {
    const url = () =>
      lines
        .find((line) => line.startsWith("WebSocket:"))
        ?.trim()
        .split(/\s+/u)[1];
    await vi.waitFor(() => {
      expect(url()).toBeTruthy();
    }, wait);
    const ws = new WebSocket(url() ?? "");
    socket = ws;
    const frames: string[] = [];
    ws.on("message", (data: Buffer) => frames.push(data.toString("utf8")));
    const until = async (marker: string) => {
      await vi.waitFor(() => {
        expect(frames.some((f) => f.includes(marker))).toBe(true);
      }, wait);
      frames.length = 0;
    };
    await until("gateway.ready");
    const turn = async (id: string) => {
      for (const method of ["session.create", "prompt.submit"]) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: method,
            method,
            params: { session_id: id, ...(method === "prompt.submit" ? { text: "check" } : {}) },
          }),
        );
        await until(method === "session.create" ? "session.info" : "message.complete");
      }
    };
    save(home, "initial");
    await turn("one");
    expect(prompts.at(-1)).toContain('"ref":"initial"');
    save(home, "added");
    await turn("one");
    expect(prompts.at(-1)).not.toContain('"ref":"added"');
    await turn("two");
    expect(prompts.at(-1)).toContain('"ref":"added"');
  } finally {
    socket?.close();
    shutdown?.();
    await done;
  }
});
