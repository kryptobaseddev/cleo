/**
 * `@cleocode/core/sync/merge` (T15187): it stays free of the store, and the
 * golden cases Cleo Nexus also runs keep their results.
 *
 * @task T15187
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { enc } from '../../capture.js';
import {
  applyOp,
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
const golden = JSON.parse(readFileSync(join(HERE, 'golden/merge-vectors.json'), 'utf8')) as {
  readonly ledgerVersion: number;
  readonly merge: readonly GoldenCase[];
  readonly digest: { readonly wire: readonly unknown[]; readonly text: string };
};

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
      'store/sync/merge/engine.ts',
      'store/sync/merge/index.ts',
      'store/sync/merge/rules.ts',
      'store/sync/merge/shared.ts',
      'store/sync/merge/spec.ts',
      'store/sync/merge/sync-catalog.generated.ts',
      'store/sync/merge/sync-catalog.ts',
      'store/sync/merge/types.ts',
      'store/sync/row-digest.ts',
      'store/sync/sealer-values.ts',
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
      exports: Record<string, { import?: string }>;
    };
    const target = pkg.exports['./sync/merge']?.import ?? '';
    expect(target).toBe('./dist/store/sync/merge/shared.js');
    expect(existsSync(join(SRC, target.replace('./dist/', '').replace(/\.js$/, '.ts')))).toBe(true);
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
