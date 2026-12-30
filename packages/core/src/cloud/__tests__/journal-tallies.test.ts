/**
 * The journal's window tallies (T12999, journal spec §2.11): pending and
 * voided transactions from the inbox, and the count attribution a journal
 * checkpoint settles its rows with.
 */

import { DatabaseSync } from 'node:sqlite';
import type { Checkpoint } from '@cleocode/contracts/cloud';
import { describe, expect, it } from 'vitest';
import {
  journalTallies,
  restoredInserts,
  settleShortfalls,
  voidedLineage,
  type WindowTxn,
} from '../journal-tallies.js';

const STREAM = 'project:p';
const ref = (replicaId: string, replicaSeq: number) => ({ replicaId, replicaSeq, txn: 0 });

/** An inbox holding `entries` (seq, replica, status). */
function inboxOf(entries: Array<[number, string, string]>): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE _sync_inbox (stream TEXT, seq INTEGER, txn_idx INTEGER, replica_id TEXT, replica_seq INTEGER, txn_json TEXT, status TEXT)',
  );
  const ins = db.prepare("INSERT INTO _sync_inbox VALUES (?, ?, 0, ?, ?, '{}', ?)");
  for (const [seq, replica, status] of entries) ins.run(STREAM, seq, replica, 0, status);
  return db;
}

const parent = {
  coversSeq: 10,
  manifest: { schemaVersion: 1, tables: { tasks: { rows: 5, hash: 'h' } } },
};
const window: WindowTxn[] = [
  { seq: 11, ref: ref('a', 0), deltas: { tasks: { created: 1, deleted: 0 } } },
  { seq: 12, ref: ref('b', 0), deltas: { tasks: { created: 1, deleted: 0 } } },
  { seq: 13, ref: ref('c', 0), deltas: { tasks: { created: 0, deleted: 1 } } },
];

describe('journalTallies (T12999)', () => {
  it('an open transaction is pending, a void one voided whole, and an unstaged one applied', () => {
    const db = inboxOf([
      [12, 'b', 'pending'],
      [13, 'c', 'void'],
    ]);
    const t = journalTallies(db, STREAM, parent, { txns: window });
    expect(t.pending).toEqual([ref('b', 0)]);
    expect(t.voided).toEqual([{ ref: ref('c', 0), deltas: { tasks: { created: 0, deleted: 1 } } }]);
    expect(t.applied.map((x) => x.ref)).toEqual([ref('a', 0)]);
    expect(t.rows).toEqual({ tasks: 6 });
    // Without a store, every transaction counts as applied.
    expect(journalTallies(null, STREAM, parent, { txns: window }).rows).toEqual({ tasks: 6 });
  });

  it('settles a shortfall as voids of applied transactions, never past their declared counts', () => {
    const t = journalTallies(inboxOf([]), STREAM, parent, { txns: window });
    expect(t.rows).toEqual({ tasks: 6 });
    // One create did not land.
    const fewer = settleShortfalls(t, { tasks: 5 }, ['tasks']);
    expect(fewer.unexplained).toEqual([]);
    expect(fewer.tallies.rows).toEqual({ tasks: 5 });
    expect(fewer.tallies.voided).toEqual([
      { ref: ref('a', 0), deltas: { tasks: { created: 1, deleted: 0 } } },
    ]);
    // The delete did not land.
    const more = settleShortfalls(t, { tasks: 7 }, ['tasks']);
    expect(more.unexplained).toEqual([]);
    expect(more.tallies.voided).toEqual([
      { ref: ref('c', 0), deltas: { tasks: { created: 0, deleted: 1 } } },
    ]);
    // More rows than every declared delete explains: refused.
    expect(settleShortfalls(t, { tasks: 8 }, ['tasks']).unexplained).toEqual(['tasks']);
  });

  it('rows a retry restored revive earlier voids, no more than it restored (T16727)', () => {
    const made = (r: string, created: number) => ({
      ref: ref(r, 0),
      deltas: { tasks: { created, deleted: 0 } },
    });
    const t = journalTallies(null, STREAM, parent, { txns: [] });
    const back = { voided: [made('x', 1), made('y', 3)], revived: {}, restored: { tasks: 2 } };
    const two = settleShortfalls(t, { tasks: 7 }, ['tasks'], back);
    expect(two.unexplained).toEqual([]);
    expect(two.revived).toEqual([made('x', 1), made('y', 1)]);
    expect(two.tallies.rows).toEqual({ tasks: 7 });
    // One row more than was restored, a restored row nothing voided, and one revived before: refused.
    expect(settleShortfalls(t, { tasks: 8 }, ['tasks'], back).unexplained).toEqual(['tasks']);
    expect(
      settleShortfalls(t, { tasks: 6 }, ['tasks'], { ...back, voided: [] }).unexplained,
    ).toEqual(['tasks']);
    expect(
      settleShortfalls(t, { tasks: 6 }, ['tasks'], { ...back, revived: { tasks: 2 } }).unexplained,
    ).toEqual(['tasks']);
  });

  it('counts settled refusals whose row is here, up to the parent (T16727)', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE _sync_conflict (stream TEXT, seq INTEGER, kind TEXT, tbl TEXT, uid TEXT, resolution TEXT, resolved_at TEXT);
      CREATE TABLE tasks (uid TEXT);
      INSERT INTO tasks VALUES ('back'), ('later'), ('open'), ('other');
      INSERT INTO _sync_conflict VALUES
        ('${STREAM}', 3, 'guard', 'tasks', 'back', 'op-voided', 'now'),
        ('${STREAM}', 4, 'guard', 'tasks', 'back', 'op-voided', 'now'),
        ('${STREAM}', 3, 'guard', 'tasks', 'only-acknowledged', 'op-voided', 'now'),
        ('${STREAM}', 11, 'guard', 'tasks', 'later', 'op-voided', 'now'),
        ('${STREAM}', 3, 'guard', 'tasks', 'open', 'op-voided', NULL),
        ('${STREAM}', 3, 'field', 'tasks', 'other', 'incoming-dropped', 'now')`);
    expect(restoredInserts(db, STREAM, 10)).toEqual({ tasks: 1 });
  });

  it('follows the parents of a checkpoint, as far as they are listed (T16727)', () => {
    const made = (r: string, created: number) => ({
      ref: ref(r, 0),
      deltas: { tasks: { created, deleted: 0 } },
    });
    const cp = (id: string, parentId: string | null, manifest: Partial<Checkpoint['manifest']>) =>
      ({ checkpointId: id, parentCheckpointId: parentId, manifest }) as Checkpoint;
    const c1 = cp('1', null, { voided: [made('x', 2)] });
    const c2 = cp('2', '1', { voided: [made('y', 1)] });
    const c3 = cp('3', '2', { revived: [made('x', 1)] });
    const fork = cp('f', '1', { voided: [made('z', 9)] });
    expect(voidedLineage(c3, [c3, fork, c2, c1])).toEqual({
      voided: [made('x', 1), made('y', 1)],
      revived: { tasks: 1 },
    });
    expect(voidedLineage(c3, [c3, c2])).toEqual({
      voided: [made('y', 1)],
      revived: { tasks: 1 },
    });
  });
});
