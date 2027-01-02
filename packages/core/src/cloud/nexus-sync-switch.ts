/**
 * `cleo sync disable`: flip a store's saved sync flags off, locally (T14905).
 *
 * No network and no Nexus sign-in is needed: this is the rollback step for a store
 * that is logged in with sync saved on.
 *
 * @task T14905
 * @module cloud/nexus-sync-switch
 */

import type { CloudSyncDisabled, CloudVaultScope, CloudWarning } from '@cleocode/contracts';
import { getProjectRoot } from '../paths.js';
import { reportedSessionIdFromEnv, resolveAgentIdFromEnv } from '../sessions/session-id.js';
import {
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
  resolveDualScopeDbPath,
} from '../store/dual-scope-db.js';
import {
  disableSyncFlags,
  markSyncDisabled,
  readSyncDisabled,
  SYNC_DISABLE_FLAGS,
} from '../store/sync/disable.js';
import { SYNC_FLAGS, type SyncFlag, type SyncFlagState } from '../store/sync/flags.js';

/** What `cleo sync disable` did. */
export interface SyncDisableResult {
  scope: CloudVaultScope;
  /** The store file whose saved flags were flipped. */
  dbPath: string;
  /** The flags that were on and are now off. */
  changed: SyncFlag[];
  /** The saved flags afterwards (`sync.capture` stays as it was). */
  flags: SyncFlagState;
  /** Who turned it off, when and why (T16333); `null` while push and pull are both on. */
  disabled: CloudSyncDisabled | null;
  warnings: CloudWarning[];
}

/**
 * Parse the flag argument of `cleo sync disable`.
 *
 * @param raw - `all`, `push`, `pull`, `seal`, `strict`, or the full `sync.<flag>` name; absent means all.
 * @returns The flags to turn off.
 * @throws `E_VALIDATION` for an unknown name, and for `capture` (which stays on so a re-enable loses nothing).
 */
export function parseDisableFlags(raw: string | undefined): readonly SyncFlag[] {
  if (raw === undefined || raw === 'all') return SYNC_DISABLE_FLAGS;
  const flag = (raw.startsWith('sync.') ? raw : 'sync.' + raw) as SyncFlag;
  if (flag === 'sync.capture' || !SYNC_FLAGS.includes(flag)) {
    throw Object.assign(
      new Error(
        flag === 'sync.capture'
          ? 'sync.capture is not disabled here: it keeps recording local changes so a later enable loses nothing'
          : "unknown sync flag '" + raw + "'",
      ),
      { code: 'E_VALIDATION', fix: 'use one of: all, push, pull, seal, strict' },
    );
  }
  return [flag];
}

/**
 * Turn a store's saved sync flags off.
 *
 * @param opts - `scope` (default project), `projectRoot`, the `flags` to turn off (default all
 *   four), and the `reason` to record (T16333).
 * @returns The flags changed and the saved flags afterwards.
 */
export async function disableSyncStore(
  opts: {
    scope?: CloudVaultScope;
    projectRoot?: string;
    flags?: readonly SyncFlag[];
    reason?: string;
  } = {},
): Promise<SyncDisableResult> {
  const scope = opts.scope ?? 'project';
  const dbPath =
    scope === 'global'
      ? resolveDualScopeDbPath('global')
      : resolveDualScopeDbPath('project', opts.projectRoot ?? getProjectRoot());
  const db = getDualScopeNativeDb(
    scope === 'global'
      ? await openDualScopeDbAtPath('global', dbPath)
      : await openDualScopeDbAtPath('project', dbPath),
  );
  const { changed, flags } = disableSyncFlags(db, opts.flags);
  // Remember the operator's choice so login and cloud restore do not turn sync back on.
  // A repeat that changes nothing and gives no reason keeps the first record.
  if (changed.length > 0 || opts.reason !== undefined || readSyncDisabled(db) === null) {
    markSyncDisabled(db, {
      by: resolveAgentIdFromEnv(),
      sessionId: await callerSession(opts.projectRoot),
      reason: opts.reason ?? null,
    });
  }
  return { scope, dbPath, changed, flags, disabled: readSyncDisabled(db), warnings: [] };
}

/** The caller's session, for the record; `null` when none is known. */
async function callerSession(cwd: string | undefined): Promise<string | null> {
  const fromEnv = reportedSessionIdFromEnv();
  if (fromEnv !== null) return fromEnv;
  try {
    const { resolveBoundSessionId } = await import('../store/session-store.js');
    return (await resolveBoundSessionId(cwd)) ?? null;
  } catch {
    return null;
  }
}
