/**
 * The journal's window tallies (T12999, journal spec §2.11): pending and
 * voided transactions from the inbox, and the count attribution a journal
 * checkpoint settles its rows with.
 */

import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Checkpoint } from '@cleocode/contracts/cloud';
import type { LedgerTxn } from '@cleocode/contracts/ledger';
import { describe, expect, it } from 'vitest';
import { recordConflicts } from '../../store/sync/conflicts.js';
import { encodeHlc } from '../../store/sync/hlc.js';
import { ensureProjectReplica, rebindReplica } from '../../store/sync/replica.js';
import { ReplicaRegistry } from '../../store/sync/replica-registry.js';
import {
  type CheckpointVoids,
  journalTallies,
  ownReplicaIds,
  type RefusedInsert,
  refusedInserts,
  settleShortfalls,
  voidedLineage,
  type WindowTxn,
} from '../journal-tallies.js';
import { checkManifestV3, type DeclaredTxn, windowOf } from '../manifest-check.js';

const STREAM = 'project:p';
const REPLICA = '11111111-1111-4111-8111-111111111111';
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

  it('rows of a table that stays on its device are named pruned, and the server rule holds (T16694)', () => {
    // An older release counted a goal in its snapshot, and sent a save after it.
    const tables = { tasks: { rows: 5, hash: 'h' }, tasks_goal: { rows: 2, hash: 'g' } };
    const older = { coversSeq: 10, manifest: { schemaVersion: 1, tables } };
    const saved = { tasks_saved_records: { created: 1, deleted: 0 } };
    const txns: WindowTxn[] = [...window, { seq: 14, ref: ref('d', 0), deltas: saved }];
    const t = journalTallies(inboxOf([]), STREAM, older, { txns });
    expect(t.rows).toEqual({ tasks: 6 });
    expect(t.pruned).toEqual({ tasks_goal: 2, tasks_saved_records: 1 });
    const verdict = (pruned: Record<string, number>) =>
      checkManifestV3({
        parent: older.manifest,
        next: {
          schemaVersion: 1,
          tables: { tasks: { rows: 6, hash: 'n' }, tasks_goal: { rows: 0, hash: 'e' } },
          ...{ pending: t.pending, voided: t.voided, revived: [], pruned },
        },
        window: windowOf(txns),
        ...{ parentPending: [], voidedBefore: [], maxAcceptedSchemaVersion: 1 },
      });
    expect(verdict(t.pruned)).toEqual({ ok: true });
    expect(verdict({})).toMatchObject({ ok: false, code: 'E_REGRESSION' });
  });

  const made = (r: string, created: number, seq = 0) => ({
    ref: ref(r, seq),
    deltas: { tasks: { created, deleted: 0 } },
  });
  /** A refused insert at `seq` of replica `r`, settled unless said otherwise. */
  const refusal = (
    r: string,
    seq: number,
    row: RefusedInsert['row'],
    settled = true,
    replicaSeq = 0,
  ): RefusedInsert => ({
    ref: ref(r, replicaSeq),
    table: 'tasks',
    uid: `${r}-${seq}-${row}`,
    seq,
    settled,
    row,
  });
  const voids = (
    voided: DeclaredTxn[],
    revived: DeclaredTxn[] = [],
    [after, upTo]: [number | null, number] = [0, 10],
    byCount = false,
  ): CheckpointVoids => ({ after, upTo, byCount, voided, revived });
  const none = journalTallies(null, STREAM, parent, { txns: [] });
  const settle = (
    rows: number,
    voided: DeclaredTxn[],
    line: CheckpointVoids[],
    refused: RefusedInsert[],
  ) => settleShortfalls(none, { tasks: rows }, ['tasks'], { voided, line, refused });

  it('a restored insert revives the void of its own transaction, and no other (T16727)', () => {
    const voided = [made('x', 1), made('y', 1)];
    const refused = [refusal('x', 1, 'none', false), refusal('y', 2, 'here')];
    const one = settle(6, voided, [voids(voided)], refused);
    expect(one.unexplained).toEqual([]);
    expect(one.revived).toEqual([made('y', 1)]);
    expect(one.tallies.rows).toEqual({ tasks: 6 });
    expect(settle(7, voided, [voids(voided)], refused).unexplained).toEqual(['tasks']);
  });

  it('an insert restored before the checkpoint was made does not count as back since (T16727)', () => {
    // Two were refused and one was missing in the checkpoint: the other was back by then.
    const both = [refusal('x', 1, 'none', false), refusal('x', 1, 'here')];
    expect(settle(6, [made('x', 1)], [voids([made('x', 1)])], both).unexplained).toEqual(['tasks']);
    const older = [voids([made('x', 1)], [], [0, 10], true)];
    const early = [refusal('x', 1, 'none', false), refusal('z', 2, 'here')];
    expect(settle(6, [made('x', 1)], older, early).unexplained).toEqual(['tasks']);
  });

  it('a restored row that was named and deleted since leaves the next one of its transaction (T16727)', () => {
    const line = [voids([made('x', 2)]), voids([], [made('x', 1)], [10, 20])];
    const left = [made('x', 1)];
    const next = [refusal('x', 1, 'deleted'), refusal('x', 1, 'here')];
    expect(settle(6, left, line, next).revived).toEqual([made('x', 1)]);
    // Named before and still here, the other one only acknowledged: nothing came back since.
    const seen = [refusal('x', 1, 'none'), refusal('x', 1, 'here')];
    expect(settle(6, left, line, seen).unexplained).toEqual(['tasks']);
  });

  it('a checkpoint that named a loss by count is revived by count (T16727)', () => {
    // Refused was y; the older release named the first transaction of the window.
    const x = [made('x', 1)];
    const y = [refusal('y', 5, 'here')];
    const older = [voids(x, [], [0, 10], true)];
    expect(settle(6, x, older, y).revived).toEqual(x);
    expect(settle(7, x, older, y).unexplained).toEqual(['tasks']);
    // Of another window, or of one whose start is not listed: not this one's.
    expect(settle(6, x, older, [refusal('y', 11, 'here')]).unexplained).toEqual(['tasks']);
    const cut = [voids(x, [], [null, 10], true)];
    expect(settle(6, x, cut, y).unexplained).toEqual(['tasks']);
  });

  it('a checkpoint of another computer that names x is no word about y (T16727)', () => {
    const x = [made('x', 1)];
    const here = [refusal('x', 1, 'none', false), refusal('y', 5, 'here')];
    expect(settle(6, x, [voids(x)], here).unexplained).toEqual(['tasks']);
  });

  it('a new loss is named on the transaction whose insert was refused (T16727)', () => {
    const t = journalTallies(null, STREAM, parent, {
      txns: [
        { ...made('x', 2), seq: 11 },
        { ...made('y', 1), seq: 12 },
      ],
    });
    const lost = settleShortfalls(t, { tasks: 7 }, ['tasks'], {
      voided: [],
      line: [],
      refused: [refusal('y', 12, 'none', false)],
    });
    expect(lost.tallies.voided).toEqual([made('y', 1)]);
  });

  it('follows the parents of a checkpoint, as far as they are listed (T16727)', () => {
    const cp = (
      id: string,
      parentId: string | null,
      coversSeq: number,
      manifest: Partial<Checkpoint['manifest']>,
    ) =>
      ({
        checkpointId: id,
        parentCheckpointId: parentId,
        coversSeq,
        manifest,
      }) as Checkpoint;
    const c1 = cp('1', null, 5, { voided: [made('x', 2)] });
    const c2 = cp('2', '1', 10, { voided: [made('y', 1)] });
    const c3 = cp('3', '2', 20, { revived: [made('x', 1)] });
    const fork = cp('f', '1', 9, { voided: [made('z', 9)] });
    expect(voidedLineage(c3, [c3, fork, c2, c1], (c) => c === c2)).toEqual({
      voided: [made('x', 1), made('y', 1)],
      line: [
        voids([made('x', 2)], [], [0, 5]),
        voids([made('y', 1)], [], [5, 10], true),
        voids([], [made('x', 1)], [10, 20]),
      ],
    });
    expect(voidedLineage(c3, [c3, c2], () => false)).toEqual({
      voided: [made('y', 1)],
      line: [voids([made('y', 1)], [], [null, 10]), voids([], [made('x', 1)], [10, 20])],
    });
  });

  it('reads refused inserts with their transaction, and no row that only waits here (T16727)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'refused-inserts-'));
    const dbPath = join(dir, 'cleo.db');
    const db = new DatabaseSync(dbPath);
    try {
      const registry = new ReplicaRegistry(join(dir, 'registry.json'), 'host-1');
      ensureProjectReplica(db, { dbPath, mode: 'test', registry });
      const hlc = encodeHlc({ phys: 1_800_000_000_000, ctr: 0, replica: REPLICA });
      const op = (o: 'I' | 'U', u: string) => ({ t: 'tasks', u, o, h: hlc, a: { title: u } });
      const add = (seq: number, replicaSeq: number, ops: LedgerTxn['ops'], opIdx: number) => {
        const txn: LedgerTxn = {
          v: 1,
          txn: `${REPLICA}:${replicaSeq}`,
          hlc,
          project: 'p',
          scope: 'project',
          via: 'accessor',
          kind: 'write',
          actor: null,
          ops,
          sig: 's',
        };
        db.prepare(
          `INSERT INTO _sync_inbox (stream, seq, txn_idx, replica_id, replica_seq, device_id,
             schema_version, txn_json, hlc, status, staged_at)
           VALUES (?, ?, 0, ?, ?, 'd', 1, ?, ?, 'conflict', 'now')`,
        ).run(STREAM, seq, REPLICA, replicaSeq, JSON.stringify(txn), hlc);
        const o = ops[opIdx];
        if (!o) throw new Error('fixture');
        recordConflicts(
          db,
          { stream: STREAM, seq, txnIdx: 0, opIdx },
          [
            {
              kind: 'guard',
              table: o.t,
              uid: o.u,
              columns: ['title'],
              resolution: 'op-voided',
              opHlc: hlc,
            },
          ],
          REPLICA,
          'now',
        );
      };
      add(3, 0, [op('I', 'first'), op('I', 'second')], 1);
      add(4, 1, [op('U', 'changed')], 0);
      add(-1, -1, [op('I', 'waits')], 0);
      expect(refusedInserts(db, STREAM)).toEqual([
        {
          ref: { replicaId: REPLICA, replicaSeq: 0, txn: 0 },
          table: 'tasks',
          uid: 'second',
          seq: 3,
          settled: false,
          row: 'none',
        },
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a store knows its earlier ids after a new enrolment; a copy and a restored store are not it (T16727)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-replicas-'));
    const open: DatabaseSync[] = [];
    try {
      const registry = new ReplicaRegistry(join(dir, 'registry.json'), 'host-1');
      const at = (name: string) => {
        const dbPath = join(dir, name);
        const db = new DatabaseSync(dbPath);
        open.push(db);
        const opts = { dbPath, scope: 'project' as const, mode: 'test' as const, registry };
        const isOwn = (now: string) =>
          ownReplicaIds(db, STREAM, now, registry.retired({ dbRealpath: realpathSync(dbPath) }));
        return { db, opts, isOwn };
      };
      const store = at('cleo.db');
      const first = ensureProjectReplica(store.db, store.opts).replicaId;
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      copyFileSync(store.opts.dbPath, join(dir, 'copy.db'));

      const second = rebindReplica(store.db, store.opts, 'device-reenrolled').replicaId;
      const third = rebindReplica(store.db, store.opts, 'device-reenrolled').replicaId;
      const known = [first, second, third, 'other'].map(store.isOwn(third));
      expect(known).toEqual([true, true, true, false]);

      const copy = at('copy.db');
      const copied = ensureProjectReplica(copy.db, copy.opts).replicaId;
      expect(copied).not.toBe(first);
      expect([first, copied].map(copy.isOwn(copied))).toEqual([false, true]);

      const restored = rebindReplica(store.db, store.opts, 'vault-restore').replicaId;
      expect([first, third, restored].map(store.isOwn(restored))).toEqual([false, false, true]);
    } finally {
      for (const db of open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
