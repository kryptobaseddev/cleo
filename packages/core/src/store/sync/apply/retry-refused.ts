/**
 * Restoring inserts a guard or constraint refused (`cleo cloud conflicts retry`, T15944).
 *
 * @module store/sync/apply/retry-refused
 * @task T15944
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp } from '@cleocode/contracts/ledger';
import { captureTableDef } from '../capture.js';
import { conflictIncomingOp, listConflicts, resolveConflict } from '../conflicts.js';
import type { StagedTxn } from '../inbox.js';
import type { RowState } from '../merge/types.js';
import { canonicalJson } from '../sealer-values.js';
import { capturePosition, recordForeignTouches } from '../sequencing.js';
import { type StripRules, sharedOp, sharedValue } from '../strip-values.js';
import { applyOne, loadRowState, touchedRows, treeShapePage } from './applier.js';
import { withApplyFrame } from './frame.js';
import { checkApplyPreconditions, checkTaskTreeShape } from './post-apply.js';

/** One refused insert {@link retryRefusedInserts} looked at. */
export interface RetriedInsert {
  /** The conflict that recorded the refusal. */
  readonly id: number;
  readonly table: string;
  readonly uid: string;
  /** `present`: the row was already here; `refused`: still refused, the conflict stays open. */
  readonly outcome: 'restored' | 'present' | 'refused';
  /** Why it is still refused, or null. */
  readonly reason: string | null;
}

/** What {@link retryRefusedInserts} did, or would do. */
export interface RetryReport {
  readonly items: readonly RetriedInsert[];
  /** Rows per table looked at, before and after. */
  readonly rows: Readonly<Record<string, { readonly before: number; readonly after: number }>>;
}

/** Carries a dry run's report out of the frame it rolls back. */
class RetryDryRun extends Error {
  readonly report: RetryReport;
  constructor(report: RetryReport) {
    super('dry run');
    this.report = report;
  }
}

/** Whether the row holds what `op` wrote, or a newer write per column. */
function holdsInsert(state: RowState, op: LedgerOp, strip: StripRules | undefined): boolean {
  return (
    state.live &&
    Object.entries(op.a ?? {}).every(([col, value]) => {
      const f = state.fields[col];
      return f === undefined
        ? value === null
        : canonicalJson(sharedValue(strip?.get(col), f.value)) === canonicalJson(value) ||
            f.hlc > op.h;
    })
  );
}

/**
 * Apply again the inserts a guard or constraint refused (`cleo cloud conflicts
 * retry`, T15944): the op as it stands in the inbox, with its uid and HLC, so
 * the row is the one every other device derives from the stream and nothing new
 * is synced. A conflict is resolved only once its row is read back. An insert
 * still refused changes nothing and its conflict stays open. Idempotent.
 *
 * All of it is one frame. A dry run does the same work and rolls it back.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, this replica, the time, and `dryRun`.
 * @returns Every refused insert looked at, and row counts before and after.
 */
export function retryRefusedInserts(
  db: DatabaseSync,
  opts: {
    readonly scope: TableScope;
    readonly replica: string;
    readonly nowIso: string;
    readonly dryRun: boolean;
  },
): RetryReport {
  const blocked = checkApplyPreconditions(db);
  // @sync-invariant none:local-only the store refuses every apply until it is repaired
  if (blocked !== null) throw new Error(`retry: ${blocked}`);
  try {
    return withApplyFrame<RetryReport>(db, opts.scope, null, (api, selectActor) => {
      if (api.frame === null) {
        // @sync-invariant none:local-only without a frame label the sealer would send every restored row as a new write
        throw new Error('retry: change capture is off on this connection; nothing was restored');
      }
      const items: RetriedInsert[] = [];
      const rows: Record<string, { before: number; after: number }> = {};
      const count = (table: string): number =>
        Number(
          (
            db.prepare(`SELECT count(*) AS n FROM main."${table}"`).get() as {
              n: number;
            }
          ).n,
        );
      for (const conflict of listConflicts(db, { open: true })) {
        if (conflict.kind !== 'guard' || conflict.resolution !== 'op-voided') continue;
        const { op: received, txn, deviceId } = conflictIncomingOp(db, conflict);
        const def = captureTableDef(db, opts.scope, conflict.table);
        if (!received || !txn || !def || received.o !== 'I') continue;
        const op = sharedOp(received, def.strip);
        const { id, table, uid, stream, seq, txnIdx } = conflict;
        rows[table] ??= { before: count(table), after: 0 };
        const state = (): RowState => loadRowState(db, api, def, uid, opts.replica);
        const key = { stream, seq, txnIdx };
        const st: StagedTxn = {
          key,
          parts: [key],
          replicaId: conflict.origin,
          replicaSeq: 0,
          deviceId: deviceId ?? '',
          schemaVersion: txn.v,
          status: 'staged',
          txn,
        };
        let outcome: RetriedInsert['outcome'] = 'present';
        let reason: string | null = null;
        if (!state().live) {
          selectActor(txn.actor ? JSON.stringify(txn.actor) : null);
          const touchPos = capturePosition(db);
          db.exec('SAVEPOINT retry_insert');
          const { result } = applyOne(
            {
              db,
              api,
              st,
              defs: (t) => captureTableDef(db, opts.scope, t) ?? null,
              replica: opts.replica,
              nowIso: opts.nowIso,
            },
            conflict.opIdx,
            op,
          );
          const broken = checkTaskTreeShape(db, treeShapePage([op]))[0];
          outcome = 'restored';
          if (result !== 'applied' || broken) {
            const last = listConflicts(db, { open: true }).findLast((c) => c.id > id);
            reason = broken
              ? broken.message
              : (last?.rule ?? last?.kind ?? 'a later write deleted the row');
            outcome = 'refused';
            db.exec('ROLLBACK TO retry_insert');
          } else if (
            conflict.origin !== opts.replica &&
            // A store that changed its replica id still wrote its own journal.
            db.prepare('SELECT 1 FROM _sync_txn WHERE txn = ?').get(txn.txn) === undefined
          ) {
            recordForeignTouches(db, touchedRows([op]), touchPos);
          }
          db.exec('RELEASE retry_insert');
        }
        if (outcome !== 'refused') {
          if (holdsInsert(state(), op, def.strip)) resolveConflict(db, id, opts.nowIso);
          else {
            outcome = 'refused';
            reason = 'the row read back differs from the insert';
          }
        }
        items.push({ id, table, uid, outcome, reason });
      }
      for (const [table, n] of Object.entries(rows)) n.after = count(table);
      const report: RetryReport = { items, rows };
      // @sync-invariant none:local-only control flow: rolls the dry run back, caught below
      if (opts.dryRun) throw new RetryDryRun(report);
      return report;
    });
  } catch (err) {
    if (err instanceof RetryDryRun) return err.report;
    throw err;
  }
}
