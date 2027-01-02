import { setImmediate as yieldToSignals, setTimeout as pause } from "node:timers/promises";
import { parseCommand } from "../cli/arg-validation.js";
import { COMMAND_SUMMARY, WATCH_SPEC } from "../cli/arg-spec.js";
import { resolvePaths } from "../config/paths.js";
import {
  ActivityReadError,
  readProfileActivity,
  type ActivityPage,
  type ActivityReadOptions,
} from "../watch/reader.js";
import { decodeWatchSession, WatchTerminal, type WatchLine } from "../watch/terminal-render.js";
import { watchOutput } from "./watch-output.js";

const usage = "usage: lohra watch [--profile NOME] [--session UUID] [--json]\n";
const help = [
  usage.trimEnd(),
  "",
  COMMAND_SUMMARY.watch,
  "",
  "  --profile NOME    observar um perfil local (padrão: perfil ativo)",
  "  --session UUID   seguir somente a sessão com este ID público",
  "  --json           emitir um objeto JSON por linha",
  "",
  "Sem --session, o monitor mostra as sessões separadamente e lista seus IDs.",
  "Cole o UUID completo do quadro entre aspas, incluindo quebras e recuo.",
  "Ctrl+C encerra o monitor. As sessões continuam em execução.",
  "",
].join("\n");

interface Io {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly stdout: (value: string) => void;
  readonly stderr: (value: string) => void;
}

type Emit = (line: WatchLine) => Promise<void>;
type Snapshot = ActivityPage["state"];

function sameSnapshot(previous: Snapshot | undefined, current: Snapshot): boolean {
  return (
    previous?.length === current.length &&
    current.every((row, index) => {
      const prior = previous[index];
      return (
        prior !== undefined &&
        row.event.origin === prior.event.origin &&
        row.event.seq === prior.event.seq &&
        row.startedAtMs === prior.startedAtMs &&
        row.status === prior.status
      );
    })
  );
}

async function follow(
  options: ActivityReadOptions,
  signal: AbortSignal,
  emit: Emit,
  checkConsumer: () => void,
) {
  let cursor: string | undefined;
  let snapshot: Snapshot | undefined;
  let dropped = 0;
  let unavailable: string | undefined;
  let waiting = false;
  while (!signal.aborted) {
    checkConsumer();
    let page: ActivityPage | null = null;
    let failure: string | undefined;
    try {
      page = readProfileActivity(cursor === undefined ? options : { ...options, cursor });
      if (page === null && cursor !== undefined) failure = "missing";
    } catch (error) {
      if (!(error instanceof ActivityReadError)) throw error;
      switch (error.reason) {
        case "cursor":
          cursor = undefined;
          snapshot = undefined;
          dropped = 0;
          await emit({ type: "notice", code: "gap", reason: "cursor" });
          continue;
        case "busy":
        case "format":
        case "storage":
          failure = error.reason;
          break;
        default:
          throw error;
      }
    }

    if (failure !== undefined) {
      if (unavailable !== failure) {
        await emit({ type: "notice", code: "unavailable", reason: failure });
        unavailable = failure;
      }
    } else {
      if (unavailable !== undefined && page !== null) {
        await emit({ type: "notice", code: "reconnected" });
        unavailable = undefined;
      }
      const idle = page === null || (page.state.length === 0 && page.events.length === 0);
      if (idle && !waiting) await emit({ type: "notice", code: "waiting" });
      waiting = idle;
      if (page !== null) {
        if (page.gap) await emit({ type: "notice", code: "gap", reason: "retention" });
        if (page.stateDropped > dropped)
          await emit({ type: "notice", code: "dropped", total: page.stateDropped });
        dropped = page.stateDropped;
        if (!sameSnapshot(snapshot, page.state)) {
          await emit({ type: "snapshot", state: page.state });
          snapshot = page.state;
        }
        for (const event of page.events) {
          if (
            event.subject === "observation" &&
            event.phase === "gap" &&
            event.reason === "capacity"
          ) {
            await emit({
              type: "notice",
              code: "gap",
              reason: "capacity",
              origin: event.origin,
              seq: event.seq,
            });
          } else {
            await emit({ type: "event", event });
          }
        }
        cursor = page.cursor;
        if (page.more) {
          await yieldToSignals();
          continue;
        }
      }
    }

    await pause(250, undefined, { signal });
  }
}

export async function runWatchCommand(
  args: readonly string[],
  io: Io,
  standardOutput: boolean,
): Promise<number> {
  if (args[0] === "--help" || args[0] === "-h") {
    io.stdout(help);
    return 0;
  }
  const parsed = parseCommand(WATCH_SPEC, args);
  if (parsed.error || parsed.extras.length > 0) {
    io.stderr(usage + "Opções inválidas. Consulte lohra watch --help.\n");
    return 2;
  }
  const profileOption = parsed.options.get("--profile") as string | undefined;
  const sessionOption = parsed.options.get("--session") as string | undefined;
  const environment = {
    HOME: io.environment.HOME,
    LOHRA_HOME: io.environment.LOHRA_HOME,
    LOHRA_PROFILE: profileOption ?? io.environment.LOHRA_PROFILE,
  };
  let profile: string | null;
  try {
    ({ profile } = resolvePaths(environment));
  } catch {
    io.stderr("Perfil inválido. Use 1 a 64 letras, dígitos, hífens ou sublinhados.\n");
    return 2;
  }
  const session = sessionOption === undefined ? undefined : decodeWatchSession(sessionOption);
  if (sessionOption !== undefined && session === undefined) {
    io.stderr("Sessão inválida. Cole o UUID público completo do quadro entre aspas.\n");
    return 2;
  }

  const controller = new AbortController();
  const interrupt = () => {
    controller.abort();
  };
  const output = watchOutput(io.stdout, standardOutput ? process.stdout : undefined);
  const render = parsed.options.has("--json") ? undefined : new WatchTerminal();
  const emit: Emit = async (line) => {
    controller.signal.throwIfAborted();
    const text = render
      ? render.line(line, output.columns, Date.now())
      : JSON.stringify(line) + "\n";
    await output.write(text, controller.signal);
  };
  process.once("SIGINT", interrupt);
  try {
    await emit({ type: "watch", profile, session: session ?? null });
    await follow(
      { environment, ...(session === undefined ? {} : { session }) },
      controller.signal,
      emit,
      output.checkConsumer,
    );
    return 130;
  } catch (error) {
    if (controller.signal.aborted) return 130;
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE")
      return 0;
    if (error instanceof ActivityReadError) {
      io.stderr("Leitura do Watch indisponível (" + error.reason + ").\n");
      return error.reason === "profile" ? 2 : 1;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupt);
    output.close();
  }
}
