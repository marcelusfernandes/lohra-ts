import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import { ChatEffects } from "../../../src/state/chat-effects.js";
import {
  SessionRepository,
  type ChatSupervisionAttempt,
  type ChatSupervisionResources,
  type ChatSupervisionUsage,
} from "../../../src/state/index.js";
import { type seed, session, task } from "./profile.js";

type Fixture = () => ReturnType<typeof seed> & {
  enable(): string;
  reserve(
    revision: string,
    maxTokens?: number,
    target?: ReturnType<typeof seed>["budgetTarget"],
  ): ChatSupervisionAttempt;
};

function writeHistory({ database, lease }: ChatSupervisionResources) {
  lease.commit(task, () => {
    new SessionRepository(database).appendMessage(session, {
      role: "assistant",
      content: "synthetic history",
    });
  });
}

export function confirmationCases(fixture: Fixture, usage: ChatSupervisionUsage): void {
  const completed = { outcome: "completed", usage } as const;

  describe("confirmação e encerramento após a baixa", () => {
    it.each([true, false])(
      "fecha após release(%s) sem interferir na posse posterior",
      (success) => {
        const test = fixture();
        const reserved = test.reserve(test.enable());
        const resources = reserved.start();
        test.database.exec("DROP TRIGGER messages_fts_ai");
        expect(reserved.settle(completed, writeHistory).accepted).toBe(true);
        const release = resources.database.transaction(() => {
          resources.lease.release(success, task);
        });
        release.immediate();
        const subsequent = new ChatEffects(test.database, session);
        const pending = success ? null : task;
        expect(subsequent.claim().pending).toBe(pending);
        try {
          resources.database.pragma("busy_timeout = 0");
          test.database
            .transaction(() => {
              expect(() => {
                resources.connection.close();
              }).not.toThrow();
              expect(resources.database.open).toBe(false);
            })
            .immediate();
        } finally {
          subsequent.release(false, pending);
        }
      },
    );

    it.each([true, false])("libera ao fechar quando release(%s) sofreu rollback", (success) => {
      const test = fixture();
      const reserved = test.reserve(test.enable());
      const { database, lease, connection } = reserved.start();
      const rollback = database.transaction(() => {
        lease.release(success, task);
        expect(() => {
          connection.close();
        }).toThrow("CHAT_SUPERVISION_STATE");
        expect(database.open).toBe(true);
        throw new Error("abort test");
      });
      expect(rollback).toThrow("abort test");
      const manual = new ChatEffects(test.database, session);
      expect(() => manual.claim()).toThrow("CHAT_SESSION_BUSY");
      connection.close();
      expect(manual.claim().pending).toBe(task);
      manual.release(false, task);
    });

    it.each(["arquivo", "contrato", "observação"] as const)(
      "recusa histórico gravado quando muda a prova de %s",
      (changed) => {
        const test = fixture();
        test.database.exec("DROP TRIGGER messages_fts_ai");
        let stay = true;
        const target = {
          ...test.budgetTarget,
          observe: () => {
            if (stay || changed === "arquivo") return { contractDigest: null };
            return changed === "contrato" ? { contractDigest: "b".repeat(64) } : undefined;
          },
        };
        const reserved = test.reserve(test.enable(), 10, target);
        const { database, lease } = reserved.start();
        const callback = vi.fn((resources: ChatSupervisionResources) => {
          expect(resources.database).toBe(database);
          expect(resources.lease).toBe(lease);
          writeHistory(resources);
          expect(new SessionRepository(database).loadMessages(session)).toHaveLength(1);
          if (changed === "arquivo") {
            execFileSync(
              process.execPath,
              [
                "-e",
                'require("node:fs").writeFileSync(process.argv[1], "modified delivery");',
                test.file,
              ],
              { env: {}, timeout: 5000 },
            );
          }
          stay = false;
        });
        expect(reserved.settle(completed, callback)).toEqual({
          accepted: false,
          recordedUsage: true,
          reason: "decision",
        });
        expect(reserved.settle(completed, callback).recordedUsage).toBe(false);
        expect(callback).toHaveBeenCalledTimes(1);
        expect(lease.readIntent(task).status).toBe("pending");
        const repository = new SessionRepository(test.database);
        expect(repository.loadMessages(session)).toHaveLength(0);
        expect(repository.usage(session)).toMatchObject({ apiCallCount: 1, inputTokens: 3 });
      },
    );

    it("confirma o histórico e consome a intenção quando a prova fica íntegra", () => {
      const test = fixture();
      test.database.exec("DROP TRIGGER messages_fts_ai");
      const reserved = test.reserve(test.enable());
      const { lease } = reserved.start();
      expect(reserved.settle(completed, writeHistory)).toEqual({
        accepted: true,
        recordedUsage: true,
      });
      expect(lease.readIntent(task).status).toBe("committed");
      expect(new SessionRepository(test.database).loadMessages(session)).toHaveLength(1);
    });
  });
}
