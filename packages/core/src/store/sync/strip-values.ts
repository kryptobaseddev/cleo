/**
 * The one rule for values that never leave the device (T16407): the table
 * registry's `strip` columns and JSON parts, used by sync, the vault backup,
 * the pilot export and the row hash.
 *
 * Apart from `sealer-values.ts`, because the merge rules Cleo Nexus shares
 * load that one and must not load the registry.
 *
 * @module store/sync/strip-values
 * @task T16407
 */

import type { ColumnOverride, TableScope } from '@cleocode/contracts';
import { classifyTable } from '../table-classification.js';
import { withoutHomePaths } from './home-paths.js';
import { canonicalJson } from './sealer-values.js';

/** One JSON part a copy leaves out, or carries without its directory. */
export interface StripRule {
  /** Keys to follow; `*` is every key, `[*]` every array element. */
  readonly steps: readonly string[];
  /** Only an absolute path is changed, to its last segment. */
  readonly absoluteOnly: boolean;
  /** Every home directory in the text is changed to `~` (T16413). */
  readonly homePaths?: true;
}

/** A table's stripped columns: the JSON parts of each, or null for the whole column. */
export type StripRules = ReadonlyMap<string, readonly StripRule[] | null>;

/**
 * The steps of a registry JSONPath: `$` followed by `.name`, `.*` and `[*]`.
 * `$` alone is the whole text, which need not be JSON.
 *
 * @throws {Error} On any other syntax, or a removed part that is not a named key.
 */
function stripRule(o: ColumnOverride, jsonPath: string): StripRule {
  const steps = [...jsonPath.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*|\*)|(\[\*\])/g)];
  const last = steps.at(-1)?.[1] ?? '';
  const absoluteOnly = o.absoluteOnly === true;
  if (jsonPath === '$' && (absoluteOnly || o.homePaths)) {
    return { steps: [], absoluteOnly, ...(o.homePaths ? { homePaths: true } : {}) };
  }
  if (
    o.homePaths ||
    `$${steps.map((s) => s[0]).join('')}` !== jsonPath ||
    steps.length === 0 ||
    (!absoluteOnly && (last === '' || last === '*'))
  ) {
    // @sync-invariant none:input-shape a registry path this build cannot follow is refused before any row is read
    throw new Error(`table registry: unsupported strip path ${o.column} ${jsonPath}`);
  }
  return { steps: steps.map((s) => s[1] ?? '[*]'), absoluteOnly };
}

const stripRuleCache = new Map<string, StripRules | undefined>();

/**
 * The columns and JSON parts of `table` that never leave the device.
 *
 * @param scope - The store's scope.
 * @param table - Physical table name.
 * @returns The rules, or undefined when every value of the table may travel.
 */
export function stripRulesOf(scope: TableScope, table: string): StripRules | undefined {
  const key = `${scope}\u0000${table}`;
  if (stripRuleCache.has(key)) return stripRuleCache.get(key);
  const known = classifyTable(scope, table);
  const rules = new Map<string, StripRule[] | null>();
  for (const o of known.kind === 'entry' ? (known.entry.columns ?? []) : []) {
    if (o.class !== 'strip') continue;
    const parts = rules.get(o.column);
    if (o.jsonPath === undefined) rules.set(o.column, null);
    else if (parts) parts.push(stripRule(o, o.jsonPath));
    else if (parts === undefined) rules.set(o.column, [stripRule(o, o.jsonPath)]);
  }
  const out = rules.size > 0 ? rules : undefined;
  stripRuleCache.set(key, out);
  return out;
}

/** An absolute path without its directory: its last segment, or `~` for a home directory or a root. */
function withoutDirectory(value: string): string {
  if (!/^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(value)) return value;
  if (/^(?:\/(?:Users|home)\/[^/]+|\/root|[A-Za-z]:[\\/]Users[\\/][^\\/]+)[\\/]*$/.test(value)) {
    return '~';
  }
  const last = value.split(/[\\/]+/).findLast((s) => s !== '');
  return last === undefined || /^[A-Za-z]:$/.test(last) ? '~' : last;
}

/** The rules that go on below `key`, one step shorter. The rule for home directories covers all below. */
function below(rules: readonly StripRule[], key: string | null): StripRule[] {
  return rules
    .filter(
      (r) =>
        r.homePaths ||
        (key === null ? r.steps[0] === '[*]' : r.steps[0] === '*' || r.steps[0] === key),
    )
    .map((r) => ({ ...r, steps: r.steps.slice(1) }));
}

/** `node` as it may leave the device; the same object when nothing changes. */
function stripNode(node: unknown, rules: readonly StripRule[]): unknown {
  if (rules.length === 0) return node;
  if (typeof node === 'string') {
    return rules.some((r) => r.steps.length === 0) ? withoutDirectory(node) : node;
  }
  if (node === null || typeof node !== 'object') return node;
  let changed = false;
  if (Array.isArray(node)) {
    const next = below(rules, null);
    const out = node.map((v: unknown) => {
      const s = stripNode(v, next);
      changed ||= s !== v;
      return s;
    });
    return changed ? out : node;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    const next = below(rules, k);
    if (next.some((r) => r.steps.length === 0 && !r.absoluteOnly)) {
      changed = true;
      continue;
    }
    out[k] = stripNode(v, next);
    changed ||= out[k] !== v;
  }
  return changed ? out : node;
}

