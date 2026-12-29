/**
 * Wire values and canonical JSON for the journal (spec §2.6). Shared by the
 * sealer and netting (S3a, S3b).
 *
 * Also the one rule for values that never leave the device (T16407): the
 * registry's `strip` columns and JSON parts, used by sync, the vault backup,
 * the pilot export and the row hash.
 *
 * @module store/sync/sealer-values
 * @task T12984
 */

import type { ColumnOverride, TableScope } from '@cleocode/contracts';
import { classifyTable } from '../table-classification.js';

/** A typed wire value (§2.6): canonical JSON with typed escapes. */
export type WireValue =
  | string
  | number
  | null
  | { readonly $i: string }
  | { readonly $r: string }
  | { readonly $b: string };

/**
 * Decode one `enc()` text (SQLite `quote()`, or `r<%!.17g>` for REAL) to a
 * typed wire value.
 *
 * @example
 * ```ts
 * decodeEnc("'it''s'");          // "it's"
 * decodeEnc('42');               // 42
 * decodeEnc('9007199254740993'); // { $i: '9007199254740993' }
 * decodeEnc('r0.10000000000000001'); // { $r: '0.10000000000000001' }
 * decodeEnc("X'00FF'");          // { $b: 'AP8=' }
 * decodeEnc('NULL');             // null
 * ```
 * @throws {Error} on text no `enc()` can produce.
 */
export function decodeEnc(text: string): WireValue {
  if (text === 'NULL') return null;
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('r')) return { $r: text.slice(1) };
  if (/^[Xx]'[0-9A-Fa-f]*'$/.test(text)) {
    return { $b: Buffer.from(text.slice(2, -1), 'hex').toString('base64') };
  }
  if (/^-?\d+$/.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : { $i: text };
  }
  // @sync-invariant none:input-shape a malformed capture value is refused while decoding; callers quarantine it
  throw new Error(`sealer: not an enc() value: ${text.slice(0, 40)}`);
}

/** Canonical JSON: keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

// ---------------------------------------------------------------------------
// Values that never leave the device (T16407)
// ---------------------------------------------------------------------------

/** One JSON part a copy leaves out, or carries without its directory. */
export interface StripRule {
  /** Keys to follow; `*` is every key, `[*]` every array element. */
  readonly steps: readonly string[];
  /** Only an absolute path is changed, to its last segment. */
  readonly absoluteOnly: boolean;
}

/** A table's stripped columns: the JSON parts of each, or null for the whole column. */
export type StripRules = ReadonlyMap<string, readonly StripRule[] | null>;

/**
 * The steps of a registry JSONPath: `$` followed by `.name`, `.*` and `[*]`.
 *
 * @throws {Error} On any other syntax, or a removed part that is not a named key.
 */
function stripRule(o: ColumnOverride, jsonPath: string): StripRule {
  const steps = [...jsonPath.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*|\*)|(\[\*\])/g)];
  const last = steps.at(-1)?.[1] ?? '';
  const absoluteOnly = o.absoluteOnly === true;
  if (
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

/** The rules that go on below `key`, one step shorter. */
function below(rules: readonly StripRule[], key: string | null): StripRule[] {
  return rules
    .filter((r) => (key === null ? r.steps[0] === '[*]' : r.steps[0] === '*' || r.steps[0] === key))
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

/**
 * `shared` with the values `local` holds for the parts it left out. A part
 * comes back only where everything around it is the same: a list element or an
 * object that differs is another device's own, so its paths are not this
 * device's.
 */
function graftNode(shared: unknown, local: unknown, rules: readonly StripRule[]): unknown {
  if (rules.length === 0) return shared;
  if (canonicalJson(stripNode(local, rules)) === canonicalJson(shared)) return local;
  if (Array.isArray(shared) && Array.isArray(local)) {
    const next = below(rules, null);
    const mine = new Map<string, unknown[]>();
    for (const v of local as unknown[]) {
      const key = canonicalJson(stripNode(v, next));
      const same = mine.get(key);
      if (same) same.push(v);
      else mine.set(key, [v]);
    }
    return shared.map((v: unknown) => mine.get(canonicalJson(v))?.shift() ?? v);
  }
  if (
    shared === null ||
    local === null ||
    typeof shared !== 'object' ||
    typeof local !== 'object' ||
    Array.isArray(shared) ||
    Array.isArray(local)
  ) {
    return shared;
  }
  const mine = new Map(Object.entries(local));
  return Object.fromEntries(
    Object.entries(shared).map(([k, v]) => {
      const next = below(rules, k);
      // A part itself is never taken into an object that differs.
      const whole = next.some((r) => r.steps.length === 0);
      return [k, whole || !mine.has(k) ? v : graftNode(v, mine.get(k), next)];
    }),
  );
}

/** `text` parsed, or undefined when it is not JSON. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A column value as it may leave the device. A value without such a part, or
 * that is not JSON text, is returned as is.
 *
 * @param rules - The column's rules ({@link stripRulesOf}); null and undefined change nothing.
 * @param value - The value.
 * @returns The value to share.
 */
export function sharedValue<V>(rules: readonly StripRule[] | null | undefined, value: V): V | string {
  if (!rules || typeof value !== 'string') return value;
  const node = parsed(value);
  const out = stripNode(node, rules);
  return out === node ? value : JSON.stringify(out);
}

/**
 * A received value with this device's own values for the parts that never
 * travel ({@link sharedValue}), so that receiving never removes them.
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
  const shared = parsed(value);
  const mine = parsed(local);
  if (shared === undefined || mine === undefined) return value;
  return JSON.stringify(graftNode(shared, mine, rules));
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
