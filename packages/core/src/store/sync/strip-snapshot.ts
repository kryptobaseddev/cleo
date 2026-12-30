/**
 * The strip rule on a vault snapshot (T16407): the JSON parts that never leave
 * the device ({@link stripRulesOf}) are taken out of the staged copy, never of
 * the live store. The whole columns are cleared by `clearSnapshotColumns`.
 *
 * @module store/sync/strip-snapshot
 * @task T16407
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp, LedgerTxn } from '@cleocode/contracts/ledger';
import { inSnapshotWriteBracket } from '../portable-bundle-scan.js';
import { openNativeDatabase } from '../sqlite-native.js';
import { getTableRegistry } from '../table-classification.js';
import { HOME_PATH_WORDS } from './home-paths.js';
import { hasTable } from './schema.js';
import { chashBaselineSnapshot, rebaselineChash } from './sealer.js';
import { sharedOp, sharedValue, stripRulesOf } from './strip-values.js';
import { withStagedTextWritable } from './trigger-classes.js';

const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Rewrite one text column row by row; returns the rows changed. */
function rewriteColumn(
  db: DatabaseSync,
  at: { readonly table: string; readonly key: readonly string[]; readonly column: string },
  next: (text: string, table: string) => string,
  by: 'tbl' | null = null,
  words: readonly string[] = [],
): number {
  const known = db
    .prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?')
    .get(at.table, at.column);
  if (known === undefined) return 0;
  const [t, c] = [q(at.table), q(at.column)];
  const where = at.key.map((k) => `${q(k)} = ?`).join(' AND ');
  // Only the keys are held: the rows change while they are walked.
  const keys = db
    .prepare(
      `SELECT ${at.key.map((k) => `${q(k)} AS ${q(k)}`).join(', ')} FROM ${t} WHERE ${c} IS NOT NULL${
        words.length > 0 ? ` AND (${words.map(() => `instr(${c}, ?) > 0`).join(' OR ')})` : ''
      }`,
    )
    .all(...words) as Array<Record<string, SQLInputValue>>;
  const read = db.prepare(
    `SELECT ${c} AS v${by ? `, ${q(by)} AS t` : ''} FROM ${t} WHERE ${where}`,
  );
  const put = db.prepare(`UPDATE ${t} SET ${c} = ? WHERE ${where}`);
  let changed = 0;
  for (const row of keys) {
    const key = at.key.map((k) => row[k] ?? null);
    const r = read.get(...key) as { v: SQLInputValue; t?: string };
    if (typeof r.v !== 'string') continue;
    const out = next(r.v, r.t ?? at.table);
    if (out === r.v) continue;
    put.run(out, ...key);
    changed += 1;
  }
  return changed;
}

/**
 * Take the JSON parts and home directories that never leave the device out of a staged snapshot:
 * out of the rows, the sealed ops, the kept conflict values and the waiting
 * received transactions. A row hash from before T16407 is moved to the
 * hash of what the snapshot holds, so a restore reads no row as edited.
 *
 * @param snapshotPath - A snapshot the export owns.
 * @param scope - Which store it is of.
 * @returns How many values changed.
 */
export function stripSnapshot(snapshotPath: string, scope: TableScope): number {
  const db = openNativeDatabase(snapshotPath, { enableWal: false }); // schema-guard-exempt: a staged snapshot copy the export owns; taking values out is DML only
  let changed = 0;
  try {
    const tables = Object.keys(getTableRegistry(scope).tables).filter(
      (t) => stripRulesOf(scope, t) !== undefined && hasTable(db, t),
    );
    const values = (text: string, table: string): string => {
      const op = { a: JSON.parse(text) as Record<string, unknown> };
      return stripRulesOf(scope, table)
        ? JSON.stringify(sharedOp(op, stripRulesOf(scope, table)).a)
        : text;
    };
    db.exec('PRAGMA secure_delete = ON');
    inSnapshotWriteBracket(db, () => {
      const hashes = chashBaselineSnapshot(db, scope, tables);
      for (const table of tables) {
        for (const [column, rules] of stripRulesOf(scope, table) ?? []) {
          if (rules === null) continue;
          changed += withStagedTextWritable(db, () =>
            rewriteColumn(
              db,
              { table, key: ['rowid'], column },
              (text) => sharedValue(rules, text),
              null,
              rules.every((r) => r.homePaths) ? HOME_PATH_WORDS : [],
            ),
          );
        }
      }
      changed += rewriteColumn(
        db,
        { table: '_sync_op', key: ['txn', 'idx'], column: 'body' },
        (text, table) => {
          const rules = stripRulesOf(scope, table);
          return rules ? JSON.stringify(sharedOp(JSON.parse(text) as LedgerOp, rules)) : text;
        },
        'tbl',
      );
      for (const column of ['local_json', 'incoming_json']) {
        changed += rewriteColumn(
          db,
          { table: '_sync_conflict', key: ['id'], column },
          values,
          'tbl',
        );
      }
      changed += rewriteColumn(
        db,
        { table: '_sync_inbox', key: ['stream', 'seq', 'txn_idx'], column: 'txn_json' },
        (text) => {
          const txn = JSON.parse(text) as LedgerTxn;
          if (!txn.ops.some((op) => stripRulesOf(scope, op.t))) return text;
          return JSON.stringify({
            ...txn,
            ops: txn.ops.map((op) => sharedOp(op, stripRulesOf(scope, op.t))),
          });
        },
      );
      rebaselineChash(db, scope, hashes);
    });
    if (changed > 0) db.exec('VACUUM');
  } finally {
    db.close();
  }
  return changed;
}
