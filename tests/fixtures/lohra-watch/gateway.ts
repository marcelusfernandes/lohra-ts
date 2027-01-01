import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { WebSocket } from "ws";

interface Frame {
  readonly id?: number;
  readonly result?: { readonly session_id?: string };
  readonly method?: string;
  readonly params?: {
    readonly type?: string;
    readonly payload?: { readonly tool_id?: string; readonly status?: string };
  };
}

export async function webSession(
  url: string,
  track: (cleanup: () => void) => void,
  until: <T>(read: () => T, matches: (value: T) => boolean) => Promise<T>,
) {
  const ws = new WebSocket(url);
  track(() => {
    ws.terminate();
  });
  const frames: Frame[] = [];
  ws.on("message", (data: Buffer) => frames.push(JSON.parse(data.toString()) as Frame));
  await once(ws, "open");
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.create", params: {} }));
  const reply = await until(
    () => frames.find((frame) => frame.id === 1),
    (value) => value !== undefined,
  );
  const session = reply?.result?.session_id;
  if (!session) throw new Error("gateway não abriu sessão de teste");
  let next = 2;
  return {
    session,
    frames,
    submit: (text: string) => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: next++,
          method: "prompt.submit",
          params: { session_id: session, text },
        }),
      );
    },
    completed: () =>
      frames.filter(
        (frame) =>
          frame.params?.type === "message.complete" && frame.params.payload?.status === "complete",
      ).length,
  };
}
export function resident(pid: number | undefined) {
  if (pid === undefined) throw new Error("produtor sem pid");
  return (
    Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) *
    1024
  );
}
