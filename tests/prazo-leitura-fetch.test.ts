import { getEventListeners, once } from "node:events";
import { createServer } from "node:http";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NativeChatHttpPort, StreamAbortedError } from "../src/transports/index.js";
import { ResponseTooLargeError } from "../src/transports/errors.js";

const secret = "conteúdo-privado";
const chunk = new TextEncoder().encode(secret);
const request = {
  url: "http://127.0.0.1:1",
  headers: {},
  body: "{}",
  maxBytes: 512,
  timeoutMs: 100,
};

describe("prazo do corpo com fetch que ignora o sinal de rede", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function start(maxBytes = request.maxBytes) {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn(
      () =>
        new Promise<void>(() => {
          /* produtor travado */
        }),
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(chunk);
      },
      cancel,
    });
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(new Response(stream)));
    const port = new NativeChatHttpPort(fetcher);
    const caller = new AbortController();
    const settled = vi.fn<(value: unknown) => void>();
    void port.post({ ...request, signal: caller.signal, maxBytes }).then(settled, settled);
    function outcome() {
      expect(settled).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const network = fetcher.mock.calls[0]?.[1]?.signal;
      if (!network) throw new Error("sem sinal de rede");
      expect(getEventListeners(network, "abort")).toHaveLength(0);
      expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(stream.locked).toBe(false);
      return settled.mock.calls[0]?.[0];
    }
    return { caller, cancel, source, settled, outcome };
  }

  it.each(["silêncio", "bytes intermitentes"])(
    "interrompe com %s no prazo original",
    async (mode) => {
      const test = start();
      for (let i = 1; i <= 3; i++) {
        await vi.advanceTimersByTimeAsync(30);
        if (mode === "bytes intermitentes") test.source.enqueue(chunk);
      }
      await vi.advanceTimersByTimeAsync(9);
      expect(test.settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(test.cancel).toHaveBeenCalledTimes(1);
      const fault = test.outcome();
      expect(fault).toBeInstanceOf(Error);
      expect(fault).not.toBeInstanceOf(StreamAbortedError);
      expect(fault).toMatchObject({ message: "REQUEST_TIMEOUT" });
      expect(inspect(fault, { showHidden: true })).not.toMatch(/conteúdo-privado|partialBody/);
      // Um fim tardio não transforma o erro em sucesso.
      expect(() => {
        test.source.close();
      }).toThrow();
    },
  );

  it("inclui a espera pelos cabeçalhos mesmo sem sinal externo", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const fetcher: typeof fetch = () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve(new Response(stream));
        }, 60);
      });
    const settled = vi.fn<(value: unknown) => void>();
    void new NativeChatHttpPort(fetcher).post(request).then(settled, settled);
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]?.[0]).toMatchObject({ message: "REQUEST_TIMEOUT" });
  });

  it("não aceita uma resposta vazia que já chegou fora de prazo", async () => {
    const port = new NativeChatHttpPort(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(new Response(null));
          }, 150);
        }),
    );
    const result = port.post(request).catch((reason: unknown) => reason);
    await vi.advanceTimersByTimeAsync(150);
    expect(await result).toMatchObject({ message: "REQUEST_TIMEOUT" });
  });

  it("o erro do produtor durante o abort não substitui o timeout nem publica dados", async () => {
    const port = new NativeChatHttpPort((_, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(source) {
          source.enqueue(chunk);
          init?.signal?.addEventListener(
            "abort",
            () => {
              source.error(Object.assign(new ResponseTooLargeError(1, 2), { payload: secret }));
            },
            { once: true },
          );
        },
      });
      return Promise.resolve(new Response(body));
    });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const result = port.post(request).catch((reason: unknown) => reason);
    await vi.advanceTimersByTimeAsync(100);
    const fault = await result;
    expect(fault).toMatchObject({ message: "REQUEST_TIMEOUT" });
    expect(inspect([fault, warn.mock.calls], { showHidden: true })).not.toMatch(
      /conteúdo-privado|partialBody/,
    );
  });

  it("recusa corpo acima do limite mesmo se a limpeza rejeitar com conteúdo privado", async () => {
    const test = start(chunk.byteLength - 1);
    test.cancel.mockRejectedValue(new Error(secret));
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const fault = test.outcome();
    expect(fault).toBeInstanceOf(ResponseTooLargeError);
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect([fault, warn.mock.calls], { showHidden: true })).not.toMatch(
      /conteúdo-privado|partialBody/,
    );
  });

  it.each([
    { blocks: ["A"], maxBytes: 10, partial: "A" },
    { blocks: ["A", "B"], maxBytes: 2, partial: "AB" },
    { blocks: ["A", "BC"], maxBytes: 2, partial: "A" },
  ])(
    "cancelamento no mesmo pull do último bloco de $blocks, limite $maxBytes",
    async ({ blocks, maxBytes, partial }) => {
      const caller = new AbortController();
      const cancel = vi.fn();
      let count = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(source) {
            const next = blocks[count++];
            if (next === undefined) throw new Error("leitura extra");
            source.enqueue(new TextEncoder().encode(next));
            if (count === blocks.length) caller.abort("user");
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      const port = new NativeChatHttpPort(() => Promise.resolve(new Response(body)));
      const reading = port.post({ ...request, maxBytes, signal: caller.signal });
      await expect(reading).rejects.toBeInstanceOf(StreamAbortedError);
      await expect(reading).rejects.toHaveProperty("cause", "user");
      await expect(reading).rejects.toHaveProperty(
        "partialBody",
        new TextEncoder().encode(partial),
      );
      expect(count).toBe(blocks.length);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
      expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("o bloco que coincide com a expiração não aparece no erro de prazo", async () => {
    const port = new NativeChatHttpPort((_, init) => {
      const body = new ReadableStream<Uint8Array>(
        {
          start(source) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                source.enqueue(chunk);
              },
              { once: true },
            );
          },
        },
        { highWaterMark: 0 },
      );
      return Promise.resolve(new Response(body));
    });
    const result = port.post(request).catch((reason: unknown) => reason);
    await vi.advanceTimersByTimeAsync(100);
    const fault = await result;
    expect(fault).toMatchObject({ message: "REQUEST_TIMEOUT" });
    expect(inspect(fault, { showHidden: true })).not.toMatch(/conteúdo-privado|partialBody/);
  });

  it("preserva o cancelamento do chamador que tem a mesma mensagem do timeout", async () => {
    const test = start();
    await vi.advanceTimersByTimeAsync(40);
    const cause = new Error("REQUEST_TIMEOUT");
    test.caller.abort(cause);
    await vi.advanceTimersByTimeAsync(150);
    expect(test.cancel).toHaveBeenCalledTimes(1);
    const fault = test.outcome();
    expect(fault).toBeInstanceOf(StreamAbortedError);
    expect(fault).toMatchObject({ cause, partialBody: chunk });
  });

  it("recusa o excesso imediatamente mesmo se o cancelamento nunca se resolver", async () => {
    const test = start(chunk.byteLength - 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(test.cancel).toHaveBeenCalledTimes(1);
    const fault = test.outcome();
    expect(fault).toBeInstanceOf(ResponseTooLargeError);
    expect(fault).toMatchObject({
      limitBytes: chunk.byteLength - 1,
      observedBytesAtLeast: chunk.byteLength,
    });
    expect(inspect(fault, { showHidden: true })).not.toMatch(/conteúdo-privado|partialBody/);
  });

  it("conserva a falha original de leitura", async () => {
    const test = start();
    await vi.advanceTimersByTimeAsync(25);
    const fault = new Error("falha da fonte");
    test.source.error(fault);
    await vi.advanceTimersByTimeAsync(0);
    expect(test.outcome()).toBe(fault);
  });

  it("termina no limite exato de bytes e desarma o timer", async () => {
    const test = start(chunk.byteLength);
    await vi.advanceTimersByTimeAsync(50);
    test.source.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.outcome()).toMatchObject({ body: chunk });
    expect(test.cancel).not.toHaveBeenCalled();
  });
});

it("encerra uma única requisição via fetch real quando o servidor não termina o corpo", async () => {
  let posts = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "POST") posts++;
    res.write(chunk);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("sem porta local");
    const url = `http://127.0.0.1:${String(address.port)}`;
    const guard = AbortSignal.timeout(5_000);
    const port = new NativeChatHttpPort(fetch);
    await expect(
      port.post({ ...request, url, timeoutMs: 800, signal: guard }),
    ).rejects.toMatchObject({ message: "REQUEST_TIMEOUT" });
    expect(guard.aborted).toBe(false);
    expect(posts).toBe(1);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 8_000);
