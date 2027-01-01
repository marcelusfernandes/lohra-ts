import { addAbortListener } from "node:events";
import { fstatSync, writeSync } from "node:fs";
import { platform } from "node:os";

const emptyWrite = Buffer.alloc(0);

function isChannel(fd: number): boolean {
  const destination = fstatSync(fd);
  return destination.isFIFO() || destination.isSocket();
}

/** Uma escrita pendente por leitor. Um pipe lento não acumula a linha do tempo na CLI. */
export function watchOutput(
  print: (text: string) => void,
  stream: typeof process.stdout | undefined,
) {
  if (stream === undefined) {
    return {
      columns: undefined,
      write(text: string): Promise<void> {
        print(text);
        return Promise.resolve();
      },
      checkConsumer: () => {},
      close() {},
    };
  }
  const checkChannel = platform() === "darwin" && !stream.isTTY && isChannel(stream.fd);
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
    checkConsumer: () => {
      if (!checkChannel) return;
      if (streamError) throw streamError;
      // No Darwin, o kernel verifica o leitor mesmo sem bytes para transmitir.
      writeSync(stream.fd, emptyWrite);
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
