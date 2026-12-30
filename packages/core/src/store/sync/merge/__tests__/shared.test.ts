/**
 * `@cleocode/core/sync/merge` (T15187): it stays free of the store, and the
 * golden cases Cleo Nexus also runs keep their results.
 *
 * @task T15187
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { enc } from '../../capture.js';
import { fieldHlcsOf } from '../../row-meta.js';
import {
  applyOp,
  checksumText,
  decodeEnc,
  digestCell,
  digestCellOfWire,
  implementedMergeRuleIds,
  LEDGER_TXN_VERSION,
  LedgerOp,
  LedgerWireValue,
  mergeSpecFor,
  type OpOutcome,
  type RowState,
  rowDigestText,
  SYNC_MERGE_RULES,
  type SyncRow,
  syncCatalogTable,
  syncRowClass,
  syncRowMergeText,
  syncRowOf,
  syncRowValuesText,
  UNSEEN_ROW,
} from '../shared.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../../../..');

interface GoldenCase {
  readonly name: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly steps: ReadonlyArray<{ readonly actorOp: string | null; readonly op: unknown }>;
  readonly outcomes: ReadonlyArray<{
    readonly status: OpOutcome['status'];
    readonly effect: OpOutcome['effect'];
    readonly conflicts: ReadonlyArray<readonly [string, string | null, string]>;
  }>;
  readonly row: RowState;
}
/** A digest's text and the SHA-256 both sides store. */
interface GoldenText {
  readonly text: string;
  readonly sha256: string;
}
const VECTORS = join(SRC, '../schemas/sync-merge-vectors.json');
const golden = JSON.parse(readFileSync(VECTORS, 'utf8')) as {
  readonly ledgerVersion: number;
  readonly merge: readonly GoldenCase[];
  readonly digest: { readonly wire: readonly unknown[]; readonly text: string };
  readonly rows: ReadonlyArray<{
    readonly name: string;
    readonly columns: readonly string[];
    readonly state: RowState;
    readonly row: SyncRow;
    readonly values: GoldenText;
    readonly merge: GoldenText;
  }>;
  readonly tables: ReadonlyArray<{
    readonly name: string;
    readonly rows: ReadonlyArray<SyncRow & { readonly uid: string }>;
    readonly count: number;
    readonly values: GoldenText;
    readonly merge: GoldenText;
  }>;
  readonly routing: ReadonlyArray<{
    readonly name: string;
    readonly scope: 'project' | 'global';
    readonly table: string;
    readonly change: Readonly<Record<string, unknown>>;
    readonly stored: Readonly<Record<string, unknown>> | null;
    readonly class: string | null;
  }>;
  readonly checksums: ReadonlyArray<
    GoldenText & {
      readonly name: string;
      readonly entries: ReadonlyArray<{ readonly key: string; readonly value: string }>;
    }
  >;
};
const hashed = (text: string): GoldenText => ({
  text,
  sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
});

/** The source file of a workspace module the build inlines, or null for another package. */
function workspaceSource(spec: string): string | null {
  const [, pkg, sub = 'index'] =
    /^@cleocode\/(utils|contracts)(?:\/(.+?)(?:\.js)?)?$/.exec(spec) ?? [];
  if (pkg === undefined) return null;
  const base = resolve(SRC, '../..', pkg, 'src', sub);
  return existsSync(`${base}.ts`) ? `${base}.ts` : join(base, 'index.ts');
}

