/**
 * `cleo doctor sync-journal`: the repair diff of every suspect table (journal spec
 * §4.4; S3d, T12987).
 *
 * Read-only by default: it opens the project (or, with `scope: 'global'`,
 * the global, T15146) `cleo.db` as a snapshot and
 * plans the repair of each `suspect:` table (the I, U and D ops it would
 * emit, the rows it would baseline, held and unidentified rows), writing
 * nothing. `--repair` opens the store like any command and runs
 * {@link repairSuspectTables}: seal what is pending, emit the repair ops in a
 * `repair` frame per table, seal them, verify, and clear each suspect key
 * that verifies. Rows that are gone without a recorded deletion are brought
 * back from the journal where it holds them, else named and left: nothing here
 * sends a deletion (T16720).
 *
 * @module
 * @task T12987
 */

import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { CloudStatusUndoBudget, CloudSyncDisabled, TableScope } from '@cleocode/contracts';
import {
  getDualScopeNativeDb,
  openDualScopeDb,
  resolveDualScopeDbPath,
} from '../store/dual-scope-db.js';
import { openCleoDbSnapshot } from '../store/open-cleo-db.js';
import type { RestoredRows } from '../store/sync/apply/restore-missing.js';
import { HELD_WARN_DAYS, type HoldsReport, holdsReport } from '../store/sync/held.js';
import type { UnsentRebindRow } from '../store/sync/reconcile.js';
import { type RepairReport, repairSuspectTables } from '../store/sync/repair.js';
import { activeReplica, listReplicas } from '../store/sync/replica.js';
import { readDeviceRegistry } from '../store/sync/replica-registry.js';
import { UNDO_BUDGET_BYTES } from '../store/sync/sequencing.js';
import type { HeldDeletes, UnrecordedDelete } from '../store/sync/unrecorded-deletes.js';

/** What `cleo doctor sync-journal` reports. */
export interface SyncRepairResult {
  readonly dbPath: string;
  readonly storeExists: boolean;
  readonly report: RepairReport;
  /** Missing rows brought back from the journal (T16720). */
  readonly restored: readonly RestoredRows[];
  /** Tables that stay suspect (a plan in a dry run; unverified after a repair). */
  readonly suspect: readonly string[];
  /** Local writes a sync rebase holds, with the long holds and their reason (§3.5 Rule 5). */
  readonly holds: HoldsReport;
  /** Undo against its budget: from 80% with what waits, why and what to run (§3.5 Rule 2, D5). */
  readonly undo: CloudStatusUndoBudget;
  /** The same as one line, or `null` below 80% (T16418). */
  readonly undoWarning: string | null;
  /** Who turned sync off on purpose, when and why (T16333); `null` when nobody did. */
  readonly syncDisabled: CloudSyncDisabled | null;
  /**
   * Rows an older CLEO's replica change would send again as if edited then, so
   * they could beat a newer edit on another device (T16418). Not pushed yet.
   */
  readonly rebindAtRisk: readonly UnsentRebindRow[];
  /**
   * Deletes an older CLEO recorded for rows that were only missing here, not
   * sent yet (T16784). The next push takes them out and the rows come back;
   * one that is in a package already (`packedIn`) stops the push before it.
   */
  readonly unrecordedDeletes: {
    readonly counts: readonly HeldDeletes[];
    readonly rows: ReadonlyArray<Pick<UnrecordedDelete, 'table' | 'uid' | 'why' | 'packedIn'>>;
  };
  /**
   * New replica ids an older CLEO gave this store because its undo was full
   * (T16418), as far as this device's registry knows. What it sent then may
   * have beaten newer edits of other devices: compare before trusting it.
   */
  readonly undoBudgetRebinds: readonly UndoBudgetRebind[];
}

/** A replica an older CLEO replaced at a full undo budget. */
export interface UndoBudgetRebind {
  readonly from: string;
  readonly to: string;
  readonly at: string;
}

/**
 * Plan (default) or run (`repair`) the repair diff of the project (default)
 * or global store's suspect tables.
 *
 * @param projectRoot - The project root (unused for the global scope).
 * @param options - `repair: true` writes; otherwise read-only. `scope` picks the store.
 */
