import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect } from "vitest";

export function database(home: string) {
  return new Database(join(home, "state.db"), { readonly: true, fileMustExist: true });
}

export function recorded(home: string) {
  const db = database(home);
  try {
    const events = db
      .prepare("SELECT payload FROM activity_events ORDER BY position")
      .pluck()
      .all();
    const state = db.prepare("SELECT payload FROM activity_state").pluck().all();
    const serialized = events.concat(state).join("").toLowerCase();
    expect(serialized).not.toMatch(/watch_privado|\u202e/iu);
    expect(serialized).not.toContain("\x1b");
    const bytes = db
      .prepare("SELECT coalesce(sum(bytes), 0) FROM activity_events")
      .pluck()
      .get() as number;
    const session = db
      .prepare("SELECT input_tokens, output_tokens, api_call_count, end_reason FROM sessions")
      .all();
    const history = db.prepare("SELECT role, content FROM messages ORDER BY id").all();
    const deliveries = db
      .prepare("SELECT holder IS NOT NULL AS owned, pending, receipt FROM chat_effects")
      .all();
    return { bytes, session, history, deliveries, disk: statSync(join(home, "state.db")).size };
  } finally {
    db.close();
  }
}

export function contract(home: string, artifact: string, content: string) {
  const path = join(home, "regra-privada.json");
  const sha256 = createHash("sha256").update(content).digest("hex");
  writeFileSync(path, JSON.stringify({ artifact, sha256, reread: true }));
  return path;
}

export function acceptedDelivery(stdout: string, artifactPath: string, expected: string) {
  const answer = JSON.parse(stdout) as {
    completed?: boolean;
    error?: string | null;
    output?: string;
    delivery_status?: string;
    receipt?: unknown;
    delivery_signals?: unknown;
    recovery?: unknown;
    usage_total?: unknown;
    api_calls?: number;
    tool_calls?: readonly { name: string; result: string }[];
  };
  const {
    completed,
    error,
    output,
    delivery_status,
    receipt,
    delivery_signals,
    recovery,
    usage_total,
    api_calls,
    tool_calls,
  } = answer;
  expect({ completed, error, delivery_status, recovery, api_calls }).toEqual({
    completed: true,
    error: null,
    delivery_status: "validated",
    recovery: undefined,
    api_calls: 3,
  });
  expect(receipt).toEqual({
    mode: "sha256",
    checks: 1,
    attempts: 1,
    proof: "write_file",
    reread: "verified",
  });
  expect(delivery_signals).toMatchObject({
    tool_results: 2,
    failed_results: 0,
    tool_errors: 0,
    unassessed: 0,
  });
  const acceptedTools = tool_calls?.filter(
    ({ name }) => name === "write_file" || name === "read_file",
  );
  expect(acceptedTools?.map(({ name }) => name)).toEqual(["write_file", "read_file"]);
  expect(acceptedTools?.[1]?.result).toContain(JSON.stringify(expected));
  expect(readFileSync(artifactPath)).toEqual(Buffer.from(expected));
  return {
    completed,
    error,
    output,
    delivery_status,
    receipt,
    delivery_signals,
    recovery,
    usage_total,
    api_calls,
  };
}
