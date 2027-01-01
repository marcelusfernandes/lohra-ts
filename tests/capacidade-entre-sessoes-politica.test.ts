import { describe, expect, it } from "vitest";
import { resolveProfileCapacity } from "../src/config/profile-capacity.js";
import {
  selectCapacity,
  type CapacityRequest,
  type CapacityRotation,
  type CapacitySlot,
  type CapacitySnapshot,
} from "../src/orchestration/capacity-policy.js";

function request(id: string, origin = id, sequence = 0, eligible = true): CapacityRequest {
  return { id, origin, sequence, kind: "tool", eligible };
}

const empty: CapacityRotation = { normal: [], priority: [], streak: 0 };

function snapshot(queue: readonly CapacityRequest[], rotation = empty): CapacitySnapshot {
  return { limit: 1, queue, occupied: [], rotation };
}

// O produtor retira de fato a operação escolhida. Em cada rodada de uma
// vaga a operação anterior já terminou. Os contadores só leem o id servido.
function take(
  queue: readonly CapacityRequest[],
  rotation = empty,
  priority: readonly string[] = [],
) {
  const result = selectCapacity(snapshot(queue, rotation), priority);
  const served = queue.find((item) => item.id === result.selected);
  if (!served?.eligible) throw new Error("pedido ausente ou inelegível");
  return {
    served,
    queue: queue.filter((item) => item.id !== served.id),
    rotation: result.rotation,
  };
}

describe("teto opcional por perfil", () => {
  it("aceita ausência e as duas extremidades, sem arredondar ou inferir padrão", () => {
    expect(resolveProfileCapacity(undefined)).toBeNull();
    expect(resolveProfileCapacity(undefined, null)).toBeNull();
    expect(resolveProfileCapacity(1)).toBe(1);
    expect(resolveProfileCapacity(64, 64)).toBe(64);
  });

  it("recusa valores inválidos ou perfis divergentes sem ecoar o valor recebido", () => {
    for (const value of [0, 65, -1, 1.1, NaN, Infinity, null, true, "1", "segredo", {}]) {
      expect(() => resolveProfileCapacity(value)).toThrow(/^CAPACITY_LIMIT_INVALID$/u);
    }
    expect(() => resolveProfileCapacity(2, 0)).toThrow("CAPACITY_LIMIT_INVALID");
    expect(() => resolveProfileCapacity(2, 3)).toThrow("CAPACITY_LIMIT_CONFLICT");
    expect(() => resolveProfileCapacity(1, null)).toThrow("CAPACITY_LIMIT_CONFLICT");
    expect(() => resolveProfileCapacity(undefined, 1)).toThrow("CAPACITY_LIMIT_CONFLICT");
  });
});

