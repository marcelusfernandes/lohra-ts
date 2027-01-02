import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { ConversationRuntime } from "../src/conversation/runtime.js";
import { RequestRepository } from "../src/server/request-repository.js";
import { createBuiltinRegistry } from "../src/tools/builtins.js";
import { RegistryToolDispatcher } from "../src/tools/dispatch.js";
import { toolError, toolResult } from "../src/tools/envelope.js";
import type { NormalizedResponse } from "../src/transports/index.js";
import type { PublicActivity } from "../src/watch/activity.js";
import { ActivityProducer } from "../src/watch/producer.js";
import {
  call,
  privateText,
  respond,
  toolOutput,
  valueFrom,
} from "./fixtures/lohra-watch/modelo.js";
import { skillsProvider, skillsReader, until } from "./fixtures/lohra-watch/skills.js";

const privateName = "watch-privado-skill-1388";
const missing = "watch-privado-inexistente-1388";
const body = "WATCH_PRIVADO_INSTRUCAO_1388";

function toolSequences(events: readonly PublicActivity[]) {
  const calls = new Map<string, Extract<PublicActivity, { subject: "tool" }>[]>();
  for (const event of events) {
    if (event.subject !== "tool") continue;
    const previous = calls.get(event.call);
    if (previous) previous.push(event);
    else calls.set(event.call, [event]);
  }
  return [...calls.values()].map((sequence) => sequence.map(({ phase, tool }) => [phase, tool]));
}

function assertPrivate(events: readonly PublicActivity[]) {
  const output = JSON.stringify(events);
  for (const value of ["WATCH_PRIVADO", privateName, missing, "skill_manage", "skill_view"])
    expect(output).not.toContain(value);
}

const admitted = [
  ["evaluating", "unknown"],
  ["admitted", "unknown"],
];
const started = [...admitted, ["started", "builtin"]];
const completed = [...started, ["completed", "builtin"]];
const failed = [...started, ["failed", "builtin"]];

function temporaryProject() {
  const root = mkdtempSync(join(tmpdir(), "lohra-watch-skills-"));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "perfil");
  const cwd = join(root, "WATCH_PRIVADO_PROJETO");
  const skills = join(cwd, ".claude", "skills");
  mkdirSync(skills, { recursive: true });
  return { home, cwd, skills };
}

interface ChatOutput {
  readonly session_id: string;
  readonly output: string;
  readonly error: string | null;
  readonly api_calls: number;
  readonly usage_total: { readonly input_tokens: number; readonly output_tokens: number };
  readonly session: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly api_call_count: number;
  };
  readonly cost: unknown;
  readonly tool_calls: readonly { readonly result: string }[];
}

async function projectRun(withReader: boolean) {
  const { home, cwd, skills } = temporaryProject();
  const fake = await skillsProvider();
  const read = withReader ? skillsReader(home) : undefined;
  if (read) expect(await read()).toBeNull();

  const pendingFirst = fake.chat(home, cwd, privateText + "_PREPARAR");
  const create = { action: "create", name: privateName, scope: "project", description: body, body };
  respond(await fake.next(0), "", [
    call("skill_manage", create, privateText + "create"),
    call("skill_manage", { ...create, name: missing, body: "" }, privateText + "invalid"),
  ]);
  const firstResponse = await fake.next(1);
  const created = toolOutput(firstResponse, "create");
  const invalid = toolOutput(firstResponse, "invalid");
  expect(valueFrom(created)).toEqual({
    ok: true,
    action: "create",
    name: privateName,
    scope: "project",
  });
  expect(valueFrom(invalid)).toEqual({ error: "'create' requires 'body'" });
  const skillPath = join(skills, privateName, "SKILL.md");
  const content = readFileSync(skillPath, "utf8");
  expect(content).toBe(
    `---\nname: ${privateName}\ndescription: ${body}\nversion: 1.0.0\n---\n${body}\n`,
  );
  expect(readdirSync(skills)).toEqual([privateName]);
  expect(existsSync(join(home, "skills", privateName))).toBe(false);

  const midway = read
    ? await until(
        read,
        (page) =>
          page?.events.filter(
            (event) =>
              event.subject === "tool" &&
              (event.phase === "completed" ||
                event.phase === "failed" ||
                event.phase === "returned"),
          ).length === 2,
      )
    : null;
  respond(firstResponse, "Preparado.");
  const first = await pendingFirst;
  expect(first, first.stderr).toMatchObject({ code: 0, signal: null });
  const firstOutput = JSON.parse(first.stdout) as ChatOutput;

  const pendingSecond = fake.chat(home, cwd, "Atualize o balanço.", firstOutput.session_id);
  const resume = await fake.next(2);
  expect(toolOutput(resume, "create")).toBe(created);
  respond(resume, "", [
    call("skill_view", { name: privateName }, privateText + "read"),
    call("skill_view", { name: missing }, privateText + "missing"),
  ]);
  const secondResponse = await fake.next(3);
  const viewed = toolOutput(secondResponse, "read");
  const absent = toolOutput(secondResponse, "missing");
  expect(valueFrom(viewed)).toEqual({
    ok: true,
    name: privateName,
    version: "1.0.0",
    body,
  });
  expect(valueFrom(absent)).toEqual({ error: `no skill named "${missing}"` });
  respond(secondResponse, "Atualizado.");
  const second = await pendingSecond;
  expect(second, second.stderr).toMatchObject({ code: 0, signal: null });
  const secondOutput = JSON.parse(second.stdout) as ChatOutput;
  expect(secondOutput.session_id).toBe(firstOutput.session_id);
  expect(firstOutput.session_id).toEqual(expect.any(String));
  expect(firstOutput.tool_calls.map(({ result }) => result)).toEqual([created, invalid]);
  expect(secondOutput.tool_calls.map(({ result }) => result)).toEqual([viewed, absent]);
  expect(secondOutput.session).toMatchObject({
    input_tokens: 48,
    output_tokens: 16,
    api_call_count: 4,
  });
  expect(readFileSync(skillPath, "utf8")).toBe(content);
  expect(readdirSync(skills)).toEqual([privateName]);
  expect(fake.requests).toHaveLength(4);

  const turns = [firstOutput, secondOutput].map(
    ({ error, output, usage_total, api_calls, cost, session, tool_calls }) => {
      expect(error).toBeNull();
      expect(api_calls).toBe(2);
      expect(usage_total).toEqual({ input_tokens: 24, output_tokens: 8 });
      return { error, output, usage_total, api_calls, cost, session, tool_calls };
    },
  );
  return {
    sessionId: firstOutput.session_id,
    turns,
    content,
    midway,
    final: await read?.(),
  };
}

