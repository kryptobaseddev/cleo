/**
 * Automatic main-brain sync (T13468): `cleo cloud sync` without the user
 * typing it. Runs from hooks CLEO already has, never a daemon or server of
 * its own:
 *
 *   - session end: the detached session-end worker
 *     (`sessions/session-end-snapshot.ts`), after its snapshot;
 *   - the sentient tick (`sentient/tick.ts`), at most once per
 *     {@link autoSyncIntervalMs};
 *   - a normal CLI command in a linked project (T13553,
 *     `cloud/auto-sync-command.ts`): a detached child, same interval.
 *
 * Best-effort and bounded: a store with no sync flag on, a signed-out
 * device or an unlinked project is a quiet skip; any other failure
 * (offline, refused) is recorded in `<CLEO_HOME>/auto-sync.json`, which
 * `cleo cloud status` reports as one {@link W_AUTO_SYNC_FAILED} warning.
 * Single-flight across processes under a lock, admitted by the governor as
 * `db-heavy` (skipped, not queued, under pressure). Never throws.
 *
 * @task T13468
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudWarning } from '@cleocode/contracts';
import { getLogger } from '../logger.js';
import { getCleoHome, resolveCleoDir } from '../paths.js';
import { UNRELEASED_FLAGS } from '../store/sync/flags.js';

/** Default minimum gap between tick-driven syncs. */
export const AUTO_SYNC_INTERVAL_MS = 15 * 60_000;

/** Minimum gap between session-end syncs: coalesces a burst of session ends. */
export const AUTO_SYNC_SESSION_END_MIN_MS = 60_000;

/** Upper bound on one automatic sync. */
export const AUTO_SYNC_TIMEOUT_MS = 120_000;

/** Warning code `cleo cloud status` shows for a failed automatic sync. */
export const W_AUTO_SYNC_FAILED = 'W_AUTO_SYNC_FAILED';

/** Error codes that mean "nothing to sync here", not a failure. */
const QUIET_SKIP_CODES = new Set([
  'E_SYNC_DISABLED',
  'E_NEXUS_NOT_SIGNED_IN',
  'E_NEXUS_VAULT_NOT_LINKED',
  'E_NEXUS_DEVICE_REQUIRED',
]);

/** What triggered an automatic sync. */
export type AutoSyncReason = 'session-end' | 'tick' | 'command';

/** Persisted state of automatic sync. */
export interface AutoSyncState {
  /** When the last attempt started (ISO), else absent. */
  lastAttemptAt?: string;
  /** When the last attempt succeeded (ISO), else absent. */
  lastOkAt?: string;
  /** The last failure, cleared by a success. */
  lastError?: { at: string; code: string; message: string } | null;
}

/** Outcome of {@link autoCloudSync}. */
export type AutoSyncOutcome =
  | 'synced'
  | 'throttled'
  | 'disabled'
  | 'skipped'
  | 'busy'
  | 'deferred'
  | 'failed';

/** Test seams for {@link autoCloudSync}. */
export interface AutoSyncOptions {
  /** Clock. */
  now?: Date;
  /** CLEO home holding the global store and the state file. */
  cleoHome?: string;
  /** Runs the sync; defaults to `cloudSync`. */
  sync?: (projectRoot: string) => Promise<unknown>;
  /** Whether a store has a journal push/pull flag on; defaults to a read-only check. */
  syncEnabled?: (dbPath: string) => Promise<boolean>;
  /** Governor admission; `null` = deferred. */
  admit?: () => Promise<{ release: () => Promise<void> } | null>;
  /** Whether another process is writing to a store; defaults to its live writer leases (T15192). */
  writerActive?: (dbPath: string) => boolean;
  /** Single-flight lock; throws when held. `onCompromised` fires if the lock is lost while held. */
  lock?: (
    onCompromised: (err: Error) => void,
  ) => Promise<{ release: () => Promise<void>; abandon?: () => Promise<void> }>;
  /** The unreleased flags; test seam. @defaultValue UNRELEASED_FLAGS */
  unreleasedFlags?: ReadonlySet<string>;
  /** Environment read by {@link autoSyncSuppressedBy}. @defaultValue process.env */
  env?: NodeJS.ProcessEnv;
}

/**
 * The test-runner or CI variable that suppresses every automatic sync: `VITEST` set,
 * `NODE_ENV=test`, or `CI` set to anything but empty, `0` or `false`. The one
 * predicate {@link autoCloudSync}, the command piggyback and `cleo cloud status`
 * read (T13602, T13606); an explicit `cleo cloud sync` is unaffected.
 *
 * @param env - The environment.
 * @returns `VITEST`, `NODE_ENV=test` or `CI`, or `null` when none applies.
 */
export function autoSyncSuppressedBy(env: NodeJS.ProcessEnv): string | null {
  const ci = (env['CI'] ?? '').trim().toLowerCase();
  if (env['VITEST']) return 'VITEST';
  if (env['NODE_ENV'] === 'test') return 'NODE_ENV=test';
  if (ci !== '' && ci !== '0' && ci !== 'false') return 'CI';
  return null;
}

