import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { GatewaySessionRegistry } from "../src/gateway/session-service.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import { SessionSearchTool } from "../src/tools/stateful.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "lohra-listar-"));
  const connection = openStateDatabase(join(dir, "state.db"));
  onTestFinished(() => {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = new SessionRepository(connection.database, () => 10, connection.ftsEnabled);
  return { repo, database: connection.database, tool: new SessionSearchTool(repo) };
}

describe("session_search com SQLite (#1195)", () => {
  it("serializa sessões vazias e com mensagens sem alterar os campos nem a ordem", () => {
    const { repo, tool } = setup();
    repo.createSession({ id: "anterior" });
    repo.createSession({
      id: "atual",
      parentSessionId: "anterior",
      title: "Retomada",
      model: "modelo",
      startedAt: 20.5,
    });
    repo.appendMessage("atual", { role: "user", content: "contexto", createdAt: 21 });
    repo.endSession("atual", "done", 22.5);

    const sessions = [
      {
        id: "atual",
        title: "Retomada",
        model: "modelo",
        parent_session_id: "anterior",
        started_at: 20.5,
        ended_at: 22.5,
        end_reason: "done",
        message_count: 1,
      },
      {
        id: "anterior",
        title: null,
        model: null,
        parent_session_id: null,
        started_at: 10,
        ended_at: null,
        end_reason: null,
        message_count: 0,
      },
    ];
    expect(JSON.parse(tool.handle({ mode: "browse", query: "" }))).toEqual({ ok: true, sessions });
    expect(new GatewaySessionRegistry(repo).list()).toEqual(sessions);
    expect(repo.getSession("atual")?.message_count).toBe(1n);
  });

  it("filtra origem e arquivo antes do limite e mantém discovery e read", () => {
    const { repo, tool, database } = setup();
    repo.createSession({ id: "antiga", startedAt: 1 });
    repo.createSession({ id: "visivel", startedAt: 2 });
    repo.createSession({ id: "arquivada", startedAt: 3 });
    repo.createSession({ id: "interna", source: "orchestration", startedAt: 4 });
    database.prepare("UPDATE sessions SET archived = 1 WHERE id = 'arquivada'").run();
    const message = { role: "user", content: "contexto" };
    const id = repo.appendMessage("visivel", message);

    expect(repo.listSessions({ limit: 1 }).map((row) => row.id)).toEqual(["visivel"]);
    expect(repo.listSessions({ includeArchived: true }).map((row) => row.id)).toEqual([
      "arquivada",
      "visivel",
      "antiga",
    ]);
    expect(JSON.parse(tool.handle({ mode: "browse" }))).toMatchObject({
      ok: true,
      sessions: [{ id: "visivel" }, { id: "antiga" }],
    });
    expect(JSON.parse(tool.handle({ mode: "discovery", query: "contexto" }))).toMatchObject({
      ok: true,
      hits: [{ session_id: "visivel", message_id: id, role: "user" }],
    });
    expect(JSON.parse(tool.handle({ mode: "read", session_id: "visivel" }))).toEqual({
      ok: true,
      messages: [message],
    });
  });

  it("preserva NULL e aceita o maior inteiro seguro", () => {
    const { repo, tool, database } = setup();
    repo.createSession({ id: "legado" });
    const update = database.prepare("UPDATE sessions SET message_count = ? WHERE id = 'legado'");
    for (const count of [null, Number.MAX_SAFE_INTEGER]) {
      update.run(count);
      expect(JSON.parse(tool.handle({ mode: "browse" }))).toMatchObject({
        ok: true,
        sessions: [{ message_count: count }],
      });
    }
  });

  it("recusa uma contagem inexata sem arredondar nem regravar o valor", () => {
    const { repo, tool, database } = setup();
    repo.createSession({ id: "excesso" });
    const count = 9_007_199_254_740_993n;
    database.prepare("UPDATE sessions SET message_count = ? WHERE id = 'excesso'").run(count);
    expect(() => tool.handle({ mode: "browse" })).toThrow(
      expect.objectContaining({ code: "SQLITE_INTEGER_UNSAFE" }),
    );
    expect(repo.getSession("excesso")?.message_count).toBe(count);
  });
});
