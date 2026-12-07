import type { CliIo } from "../cli.js";
import { listLearnings, retireLearning } from "../learn/index.js";
import { LEARNING_ID } from "../learn/types.js";

export function runLearn(
  home: string,
  [action, id]: readonly string[],
  json: boolean,
  io: Pick<CliIo, "stdout" | "stderr">,
): number {
  function fail(message: string, code: number): number {
    io.stderr(message + "\n");
    if (json) io.stdout(JSON.stringify({ error: message }) + "\n");
    return code;
  }
  try {
    if (action === "list") {
      if (id !== undefined) return fail("usage: lohra learn list", 2);
      const notes = listLearnings(home);
      const output = json
        ? JSON.stringify(notes)
        : notes
            .map((note) =>
              [
                note.id,
                note.type,
                note.notedAt,
                "session=" + note.sessionId,
                JSON.stringify(note.text),
              ].join("  "),
            )
            .join("\n");
      io.stdout((output || "No active learnings.") + "\n");
      return 0;
    }
    if (action !== "retire" || !id || !LEARNING_ID.test(id))
      return fail("usage: lohra learn retire <id> (L- followed by 12 lowercase hex digits)", 2);
    if (!retireLearning(home, id)) return fail("No active learning with id " + id, 1);
    io.stdout((json ? JSON.stringify({ retired: id }) : "Retired " + id) + "\n");
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), 1);
  }
}
