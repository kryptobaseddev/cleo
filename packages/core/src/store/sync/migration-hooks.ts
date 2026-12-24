/**
 * The change journal's migration-runner hooks (journal spec §2.3a rules 1, 3
 * and 5; T12343, T12775).
 *
 * - Inside each bracket, the capture triggers are dropped before a
 *   migration's statements and regenerated for the new schema before its
 *   COMMIT ({@link captureBracketHooks}).
 * - Inside each migration's bracket, before its statements, the rows in
 *   baseline (`chash` equal to the live hash) of the tables that file affects
 *   are recorded ({@link chashBaselineSnapshot}). Before its COMMIT only those
 *   rows are re-baselined, keyed by the new
 *   sync-set version, and nothing is emitted: a migration's backfill is
 *   deterministic and every replica runs it itself. A row that already
 *   diverged (an uncaptured edit) keeps its hash, and its table is marked
 *   suspect for the repair diff ({@link rebaselineChash}).
 * - Order (NEW-8, T12987): before the first pending migration, the sealer's
 *   pending work runs first: live captures are sealed and every `suspect:`
 *   table a pending file affects gets its repair diff
 *   ({@link repairSuspectTables}). Only then is the snapshot taken, so the
 *   re-baseline never hides an earlier uncaptured write. A repair that fails
 *   never blocks the open: its tables stay suspect, and the re-baseline skips
 *   them.
 * - A table no pending file affects is neither hashed nor repaired (T15691):
 *   its rows, `chash` and `suspect:` mark stay as they are, so the cost of an
 *   upgrade follows what it changes, not the size of the store.
 *
 * @task T12775
 * @task T12987
 * @task T15691
 * @module store/sync/migration-hooks
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { getLogger } from '../../logger.js';
import { type MigrationBracketHooks, migrationTouchedTables } from '../migration-runner.js';
import { captureBracketHooks, captureTableDef, syncSetTables } from './capture.js';
import { repairSuspectTables } from './repair.js';
import { hasTable } from './schema.js';
import { type ChashSnapshot, chashBaselineSnapshot, rebaselineChash } from './sealer.js';

/** Options of {@link syncMigrationHooks}. */
export interface SyncMigrationHookOptions {
  /** Seal while `sync.seal` is unreleased (tests and Gate B only). */
  readonly allowUnreleased?: boolean;
  /** The replica to seal as (default: the store's bound replica). */
  readonly replica?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The sync-set tables whose row hashes `statements` can change: the tables
 * they touch, and the tables referencing a row they can write (a reference
 * hashes as the target's uid).
 */
function affectedSyncTables(
  db: DatabaseSync,
  scope: TableScope,
  statements: readonly string[],
): string[] {
  const touched = migrationTouchedTables(db, statements);
  const rows = new Set(touched.rows);
  const direct = new Set([...rows, ...touched.altered]);
  return syncSetTables(scope).filter(
    (t) =>
      direct.has(t) ||
      [...(captureTableDef(db, scope, t)?.refs.values() ?? [])].some((r) => rows.has(r.table)),
  );
}

/**
 * The hooks the canonical open passes to the migration runner for `scope`.
 * The re-baseline runs only on a store that has sealed rows (row meta).
 *
 * @param db - The store being migrated.
 * @param scope - Its scope.
 * @param options - {@link SyncMigrationHookOptions}.
 */
export function syncMigrationHooks(
  db: DatabaseSync,
  scope: TableScope,
  options: SyncMigrationHookOptions = {},
): MigrationBracketHooks {
  const hooks: MigrationBracketHooks = { ...captureBracketHooks(db, scope) };
  if (!hasTable(db, '_sync_row_meta')) return hooks;
  // Taken inside each bracket, under the schema before that file's statements.
  let snapshot: ChashSnapshot | null = null;
  return {
    ...hooks,
    beforeMigrations: (d, pending) => {
      hooks.beforeMigrations?.(d, pending);
      // NEW-8: seal pending captures and repair the affected suspect tables
      // BEFORE the first snapshot, under the old schema. The sealer's own preconditions
      // (sync.seal, a bound replica) decide whether anything runs.
      if (!d.isTransaction) {
        try {
          const tables = affectedSyncTables(
            d,
            scope,
            pending.flatMap((m) => m.sql),
          );
          repairSuspectTables(d, { scope, tables, ...options });
        } catch (err) {
          getLogger('sync-journal').warn(
            { scope, err: err instanceof Error ? err.message : String(err) },
            'seal and repair before migrations failed; suspect tables stay suspect (T12987)',
          );
        }
      }
    },
    suspendCapture: (d, migration) => {
      hooks.suspendCapture?.(d, migration);
      snapshot = chashBaselineSnapshot(d, scope, affectedSyncTables(d, scope, migration.sql));
    },
    // Inside each bracket, after the statements and before COMMIT: the
    // re-baseline is part of the migration's transaction, so a crash or a
    // throw rolls both back and the next open runs them again.
    reinstallCapture: (d) => {
      hooks.reinstallCapture?.(d);
      if (snapshot !== null) rebaselineChash(d, scope, snapshot);
      snapshot = null;
    },
  };
}
