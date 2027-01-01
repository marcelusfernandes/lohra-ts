import { describe, expect, it, onTestFinished } from "vitest";
import {
  ConversationRuntime,
  ResponsesModel,
  SqliteConversationRepository,
  successEnvelope,
} from "../src/conversation/index.js";
import { openStateDatabase, SessionRepository } from "../src/state/index.js";
import {
  emptyPartialStream,
  ResponsesClient,
  ResponsesTransport,
  StreamAbortedError,
  type ChatHttpPort,
} from "../src/transports/index.js";

const anonymous = {
  type: "function_call",
  call_id: "call-1",
  name: "escrever",
  arguments: '{"texto":"privado"}',
};
const call = { ...anonymous, id: "item-1" };
const itemIdOnly = { ...call, call_id: undefined };
const noIds = { ...anonymous, call_id: undefined };
const other = { ...call, id: "item-2", call_id: "call-2" };
const message = {
  type: "message",
  id: "msg-1",
  content: [{ type: "output_text", text: "trecho" }],
};
const usage = { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } };
const measured = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2 };

const done = (item: unknown, index?: number) => ({
  type: "response.output_item.done",
  item,
  ...(index === undefined ? {} : { output_index: index }),
});
const added = (item: unknown, index: number) => ({
  type: "response.output_item.added",
  item,
  output_index: index,
});
const completed = (output: unknown[]) => ({
  type: "response.completed",
  response: { status: "completed", output, usage },
});

function sse(...frames: unknown[]) {
  return Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
}

function client(http: ChatHttpPort) {
  return new ResponsesClient({
    baseUrl: "https://example.invalid",
    token: "fake",
    transport: new ResponsesTransport(),
    http,
  });
}

function queue(...bodies: Uint8Array[]) {
  const posts: string[] = [];
  const http: ChatHttpPort = {
    post(request) {
      const body = bodies[posts.length];
      posts.push(request.body);
      if (body === undefined) throw new Error("POST inesperado");
      return Promise.resolve({ status: 200, headers: new Headers(), body });
    },
  };
  return { posts, http };
}

function conversation(...bodies: Uint8Array[]) {
  const { http, posts } = queue(...bodies);
  const state = openStateDatabase(":memory:", { journalMode: (_, mode) => mode });
  onTestFinished(() => {
    state.close();
  });
  const effects: (string | null)[] = [];
  const runtime = new ConversationRuntime({
    repository: new SqliteConversationRepository(
      new SessionRepository(state.database, () => 1000, state.ftsEnabled),
    ),
    transport: new ResponsesModel(client(http)),
    promptSnapshot: () => "system",
    idSource: () => "s",
    clock: () => 1000,
    toolDispatcher: {
      dispatch({ id }) {
        effects.push(id);
        return Promise.resolve({ role: "tool", tool_call_id: id, content: "gravado" });
      },
    },
  });
  return { runtime, effects, posts };
}

const turn = { input: "registre", model: "m", provider: "codex", cwd: "/tmp" };
const final = sse(completed([message]));

const compositeCallIds = [
  ["em lista", ["privado"]],
  ["em objeto", {}],
] as const;

const invalidCallIds = [
  ...compositeCallIds,
  ["numérico", 17],
  ["booleano", false],
  ["nulo", null],
  ["vazio", ""],
  ["em branco", " \t\n"],
] as const;