/** `text` parsed, or undefined when it is not JSON. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A value inside JSON text, with the place where it is written. */
interface JsonPart {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly value: unknown;
  /** The elements of an array. */
  readonly items?: readonly JsonPart[];
  /** The members of an object, by key; the last one of a key counts, as in `JSON.parse`. */
  readonly members?: ReadonlyMap<string, { readonly key: JsonPart; readonly part: JsonPart }>;
}

/** `text` as {@link JsonPart}, or undefined when it is not JSON. */
function jsonPart(text: string): JsonPart | undefined {
  // Checked once here, so that the walk below meets valid JSON only.
  if (parsed(text) === undefined) return undefined;
  let at = 0;
  const space = (): void => {
    while (/[ \t\n\r]/.test(text[at] ?? '')) at += 1;
  };
  const leaf = (): JsonPart => {
    const start = at;
    if (text[at] === '"') {
      for (at += 1; text[at] !== '"'; ) at += text[at] === '\\' ? 2 : 1;
      at += 1;
    } else {
      while (/[^\s,\]}]/.test(text[at] ?? '')) at += 1;
    }
    const own = text.slice(start, at);
    return { start, end: at, text: own, value: JSON.parse(own) };
  };
  const walk = (): JsonPart => {
    space();
    const start = at;
    const open = text[at];
    if (open !== '[' && open !== '{') return leaf();
    const items: JsonPart[] = [];
    const members = new Map<string, { key: JsonPart; part: JsonPart }>();
    at += 1;
    for (space(); text[at] !== ']' && text[at] !== '}'; space()) {
      if (text[at] === ',') {
        at += 1;
        space();
      }
      if (open === '[') {
        items.push(walk());
        continue;
      }
      const key = leaf();
      space();
      at += 1; // the colon
      const part = walk();
      // A repeated key moves to its last place: edits go in the order of the text.
      members.delete(String(key.value));
      members.set(String(key.value), { key, part });
    }
    at += 1;
    const place = { start, end: at, text: text.slice(start, at) };
    return open === '['
      ? { ...place, value: items.map((i) => i.value), items }
      : {
          ...place,
          value: Object.fromEntries([...members].map(([k, m]) => [k, m.part.value])),
          members,
        };
  };
  return walk();
}

/** A replacement in a text. */
interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * The edits that give the text of `shared` the values `local` holds for the
 * parts it left out; all other text stays as it was received. A part
 * comes back only where everything around it is the same: a list element or an
 * object that differs is another device's own, so its paths are not this
 * device's.
 */
function graft(
  shared: JsonPart,
  local: JsonPart,
  rules: readonly StripRule[],
  edits: TextEdit[],
): void {
  if (rules.length === 0) return;
  const home = rules.some((r) => r.homePaths);
  const mineShared = (v: unknown, parts: readonly StripRule[]): string => {
    const others = home ? parts.filter((r) => !r.homePaths) : parts;
    const text = canonicalJson(stripNode(v, others));
    return home ? canonicalJson(JSON.parse(withoutHomePaths(text))) : text;
  };
  const wanted = canonicalJson(shared.value);
  const same = mineShared(local.value, rules) === wanted;
  if (same && canonicalJson(local.value) === wanted) return;
  if (
    same &&
    ((!local.items && !local.members) || sharedValue(rules, local.text) === shared.text)
  ) {
    edits.push({ start: shared.start, end: shared.end, text: local.text });
    return;
  }
  if (shared.items && local.items) {
    const next = below(rules, null);
    const mine = new Map<string, JsonPart[]>();
    for (const item of local.items) {
      const key = mineShared(item.value, next);
      const alike = mine.get(key);
      if (alike) alike.push(item);
      else mine.set(key, [item]);
    }
    for (const item of shared.items) {
      const own = mine.get(canonicalJson(item.value))?.shift();
      if (own) graft(item, own, next, edits);
    }
    return;
  }
  if (!shared.members || !local.members) return;
  const isPart = (r: StripRule): boolean => r.steps.length === 0 && !r.homePaths;
  const mine = new Map(
    [...local.members].map(([k, m]) => [home ? withoutHomePaths(k) : k, m] as const),
  );
  for (const [k, { key, part }] of shared.members) {
    const own = mine.get(k);
    if (own === undefined) continue;
    if (own.key.value !== k) edits.push({ start: key.start, end: key.end, text: own.key.text });
    const next = below(rules, k);
    // A part itself is never taken into an object that differs.
    if (same || !next.some(isPart)) graft(part, own.part, next, edits);
  }
  if (!same) return;
  const left = [...local.members].filter(([k]) =>
    below(rules, k).some((r) => isPart(r) && !r.absoluteOnly),
  );
  if (left.length === 0) return;
  const text = left.map(([, m]) => `${m.key.text}:${m.part.text}`).join(',');
  const end = shared.end - 1;
  edits.push({ start: end, end, text: shared.members.size > 0 ? `,${text}` : text });
}

