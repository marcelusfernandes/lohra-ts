type Fields = Readonly<Record<string, unknown>>;
type Match = (actual: unknown) => boolean;
export type PreparedDeliveryChecks = readonly Readonly<{
  node: string;
  field: string;
  matches: Match;
}>[];

const MAX_CHECKS = 16;
const MAX_ROWS = 4096;
const MAX_LABELS = 128;
const COMMON = ["op", "node", "field", "input"];

function record(value: unknown): value is Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Only own JSON data. Missing keys, sparse arrays and accessors are not inputs.
function own(object: object, key: string | number): unknown {
  const entry = Object.getOwnPropertyDescriptor(object, key);
  return entry?.enumerable && Object.hasOwn(entry, "value") ? entry.value : undefined;
}

function safe(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,64}$/u.test(value) &&
    value !== "prototype" &&
    !(value in Object.prototype)
  );
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function only(rule: Fields, ...extra: string[]): boolean {
  return Reflect.ownKeys(rule).every(
    (key) =>
      typeof key === "string" &&
      (COMMON.includes(key) || extra.includes(key)) &&
      own(rule, key) !== undefined,
  );
}

function sorted(ids: number[]): readonly number[] {
  return ids.sort((left, right) => left - right);
}

function sameList(actual: unknown, expected: readonly number[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((value, i) => own(actual, i) === value)
  );
}

function filteredIds(
  rows: readonly Fields[],
  ids: readonly number[],
  by: string,
  contains: string,
): Match | null {
  const result: number[] = [];
  for (const [i, id] of ids.entries()) {
    const row = rows[i];
    if (!row) return null;
    const labels = own(row, by);
    if (!Array.isArray(labels) || labels.length > MAX_LABELS) return null;
    let include = false;
    for (let j = 0; j < labels.length; j++) {
      const item = own(labels, j);
      if (!label(item)) return null;
      if (item === contains) include = true;
    }
    if (include) result.push(id);
  }
  sorted(result);
  return (actual) => sameList(actual, result);
}

function groupedIds(
  rows: readonly Fields[],
  ids: readonly number[],
  by: string,
  missing: unknown,
): Match | null {
  if (missing !== undefined && !safe(missing)) return null;
  const groups = new Map<string, { source: unknown; ids: number[] }>();
  for (const [i, id] of ids.entries()) {
    const row = rows[i];
    if (!row) return null;
    const source = own(row, by);
    const key = source === null ? missing : integer(source) ? String(source) : source;
    if (!safe(key)) return null;
    // JSON keys must distinguish e.g. 13 from "13", and null from a real label.
    const group = groups.get(key);
    if (!group) groups.set(key, { source, ids: [id] });
    else if (group.source !== source) return null;
    else group.ids.push(id);
  }
  for (const group of groups.values()) sorted(group.ids);
  return (actual) => {
    if (!record(actual) || Reflect.ownKeys(actual).length !== groups.size) return false;
    for (const [key, group] of groups) if (!sameList(own(actual, key), group.ids)) return false;
    return true;
  };
}

function expectation(rule: Fields, rows: readonly Fields[]): Match | null {
  const op = own(rule, "op");
  if (op === "count") {
    const count = rows.length;
    return only(rule) ? (value) => value === count : null;
  }
  const by = own(rule, "by");
  if (!safe(by)) return null;
  if (op === "sum") {
    if (!only(rule, "by")) return null;
    let total = 0;
    for (const row of rows) {
      const value = own(row, by);
      if (!integer(value) || !integer(total + value)) return null;
      total += value;
    }
    return (value) => value === total;
  }
  const id = own(rule, "id");
  if (!safe(id)) return null;
  const ids = rows.map((row) => own(row, id));
  if (!ids.every(integer) || new Set(ids).size !== rows.length) return null;
  if (op === "group_ids" && only(rule, "id", "by", "missing"))
    return groupedIds(rows, ids, by, own(rule, "missing"));
  const contains = own(rule, "contains");
  if (op === "filter_ids" && only(rule, "id", "by", "contains") && label(contains))
    return filteredIds(rows, ids, by, contains);
  return null;
}

/** Snapshot the requested facts before any producer runs. No caller-owned arrays
 * or records are used for comparisons after this step. */
export function prepareDeliveryChecks(
  raw: unknown,
  args: Fields,
  hasNode: (node: string) => boolean,
): PreparedDeliveryChecks | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_CHECKS || !record(args)) return null;
  const plan: PreparedDeliveryChecks[number][] = [];
  for (let i = 0; i < raw.length; i++) {
    const rule = own(raw, i);
    if (!record(rule)) return null;
    const node = own(rule, "node");
    const field = own(rule, "field");
    const input = own(rule, "input");
    if (!safe(node) || !safe(field) || !safe(input) || !hasNode(node)) return null;
    if (plan.some((check) => check.node === node && check.field === field)) return null;
    const source = own(args, input);
    if (!Array.isArray(source) || !source.length || source.length > MAX_ROWS) return null;
    const rows: Fields[] = [];
    for (let j = 0; j < source.length; j++) {
      const row = own(source, j);
      if (!record(row)) return null;
      rows.push(row);
    }
    const matches = expectation(rule, rows);
    if (!matches) return null;
    plan.push(Object.freeze({ node, field, matches }));
  }
  return Object.freeze(plan);
}

/** No expected or observed values enter faults or logs. */
export function verifyDeliveryChecks(plan: PreparedDeliveryChecks, outputs: Fields): string | null {
  if (!plan.length || plan.length > MAX_CHECKS || !record(outputs))
    return "invalid checks or outputs";
  for (const [i, check] of plan.entries()) {
    const output = own(outputs, check.node);
    if (!record(output) || !check.matches(own(output, check.field)))
      return "check " + String(i) + " mismatch";
  }
  return null;
}