const ambiguous = [
  ...invalidCallIds.flatMap(([label, value]) => {
    const item = { ...anonymous, call_id: value };
    return [
      [`call_id ${label} no fallback`, sse(done(item), completed([]))],
      [`call_id ${label} na saída final`, sse(completed([item]))],
    ] as const;
  }),
  ...compositeCallIds.flatMap(([label, value]) => {
    const item = { ...anonymous, call_id: value };
    return [
      [`call_id ${label} repetido no fallback`, sse(done(item), done(item), completed([]))],
      [`call_id ${label} repetido na saída final`, sse(completed([item, item]))],
    ] as const;
  }),
  [
    "call_id inválido no item pronto mesmo com saída final válida",
    sse(done({ ...anonymous, call_id: {} }), completed([other])),
  ],
  [
    "call_id inválido no fim do lote impede também a primeira chamada",
    sse(completed([other, { ...anonymous, call_id: ["privado"] }])),
  ],
  [
    "mesmo item pronto duas vezes na mesma posição",
    sse(done(call, 0), done(call, 0), completed([])),
  ],
  ["mesmo item pronto duas vezes sem índice", sse(done(call), done(call), completed([]))],
  [
    "call_id repetido em itens prontos distintos",
    sse(done(call, 0), done({ ...other, call_id: call.call_id }, 1), completed([])),
  ],
  [
    "item id repetido em itens prontos",
    sse(done(call, 0), done({ ...other, id: call.id }, 1), completed([])),
  ],
  [
    "item id declarado só no evento e repetido",
    sse(
      { ...done(anonymous), item_id: "item-9" },
      { ...done({ ...anonymous, call_id: "call-2" }), item_id: "item-9" },
      completed([]),
    ),
  ],
  [
    "duas chamadas na mesma posição sem item id",
    sse(done(anonymous, 0), done({ ...anonymous, call_id: "call-2" }, 0), completed([])),
  ],
  [
    "mensagem e chamada prontas na mesma posição",
    sse(done({ type: "message", content: [] }, 0), done(anonymous, 0), completed([])),
  ],
  [
    "uma chamada pronta dividida por id e call_id entre dois itens finais",
    sse(done(call), completed([itemIdOnly, anonymous])),
  ],
  [
    "dois itens prontos ligados por id e call_id a uma chamada final",
    sse(done(itemIdOnly), done(anonymous), completed([call])),
  ],
  [
    "uma posição e um call_id de itens prontos distintos ligados à mesma chamada final",
    sse(done(noIds, 0), done(anonymous), completed([call])),
  ],
  [
    "item_id do evento e posição de outro item ligados à mesma chamada final",
    sse(
      { ...done(noIds), item_id: call.id },
      done({ ...noIds, output_index: 1 }),
      completed([other, call]),
    ),
  ],
  [
    "uma chamada final ligada a dois itens prontos sem tipo",
    sse(done({ id: call.id }), done({ call_id: call.call_id }), completed([call])),
  ],
  [
    "um item pronto sem tipo ligado a duas chamadas finais",
    sse(done({ id: call.id, call_id: call.call_id }), completed([anonymous, itemIdOnly])),
  ],
  [
    "item parcial que acrescenta o call_id de outro item pronto à chamada final",
    sse(
      done({ call_id: call.call_id }),
      done({ id: call.id, call_id: call.call_id }),
      completed([itemIdOnly]),
    ),
  ],
  [
    "item parcial que acrescenta o call_id de outro item final à chamada final",
    sse(
      done({ id: call.id, call_id: call.call_id }),
      completed([{ call_id: call.call_id }, itemIdOnly]),
    ),
  ],
  ["mesmo item pronto em outra posição final", sse(done(call, 1), completed([call]))],
  [
    "mesmo call_id sem item id em outra posição final",
    sse(done(anonymous, 1), completed([anonymous])),
  ],
  [
    "item id do evento em outra posição final",
    sse({ ...done(anonymous, 1), item_id: call.id }, completed([{ ...call, call_id: undefined }])),
  ],
  [
    "output_index textual sem item id",
    sse({ ...done(anonymous), output_index: "0" }, completed([])),
  ],
  [
    "output_index nulo sem item id",
    sse({ ...done(anonymous), output_index: null }, completed([anonymous])),
  ],
  ["índice booleano sem item id", sse({ ...done(anonymous), output_index: false }, completed([]))],
  ["índice composto sem item id", sse({ ...done(anonymous), output_index: [] }, completed([]))],
  [
    "posição no próprio item conflitante com a posição do evento",
    sse(done({ ...anonymous, output_index: 1 }, 0), completed([])),
  ],
  [
    "posição declarada no próprio item e repetida no fallback",
    sse(done({ ...anonymous, output_index: 1 }), done(other, 1), completed([])),
  ],
  ["índice negativo sem item id", sse(done(anonymous, -1), completed([]))],
  ["índice fracionário sem item id", sse(done(anonymous, 0.5), completed([]))],
  [
    "índice sem precisão segura e sem item id",
    sse(done(anonymous, Number.MAX_SAFE_INTEGER + 1), completed([])),
  ],
  [
    "posição declarada duas vezes na saída final",
    sse(
      completed([
        { ...call, output_index: 0 },
        { ...other, output_index: 0 },
      ]),
    ),
  ],
  [
    "call_id compartilhado por uma mensagem e uma chamada no fallback",
    sse(done({ ...message, call_id: call.call_id }), done(call), completed([])),
  ],
  [
    "call_id compartilhado por uma chamada e uma mensagem no final",
    sse(completed([call, { ...message, call_id: call.call_id }])),
  ],
  ["chamada repetida na saída final", sse(completed([call, call]))],
  [
    "call_id repetido na saída final",
    sse(completed([call, { ...other, call_id: call.call_id, name: "apagar" }])),
  ],
  ["item id repetido na saída final", sse(completed([call, { ...other, id: call.id }]))],
  [
    "item pronto repetido com saída final única",
    sse(done(call, 0), done(call, 0), completed([call])),
  ],
  [
    "item_id do evento e call_id em itens finais diferentes",
    sse({ ...done(anonymous), item_id: call.id }, completed([anonymous, itemIdOnly])),
  ],
  [
    "posição e id de um item final ligados a chamadas prontas distintas",
    sse(done(itemIdOnly), done(noIds, 0), completed([call])),
  ],
  [
    "três chamadas prontas com partes diferentes da identidade final",
    sse(done(anonymous), done(itemIdOnly), done(noIds, 1), completed([message, call])),
  ],
  [
    "item pronto parcial ligando duas chamadas finais",
    sse(done({ id: call.id, call_id: call.call_id }), completed([itemIdOnly, anonymous])),
  ],
  [
    "item final parcial ligando duas chamadas prontas",
    sse(
      done(itemIdOnly),
      done(anonymous),
      completed([{ id: call.id, call_id: call.call_id }, other]),
    ),
  ],
  [
    "chamada final ligada por um item pronto parcial a outra posição",
    sse(
      done({ id: call.id, call_id: call.call_id }),
      completed([itemIdOnly, { call_id: call.call_id }]),
    ),
  ],
  [
    "item pronto parcial compartilha uma chave ausente na chamada final",
    sse(
      done({ id: call.id, call_id: call.call_id }),
      done({ id: call.id }),
      completed([anonymous]),
    ),
  ],
  [
    "argumentos divergentes na saída final",
    sse(done(call, 0), completed([{ ...call, arguments: '{"texto":"outro"}' }])),
  ],
  [
    "nome divergente na saída final",
    sse(done(call), completed([{ ...call, name: "apagar_privado" }])),
  ],
  [
    "mesmo item id com outro call_id no final",
    sse(done(call), completed([{ ...call, call_id: "call-2" }])),
  ],
  [
    "mesmo call_id com outro item id no final",
    sse(done(call), completed([{ ...call, id: "item-2" }])),
  ],
  [
    "outro call_id na mesma posição final",
    sse(done(anonymous, 0), completed([{ ...anonymous, call_id: "call-2" }])),
  ],
  ["mensagem na posição final de uma chamada", sse(done(anonymous, 0), completed([message]))],
  [
    "chamada na posição final de uma mensagem",
    sse(done({ type: "message", content: [] }, 0), completed([anonymous])),
  ],
  [
    "divergência achada pelo call_id fora da posição",
    sse(done(anonymous), completed([message, { ...anonymous, arguments: "{}" }])),
  ],
] as const;

