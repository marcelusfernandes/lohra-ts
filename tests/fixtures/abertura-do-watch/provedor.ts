import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { call, respond, toolOutput, type ModelRequest } from "../lohra-watch/modelo.js";
import { launch, waitFor } from "./processo.js";

export async function localChats(home: string, cleanup: (() => Promise<void>)[]) {
  const requests: ModelRequest[] = [];
  const server = createServer((incoming, response) => {
    let raw = "";
    incoming.setEncoding("utf8").on("data", (chunk: string) => {
      raw += chunk;
    });
    incoming.on("end", () => requests.push({ at: Date.now(), raw, response }));
  });
  server.listen(0, "127.0.0.1");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done, fail) => {
      server.close((error) => {
        if (error) fail(error);
        else done();
      });
    });
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sem endereço do provedor local");
  const extra = {
    LOHRA_PROVIDER_BASE_URL: `http://127.0.0.1:${String(address.port)}/v1`,
    LOHRA_WATCH: "1",
    OPENROUTER_API_KEY: "CHAVE_LOCAL_PROVA_ABERTURA",
  };
  function chat(prompt: string, content: string) {
    const file = prompt + ".txt";
    writeFileSync(join(home, file), content);
    const process = launch(
      home,
      ["chat", "--json", "--provider", "openrouter", prompt],
      extra,
      cleanup,
    );
    const at = (index: number) =>
      waitFor(
        () => requests.filter(({ raw }) => raw.includes(prompt))[index],
        () => `o chat ${prompt} não chegou ao provedor: ${process.stderr()}`,
      );
    return {
      begin: () => at(0),
      async finish() {
        respond(await at(0), "", [call("read_file", { path: file })]);
        const final = await at(1);
        const output = toolOutput(final, "_ID");
        respond(final, "Concluído");
        return {
          exit: await process.done,
          output,
          stdout: process.stdout.map(({ text }) => text).join("\n"),
        };
      },
    };
  }
  return { chat, requests, extra };
}
