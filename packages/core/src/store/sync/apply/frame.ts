/**
 * The synchronous apply frame (T12344; journal spec §3.2 "withApplyFrame").
 *
 * Every remote op is applied inside one apply frame: a single
 * `BEGIN IMMEDIATE … COMMIT` holding a `_sync_frame` row of kind `apply`, so
 * the capture triggers label the frame's captures and the sealer subtracts
 * the frame's apply intents from them (§3.3). The frame body is SYNCHRONOUS:
 * an `await` inside it would let another writer on the same handle interleave
 * its writes into the frame, and they would be subtracted as if the apply had
 * written them.
 *
 * - {@link runApplyFrame} awaits the async preparation first (unsealing,
 *   loading), then queues the frame behind the handle's foreground
 *   transactions and committed effects (`scheduleTaskBackground`), and only
 *   then runs the synchronous body.
 * - {@link withApplyFrame} is the frame itself:
 *   - it opens the only transaction, BEGIN IMMEDIATE, once: the handle's
 *     `busy_timeout` does the waiting (30 s on dual-scope handles), so the
 *     main thread blocks at most that long, and a BUSY after it is thrown,
 *     never retried mid-frame;
 *   - it inserts the frame row and calls the body with the API;
 *   - **type guard:** the body's return type excludes `PromiseLike`;
 *   - **runtime guard:** a thenable return rolls back and throws
 *     `E_SYNC_APPLY_ASYNC`;
 *   - any API call after the frame ended throws (`assertActive`).
 *
 * @module store/sync/apply/frame
 * @task T12344
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { finishCaptureFrame, openCaptureFrame } from '../capture.js';
import { receiveClock } from '../clock-store.js';
import { type ApplyWriteApi, createApplyWriteApi } from './write-api.js';

/**
 * A frame misuse (an async body, a nested call, a call after the frame
 * ended), or a deferred foreign key the frame's COMMIT refused, with the rows
 * named (`E_SYNC_APPLY_FK`, T13868).
 */
export class ApplyFrameError extends Error {
  constructor(
    readonly code:
      | 'E_SYNC_APPLY_ASYNC'
      | 'E_SYNC_APPLY_NESTED'
      | 'E_SYNC_APPLY_ENDED'
      | 'E_SYNC_APPLY_FK',
    message: string,
  ) {
    super(message);
    this.name = 'ApplyFrameError';
  }
}

/**
 * The rows a failed COMMIT's deferred foreign keys point away from, named for
 * the refusal (T13868): a bare "FOREIGN KEY constraint failed" on every sync
 * says nothing about which row to repair. Null when `err` is no FK failure or
 * nothing is pending (an immediate check already undid its statement).
 */
function namedFkFailure(db: DatabaseSync, err: unknown): ApplyFrameError | null {
  if (!(err instanceof Error) || !err.message.includes('FOREIGN KEY constraint failed')) {
    return null;
  }
  const rows = db.prepare('PRAGMA main.foreign_key_check').all() as Array<{
    table: string;
    rowid: number | null;
    parent: string;
  }>;
  if (rows.length === 0) return null;
  const uidOf = (table: string, rowid: number | null): string | null => {
    try {
      const row = db
        .prepare(`SELECT uid FROM main."${table.replaceAll('"', '""')}" WHERE rowid = ?`)
        .get(rowid) as { uid: string | null } | undefined;
      return row?.uid ?? null;
    } catch {
      return null; // a table without a uid column: the rowid names the row
    }
  };
  const named = rows
    .slice(0, 5)
    .map((r) => `${r.table} ${uidOf(r.table, r.rowid) ?? `rowid ${r.rowid}`} → ${r.parent}`);
  const more = rows.length > 5 ? ` (+${rows.length - 5} more)` : '';
  // @sync-invariant none:local-only the frame rolls back whole; this only names the rows the deferred FK check refused
  return new ApplyFrameError(
    'E_SYNC_APPLY_FK',
    `FOREIGN KEY constraint failed: ${named.join('; ')}${more}`,
  );
}

/** A synchronous result: never a thenable. */
export type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;

