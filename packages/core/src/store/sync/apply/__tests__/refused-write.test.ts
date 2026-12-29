/**
 * A write an earlier release refused on a taken place is tried once more after
 * the upgrade (T16168).
 *
 * @task T16168
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { type LedgerOp, LedgerTxn } from '@cleocode/contracts/ledger';
import { describe, expect, it } from 'vitest';
import { _resetDualScopeDbCache } from '../../../dual-scope-db.js';
import { listConflicts } from '../../conflicts.js';
import {
  all,
  type Device,
  device,
  dir,
  listOf,
  newStream,
  published,
  pull,
  push,
  quiet,
  STREAM,
  stage,
  sync,
  write,
} from './display-key-fixture.js';

/**
 * Leave the device as a release before T16060 left it: its UNIQUE index refused
 * the ops on `uids`, the rest of that transaction applied, and it was done with
 * it. Returns the index of each refused op in the whole transaction.
 */
function refuse(d: Device, uids: readonly string[], columns: string): number[] {
  stage(d);
  const parts = all(
    d,
    `SELECT txn_json AS txn FROM _sync_inbox WHERE seq = ${d.cursor} ORDER BY txn_idx`,
  ).map((r) => LedgerTxn.parse(JSON.parse(String(r.txn))));
  const set = (txn: LedgerTxn, part: number): void => {
    d.db
      .prepare('UPDATE _sync_inbox SET txn_json = ? WHERE seq = ? AND txn_idx = ?')
      .run(JSON.stringify(txn), d.cursor, part);
  };
  parts.forEach((t, i) => {
    set({ ...t, ops: t.ops.filter((o) => !uids.includes(o.u)) }, i);
  });
  pull(d);
  parts.forEach(set);
  d.db.exec(`UPDATE _sync_inbox SET status = 'conflict' WHERE seq = ${d.cursor}`);
  const ops = parts.flatMap((t) => t.ops);
  return uids.map((uid) => {
    const op = ops.findIndex((o) => o.u === uid);
    expect(op, 'the last transaction does not write the row').toBeGreaterThanOrEqual(0);
    recordRefusal(d, op, ops[op] as LedgerOp, `UNIQUE constraint failed: ${columns}`);
    return op;
  });
}

/** An op the database refused, as every release records it. */
function recordRefusal(d: Device, idx: number, op: LedgerOp, rule: string): void {
  d.db.exec(
    `INSERT INTO _sync_conflict (stream, seq, txn_idx, op_idx, kind, tbl, uid, columns_json, rule,
         resolution, op_hlc, origin, created_at)
       VALUES ('${STREAM}', ${d.cursor}, 0, ${idx}, 'guard', '${op.t}', '${op.u}', '[]',
         '${rule}', 'op-voided', '${op.h}', '${published.at(-1)?.replicaId}',
         '2026-12-28T00:00:00.000Z')`,
  );
}

/**
 * The refusal is written by hand here. The real thing was checked outside the
 * repo: random edits were run with the code of v2026.12.19 until its pull
 * stopped, and the stores were continued with this code. Of 24 such groups, 5
 * held a refused write; they stayed different before T16168 and end equal now,
 * as do 20 more groups picked because they held one.
 */