/**
 * Whether automatic sync may run: never while both `sync.push` and
 * `sync.pull` are unreleased (T13553; T13549 releases them).
 *
 * @param unreleased - The unreleased set. @defaultValue UNRELEASED_FLAGS
 * @returns True once either flag ships.
 */
export function autoSyncReleased(unreleased: ReadonlySet<string> = UNRELEASED_FLAGS): boolean {
  return !(unreleased.has('sync.push') && unreleased.has('sync.pull'));
}

/**
 * The tick interval: `CLEO_AUTO_SYNC_INTERVAL_MIN` minutes, else
 * {@link AUTO_SYNC_INTERVAL_MS}. `0` turns the tick-driven sync off.
 *
 * @returns Milliseconds, or `null` when the tick sync is off.
 */
export function autoSyncIntervalMs(): number | null {
  const raw = process.env['CLEO_AUTO_SYNC_INTERVAL_MIN'];
  if (raw === undefined || raw.trim() === '') return AUTO_SYNC_INTERVAL_MS;
  const min = Number(raw);
  if (!Number.isFinite(min) || min < 0) return AUTO_SYNC_INTERVAL_MS;
  return min === 0 ? null : min * 60_000;
}

/** Path of the state file. */
function statePath(cleoHome: string): string {
  return join(cleoHome, 'auto-sync.json');
}

/**
 * Read the automatic sync state. Missing or malformed means empty.
 *
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 * @returns The state.
 */
export function readAutoSyncState(cleoHome: string = getCleoHome()): AutoSyncState {
  try {
    return JSON.parse(readFileSync(statePath(cleoHome), 'utf-8')) as AutoSyncState;
  } catch {
    return {};
  }
}

function writeState(cleoHome: string, state: AutoSyncState): void {
  try {
    mkdirSync(cleoHome, { recursive: true });
    // tmp then rename, so a concurrent reader never sees a torn record.
    const tmp = `${statePath(cleoHome)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`);
    renameSync(tmp, statePath(cleoHome));
  } catch {
    // Best-effort: a lost record only loses the throttle and the warning.
  }
}

/**
 * The `cleo cloud status` warning for a failed automatic sync: present while
 * the last failure is newer than the last success.
 *
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 * @returns The warning, or `null`.
 */
export function autoSyncWarning(cleoHome: string = getCleoHome()): CloudWarning | null {
  const s = readAutoSyncState(cleoHome);
  if (!s.lastError) return null;
  return {
    code: W_AUTO_SYNC_FAILED,
    message: `automatic sync failed at ${s.lastError.at} (${s.lastError.code}): ${s.lastError.message}; run \`cleo cloud sync\` to retry`,
  };
}

/** Whether a store has `sync.push` or `sync.pull` on, read-only. Absent or unreadable is off. */
async function storeSyncEnabled(dbPath: string): Promise<boolean> {
  const { existsSync } = await import('node:fs');
  if (!existsSync(dbPath)) return false;
  const [{ openCleoDbSnapshot }, { readSyncFlags }] = await Promise.all([
    import('../store/open-cleo-db.js'),
    import('../store/sync/flags.js'),
  ]);
  let snap: ReturnType<typeof openCleoDbSnapshot> | undefined;
  try {
    snap = openCleoDbSnapshot(dbPath, { readOnly: true, applyPragmas: false });
    const f = readSyncFlags(snap.db);
    return f['sync.push'] || f['sync.pull'];
  } catch {
    return false;
  } finally {
    snap?.close();
  }
}

async function defaultAdmit(): Promise<{ release: () => Promise<void> } | null> {
  try {
    const { governor } = await import('../resources/governor.js');
    const admit = await governor.acquire('db-heavy', { blocking: false });
    return admit.deferred ? null : { release: admit.release };
  } catch {
    return { release: async () => {} };
  }
}

/** Whether another process holds a live writer lease on the store at `dbPath`. Unreadable is idle. */
async function storeWriterActive(dbPath: string): Promise<boolean> {
  try {
    const { foreignWriterLeases } = await import('../store/writer-lease.js');
    return foreignWriterLeases(dbPath).length > 0;
  } catch {
    return false;
  }
}

function errorCode(err: unknown): string {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : 'E_AUTO_SYNC';
}

/**
 * Run one automatic `cloud sync` of the project and global stores, if due.
 * Never throws.
 *
 * @param projectRoot - The project whose session ended or whose tick ran.
 * @param reason - What triggered it; a tick or command honours {@link autoSyncIntervalMs}.
 * @param opts - Test seams.
 * @returns What happened.
 * @task T13468
 */