it("registra os dois turnos do chat e preserva efeitos, consumo e vínculo com e sem leitor", async () => {
  const observed = await projectRun(true);
  const baseline = await projectRun(false);
  expect(observed.turns).toEqual(baseline.turns);
  expect(observed.content).toBe(baseline.content);

  if (!observed.midway || !observed.final) throw new Error("falta a leitura de outro processo");
  expect(toolSequences(observed.midway.events)).toEqual([completed, failed]);
  const events = observed.final.events;
  expect(toolSequences(events)).toEqual([completed, failed, completed, failed]);
  expect(new Set(events.map(({ origin, seq }) => JSON.stringify([origin, seq]))).size).toBe(
    events.length,
  );
  const roots = events.filter(({ subject, phase }) => subject === "task" && phase === "assigned");
  expect(roots).toHaveLength(2);
  const [first, second] = roots;
  expect(second).toMatchObject({ session: first?.session, agent: first?.agent, attempt: 0 });
  expect(second?.turn).not.toBe(first?.turn);
  expect(second?.attemptId).not.toBe(first?.attemptId);
  expect(second?.origin).not.toBe(first?.origin);
  expect(first?.session).not.toBe(observed.sessionId);
  expect(observed.final.gap).toBe(false);
  for (const root of roots) {
    const tools = events.filter((event) => event.subject === "tool" && event.turn === root.turn);
    expect(tools).toHaveLength(8);
    for (const tool of tools)
      expect(tool).toMatchObject({
        session: root.session,
        origin: root.origin,
        task: root.task,
        attemptId: root.attemptId,
      });
    const starts = tools.filter(({ phase }) => phase === "started");
    const endings = tools.filter(({ phase }) => phase === "completed" || phase === "failed");
    expect(starts.map(({ call }) => call)).toEqual(endings.map(({ call }) => call));
    expect(starts[1]?.seq).toBeLessThan(endings[0]?.seq ?? 0);
  }
  assertPrivate(events);
  expect(JSON.stringify(observed.final)).not.toContain(observed.sessionId);
}, 25_000);

it("preserva recusa antes do despacho e não interpreta envelopes de substitutos sem identidade", async () => {
  const cwd = tmpdir();
  const events: PublicActivity[] = [];
  const producer = new ActivityProducer({ publish: (event) => events.push(event) });
  const view = vi.fn(() => toolResult(undefined, { body }));
  const manage = vi.fn(() => toolError(body));
  const registry = createBuiltinRegistry({ skill_view: view, skill_manage: manage });
  const dispatch = new RegistryToolDispatcher(registry.dispatch.bind(registry));
  function answer(...names: readonly string[]): NormalizedResponse {
    return {
      content: privateText,
      reasoning: null,
      providerData: null,
      usage: null,
      finishReason: names.length ? "tool_calls" : "stop",
      toolCalls: names.map((name, index) => ({
        id: privateText + String(index),
        name,
        arguments: JSON.stringify({ name: privateName, action: "create", body }),
        providerData: null,
      })),
    };
  }
  const complete = vi
    .fn()
    .mockResolvedValueOnce(answer("skill_view", "skill_manage", "skill_view"))
    .mockResolvedValueOnce(answer());
  let admissions = 0;
  const runtime = new ConversationRuntime({
    transport: { complete, close: () => undefined },
    idSource: () => privateText,
    clock: () => 1,
    repository: new RequestRepository([]),
    promptSnapshot: () => privateText,
    environment: {},
    toolDispatcher: dispatch,
    toolDefinitions: registry.getDefinitions(),
    canDispatch: () => admissions++ < 2,
    activity: { producer },
  });
  const result = await runtime.runTurn({
    input: privateText,
    model: "local",
    provider: "local",
    cwd,
  });
  expect(view).toHaveBeenCalledTimes(1);
  expect(manage).toHaveBeenCalledTimes(1);
  expect(result.toolCalls?.map(({ result }) => valueFrom(result))).toEqual([
    { ok: true, body },
    { error: body },
  ]);
  expect(toolSequences(events)).toEqual([
    [...admitted, ["returned", "unknown"]],
    [...admitted, ["returned", "unknown"]],
    [
      ["evaluating", "unknown"],
      ["refused", "unknown"],
    ],
  ]);
  assertPrivate(events);
});