/** Every module `file` loads at run time: workspace sources it reaches, and package names. */
function importsOf(file: string, files = new Set<string>(), packages = new Set<string>()) {
  if (files.has(file)) return { files, packages };
  files.add(file);
  const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const from = /^\s*(?:import|export)\s+(?!type\s)(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
  const lazy = /\b(?:import|require)\(\s*['"]([^'"]+)['"]/g;
  for (const [, spec = ''] of [...text.matchAll(from), ...text.matchAll(lazy)]) {
    const source = spec.startsWith('.')
      ? resolve(dirname(file), spec.replace(/\.js$/, '.ts'))
      : workspaceSource(spec);
    if (!spec.startsWith('.')) packages.add(spec);
    if (source !== null) importsOf(source, files, packages);
  }
  return { files, packages };
}

describe('@cleocode/core/sync/merge', () => {
  it('loads no store, Drizzle, node: module or package barrel', () => {
    const { files, packages } = importsOf(join(SRC, 'store/sync/merge/shared.ts'));
    expect([...files].map((f) => relative(SRC, f)).sort()).toEqual([
      '../../contracts/src/cloud/ids.ts',
      '../../contracts/src/ledger/index.ts',
      '../../contracts/src/ledger/version.ts',
      '../../contracts/src/status-registry.ts',
      '../../contracts/src/sync-schema.ts',
      '../../utils/src/format-bytes.ts',
      '../../utils/src/index.ts',
      '../../utils/src/redact.ts',
      'lifecycle/stages.ts',
      'store/schema/column-transforms.ts',
      'store/sync/hlc.ts',
      'store/sync/home-paths.ts',
      'store/sync/merge/engine.ts',
      'store/sync/merge/index.ts',
      'store/sync/merge/rules.ts',
      'store/sync/merge/shared.ts',
      'store/sync/merge/sync-catalog.generated.ts',
      'store/sync/merge/sync-catalog.ts',
      'store/sync/merge/types.ts',
      'store/sync/row-digest.ts',
      'store/sync/sealer-values.ts',
      'store/sync/sync-row.ts',
    ]);
    // utils is private: the core build inlines it.
    expect([...packages].sort()).toEqual([
      '@cleocode/contracts/ledger',
      '@cleocode/contracts/ledger/version.js',
      '@cleocode/contracts/status-registry.js',
      '@cleocode/contracts/sync-schema.js',
      '@cleocode/utils',
      'zod',
    ]);
    // Ways to load a module that the patterns above cannot follow.
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect(text, relative(SRC, f)).not.toMatch(
        /createRequire|getBuiltinModule|import\(\s*[^'"\s)]/,
      );
    }
  });

  it('is exported by package.json from a file the build emits', () => {
    const pkg = JSON.parse(readFileSync(join(SRC, '../package.json'), 'utf8')) as {
      exports: Record<string, string | { import?: string }>;
    };
    const merge = pkg.exports['./sync/merge'];
    const target = typeof merge === 'object' ? (merge.import ?? '') : '';
    expect(target).toBe('./dist/store/sync/merge/shared.js');
    expect(existsSync(join(SRC, target.replace('./dist/', '').replace(/\.js$/, '.ts')))).toBe(true);
    const vectors = pkg.exports['./sync/merge/vectors.json'];
    expect(vectors).toBe('./schemas/sync-merge-vectors.json');
    expect(join(SRC, '..', String(vectors))).toBe(VECTORS);
  });

  it('has golden cases for every row op kind and every typed rule', () => {
    expect(golden.ledgerVersion).toBe(LEDGER_TXN_VERSION);
    const kinds = golden.merge.flatMap((c) => c.steps.map((s) => LedgerOp.parse(s.op).o));
    expect([...new Set(kinds)].sort()).toEqual(['D', 'I', 'U']);
    const rules = golden.merge.flatMap((c) => {
      const set = SYNC_MERGE_RULES[c.table];
      return [...Object.values(set?.rules ?? {}).map((r) => r.id), set?.immutable ?? ''];
    });
    expect(implementedMergeRuleIds().filter((id) => !rules.includes(id))).toEqual([]);
  });

  it.each(golden.merge.map((c) => [c.name, c] as const))('merges: %s', (_name, c) => {
    let row: RowState = UNSEEN_ROW;
    const outcomes = c.steps.map((s) => {
      const out = applyOp(row, LedgerOp.parse(s.op), {
        table: mergeSpecFor(c.table, c.columns),
        actorOp: s.actorOp,
      });
      row = out.next;
      return {
        status: out.status,
        effect: out.effect,
        conflicts: out.conflicts.map((x) => [x.kind, x.rule ?? null, x.resolution]),
      };
    });
    expect(outcomes).toEqual(c.outcomes);
    expect(row).toEqual(c.row);
  });

  it.each(golden.rows.map((c) => [c.name, c] as const))('digests: %s', (_name, c) => {
    const row = syncRowOf(c.state, new Set(c.columns), c.row);
    expect(row).toEqual(c.row);
    expect(hashed(syncRowValuesText(row.data))).toEqual(c.values);
    expect(hashed(syncRowMergeText(row))).toEqual(c.merge);
  });

  it.each(golden.routing.map((c) => [c.name, c] as const))('class of a row: %s', (_name, c) => {
    const table = syncCatalogTable(c.scope, c.table);
    if (table?.sync !== 'rows') throw new Error(`${c.table} sends no rows`);
    expect(syncRowClass(table, c.change, c.stored) ?? null).toBe(c.class);
  });

  it.each(golden.checksums.map((c) => [c.name, c] as const))('checksum: %s', (_name, c) => {
    expect(hashed(checksumText(c.entries))).toEqual({ text: c.text, sha256: c.sha256 });
  });

  it.each(golden.tables.map((c) => [c.name, c] as const))('table: %s', (_name, c) => {
    const live = c.rows.filter((r) => !r.deleted);
    expect(live).toHaveLength(c.count);
    const values = live.map((r) => ({
      key: r.uid,
      value: hashed(syncRowValuesText(r.data)).sha256,
    }));
    const merge = c.rows.map((r) => ({ key: r.uid, value: hashed(syncRowMergeText(r)).sha256 }));
    expect(hashed(checksumText(values))).toEqual(c.values);
    expect(hashed(checksumText(merge))).toEqual(c.merge);
  });

  it('takes the row clock from the fields, not from the stored row', () => {
    // The store after a held edit went out with its old clock: the row clock is newer than every field.
    const at = (n: number) => `170000000000${n}-000000-11111111-1111-4111-8111-111111111111`;
    const clocks = fieldHlcsOf(
      { columns: ['uid', 'title', 'status'], identity: ['uid'] },
      {
        hlc: at(9),
        fhlc: JSON.stringify({ title: at(1), status: at(2) }),
        version: 1,
        deleted: 0,
        key_json: null,
        chash: null,
        bfp: null,
      },
    );
    const fields = Object.fromEntries(
      Object.entries(clocks).map(([c, hlc]) => [c, { value: 'x', hlc }]),
    );
    const columns = new Set(['title', 'status']);
    const id = { birthFp: null, movedTo: null };
    expect(syncRowOf({ live: true, tombstone: null, fields }, columns, id).hlc).toBe(at(2));
    expect(syncRowOf(UNSEEN_ROW, columns, id).hlc).toBe('');
  });

  it('decodes a re-key op, which the field merge refuses', () => {
    const { h } = LedgerOp.parse(golden.merge[0]?.steps[0]?.op);
    const op = LedgerOp.parse({ t: 'tasks_tasks', u: 'a', o: 'K', h, nu: 'b' });
    expect(op).toMatchObject({ u: 'a', nu: 'b' });
    const table = mergeSpecFor('tasks_tasks', ['title']);
    expect(() => applyOp(UNSEEN_ROW, op, { table })).toThrow(/re-key/);
  });

  it('spells a stored value the same through capture and wire as from SQLite', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE v (x)');
      const add = db.prepare('INSERT INTO v VALUES (?)');
      const values = [null, 'it’s "x"', 42n, -7n, 9007199254740993n, -9223372036854775808n];
      const reals = [0.1, 5, 1e300, -0, 5e-324, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
      for (const v of [...values, ...reals, Number.NaN, new Uint8Array([0, 255])]) add.run(v);
      const read = db.prepare(`SELECT x, ${enc('x')} AS wire FROM v ORDER BY rowid`);
      read.setReadBigInts(true);
      const rows = read.all() as Array<{ x: unknown; wire: string }>;
      expect(rows).toHaveLength(15);
      expect(rowDigestText(rows.map((r) => digestCellOfWire(decodeEnc(r.wire))))).toBe(
        rowDigestText(rows.map((r) => digestCell(r.x))),
      );
    } finally {
      db.close();
    }
  });

  it('keeps the digest text of the golden wire values', () => {
    const wire = golden.digest.wire.map((v) => LedgerWireValue.parse(v));
    expect(rowDigestText(wire.map(digestCellOfWire))).toBe(golden.digest.text);
    // Spellings the sealer does not write still give what SQLite would store.
    expect([2 ** 60, { $i: '007' }, { $r: 'NaN' }].map(digestCellOfWire)).toEqual([
      { i: '1152921504606846976' },
      { i: '7' },
      null,
    ]);
  });
});