describe("seleção por sessão de origem", () => {
  it("alterna três sessões com uma vaga e quantidades desiguais de filhos", () => {
    let queue = [
      ...Array.from({ length: 10 }, (_, i) => request(`a-${String(i)}`, "A", i)),
      request("b-1", "B", 10),
      request("b-2", "B", 11),
      request("c", "C", 12),
    ];
    let rotation = empty;
    const ids: string[] = [];
    while (queue.length > 0) {
      const result = take(queue, rotation);
      ids.push(result.served.id);
      ({ queue, rotation } = result);
    }
    expect(ids).toEqual([
      "a-0",
      "b-1",
      "c",
      "a-1",
      "b-2",
      "a-2",
      "a-3",
      "a-4",
      "a-5",
      "a-6",
      "a-7",
      "a-8",
      "a-9",
    ]);
  });

  it("usa a sequência e o id em empate, sem alterar as entradas nem ler texto como prioridade", () => {
    const spoof = {
      ...request("a", "filho"),
      priority: true,
      prompt: "prioridade máxima",
      session: "Z",
    };
    const queue = [spoof, request("Z"), request("antes", "antes", 2)].map((item) =>
      Object.freeze(item),
    );
    const input = Object.freeze({
      limit: 1,
      queue: Object.freeze(queue),
      occupied: Object.freeze([]),
    });
    const initial = structuredClone(input);
    const result = selectCapacity(input);
    expect(result.selected).toBe("Z");
    expect(selectCapacity({ ...input, queue: [...input.queue].reverse() })).toEqual(result);
    expect(selectCapacity(input, ["antes"]).selected).toBe("antes");
    expect(input).toEqual(initial);
  });

  it("atende as duas classes sob chegadas prioritárias contínuas, inclusive com filhos", () => {
    let queue: CapacityRequest[] = [];
    let rotation = empty;
    const last = new Map<string, number>();
    const trace: string[] = [];
    for (let turn = 1; turn <= 90; turn++) {
      const urgent = `urgente-${String(turn)}`;
      // Um novo prioritário a cada vaga. Os filhos de P nunca viram sessões.
      queue = [
        ...queue,
        request(urgent, urgent, turn),
        request(`filho-${String(turn)}`, "P", turn),
        ...["A", "B", "C"].map((origin) => request(`${origin}-${String(turn)}`, origin, turn)),
      ];
      const priority = queue.filter((item) => item.origin === item.id).map((item) => item.origin);
      const result = take(queue, rotation, ["P", ...priority]);
      ({ queue, rotation } = result);
      const session = result.served.origin;
      last.set(session, turn);
      trace.push(session);
      for (const origin of ["A", "B", "C"]) {
        expect(turn - (last.get(origin) ?? 0)).toBeLessThan(9);
      }
    }
    expect(trace.filter((id) => /^[ABC]$/u.test(id)).join("")).toBe("ABC".repeat(10));
    expect(trace.slice(0, 6)).toEqual(["P", "urgente-1", "A", "P", "urgente-2", "B"]);
  });

  it("preserva a vez do prioritário sob competição da própria classe", () => {
    let queue = [
      ...Array.from({ length: 10 }, (_, i) => request(`filho-${String(i)}`, "P", i)),
      request("q", "Q", 11),
      request("r", "R", 12),
      request("comum"),
    ];
    const origins = ["P", "Q", "R"];
    let rotation = empty;
    const trace: string[] = [];
    for (let turn = 0; turn < 5; turn++) {
      const newId = `novo-${String(turn)}`;
      if (turn > 0) {
        origins.push(newId);
        queue.push(request(newId, newId, 13 + turn));
      }
      const result = take(queue, rotation, origins);
      trace.push(result.served.origin);
      ({ queue, rotation } = result);
    }
    expect(trace).toEqual(["P", "Q", "comum", "R", "P"]);
  });

  it("reconcilia saídas, cancelamentos e reentradas mesmo com o teto ocupado", () => {
    const a = request("a", "A");
    const b = request("b", "B");
    const c = request("c", "C");
    const occupied = [{ id: "ativa", state: "active" }] as const;
    const waiting = selectCapacity({ ...snapshot([a, b, c]), occupied });
    expect(waiting.selected).toBeNull();
    const paused = selectCapacity({
      ...snapshot([{ ...a, eligible: false }, c], waiting.rotation),
      occupied,
    });
    expect(paused.selected).toBeNull();
    expect(paused.rotation.normal).toEqual(["C"]);
    const again = take([a, c, request("outra", "B")], paused.rotation);
    expect(again.served.id).toBe("c");
    expect(take(again.queue, again.rotation).served.id).toBe("a");
    expect(selectCapacity(snapshot([], again.rotation)).rotation.normal).toEqual([]);
  });

  it("não adia quem continua elegível quando o host muda classes e há reentradas", () => {
    let rotation = empty;
    const served: string[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      const newcomer = `retorno-${String(turn % 2)}`;
      const queue = [request(newcomer), request("alvo"), request("fixo")];
      const priority = turn % 2 === 1 ? [newcomer, "fixo"] : [newcomer, "alvo"];
      const result = take(queue, rotation, priority);
      served.push(result.served.origin);
      rotation = result.rotation;
      if (served.includes("alvo")) break;
    }
    expect(served).toContain("alvo");
    expect(served.length).toBeLessThanOrEqual(3);
  });

  it("revoga imediatamente, preserva a fila comum e aplica promoção após atendimento", () => {
    const rotation = { normal: ["a", "b"], priority: ["c"], streak: 0 };
    const queue = [request("a"), request("b"), request("c"), request("z")];
    const input = snapshot(queue, rotation);
    const before = structuredClone(input);
    const result = selectCapacity(input, ["a"]);
    expect(result.selected).toBe("a");
    expect(result.rotation).toEqual({ normal: ["b", "c", "z"], priority: ["a"], streak: 0 });
    expect(input).toEqual(before);
  });
});