/** Everything a frame body may do. */
export interface ApplyApi extends ApplyWriteApi {
  /** The frame id, or null when capture is off on this connection. */
  readonly frame: string | null;
  /**
   * Merge a remote HLC into this replica's clock (§1.3). Returns the new
   * clock, or `held` when the remote clock is beyond the skew limit.
   */
  clockReceive(
    replica: string,
    remoteHlc: string,
    nowMs: number,
  ): { held: false; clock: string } | { held: true };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/**
 * Run `fn` as one apply frame on `db`: the only transaction, with a
 * `_sync_frame` row of kind `apply`, committed when `fn` returns.
 *
 * @param db - The store; must not be inside a transaction.
 * @param scope - The store's scope.
 * @param actor - The frame's actor (JSON of the remote writer), or null.
 * @param fn - The synchronous body. Change capture actor between transactions of one rebase page.
 * @returns What `fn` returned.
 * @throws {ApplyFrameError} On a nested call or a thenable result.
 * @throws SQLITE_BUSY when another writer holds the store past `busy_timeout`.
 */
export function withApplyFrame<T>(
  db: DatabaseSync,
  scope: TableScope,
  actor: string | null,
  fn: (api: ApplyApi, selectActor: (actor: string | null) => void) => SyncResult<T>,
): SyncResult<T> {
  if (db.isTransaction) {
    // @sync-invariant none:local-only programming-error guard on the local apply frame
    throw new ApplyFrameError(
      'E_SYNC_APPLY_NESTED',
      'an apply frame must open the only transaction',
    );
  }
  // One attempt: busy_timeout already waits inside SQLite. A retry loop on
  // top multiplied that wait while blocking the event loop (#1872 LOW-1).
  db.exec('BEGIN IMMEDIATE');
  let active = true;
  const assertActive = (): void => {
    if (!active) {
      // @sync-invariant none:local-only programming-error guard: the frame's API outlived the frame
      throw new ApplyFrameError('E_SYNC_APPLY_ENDED', 'the apply frame has ended');
    }
  };
  try {
    let frame = openCaptureFrame(db, 'apply', actor);
    const api: ApplyApi = {
      get frame() {
        return frame;
      },
      ...createApplyWriteApi(db, scope, () => frame, assertActive),
      clockReceive(replica, remoteHlc, nowMs) {
        assertActive();
        return receiveClock(db, replica, remoteHlc, nowMs);
      },
    };
    const out = fn(api, (next) => {
      assertActive();
      if (actor === next) return;
      finishCaptureFrame(db, frame);
      actor = next;
      frame = openCaptureFrame(db, 'apply', actor);
    });
    if (isThenable(out)) {
      // Never leave the dropped promise unhandled: a rejection would crash
      // the process (#1872 LOW-2).
      Promise.resolve(out).then(undefined, () => undefined);
      // @sync-invariant none:local-only programming-error guard: an async body would let writers interleave into the frame
      throw new ApplyFrameError(
        'E_SYNC_APPLY_ASYNC',
        'an apply frame body must be synchronous (it returned a thenable)',
      );
    }
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    return out;
  } catch (err) {
    if (db.isTransaction) {
      const named = namedFkFailure(db, err);
      db.exec('ROLLBACK');
      if (named) throw named;
    }
    throw err;
  } finally {
    active = false;
  }
}

/**
 * Prepare asynchronously, then run one apply frame queued behind the
 * handle's foreground transactions (§3.2 steps 1–3).
 *
 * @param db - The store.
 * @param scope - The store's scope.
 * @param actor - The frame's actor, or null.
 * @param prepare - Async preparation (unsealing secrets, loading); its result is passed in.
 * @param fn - The synchronous body.
 * @returns What `fn` returned.
 */
export async function runApplyFrame<P, T>(
  db: DatabaseSync,
  scope: TableScope,
  actor: string | null,
  prepare: () => Promise<P>,
  fn: (api: ApplyApi, prepared: P) => SyncResult<T>,
): Promise<SyncResult<T>> {
  const prepared = await prepare();
  // Loaded here: the accessor module is large, and the frame itself needs none of it.
  const { scheduleTaskBackground } = await import('../../sqlite-data-accessor.js');
  let out: SyncResult<T> | undefined;
  await scheduleTaskBackground(db, async () => {
    out = withApplyFrame(db, scope, actor, (api) => fn(api, prepared));
  });
  return out as SyncResult<T>;
}