describe("lote com chamada de identidade ambígua (#1191)", () => {
  it.each(ambiguous)("o cliente recusa %s", async (_, body) => {
    const { http, posts } = queue(body);
    const error: unknown = await client(http)
      .create({})
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      name: "ProviderCallFailed",
      code: "RESPONSES_INVALID_STREAM",
      message: "RESPONSES_INVALID_STREAM",
    });
    expect(JSON.stringify(error)).not.toMatch(/privado/u);
    expect(posts).toHaveLength(1);
  });

  it.each(ambiguous)("o runtime não despacha nem consulta de novo: %s", async (_, body) => {
    const { runtime, effects, posts } = conversation(body, final);
    await expect(runtime.runTurn(turn)).rejects.toMatchObject({
      name: "ConversationTurnFailedError",
      message: "RESPONSES_INVALID_STREAM",
      apiCalls: 1,
      toolCalls: [],
    });
    expect(effects).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it("preserva o efeito e o gasto anteriores ao lote recusado", async () => {
    const prior = sse(completed([{ ...call, id: "item-0", call_id: "anterior" }]));
    const { runtime, effects, posts } = conversation(
      prior,
      sse(done(call, 0), done(call, 0), completed([])),
      final,
    );
    await expect(runtime.runTurn(turn)).rejects.toMatchObject({
      name: "ConversationTurnFailedError",
      apiCalls: 2,
      usageTotal: measured,
      toolCalls: [{ id: "anterior", result: "gravado" }],
    });
    expect(effects).toEqual(["anterior"]);
    expect(posts).toHaveLength(2);
  });
});