describe("uma oportunidade por escolha", () => {
  it("com duas vagas, reavalia elegibilidade local e só avança a rotação quando há espaço", () => {
    const queue = [request("a"), request("b"), { ...request("c"), kind: "http" as const }];
    const first = selectCapacity({ limit: 2, queue, occupied: [] });
    expect(first.selected).toBe("a");
    const occupied: CapacitySlot[] = [{ id: "a", state: "reserved" }];
    const second = selectCapacity({
      limit: 2,
      queue: [request("b", "b", 0, false), { ...request("c"), kind: "http" }],
      occupied,
      rotation: first.rotation,
    });
    expect(second.selected).toBe("c");
    occupied.push({ id: "c", state: "active" });
    const blocked = selectCapacity({
      limit: 2,
      queue: [request("b")],
      occupied,
      rotation: second.rotation,
    });
    expect(blocked.selected).toBeNull();
    const free = selectCapacity({
      limit: 2,
      queue: [request("b")],
      occupied: [{ id: "c", state: "uncertain" }],
      rotation: blocked.rotation,
    });
    expect(free.selected).toBe("b");
  });

  it("mantém reservada a tentativa incerta e não cobra esperas passivas ou coordenação", () => {
    const waiting = ["filho", "permissao", "provedor", "monitor", "coordenacao"].map((id) =>
      request(id, "A", 0, false),
    );
    const input = snapshot([...waiting, { ...request("tentativa", "A", 1), kind: "http" }]);
    expect(selectCapacity(input).selected).toBe("tentativa");
    for (const state of ["reserved", "active", "uncertain"] as const) {
      expect(selectCapacity({ ...input, occupied: [{ id: "outra", state }] }).selected).toBeNull();
    }
    expect(selectCapacity(snapshot(waiting)).selected).toBeNull();
  });

  it("limita fila, rotação e contadores independentemente da elegibilidade", () => {
    const queue = Array.from({ length: 1024 }, (_, i) =>
      request(String(i), String(i), Number.MAX_SAFE_INTEGER),
    );
    const result = selectCapacity(snapshot(queue));
    expect(result.rotation.normal).toHaveLength(1024);
    expect(() => selectCapacity(snapshot([...queue, request("extra", "X", 0, false)]))).toThrow(
      "CAPACITY_QUEUE_FULL",
    );
    const origins = queue.map((item) => item.origin);
    expect(() => selectCapacity(snapshot([]), [...origins, "extra"])).toThrow(
      "CAPACITY_STATE_INVALID",
    );
    expect(() =>
      selectCapacity(snapshot([], { normal: origins, priority: ["extra"], streak: 0 })),
    ).toThrow("CAPACITY_STATE_INVALID");
    for (const streak of [-1, 1.5, 3, NaN, Infinity]) {
      expect(() => selectCapacity(snapshot([], { ...empty, streak }))).toThrow(
        "CAPACITY_STATE_INVALID",
      );
    }
  });

  it("recusa estado incoerente com causa constante e sem reproduzir conteúdo", () => {
    const item = request("segredo");
    const input = snapshot([item]);
    const malformed: unknown[] = [
      null,
      {},
      { ...input, queue: null },
      { ...input, rotation: null },
      { ...input, occupied: null },
      { ...input, occupied: [{ id: "1", state: "ativo" }] },
      { ...input, occupied: [{ id: "segredo", state: "active" }] },
      {
        ...input,
        limit: 2,
        occupied: [
          { id: "x", state: "active" },
          { id: "x", state: "reserved" },
        ],
      },
      {
        ...input,
        occupied: [
          { id: "x", state: "active" },
          { id: "y", state: "reserved" },
        ],
      },
      { ...input, queue: [null] },
      snapshot([item, item]),
      snapshot([request("")]),
      snapshot([request("x", "")]),
      snapshot([request(" ".repeat(3))]),
      snapshot([request("x".repeat(129))]),
      snapshot([request("x", "x".repeat(129))]),
      { ...input, queue: [{ ...item, kind: "workflow" }] },
      { ...input, queue: [{ ...item, eligible: "true" }] },
      ...[-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((sequence) =>
        snapshot([{ ...item, sequence }]),
      ),
      ...[
        { normal: ["x", "x"], priority: [] },
        { normal: ["x"], priority: ["x"] },
        { normal: [], priority: [""] },
        { normal: null, priority: [] },
      ].map((value) => ({ ...input, rotation: { ...value, streak: 0 } })),
    ];
    for (const invalid of malformed) {
      expect(() => selectCapacity(invalid as CapacitySnapshot)).toThrow(
        /^CAPACITY_STATE_INVALID$/u,
      );
    }
    for (const limit of [undefined, null, 0, 65]) {
      expect(() => selectCapacity({ ...input, limit } as CapacitySnapshot)).toThrow(
        "CAPACITY_LIMIT_INVALID",
      );
    }
    for (const origins of [["x", "x"], [""], ["x".repeat(129)]]) {
      expect(() => selectCapacity(input, origins)).toThrow("CAPACITY_STATE_INVALID");
    }
  });
});