/**
 * A column value as it may leave the device. A value without such a part is
 * returned as is.
 *
 * @param rules - The column's rules ({@link stripRulesOf}); null and undefined change nothing.
 * @param value - The value.
 * @returns The value to share.
 */
export function sharedValue<V>(
  rules: readonly StripRule[] | null | undefined,
  value: V,
): V | string {
  if (!rules || typeof value !== 'string') return value;
  const home = rules.some((r) => r.homePaths);
  const parts = home ? rules.filter((r) => !r.homePaths) : rules;
  let text: string = value;
  if (parts.length > 0) {
    // Text that is no JSON is itself the part `$` names.
    const node = parsed(value) ?? value;
    const out = stripNode(node, parts);
    if (out !== node) text = node === value ? String(out) : JSON.stringify(out);
  }
  return home ? withoutHomePaths(text) : text;
}

/**
 * A received value with this device's own values for the parts that never
 * travel ({@link sharedValue}), so that receiving never removes them. The
 * rest is stored as it was received, numbers and spaces included.
 *
 * @param rules - The column's rules.
 * @param value - The received value.
 * @param local - The value this device holds.
 * @returns The value to store: `local` itself when both share the same.
 */
export function localizedValue<V>(
  rules: readonly StripRule[] | null | undefined,
  value: V,
  local: unknown,
): V | string {
  if (!rules || typeof value !== 'string' || typeof local !== 'string') return value;
  if (sharedValue(rules, local) === value) return local;
  const shared = jsonPart(value);
  const mine = jsonPart(local);
  if (shared === undefined || mine === undefined) return value;
  const edits: TextEdit[] = [];
  graft(shared, mine, rules, edits);
  let out: string = value;
  // From the end, so that the places before an edit still hold.
  for (const e of edits.reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** An op's column values, before and after. */
interface OpValues<V> {
  readonly a?: Readonly<Record<string, V>>;
  readonly b?: Readonly<Record<string, V>>;
}

/** `values` through `one`; a column it answers undefined for is left out. */
function mapValues<V>(
  values: Readonly<Record<string, V>>,
  one: (column: string, value: V) => V | string | undefined,
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [c, v] of Object.entries(values)) {
    const next = one(c, v);
    if (next !== undefined) out[c] = next as V;
  }
  return out;
}

/**
 * An op as it may leave the device: without its table's stripped columns, and
 * without the stripped JSON parts of the others.
 *
 * @param op - The op.
 * @param rules - Its table's rules.
 * @returns The op to share; the same object when the table has no rules.
 */
export function sharedOp<
  V,
  T extends OpValues<V> & { readonly fh?: Readonly<Record<string, string>> },
>(op: T, rules: StripRules | undefined): T {
  if (!rules) return op;
  const values = (r: Readonly<Record<string, V>>) =>
    mapValues(r, (c, v) => (rules.get(c) === null ? undefined : sharedValue(rules.get(c), v)));
  return {
    ...op,
    ...(op.a ? { a: values(op.a) } : {}),
    ...(op.b ? { b: values(op.b) } : {}),
    ...(op.fh ? { fh: mapValues(op.fh, (c, v) => (rules.get(c) === null ? undefined : v)) } : {}),
  };
}

/**
 * A received op whose JSON values hold this device's own parts
 * ({@link localizedValue}).
 *
 * @param op - The received op.
 * @param rules - Its table's rules.
 * @param local - This device's value of a column.
 * @returns The op to apply; the same object when the table has no rules.
 */
export function localizedOp<V, T extends OpValues<V>>(
  op: T,
  rules: StripRules | undefined,
  local: (column: string) => unknown,
): T {
  if (!rules) return op;
  const values = (r: Readonly<Record<string, V>>) =>
    mapValues(r, (c, v) => localizedValue(rules.get(c), v, local(c)));
  return {
    ...op,
    ...(op.a ? { a: values(op.a) } : {}),
    ...(op.b ? { b: values(op.b) } : {}),
  };
}

/**
 * An own op back from the stream with every value it was sealed with, the
 * ones that never travelled included.
 *
 * @param op - The echo.
 * @param rules - Its table's rules.
 * @param sealed - The op as this device sealed it.
 * @returns The op as sealed, with what the echo changed.
 */
export function ownOp<V, T extends OpValues<V>>(
  op: T,
  rules: StripRules | undefined,
  sealed: OpValues<V>,
): T {
  if (!rules) return op;
  const values = (echo: Readonly<Record<string, V>>, was: Readonly<Record<string, V>> = {}) => ({
    ...Object.fromEntries(Object.entries(was).filter(([c]) => rules.get(c) === null)),
    ...mapValues(echo, (c, v) => localizedValue(rules.get(c), v, was[c])),
  });
  return {
    ...op,
    ...(op.a ? { a: values(op.a, sealed.a) } : {}),
    ...(op.b ? { b: values(op.b, sealed.b) } : {}),
  };
}
