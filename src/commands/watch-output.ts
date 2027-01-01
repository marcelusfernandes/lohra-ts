import { addAbortListener } from "node:events";
import type { WriteStream } from "node:tty";

/** Uma escrita pendente por leitor. Um pipe lento não acumula a linha do tempo na CLI. */
export function watchOutput(
  print: (text: string) => void,
  stream: (NodeJS.WriteStream & Partial<WriteStream>) | undefined,
) {
  if (stream === undefined) {
    return {
      columns: undefined,
      write(text: string): Promise<void> {
        print(text);
        return Promise.resolve();
      },
      close() {},
    };
  }
  // O erro de escrita chega pelo callback e também pelo evento do stream.
  let streamError: Error | undefined;
  const onError = (error: Error) => {
    streamError ??= error;
  };
  stream.on("error", onError);
  return {
    get columns() {
      return stream.isTTY ? stream.columns : undefined;
    },
    async write(text: string, signal: AbortSignal) {
      if (streamError) throw streamError;
      await new Promise<void>((resolve, reject) => {
        const listener = addAbortListener(signal, () => {
          // Se o consumidor do pipe parar de ler, descarte só a escrita do monitor.
          stream.destroy();
          reject(new Error("monitor interrompido"));
        });
        stream.write(text, (error) => {
          listener[Symbol.dispose]();
          if (error) reject(error);
          else resolve();
        });
      });
    },
    close() {
      stream.removeListener("error", onError);
    },
  };
}