export async function runSyncRepair(
  projectRoot: string | undefined,
  options: {
    readonly repair?: boolean;
    /** Which store: `project` (default) or `global` (T15146). */
    readonly scope?: TableScope;
    readonly nowMs?: number;
  } = {},
): Promise<SyncRepairResult> {
  const nowMs = options.nowMs ?? Date.now();
  const scope = options.scope ?? 'project';
  const dbPath = resolveDualScopeDbPath(scope, projectRoot);
  const dryRun = options.repair !== true;
  const none: RepairReport = { refused: null, dryRun, tables: [], sealed: { txns: 0, ops: 0 } };
  if (!existsSync(dbPath)) {
    return {
      dbPath,
      storeExists: false,
      report: none,
      restored: [],
      suspect: [],
      holds: holdsReportOfNone(),
      undo: { bytes: 0, budget: UNDO_BUDGET_BYTES, state: 'ok', exceededAt: null },
      undoWarning: null,
      syncDisabled: null,
      rebindAtRisk: [],
      unrecordedDeletes: { counts: [], rows: [] },
      undoBudgetRebinds: [],
    };
  }
  // Loaded here: `cleo doctor` loads this module without running it.
  const { readStoreSyncStream } = await import('../cloud/nexus-cloud-status.js');
  const { unsentRebindRows } = await import('../store/sync/reconcile.js');
  const { describeUndoBudget } = await import('../store/sync/undo-waiting.js');
  const { countDeletes, unrecordedDeletes } = await import('../store/sync/unrecorded-deletes.js');
  const read = async (
    db: DatabaseSync,
    report: RepairReport,
    restored: readonly RestoredRows[] = [],
  ): Promise<SyncRepairResult> => {
    const { undo, disabled } = await readStoreSyncStream(db, scope, null, dbPath);
    const deletes = unrecordedDeletes(db);
    return {
      dbPath,
      storeExists: true,
      report,
      restored,
      suspect: report.tables.filter((t) => !t.cleared).map((t) => t.table),
      holds: holdsReport(db, nowMs),
      undo,
      undoWarning: describeUndoBudget(undo),
      syncDisabled: disabled ?? null,
      rebindAtRisk: unsentRebindRows(db),
      unrecordedDeletes: {
        counts: countDeletes(deletes),
        rows: deletes.map(({ table, uid, why, packedIn }) => ({ table, uid, why, packedIn })),
      },
      undoBudgetRebinds: undoBudgetRebinds(db, scope),
    };
  };
  if (dryRun) {
    const snap = openCleoDbSnapshot(dbPath, { readOnly: true });
    try {
      return await read(snap.db, repairSuspectTables(snap.db, { scope, dryRun: true }));
    } finally {
      snap.close();
    }
  }
  const db = await openLive(scope, projectRoot);
  const first = repairSuspectTables(db, { scope });
  const lost = first.tables.filter((t) => t.counts.missing > 0).map((t) => t.table);
  const replica = activeReplica(db, scope)?.replicaId;
  if (lost.length === 0 || replica === undefined) return read(db, first);
  const { restoreMissingRows } = await import('../store/sync/apply/restore-missing.js');
  const nowIso = new Date(nowMs).toISOString();
  const restored = restoreMissingRows(db, { scope, replica, nowIso, tables: lost });
  const second = repairSuspectTables(db, { scope, tables: lost });
  return read(db, joined(first, second), restored);
}

/** One report of two passes over the same tables: what the first wrote, as the second left it. */
function joined(first: RepairReport, second: RepairReport): RepairReport {
  const after = new Map(second.tables.map((t) => [t.table, t]));
  return {
    ...second,
    tables: first.tables.map((t) => {
      const u = after.get(t.table);
      if (u === undefined) return t;
      return {
        ...u,
        counts: { ...t.counts, missing: u.counts.missing },
        sample: { ...t.sample, missing: u.sample.missing },
        frame: u.frame ?? t.frame,
      };
    }),
    sealed: {
      txns: first.sealed.txns + second.sealed.txns,
      ops: first.sealed.ops + second.sealed.ops,
    },
  };
}

/** This store's replicas that the device registry says a full undo budget ended (T16418). */
function undoBudgetRebinds(db: DatabaseSync, scope: TableScope): UndoBudgetRebind[] {
  const mine = new Set(listReplicas(db).map((r) => r.replicaId));
  return (readDeviceRegistry()?.retired({ scope }) ?? [])
    .filter((r) => r.reason === 'undo-budget' && mine.has(r.replicaId))
    .map((r) => ({ from: r.replicaId, to: r.successor, at: r.retiredAt }));
}

/** The store opened like any command (pending migrations applied). */
async function openLive(scope: TableScope, projectRoot: string | undefined): Promise<DatabaseSync> {
  return getDualScopeNativeDb(
    scope === 'global'
      ? await openDualScopeDb('global', projectRoot)
      : await openDualScopeDb('project', projectRoot),
  );
}

/** No store, no holds. */
function holdsReportOfNone(): HoldsReport {
  return { total: 0, oldestAt: null, long: [], warnDays: HELD_WARN_DAYS };
}
