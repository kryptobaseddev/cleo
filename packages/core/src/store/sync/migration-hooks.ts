/**
 * The change journal's migration-runner hooks (journal spec §2.3a rules 1, 3
 * and 5; T12343, T12775).
 *
 * - Inside each bracket, the capture triggers are dropped before a
 *   migration's statements and regenerated for the new schema before its
 *   COMMIT ({@link captureBracketHooks}).
 * - Before the first pending migration, the rows in baseline (`chash` equal
 *   to the live hash) are recorded ({@link chashBaselineSnapshot}). Inside
 *   each migration's bracket, before its COMMIT, only those rows are
 *   re-baselined, keyed by the new
 *   sync-set version, and nothing is emitted: a migration's backfill is
 *   deterministic and every replica runs it itself. A row that already
 *   diverged (an uncaptured edit) keeps its hash, and its table is marked
 *   suspect for the repair diff ({@link rebaselineChash}).
 * - Order (NEW-8, T12987): before the first pending migration, the sealer's
 *   pending work runs first: live captures are sealed and every `suspect:`
 *   table gets its repair diff ({@link repairSuspectTables}). Only then is the
 *   snapshot taken, so the re-baseline never hides an earlier uncaptured
 *   write. A repair that fails never blocks the open: its tables stay
 *   suspect, and the re-baseline skips them.
 *
 * @task T12775
 * @task T12987
 * @module store/sync/migration-hooks
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { getLogger } from '../../logger.js';
import type { MigrationBracketHooks } from '../migration-runner.js';
import { captureBracketHooks } from './capture.js';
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
  // The snapshot is taken before the first pending migration, under the old
  // schema; each re-baseline hands the next one its updated snapshot.
  let snapshot: ChashSnapshot | null = null;
  const syncDataVersion = (d: DatabaseSync) =>
    Number(d.prepare('PRAGMA data_version').get()?.['data_version']);
  let beforeVersion = Number.NaN;
  return {
    ...hooks,
    beforeMigrations: (d) => {
      hooks.beforeMigrations?.(d);
      // NEW-8: seal pending captures and repair suspect tables BEFORE the
      // snapshot, under the old schema. The sealer's own preconditions
      // (sync.seal, a bound replica) decide whether anything runs.
      if (!d.isTransaction) {
        try {
          repairSuspectTables(d, { scope, ...options });
        } catch (err) {
          getLogger('sync-journal').warn(
            { scope, err: err instanceof Error ? err.message : String(err) },
            'seal and repair before migrations failed; suspect tables stay suspect (T12987)',
          );
        }
      }
      beforeVersion = syncDataVersion(d);
      snapshot = chashBaselineSnapshot(d, scope);
    },
    // Inside each bracket, after the statements and before COMMIT: the
    // re-baseline is part of the migration's transaction, so a crash or a
    // throw rolls both back and the next open runs them again.
    reinstallCapture: (d, indexJournalInsert) => {
      hooks.reinstallCapture?.(d);
      if (snapshot === null) return;
      // total_changes() only sees this handle. Compare against the version
      // from BEFORE the snapshot while holding the bracket's writer lock.
      // A custom metadata trigger could turn a suspect marker or version
      // stamp into an application write. Never assume those are bookkeeping.
      const stable =
        Number.isSafeInteger(beforeVersion) &&
        syncDataVersion(d) === beforeVersion &&
        !d
          .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND tbl_name COLLATE NOCASE IN ('_sync_meta', '_sync_row_meta')
          UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE type = 'trigger' AND tbl_name COLLATE NOCASE IN ('_sync_meta', '_sync_row_meta') LIMIT 1`)
          .get();
      snapshot = rebaselineChash(
        d,
        scope,
        snapshot,
        stable && indexJournalInsert === true,
      ).snapshot;
      // Our own backfill refreshed the baseline inside this writer lock.
      // Retain the original data_version fence across it. Never reset the
      // fence to a later version observed after another writer committed.
      if (!stable) beforeVersion = Number.NaN;
    },
  };
}