describe("lote legítimo continua executável (#1191)", () => {
  it.each([
    ["call_id ausente no fallback sem índice", sse(done(noIds), completed([])), [null]],
    ["call_id ausente na saída final", sse(completed([noIds])), [null]],
    [
      "call_id ausente nas duas representações",
      sse(done(itemIdOnly), completed([itemIdOnly])),
      [null],
    ],
    [
      "call_id textual preservado sem coerção",
      sse(completed([{ ...anonymous, call_id: "0" }])),
      ["0"],
    ],
    ["pronto e final iguais", sse(done(call, 0), completed([call])), ["call-1"]],
    [
      "ciclo de vida completo do mesmo item",
      sse(
        added({ ...call, arguments: "", status: "in_progress" }, 0),
        done(call, 0),
        completed([call]),
      ),
      ["call-1"],
    ],
    ["pronto sem item id e final com item id", sse(done(anonymous), completed([call])), ["call-1"]],
    [
      "pares distintos por id e call_id em ordem inversa",
      sse(done(itemIdOnly), done({ call_id: other.call_id }), completed([other, call])),
      ["call-2", "call-1"],
    ],
    [
      "par só por posição e outro com três chaves coincidentes",
      sse(done(noIds, 1), done(other, 0), completed([other, call])),
      ["call-2", "call-1"],
    ],
    [
      "itens repetidos sem vínculo com a chamada",
      sse(done(message), done(message), completed([call])),
      ["call-1"],
    ],
    [
      "pronto sem índice em posição final posterior",
      sse(done(call), completed([message, call])),
      ["call-1"],
    ],
    [
      "posição, id e call_id apontam para o mesmo par",
      sse({ ...done(call, 0), item_id: call.id }, completed([call])),
      ["call-1"],
    ],
    [
      "identidades parciais em ordem inversa, cada uma com seu par",
      sse(done({ call_id: other.call_id }), done(itemIdOnly), completed([call, other])),
      ["call-1", "call-2"],
    ],
    [
      "duas chamadas prontas sem IDs ligadas só pelas posições",
      sse(done(noIds, 1), done(noIds, 0), completed([call, other])),
      ["call-1", "call-2"],
    ],
    [
      "identificadores iguais em campos de significado diferente",
      sse(done(call), completed([call, { ...other, id: call.call_id, call_id: call.id }])),
      ["call-1", "item-1"],
    ],
    [
      "duas identidades com argumentos iguais no final",
      sse(done(call, 0), done(other, 1), completed([call, other])),
      ["call-1", "call-2"],
    ],
    [
      "duas identidades no fallback com índices",
      sse(done(call, 0), done(other, 1), completed([])),
      ["call-1", "call-2"],
    ],
    [
      "fallback sem inferir a posição ausente pela ordem dos eventos",
      sse(done(call), done(other, 0), completed([])),
      ["call-1", "call-2"],
    ],
    ["posição explícita e esparsa no fallback", sse(done(anonymous, 3), completed([])), ["call-1"]],
    [
      "mesmo item com índice declarado também na saída final",
      sse(done(call, 0), completed([{ ...call, output_index: 0 }])),
      ["call-1"],
    ],
    [
      "duas identidades no fallback sem índices",
      sse(done(anonymous), done({ ...anonymous, call_id: "call-2" }), completed([])),
      ["call-1", "call-2"],
    ],
  ] as const)("despacha uma vez por identidade: %s", async (_, body, ids) => {
    const { runtime, effects, posts } = conversation(body, final);
    const result = await runtime.runTurn(turn);
    expect(effects).toEqual(ids);
    expect(posts).toHaveLength(2);
    expect(JSON.parse(successEnvelope(result))).toMatchObject({ completed: true, error: null });
  });

  it.each([
    [
      "com call_id inválido",
      sse(done({ ...anonymous, call_id: ["privado"] }), cut([{ ...anonymous, call_id: {} }])),
    ],
    ["na saída", sse(done(call, 0), done(call, 0), { ...cut([call, call]) })],
    ["no item", sse(done(call), done({ ...call, status: "incomplete" }), completed([]))],
  ])("um corte %s continua sendo length, com medição e sem despacho", async (_, body) => {
    const { runtime, effects, posts } = conversation(body, final);
    const result = await runtime.runTurn(turn);
    expect(effects).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(successEnvelope(result))).toMatchObject({
      completed: false,
      stop_reason: "length",
      tool_calls: [],
      usage_total: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 2 },
    });
  });

  it("um cancelamento com item repetido conserva o parcial", async () => {
    const cause = new Error("USER_CANCELLED");
    const partialBody = sse(
      { type: "response.output_text.delta", delta: "trecho" },
      done(call, 0),
      done(call, 0),
    );
    const transport = client({
      post: () =>
        Promise.reject(new StreamAbortedError(emptyPartialStream, { cause, partialBody })),
    });
    await expect(transport.stream({})).rejects.toMatchObject({
      name: "StreamAbortedError",
      cause,
      partial: { text: "trecho", toolArgumentChars: call.arguments.length * 2 },
    });
  });
});

function cut(output: unknown[]) {
  return { type: "response.incomplete", response: { output, usage } };
}