describe('a write an earlier release refused comes back after the upgrade (T16168)', () => {
  const PLACE = 'tasks_task_acceptance_criteria.task_id, tasks_task_acceptance_criteria.ordinal';
  const add = (uid: string, ordinal: number, fp: string): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-${uid}', 'T1000', ${ordinal}, '${uid}', 'text', '${uid}', '${fp}');`;
  const places = (d: Device): string[] => listOf(d, 'T1000').map((r) => `${r.uid} ${r.ordinal}`);
  /** a and b both gave place 2; b refused a's criterion 'theirs' and kept its own, 'mine'. */
  async function refused(theirs: string, mine: string): Promise<[Device, Device]> {
    const [a, b] = [await device('a'), await device('b')];
    write(
      a,
      `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
       ${add('one', 1, 'fp-one')}`,
    );
    for (const d of [a, b, a]) sync(d);
    write(b, add('mine', 2, mine));
    write(
      a,
      `${add('theirs', 2, theirs)} UPDATE tasks_tasks SET title = 'by a' WHERE id = 'T1000'`,
    );
    push(a);
    refuse(b, ['theirs'], PLACE);
    expect(places(b)).toEqual(['one 1', 'mine 2']);
    return [a, b];
  }

  for (const [theirs, mine, order] of [
    ['fp-1', 'fp-2', ['one 1', 'theirs 2', 'mine 3']],
    ['fp-2', 'fp-1', ['one 1', 'mine 2', 'theirs 3']],
  ] as const) {
    it(`${order[1]} keeps the place, on both devices`, async () => {
      const [a, b] = await refused(theirs, mine);
      write(b, "UPDATE tasks_tasks SET title = 'later, by b' WHERE id = 'T1000'");
      quiet([b, a]);
      for (const d of [a, b]) {
        expect(places(d)).toEqual(order);
        expect(all(d, 'SELECT title FROM tasks_tasks')).toEqual([{ title: 'later, by b' }]);
        expect(listConflicts(d.db, { open: true }).filter((c) => c.kind === 'guard')).toEqual([]);
      }
    });
  }

  it('also when its own device has moved or deleted it since', async () => {
    for (const [since, order] of [
      [
        "UPDATE tasks_task_acceptance_criteria SET ordinal = 5 WHERE uid = 'theirs'",
        ['one 1', 'mine 2', 'theirs 5'],
      ],
      ["DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'theirs'", ['one 1', 'mine 2']],
    ] as const) {
      newStream();
      rmSync(join(dir, 'a'), { recursive: true, force: true });
      rmSync(join(dir, 'b'), { recursive: true, force: true });
      _resetDualScopeDbCache();
      const [a, b] = await refused('fp-1', 'fp-2');
      write(a, since);
      quiet([a, b]);
      for (const d of [a, b]) {
        expect(places(d)).toEqual(order);
        expect(all(d, "SELECT 1 FROM _sync_inbox WHERE status IN ('staged', 'pending')")).toEqual(
          [],
        );
        expect(listConflicts(d.db, { open: true }).filter((c) => c.kind === 'guard')).toEqual([]);
      }
    }
  });

  for (const split of [false, true]) {
    it(`of several refused writes${split ? ' in a split transaction' : ''} each keeps its own record`, async () => {
      const [a, b] = [await device('a'), await device('b')];
      write(
        a,
        `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
         ${add('one', 1, 'fp-one')}`,
      );
      for (const d of [a, b, a]) sync(d);
      write(b, add('mine', 2, 'fp-3') + add('more', 3, 'fp-4'));
      write(
        a,
        `UPDATE tasks_tasks SET title = 'by a' WHERE id = 'T1000';
         ${add('theirs', 2, 'fp-1')} ${add('other', 3, 'fp-2')} ${add('free', 9, 'fp-5')}`,
      );
      push(a);
      const last = published.at(-1) as (typeof published)[number];
      const [txn] = last.txns as [LedgerTxn];
      expect(txn.ops).toHaveLength(4);
      if (split) {
        last.txns = [
          { ...txn, part: [1, 2], ops: txn.ops.slice(0, 2) },
          { ...txn, part: [2, 2], ops: txn.ops.slice(2) },
        ];
      }
      const [theirs, other] = refuse(b, ['theirs', 'other'], PLACE);
      expect(theirs, 'a refused write must not come first').toBeGreaterThan(0);
      // Another kind of refusal in the same transaction is not this fix's to retry.
      const free = txn.ops.findIndex((o) => o.u === 'free');
      recordRefusal(b, free, txn.ops[free] as LedgerOp, 'NOT NULL constraint failed: x.y');
      b.db.exec(
        `CREATE TRIGGER no_more BEFORE INSERT ON tasks_task_acceptance_criteria WHEN NEW.uid = 'theirs'
           BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: again'); END`,
      );
      for (let round = 0; round < 3; round++) for (const d of [b, a]) sync(d);
      const guards = listConflicts(b.db).filter((c) => c.kind === 'guard');
      expect(guards.map((c) => [c.uid, c.opIdx, c.rule, c.resolvedAt === null])).toEqual([
        ['theirs', theirs, `UNIQUE constraint failed: ${PLACE}`, false],
        ['other', other, `UNIQUE constraint failed: ${PLACE}`, false],
        ['free', free, 'NOT NULL constraint failed: x.y', true],
        ['theirs', theirs, 'UNIQUE constraint failed: again', true],
      ]);
      expect(
        listOf(b, 'T1000')
          .map((r) => r.uid)
          .sort(),
      ).toEqual(['free', 'mine', 'more', 'one', 'other']);
    });
  }

  it('a write that is refused again stays refused, and is not tried a third time', async () => {
    const [a, b] = await refused('fp-1', 'fp-2');
    b.db.exec(
      `CREATE TRIGGER no_more BEFORE INSERT ON tasks_task_acceptance_criteria WHEN NEW.uid = 'theirs'
         BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: again'); END`,
    );
    for (let round = 0; round < 3; round++) for (const d of [b, a]) sync(d);
    const guards = listConflicts(b.db).filter((c) => c.kind === 'guard');
    expect(guards.map((c) => [c.rule, c.resolvedAt === null])).toEqual([
      [`UNIQUE constraint failed: ${PLACE}`, false],
      ['UNIQUE constraint failed: again', true],
    ]);
  });
});
