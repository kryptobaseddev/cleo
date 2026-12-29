/**
 * Which stores may start a readable trial (T16504).
 *
 * A trial uploads readable rows. Until T16407, T16413, T16404 and T16087 are
 * released a real project may not start one, so only a store the test harness
 * marked is let through. The mark lives in this process: no file, setting,
 * environment variable or command carries it, and a store that holds synced
 * rows or lies outside the temporary folder cannot get it.
 *
 * @task T16504
 * @module store/sync/synthetic-store
 */

import { realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { SYNC_CATALOG } from './merge/sync-catalog.js';
import { hasTable } from './schema.js';

const marked = new Set<string>();

/** The store is not a marked synthetic one. Nothing was sent or written. */
export class NotSyntheticStoreError extends Error {
  readonly code = 'E_SYNC_TRIAL_NOT_RELEASED';

  constructor(why: string) {
    super(`readable sync is not released, only a synthetic test store may try it: ${why}`);
    this.name = 'NotSyntheticStoreError';
  }
}

/** The file behind an open store, by path and inode; null for one in memory. */
function fileOf(db: DatabaseSync): { path: string; key: string } | null {
  const main = db
    .prepare('PRAGMA database_list')
    .all()
    .find((d) => d.name === 'main');
  if (typeof main?.file !== 'string' || main.file === '') return null;
  const path = realpathSync(main.file);
  const { dev, ino } = statSync(path, { bigint: true });
  return { path, key: `${dev}:${ino}:${path}` };
}

/**
 * Mark a new, empty store as synthetic for the life of this process. For the
 * test harness only: before it writes its made-up rows.
 *
 * @param db - The store, just created below the temporary folder.
 * @param scope - Which kind of store it is.
 * @throws {NotSyntheticStoreError} When it lies elsewhere or holds synced rows.
 */
export function markSyntheticStore(db: DatabaseSync, scope: TableScope): void {
  const file = fileOf(db);
  const temporary = realpathSync(tmpdir()) + sep; // scratch-allowed: only read, to compare paths
  if (!file?.path.startsWith(temporary)) {
    // @sync-invariant none:local-only refuses to mark a store; nothing is written
    throw new NotSyntheticStoreError('it is not in the temporary folder');
  }
  for (const [name, table] of Object.entries(SYNC_CATALOG[scope])) {
    if (table.sync === 'not-sent' || !hasTable(db, name)) continue;
    if (db.prepare(`SELECT 1 FROM main."${name}" LIMIT 1`).get() !== undefined) {
      // @sync-invariant none:local-only refuses to mark a store; nothing is written
      throw new NotSyntheticStoreError(`it had rows in ${name} before it was marked`);
    }
  }
  marked.add(file.key);
}

/**
 * Let only a marked store through.
 *
 * @param db - The store.
 * @throws {NotSyntheticStoreError} For every other store.
 */
export function requireSyntheticStore(db: DatabaseSync): void {
  const file = fileOf(db);
  if (file === null || !marked.has(file.key)) {
    // @sync-invariant none:local-only refuses a trial; nothing is sent or written
    throw new NotSyntheticStoreError('this store is not marked as one');
  }
}
