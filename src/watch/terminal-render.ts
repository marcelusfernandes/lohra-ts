import type { PublicActivity } from "./activity.js";
import type { ActivityPage } from "./reader.js";

type Row = ActivityPage["state"][number];
type Action = Exclude<PublicActivity, { subject: "observation" }>;
export type WatchLine =
  | { readonly type: "watch"; readonly profile: string | null; readonly session: string | null }
  | { readonly type: "event"; readonly event: PublicActivity }
  | { readonly type: "snapshot"; readonly state: ActivityPage["state"] }
  | { readonly type: "notice"; readonly code: "waiting" | "reconnected" }
  | { readonly type: "notice"; readonly code: "unavailable"; readonly reason: string }
  | { readonly type: "notice"; readonly code: "gap"; readonly reason: "retention" | "cursor" }
  | {
      readonly type: "notice";
      readonly code: "gap";
      readonly reason: "capacity";
      readonly origin: string;
      readonly seq: number;
    }
  | { readonly type: "notice"; readonly code: "dropped"; readonly total: number };

const phases: Readonly<Record<Action["phase"], string>> = {
  assigned: "atribuída",
  queued: "na fila",
  admitted: "admitida",
  started: "em execução",
  waiting: "em espera",
  steered: "orientação atualizada",
  paused: "pausada",
  resumed: "retomada",
  cancel_requested: "cancelamento solicitado",
  collected: "resultado coletado",
  completed: "concluída",
  cancelled: "cancelada",
  failed: "falhou",
  evaluating: "em avaliação",
  refused: "recusada",
  returned: "retorno sem resultado confirmado",
};
const tools: Readonly<Record<Extract<Action, { subject: "tool" }>["tool"], string>> = {
  terminal: "Terminal",
  read_file: "Leitura de arquivo",
  write_file: "Escrita de arquivo",
  web_search: "Pesquisa web",
  delegate_task: "Delegação",
  spawn_session: "Criação de sessão filha",
  run_workflow: "Acionamento de workflow",
  builtin: "Ferramenta interna",
  mcp: "Ferramenta MCP",
  unknown: "Ferramenta sem identificação",
};
const waits = { child: "por filho", provider: "pelo provedor", permission: "por permissão" };
const seconds = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

function phase(event: Action) {
  const status = phases[event.phase];
  return event.waitingFor === undefined ? status : status + " " + waits[event.waitingFor];
}

function utcTime(at: number) {
  return new Date(at).toISOString().split("T")[1] ?? "horário indisponível";
}

function duration(row: Row, now: number) {
  if (row.startedAtMs === null) return "início indisponível";
  const running = row.status === "open" && row.event.phase !== "returned";
  const end = running ? now : (row.event.occurredAtMs ?? row.startedAtMs);
  const elapsed = seconds.format(Math.max(0, end - row.startedAtMs) / 1_000) + " s";
  if (row.status === "no_signal") return elapsed + " até o último evento";
  return running ? elapsed + " desde " + utcTime(row.startedAtMs) : elapsed;
}

function observation(event: Extract<PublicActivity, { subject: "observation" }>) {
  return event.phase === "gap"
    ? "Lacuna sinalizada pelo produtor."
    : "Dados da atividade indisponíveis na origem.";
}

function notice(line: Extract<WatchLine, { type: "notice" }>): string {
  switch (line.code) {
    case "waiting":
      return "Aguardando atividade observável.";
    case "reconnected":
      return "Leitura do registro restabelecida.";
    case "unavailable":
      return "Leitura indisponível. Aguardando o registro local.";
    case "gap":
      if (line.reason === "capacity")
        return "Fila de observação cheia. Parte da atividade ficou sem registro. Confira o resultado da tarefa.";
      return line.reason === "cursor"
        ? "Lacuna: posição do leitor perdeu validade. Buscando o estado disponível."
        : "Lacuna: parte do histórico expirou. Exibindo os dados disponíveis.";
    case "dropped":
      return "Dados de estado indisponíveis por retenção no perfil.";
  }
}

function wrap(text: string, width: number | undefined): string {
  if (width === undefined) return text;
  const columns = Math.max(10, width);
  return text
    .split("\n")
    .map((line) => {
      if (line.length <= columns) return line;
      const indent = " ".repeat(Math.min(line.length - line.trimStart().length, columns >> 2));
      const lines: string[] = [];
      let part = indent;
      for (let word of line.trim().split(" ")) {
        if (part.length + word.length + 1 > columns && part !== indent) {
          lines.push(part);
          part = indent;
        }
        while (indent.length + word.length > columns) {
          const take = columns - indent.length;
          lines.push(indent + word.slice(0, take));
          word = word.slice(take);
        }
        part += (part === indent ? "" : " ") + word;
      }
      return [...lines, part].join("\n");
    })
    .join("\n");
}

const SESSION_INDENT = "  ";
const SESSION_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export function decodeWatchSession(value: string): string | undefined {
  const copied = value.startsWith(SESSION_INDENT) ? value.slice(SESSION_INDENT.length) : value;
  const session = copied.replaceAll("\n" + SESSION_INDENT, "");
  if (session.length !== 36 || !SESSION_UUID.test(session)) return undefined;

  // A primeira quebra informa a largura do terminal de origem. Aceite somente
  // o bloco do quadro ou a seleção iniciada no primeiro caractere do UUID.
  const firstBreak = copied.indexOf("\n");
  const width = firstBreak < 0 ? undefined : firstBreak + SESSION_INDENT.length;
  if (wrap(SESSION_INDENT + session, width).slice(SESSION_INDENT.length) !== copied)
    return undefined;
  return session;
}