export async function autoCloudSync(
  projectRoot: string,
  reason: AutoSyncReason,
  opts: AutoSyncOptions = {},
): Promise<AutoSyncOutcome> {
  const log = getLogger('auto-sync');
  const cleoHome = opts.cleoHome ?? getCleoHome();
  const now = opts.now ?? new Date();
  try {
    // Inert until T13549 releases sync.push/sync.pull: no state read, no network.
    if (!autoSyncReleased(opts.unreleasedFlags)) return 'disabled';
    // T13606: no automatic trigger syncs under a test runner or CI.
    if (autoSyncSuppressedBy(opts.env ?? process.env) !== null) return 'disabled';
    const gap = reason === 'session-end' ? AUTO_SYNC_SESSION_END_MIN_MS : autoSyncIntervalMs();
    if (gap === null) return 'disabled';
    const due = (): boolean => {
      const last = readAutoSyncState(cleoHome).lastAttemptAt;
      return last === undefined || now.getTime() - Date.parse(last) >= gap;
    };
    if (!due()) return 'throttled';

    const enabled = opts.syncEnabled ?? storeSyncEnabled;
    const any =
      (await enabled(join(resolveCleoDir(projectRoot), 'cleo.db'))) ||
      (await enabled(join(cleoHome, 'cleo.db')));
    if (!any) return 'skipped';

    let held: { release: () => Promise<void>; abandon?: () => Promise<void> };
    // A long synchronous SQLite step can starve the lock refresh past `stale`;
    // proper-lockfile's default onCompromised throws asynchronously and would crash the daemon.
    let compromised = false;
    const onCompromised = (err: Error): void => {
      compromised = true;
      log.warn({ err, reason }, 'automatic cloud sync lock compromised');
    };
    try {
      held = await (
        opts.lock ??
        (async (onLost: (err: Error) => void) => {
          const { acquireAbandonableLock } = await import('../store/lock.js');
          mkdirSync(cleoHome, { recursive: true });
          // The lock needs its target to exist; appending nothing creates it.
          writeFileSync(statePath(cleoHome), '', { flag: 'a' });
          return acquireAbandonableLock(statePath(cleoHome), {
            retries: 0,
            stale: AUTO_SYNC_TIMEOUT_MS * 3,
            onCompromised: onLost,
          });
        })
      )(onCompromised);
    } catch {
      return 'busy';
    }
    try {
      if (!due()) return 'throttled';
      // T15192: a CLI writer at work goes first; the next trigger syncs. A writer is
      // seen only by its live writer lease (`_writer_leases`), which every write
      // through the store's accessors and bulk lanes holds; one without a lease (raw
      // SQL on the file) is not seen here, and gets in between apply frames instead.
      const stores = [join(resolveCleoDir(projectRoot), 'cleo.db'), join(cleoHome, 'cleo.db')];
      for (const db of stores) {
        if (opts.writerActive ? opts.writerActive(db) : await storeWriterActive(db)) {
          return 'deferred';
        }
      }
      const admission = await (opts.admit ?? defaultAdmit)();
      if (admission === null) return 'deferred';
      const state = readAutoSyncState(cleoHome);
      writeState(cleoHome, { ...state, lastAttemptAt: now.toISOString() });
      // The sync itself, kept so the lock and admission outlive a timeout (T13500).
      let inFlight: Promise<unknown> | undefined;
      try {
        const sync =
          opts.sync ??
          (async (root: string) => {
            const { cloudSync } = await import('./nexus-vault.js');
            return cloudSync({ projectRoot: root });
          });
        let timer: ReturnType<typeof setTimeout> | undefined;
        inFlight = sync(projectRoot);
        await Promise.race([
          inFlight,
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  Object.assign(new Error(`timed out after ${AUTO_SYNC_TIMEOUT_MS} ms`), {
                    code: 'E_AUTO_SYNC_TIMEOUT',
                  }),
                ),
              AUTO_SYNC_TIMEOUT_MS,
            );
            timer.unref?.();
          }),
        ]).finally(() => clearTimeout(timer));
        writeState(cleoHome, {
          ...state,
          lastAttemptAt: now.toISOString(),
          lastOkAt: new Date().toISOString(),
          lastError: null,
        });
        return 'synced';
      } catch (err) {
        const code = errorCode(err);
        if (QUIET_SKIP_CODES.has(code)) return 'skipped';
        // T15192: a manual `cloud sync` holds the machine's sync lock.
        if (code === 'E_NEXUS_VAULT_STORE_BUSY') return 'busy';
        const message = err instanceof Error ? err.message : String(err);
        writeState(cleoHome, {
          ...state,
          lastAttemptAt: now.toISOString(),
          lastError: { at: new Date().toISOString(), code, message },
        });
        log.warn({ reason, code, message }, 'automatic cloud sync failed');
        return 'failed';
      } finally {
        // A timed-out sync keeps running: hold the lock and admission until it
        // settles, so no second sync overlaps it and a worker never exits mid-sync.
        await inFlight?.catch(() => undefined);
        await admission.release();
      }
    } finally {
      // A compromised lock may now belong to another process: never remove its directory.
      if (compromised && held.abandon) await held.abandon();
      else await held.release().catch(() => undefined);
    }
  } catch (err) {
    log.warn({ err, reason }, 'automatic cloud sync skipped');
    return 'failed';
  }
}
