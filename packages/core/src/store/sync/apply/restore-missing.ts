/**
 * Bringing back rows that are gone without a recorded deletion (T16720).
 *
 * After damage a store can lack rows its row meta still counts. The other
 * devices hold them, so they must never be journaled as deleted. This store's
 * own journal and the changes it received usually hold them too: each row is
 * built from there, field by field from its newest write, and written back
 * inside an apply frame, so nothing is sent as a new change. It is kept only
 * when it hashes exactly as the row meta says; the meta, with its clocks,
 * stays as it was.
 *
 * @module store/sync/apply/restore-missing
 * @task T16720
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp, LedgerTxn } from '@cleocode/contracts/ledger';
import { captureTableDef } from '../capture.js';
import type { StagedTxn } from '../inbox.js';
import { planRepair } from '../repair.js';
import { type RowMetaFull, readRowMetaFull, restoreRowMeta } from '../row-meta.js';
import { hasTable } from '../schema.js';
import { rowChash, sealerRowView } from '../sealer.js';
import { applyOne } from './applier.js';
import { withApplyFrame } from './frame.js';

/** The rows of one table that were brought back. */
export interface RestoredRows {
  readonly table: string;
  readonly uids: readonly string[];
}

interface Missing {
  readonly table: string;
  readonly uid: string;
  readonly meta: RowMetaFull;
  /** Every journaled or received insert and update of the row. */
  readonly ops: LedgerOp[];
}

const keyOf = (table: string, uid: string): string => `${table}\u0000${uid}`;

/** Read every op of the missing rows, from the own journal and from what was received. */
function collectOps(db: DatabaseSync, missing: ReadonlyMap<string, Missing>): void {
  const take = (op: LedgerOp): void => {
    if (op.o === 'I' || op.o === 'U') missing.get(keyOf(op.t, op.u))?.ops.push(op);
  };
  if (hasTable(db, '_sync_op')) {
    const own = db.prepare('SELECT body FROM _sync_op WHERE tbl = ? AND uid = ?');
    for (const m of missing.values()) {
      for (const r of own.all(m.table, m.uid) as Array<{ body: string }>) take(JSON.parse(r.body));
    }
  }
  if (!hasTable(db, '_sync_inbox')) return;
  // One pass over what was received: it has no index by row.
  for (const r of db
    .prepare("SELECT txn_json FROM _sync_inbox WHERE status IN ('applied', 'conflict')")
    .iterate() as Iterable<{ txn_json: string }>) {
    for (const op of (JSON.parse(r.txn_json) as LedgerTxn).ops) take(op);
  }
}

/** The row as its newest writes left it, as an insert dated as its meta; null when nothing holds it. */
function insertOf(m: Missing): LedgerOp | null {
  const newest = new Map<string, { h: string; v: NonNullable<LedgerOp['a']>[string] }>();
  const see = (col: string, h: string, v: NonNullable<LedgerOp['a']>[string]): void => {
    const known = newest.get(col);
    if (known === undefined || known.h < h) newest.set(col, { h, v });
  };
  for (const op of m.ops) {
    // A value nobody wrote since the journal began is known only as an old one.
    for (const [col, v] of Object.entries(op.b ?? {})) see(col, '', v);
    for (const [col, v] of Object.entries(op.a ?? {})) see(col, op.fh?.[col] ?? op.h, v);
  }
  if (newest.size === 0) return null;
  const k = m.ops.find((op) => op.k !== undefined)?.k;
  return {
    t: m.table,
    u: m.uid,
    o: 'I',
    h: m.meta.hlc,
    ...(m.meta.bfp !== null ? { bfp: m.meta.bfp } : {}),
    ...(k !== undefined ? { k } : {}),
    a: Object.fromEntries([...newest].map(([col, { v }]) => [col, v])),
  };
}

/**
 * Bring back the missing rows of `tables` that this store still knows.
 * Parents come back before their children: it goes over the rest again as long
 * as something came back. A row that cannot be rebuilt exactly stays missing.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, this replica, the time, and the suspect tables.
 * @returns The rows brought back, by table.
 */
export function restoreMissingRows(
  db: DatabaseSync,
  opts: {
    readonly scope: TableScope;
    readonly replica: string;
    readonly nowIso: string;
    readonly tables: readonly string[];
  },
): RestoredRows[] {
  const missing = new Map<string, Missing>();
  const view = sealerRowView(db, opts.scope);
  for (const table of opts.tables) {
    for (const uid of planRepair(db, opts.scope, table, view).deletes) {
      const meta = readRowMetaFull(db, table, uid);
      if (meta && meta.chash !== null)
        missing.set(keyOf(table, uid), { table, uid, meta, ops: [] });
    }
  }
  if (missing.size === 0) return [];
  collectOps(db, missing);
  const back = new Map<string, string[]>();
  const once = (m: Missing): boolean => {
    const def = captureTableDef(db, opts.scope, m.table);
    const op = insertOf(m);
    if (!def || op === null) return false;
    const key = { stream: '', seq: 0, txnIdx: 0 };
    const st: StagedTxn = {
      key,
      parts: [key],
      replicaId: m.meta.origin,
      replicaSeq: 0,
      deviceId: '',
      schemaVersion: 1,
      status: 'staged',
      txn: {
        v: 1,
        txn: `${m.meta.origin}:0`,
        hlc: m.meta.hlc,
        project: null,
        scope: opts.scope,
        via: 'repair',
        kind: 'repair',
        actor: null,
        ops: [op],
        sig: '',
      },
    };
    return withApplyFrame<boolean>(db, opts.scope, null, (api) => {
      // Without a frame label the sealer would send the row as a new write.
      if (api.frame === null) return false;
      const live = db.prepare('SELECT live FROM _sync_ledger WHERE tbl = ?').get(m.table) as
        | { live: number }
        | undefined;
      db.exec('SAVEPOINT restore_missing');
      const { result, conflicts } = applyOne(
        {
          db,
          api,
          st,
          defs: (t) => captureTableDef(db, opts.scope, t) ?? null,
          replica: opts.replica,
          nowIso: opts.nowIso,
        },
        0,
        op,
      );
      const exact =
        result === 'applied' &&
        conflicts === 0 &&
        rowChash(db, opts.scope, def, m.uid) === m.meta.chash;
      if (exact) {
        restoreRowMeta(db, m.table, m.uid, m.meta);
        // The counter never stopped counting the row.
        if (live) {
          db.prepare('UPDATE _sync_ledger SET live = ? WHERE tbl = ?').run(live.live, m.table);
        }
      } else db.exec('ROLLBACK TO restore_missing');
      db.exec('RELEASE restore_missing');
      return exact;
    });
  };
  for (let more = true; more; ) {
    more = false;
    for (const [key, m] of missing) {
      if (!once(m)) continue;
      missing.delete(key);
      back.set(m.table, [...(back.get(m.table) ?? []), m.uid]);
      more = true;
    }
  }
  return [...back].map(([table, uids]) => ({ table, uids }));
}