interface Task {
  readonly context: Action;
  readonly actions: Row[];
  readonly children: Task[];
  status?: Row;
}

function sessions(state: ActivityPage["state"]) {
  const bySession = new Map<string, Map<string, Task>>();
  for (const row of state) {
    const event = row.event;
    if (event.subject === "observation") continue;
    let tasks = bySession.get(event.session);
    if (!tasks) {
      tasks = new Map();
      bySession.set(event.session, tasks);
    }
    const key = event.origin + ":" + event.attemptId;
    let task = tasks.get(key);
    if (!task) {
      task = { context: event, actions: [], children: [] };
      tasks.set(key, task);
    }
    if (event.subject === "task") task.status = row;
    else task.actions.push(row);
  }
  return bySession;
}

function forest(tasks: readonly Task[]) {
  const agents = new Map<string, Task[]>();
  for (const task of tasks) {
    const { origin, agent } = task.context;
    if (agent === null) continue;
    const key = origin + ":" + agent;
    const candidates = agents.get(key) ?? [];
    candidates.push(task);
    agents.set(key, candidates);
  }
  const roots: Task[] = [];
  for (const task of tasks) {
    const context = task.context;
    const candidates =
      context.relation === "root" || context.parent === undefined
        ? []
        : (agents.get(context.origin + ":" + context.parent) ?? []);
    const sameTurn = candidates.filter((candidate) => candidate.context.turn === context.turn);
    const parent =
      sameTurn.length === 1 ? sameTurn[0] : candidates.length === 1 ? candidates[0] : undefined;
    if (parent && parent !== task) parent.children.push(task);
    else roots.push(task);
  }
  return roots;
}

export class WatchTerminal {
  readonly #aliases = new Map<string, string>();
  readonly #used = new Set<string>();

  private id(value: string) {
    const existing = this.#aliases.get(value);
    if (existing !== undefined) return existing;
    if (this.#aliases.size >= 4_096) return value;
    const hex = value.replaceAll("-", "");
    let length = 8;
    while (this.#used.has(hex.slice(0, length))) length++;
    const alias = hex.slice(0, length);
    this.#used.add(alias);
    this.#aliases.set(value, alias);
    return alias;
  }

  private task(event: Action, showParent = false) {
    const relation =
      event.relation === "root"
        ? "Principal"
        : event.relation === "direct"
          ? "Delegação avulsa"
          : "Etapa de workflow " + this.id(event.run);
    const agent = event.agent === null ? "" : " · agente " + this.id(event.agent);
    const step =
      event.relation === "workflow" && event.step !== undefined
        ? " · passo " + this.id(event.step)
        : "";
    const attempt = " · tentativa " + this.id(event.attemptId);
    const parent =
      showParent && event.relation !== "root" && event.parent !== undefined
        ? " · agente pai " + this.id(event.parent)
        : "";
    return relation + agent + step + " · tarefa " + this.id(event.task) + attempt + parent;
  }

  private action(event: Action) {
    if (event.subject === "task") return this.task(event);
    const label = event.subject === "tool" ? tools[event.tool] : "Provedor";
    return label + " " + this.id(event.call);
  }

  private event(event: PublicActivity) {
    if (event.subject === "observation") return observation(event);
    const time = utcTime(event.occurredAtMs);
    const actor = event.subject === "task" ? "" : " · " + this.task(event);
    return [
      time + " · Sessão " + this.id(event.session),
      this.action(event) + " · " + phase(event) + actor,
    ].join("\n  ");
  }

  private status(row: Row, now: number) {
    if (row.event.subject === "observation") return observation(row.event);
    const status =
      row.status === "no_signal"
        ? "sem sinal · último estado: " + phase(row.event)
        : phase(row.event);
    return status + " · " + duration(row, now);
  }

  private snapshot(state: ActivityPage["state"], now: number) {
    if (state.length === 0) return "Estado indisponível para a seleção.";
    const lines = ["", "Estado observado"];
    for (const [key, byAttempt] of sessions(state)) {
      lines.push("Sessão " + this.id(key), SESSION_INDENT + key);
      const tasks = [...byAttempt.values()];
      const roots = forest(tasks);
      const visited = new Set<Task>();
      const show = (task: Task, depth: number) => {
        if (visited.has(task)) return;
        visited.add(task);
        const indent = "  ".repeat(Math.min(4, depth));
        lines.push(indent + this.task(task.context, depth === 1));
        lines.push(
          indent +
            "  " +
            (task.status ? this.status(task.status, now) : "Estado da tarefa indisponível"),
        );
        for (const row of task.actions) {
          if (row.event.subject !== "observation") {
            lines.push(indent + "  " + this.action(row.event) + " · " + this.status(row, now));
          }
        }
        for (const child of task.children) show(child, depth + 1);
      };
      for (const root of roots) show(root, 1);
      // Se os vínculos disponíveis não formam uma árvore completa, ainda liste as tarefas.
      for (const task of tasks) show(task, 1);
    }
    lines.push("", "Linha do tempo");
    return lines.join("\n");
  }

  public line(line: WatchLine, width: number | undefined, now: number): string {
    let rendered: string;
    switch (line.type) {
      case "watch":
        rendered =
          "Lohra Watch · perfil " +
          (line.profile ?? "padrão") +
          "\n" +
          (line.session === null ? "Todas as sessões" : "Sessão " + line.session) +
          " · Ctrl+C para sair";
        break;
      case "notice":
        rendered = notice(line);
        break;
      case "event":
        rendered = this.event(line.event);
        break;
      case "snapshot":
        rendered = this.snapshot(line.state, now);
        break;
    }
    return wrap(rendered, width) + "\n";
  }
}
