// Issue #1009 (slice A of #949): the orchestrator records a note with `learn`,
// a leaf is refused, a secret or an invisible character is refused, and the
// per-session cap holds. Curation and `<learned>` are #1010.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { composeSessionTools, createSessionToolBase } from "../src/commands/session-tools.js";
import {
  createLearnToolHandler,
  currentLearnSessionId,
  LEARN_CAPS,
  LEARN_DESCRIPTION,
  readLearnCandidates,
  runWithLearnSession,
} from "../src/learn/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { BUILTIN_DEFINITIONS } from "../src/tools/builtin-definitions.js";
import { createBuiltinRegistry } from "../src/tools/builtins.js";
import {
  CHILD_EXCLUDED_TOOLS,
  childToolDefinitions,
  createChildDispatch,
} from "../src/tools/child.js";
import { toolError } from "../src/tools/envelope.js";
import type { ChildRuntime } from "../src/workflow/index.js";
import { WorkflowService } from "../src/workflow/index.js";

const roots: string[] = [];
const connections: ReturnType<typeof openStateDatabase>[] = [];

afterEach(() => {
  const failures: unknown[] = [];
  for (const connection of connections.splice(0).reverse()) {
    try {
      connection.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 1) throw new AggregateError(failures, "learn fixture cleanup failed");
  if (failures.length === 1) throw failures[0];
});

function tempHome(): string {
  const root = mkdtempSync(join(tmpdir(), "lohra-learn-"));
  roots.push(root);
  return root;
}

function handlerFor(home: string, sessionId: string) {
  return createLearnToolHandler({ home, sessionId: () => sessionId });
}

function payload(raw: string): {
  readonly ok?: boolean;
  readonly error?: string;
  readonly reason?: string;
  readonly data?: { readonly type?: string; readonly noted?: number; readonly learningId?: string };
} {
  return JSON.parse(raw) as {
    readonly ok?: boolean;
    readonly error?: string;
    readonly reason?: string;
    readonly data?: {
      readonly type?: string;
      readonly noted?: number;
      readonly learningId?: string;
    };
  };
}

function neverSpawningRuntime(): ChildRuntime {
  return {
    spawn: () => {
      throw new Error("unexpected spawn");
    },
    collect: () => {
      throw new Error("unexpected collect");
    },
    steer: () => {
      throw new Error("unexpected steer");
    },
    cancel: () => {
      throw new Error("unexpected cancel");
    },
  };
}

describe("learn tool description (#1009)", () => {
  it("tells the orchestrator when to call learn and when not to", () => {
    expect(LEARN_CAPS.notesPerSession).toBe(8);
    expect(LEARN_CAPS.usedPerSession).toBe(32);
    expect(LEARN_CAPS.textBytes).toBe(1000);
    expect(LEARN_DESCRIPTION).toBe(
      'Record one durable note a later session can reuse. lesson: a general way to do this kind of work. fact: a stable fact about the world the work touches. correction: a belief that turned out wrong, written as the correct version. used: a learning you were given that helped; pass its id and say in text how it helped. Write the note so it stands alone in a new session: name the tool, file, or system, never "this", "above", or "the user\'s request". Call it for an observation that would still help next time. Do not call it for a secret, a one-off fact about this case, or anything already in the template or the skill. A secret or an invisible character is refused. At most 8 notes per session (32 used marks); text at most 1000 bytes.',
    );
    expect(LEARN_DESCRIPTION).not.toContain("something you believed that is wrong");
    const definition = BUILTIN_DEFINITIONS.find((entry) => entry.function.name === "learn");
    expect(definition?.function.description).toBe(LEARN_DESCRIPTION);
  });
});

describe("AC-2 orchestrator records a note (#1009)", () => {
  it("stores a lesson in that session's learn_candidates inbox", () => {
    const home = tempHome();
    const raw = handlerFor(
      home,
      "session-a",
    )({
      type: "lesson",
      text: "Try the policies path before searching the whole site.",
    });
    const parsed = payload(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.type).toBe("lesson");
    expect(parsed.data?.noted).toBe(1);
    const inbox = readLearnCandidates(home, "session-a");
    expect(inbox.version).toBe(1);
    expect(inbox.sessionId).toBe("session-a");
    expect(inbox.candidates).toHaveLength(1);
    expect(inbox.candidates[0]).toMatchObject({
      type: "lesson",
      text: "Try the policies path before searching the whole site.",
    });
    const file = readFileSync(join(home, "learn_candidates", "session-a.json"), "utf8");
    expect(file).toContain("Try the policies path");
    if (process.platform !== "win32") {
      expect(statSync(join(home, "learn_candidates", "session-a.json")).mode & 0o777).toBe(0o600);
    }
    expect(readLearnCandidates(home, "session-b").candidates).toEqual([]);
  });

  it("accepts fact, correction, and a used mark that names a learning id", () => {
    const home = tempHome();
    const learn = handlerFor(home, "session-a");
    expect(payload(learn({ type: "fact", text: "Policy pages live under /policies/." })).ok).toBe(
      true,
    );
    expect(
      payload(learn({ type: "correction", text: "The footer link is the policy, not the blog." }))
        .ok,
    ).toBe(true);
    const used = payload(
      learn({
        type: "used",
        id: "L-0123456789ab",
        text: "The policies-path note held on this run.",
      }),
    );
    expect(used.ok).toBe(true);
    expect(used.data?.learningId).toBe("L-0123456789ab");
    const byType = new Map(
      readLearnCandidates(home, "session-a").candidates.map((c) => [c.type, c]),
    );
    expect(byType.get("fact")?.text).toContain("/policies/");
    expect(byType.get("correction")?.text).toContain("footer");
    expect(byType.get("used")?.learningId).toBe("L-0123456789ab");
  });

  it("refuses a used mark without a learning id and does not store it", () => {
    const home = tempHome();
    const parsed = payload(handlerFor(home, "session-a")({ type: "used", text: "It helped." }));
    expect(parsed.ok).toBeUndefined();
    expect(parsed.reason).toBe("invalid");
    expect(readLearnCandidates(home, "session-a").candidates).toEqual([]);
  });
});

describe("AC-2 a leaf that calls learn is refused (#1009)", () => {
  it("is on the child denylist and never reaches the parent handler", async () => {
    expect(CHILD_EXCLUDED_TOOLS).toContain("learn");
    const offered = childToolDefinitions(BUILTIN_DEFINITIONS).map((entry) => entry.function.name);
    expect(offered).not.toContain("learn");
    const base = vi.fn(() => Promise.resolve("base-should-not-run"));
    const dispatch = createChildDispatch(base);
    await expect(
      dispatch("learn", { type: "lesson", text: "A leaf must not write the inbox." }),
    ).resolves.toBe(toolError("the 'learn' tool is not available to subagents"));
    expect(base).not.toHaveBeenCalled();
  });
});

describe("AC-2 secret or invisible character is refused (#1009)", () => {
  it("refuses a credential-shaped note and does not store the secret", () => {
    const home = tempHome();
    const learn = handlerFor(home, "session-a");
    expect(payload(learn({ type: "lesson", text: "Never paste a token into a note." })).ok).toBe(
      true,
    );
    const secret = `ghp_${"A".repeat(36)}`;
    const raw = learn({ type: "fact", text: `the key is ${secret}` });
    expect(raw).not.toContain(secret);
    const parsed = payload(raw);
    expect(parsed.reason).toBe("secret_shape");
    expect(parsed.error).not.toContain(secret);
    const stored = readFileSync(join(home, "learn_candidates", "session-a.json"), "utf8");
    expect(stored).not.toContain(secret);
    expect(readLearnCandidates(home, "session-a").candidates).toHaveLength(1);
  });

  it("refuses a zero-width character and still accepts ordinary text and emoji", () => {
    const home = tempHome();
    const learn = handlerFor(home, "session-a");
    const hidden = learn({
      type: "correction",
      text: "The path is /tmp\u200bbefore searching.",
    });
    expect(hidden).not.toContain("\u200b");
    expect(payload(hidden).reason).toBe("invisible_unicode");
    expect(readLearnCandidates(home, "session-a").candidates).toEqual([]);
    const emoji = payload(
      learn({
        type: "lesson",
        text: "A status icon 👨‍💻 is ordinary text, not a hidden instruction.",
      }),
    );
    expect(emoji.ok).toBe(true);
  });

  it("refuses a secret smuggled in an extra field and stores nothing", () => {
    const home = tempHome();
    const secret = `ghp_${"B".repeat(36)}`;
    const raw = handlerFor(
      home,
      "session-a",
    )({
      type: "lesson",
      text: "Check the footer first.",
      evidence: [secret],
    });
    expect(raw).not.toContain(secret);
    expect(payload(raw).reason).toBe("secret_shape");
    expect(readLearnCandidates(home, "session-a").candidates).toEqual([]);
  });
});

describe("AC-2 per-session cap (#1009)", () => {
  it("stops at 8 notes, keeps a 9th out, and does not block another session", () => {
    const home = tempHome();
    const learn = handlerFor(home, "session-a");
    for (let index = 0; index < LEARN_CAPS.notesPerSession; index += 1) {
      const parsed = payload(
        learn({ type: "lesson", text: `Reusable step ${String(index)} of this kind of task.` }),
      );
      expect(parsed.ok).toBe(true);
    }
    const refused = payload(
      learn({ type: "fact", text: "One more stable fact that does not fit in this session." }),
    );
    expect(refused.reason).toBe("too_many");
    expect(readLearnCandidates(home, "session-a").candidates).toHaveLength(
      LEARN_CAPS.notesPerSession,
    );
    const used = payload(
      learn({
        type: "used",
        id: "L-abcdefabcdef",
        text: "A used mark does not consume the note cap.",
      }),
    );
    expect(used.ok).toBe(true);
    const other = payload(
      handlerFor(
        home,
        "session-b",
      )({
        type: "lesson",
        text: "The other session still has room for a note.",
      }),
    );
    expect(other.ok).toBe(true);
    expect(readLearnCandidates(home, "session-b").candidates).toHaveLength(1);
  });

  it("refuses text over 1000 bytes without truncating it into the inbox", () => {
    const home = tempHome();
    const learn = handlerFor(home, "session-a");
    expect(payload(learn({ type: "lesson", text: "a".repeat(LEARN_CAPS.textBytes) })).ok).toBe(
      true,
    );
    const over = payload(learn({ type: "lesson", text: "b".repeat(LEARN_CAPS.textBytes + 1) }));
    expect(over.reason).toBe("too_large");
    const texts = readLearnCandidates(home, "session-a").candidates.map((c) => c.text);
    expect(texts).toEqual(["a".repeat(LEARN_CAPS.textBytes)]);
  });

  it("stops at 32 used marks", () => {
    const home = tempHome();
    const learn = handlerFor(home, "session-a");
    for (let index = 0; index < LEARN_CAPS.usedPerSession; index += 1) {
      const parsed = payload(
        learn({
          type: "used",
          id: "L-0123456789ab",
          text: `Used mark ${String(index)} still helped.`,
        }),
      );
      expect(parsed.ok).toBe(true);
    }
    const refused = payload(
      learn({ type: "used", id: "L-0123456789ab", text: "One used mark past the cap." }),
    );
    expect(refused.reason).toBe("too_many");
    const used = readLearnCandidates(home, "session-a").candidates.filter((c) => c.type === "used");
    expect(used).toHaveLength(LEARN_CAPS.usedPerSession);
  });
});

describe("learn is wired for the orchestrator session (#1009)", () => {
  it("the bare registry refuses until a session inbox is attached", async () => {
    const raw = await createBuiltinRegistry().dispatch("learn", {
      type: "lesson",
      text: "This must not land anywhere.",
    });
    expect(raw).toBe(toolError("the learn tool must be intercepted with a session learn inbox"));
  });

  it("refuses when no session id is bound, even if a newer root session exists", async () => {
    const home = tempHome();
    const connection = openStateDatabase(join(home, "state.db"));
    connections.push(connection);
    const sessions = new SessionRepository(connection.database, () => 1_000, connection.ftsEnabled);
    sessions.createSession({ id: "sess-old", startedAt: 1 });
    sessions.createSession({ id: "sess-new", startedAt: 2 });
    const tools = composeSessionTools({
      base: createSessionToolBase(connection.database, {}),
      home,
      cwd: home,
      environment: {},
      sessions,
      workflowService: new WorkflowService({ runtime: neverSpawningRuntime() }),
      orchestrationHandlers: {},
      visionRunner: {
        complete: () => Promise.reject(new Error("unused")),
        close: () => {},
      },
      visionModel: "vision-model",
      supportsVision: false,
    });
    const parsed = payload(
      await tools.dispatch("learn", {
        type: "lesson",
        text: "There is no turn to attach this note to.",
      }),
    );
    expect(parsed.reason).toBe("invalid");
    expect(readLearnCandidates(home, "sess-old").candidates).toEqual([]);
    expect(readLearnCandidates(home, "sess-new").candidates).toEqual([]);
  });

  it("two concurrent sessions keep separate notes and separate caps", async () => {
    const home = tempHome();
    const connection = openStateDatabase(join(home, "state.db"));
    connections.push(connection);
    const tools = composeSessionTools({
      base: createSessionToolBase(connection.database, {}),
      home,
      cwd: home,
      environment: {},
      sessions: new SessionRepository(connection.database, () => 1_000, connection.ftsEnabled),
      learnSessionId: () => currentLearnSessionId(),
      workflowService: new WorkflowService({ runtime: neverSpawningRuntime() }),
      orchestrationHandlers: {},
      visionRunner: {
        complete: () => Promise.reject(new Error("unused")),
        close: () => {},
      },
      visionModel: "vision-model",
      supportsVision: false,
    });
    const fill = (sessionId: string, count: number, label: string) =>
      runWithLearnSession(sessionId, async () => {
        const results = [];
        for (let index = 0; index < count; index += 1) {
          results.push(
            payload(
              await tools.dispatch("learn", {
                type: "lesson",
                text: `${label} reusable step ${String(index)}.`,
              }),
            ),
          );
        }
        return results;
      });
    const [older, newer] = await Promise.all([
      fill("session-old", LEARN_CAPS.notesPerSession, "Older"),
      fill("session-new", 1, "Newer"),
    ]);
    expect(older.every((result) => result.ok === true)).toBe(true);
    expect(newer[0]?.ok).toBe(true);
    expect(readLearnCandidates(home, "session-old").candidates).toHaveLength(
      LEARN_CAPS.notesPerSession,
    );
    expect(readLearnCandidates(home, "session-new").candidates).toHaveLength(1);
    const refused = payload(
      await runWithLearnSession("session-old", () =>
        tools.dispatch("learn", {
          type: "fact",
          text: "The older session is already at its own cap.",
        }),
      ),
    );
    expect(refused.reason).toBe("too_many");
    expect(readLearnCandidates(home, "session-new").candidates).toHaveLength(1);
    const texts = readLearnCandidates(home, "session-old").candidates.map(
      (candidate) => candidate.text,
    );
    expect(texts.every((text) => text.startsWith("Older"))).toBe(true);
    expect(readLearnCandidates(home, "session-new").candidates[0]?.text.startsWith("Newer")).toBe(
      true,
    );
  });

  it("an explicit learnSessionId wins over the newest root session", async () => {
    const home = tempHome();
    const connection = openStateDatabase(join(home, "state.db"));
    connections.push(connection);
    const sessions = new SessionRepository(connection.database, () => 1_000, connection.ftsEnabled);
    sessions.createSession({ id: "sess-old", startedAt: 1 });
    sessions.createSession({ id: "sess-new", startedAt: 2 });
    const tools = composeSessionTools({
      base: createSessionToolBase(connection.database, {}),
      home,
      cwd: home,
      environment: {},
      sessions,
      learnSessionId: () => "sess-old",
      workflowService: new WorkflowService({ runtime: neverSpawningRuntime() }),
      orchestrationHandlers: {},
      visionRunner: {
        complete: () => Promise.reject(new Error("unused")),
        close: () => {},
      },
      visionModel: "vision-model",
      supportsVision: false,
    });
    const parsed = payload(
      await tools.dispatch("learn", {
        type: "fact",
        text: "Pinned to the session the host named.",
      }),
    );
    expect(parsed.ok).toBe(true);
    expect(readLearnCandidates(home, "sess-old").candidates).toHaveLength(1);
    expect(readLearnCandidates(home, "sess-new").candidates).toEqual([]);
  });
});
