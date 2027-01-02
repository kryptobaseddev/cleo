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
 * device, an unlinked project or a host without a network is a quiet skip,
 * which waits for the next interval like any run; any other failure
 * (refused, no answer from the server) is recorded per stream in `<CLEO_HOME>/cache/auto-sync/`, which
 * `cleo cloud status` reports as one {@link W_AUTO_SYNC_FAILED} warning.
 * Single-flight across processes under a lock, admitted by the governor as
 * `db-heavy` (skipped, not queued, under pressure). Never throws.
 *
 * @task T13468
 */

import { hash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CloudSyncResult, CloudVaultScope, CloudWarning } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { getLogger } from '../logger.js';
import { getCleoHome, resolveCleoDir } from '../paths.js';
import { UNRELEASED_FLAGS } from '../store/sync/flags.js';
import { readNexusProjectLink } from './nexus-link-file.js';
import { projectStream } from './streams.js';

/** Default minimum gap between tick-driven syncs. */
export const AUTO_SYNC_INTERVAL_MS = 15 * 60_000;

/** Minimum gap between session-end syncs: coalesces a burst of session ends. */
export const AUTO_SYNC_SESSION_END_MIN_MS = 60_000;

/** Upper bound on one automatic sync. */
export const AUTO_SYNC_TIMEOUT_MS = 120_000;

/** Warning code `cleo cloud status` shows for a failed automatic sync. */
export const W_AUTO_SYNC_FAILED = 'W_AUTO_SYNC_FAILED';

/** A sync that only attempted reads and never had a network route to Nexus. */
export const OFFLINE_BEFORE_SYNC = Symbol('offline-before-sync');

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
  lastError?: { at: string; streamId: string; code: string; message: string } | null;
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
  /** Makes the full copies that are due after a sync that worked (T16874). */
  copy?: (projectRoot: string, scopes: readonly CloudVaultScope[]) => Promise<unknown>;
  /** Runs the sync; defaults to `cloudSync`. */
  sync?: (projectRoot: string, scope?: CloudVaultScope) => Promise<CloudSyncResult>;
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

/** The cache, like project-sync receipts, stays out of global snapshots. */
function statePath(cleoHome: string, streamId: string, apiUrl?: string): string {
  const origin = new URL(apiUrl ?? process.env['CLEO_NEXUS_API_URL'] ?? NEXUS_DEFAULT_API_URL)
    .origin;
  const key = hash('sha256', JSON.stringify([origin, streamId]));
  return join(cleoHome, 'cache', 'auto-sync', `${key}.json`);
}

/**
 * Read one stream's state. Legacy auto-sync.json has no stream identity.
 * Its times and failures cannot safely be attributed to any stream.
 *
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 * @param streamId - Project stream. Omit for the shared global store.
 * @param apiUrl - Nexus origin, defaulting to the configured server.
 * @returns The state.
 */
export function readAutoSyncState(
  cleoHome: string = getCleoHome(),
  streamId = 'global',
  apiUrl?: string,
): AutoSyncState {
  try {
    const state = JSON.parse(
      readFileSync(statePath(cleoHome, streamId, apiUrl), 'utf-8'),
    ) as AutoSyncState;
    return state?.lastAttemptAt && Number.isFinite(Date.parse(state.lastAttemptAt)) ? state : {};
  } catch {
    return {};
  }
}

function writeState(file: string, state: AutoSyncState): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    // tmp then rename, so a concurrent reader never sees a torn record.
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Best-effort: a lost record only loses the throttle and the warning.
  }
}

/**
 * The `cleo cloud status` warning for a failed automatic sync: present while
 * the last failure is newer than the last success.
 *
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 * @param streams - Enabled local streams to report. Defaults to the global store.
 * @param apiUrl - Nexus origin, defaulting to the configured server.
 * @returns The warning, or `null`.
 */
export function autoSyncWarning(
  cleoHome: string = getCleoHome(),
  streams: readonly string[] = ['global'],
  apiUrl?: string,
): CloudWarning | null {
  const messages: string[] = [];
  for (const id of streams) {
    const error = readAutoSyncState(cleoHome, id, apiUrl).lastError;
    if (error)
      messages.push(`${error.streamId} failed at ${error.at} (${error.code}): ${error.message}`);
  }
  if (!messages.length) return null;
  return {
    code: W_AUTO_SYNC_FAILED,
    message: `automatic sync: ${messages.join('; ')}. Run \`cleo cloud sync\` to retry`,
  };
}

/** Whether a store has `sync.push` or `sync.pull` on, read-only. Absent or unreadable is off. */
async function storeSyncEnabled(dbPath: string): Promise<boolean> {
  const { existsSync } = await import('node:fs');
  if (!existsSync(dbPath)) return false;
  const [{ openCleoDbSnapshot }, { isSyncFlagOn }] = await Promise.all([
    import('../store/open-cleo-db.js'),
    import('../store/sync/flags.js'),
  ]);
  let snap: ReturnType<typeof openCleoDbSnapshot> | undefined;
  try {
    snap = openCleoDbSnapshot(dbPath, { readOnly: true, applyPragmas: false });
    return isSyncFlagOn(snap.db, 'sync.push') || isSyncFlagOn(snap.db, 'sync.pull');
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
    // The link identifies the stream even when the local replica disagrees.
    // Leave that refusal to cloudSync instead of treating it as unconfigured.
    const apiUrl = process.env['CLEO_NEXUS_API_URL'] ?? NEXUS_DEFAULT_API_URL;
    const link = readNexusProjectLink(projectRoot, apiUrl);
    const ids = {
      project: link ? link.streamId || projectStream(link.remoteProjectId) : '',
      global: 'global',
    };
    const stores = {
      project: join(resolveCleoDir(projectRoot), 'cleo.db'),
      global: join(cleoHome, 'cleo.db'),
    };
    const enabled = opts.syncEnabled ?? storeSyncEnabled;
    const scopes: CloudVaultScope[] = [];
    for (const scope of ['project', 'global'] as const) {
      if (ids[scope] && (await enabled(stores[scope]))) scopes.push(scope);
    }
    if (!scopes.length) return 'skipped';
    const due = () =>
      scopes.filter((scope) => {
        const last = readAutoSyncState(cleoHome, ids[scope], apiUrl).lastAttemptAt;
        return !last || now.getTime() - Date.parse(last) >= gap;
      });
    const ready = due();
    if (!ready.length) return 'throttled';
    const target = join(cleoHome, 'auto-sync.json');
    // Upgrade lazily. A nonempty legacy file says this machine ran the old
    // scheduler, never which project succeeded. Spread first commands across
    // 4096 ms in their detached workers, before any lock or governor admission.
    if (
      reason === 'command' &&
      ready.includes('project') &&
      !readAutoSyncState(cleoHome, ids.project, apiUrl).lastAttemptAt &&
      statSync(target, { throwIfNoEntry: false })?.size
    ) {
      const delay = 1 + Number.parseInt(hash('sha256', ids.project).slice(0, 3), 16);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }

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
          // Keep the legacy file as a shared lock target across upgrades.
          writeFileSync(target, '', { flag: 'a' });
          return acquireAbandonableLock(target, {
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
      const pending = due();
      if (!pending.length) return 'throttled';
      // T15192: a CLI writer at work goes first; the next trigger syncs. A writer is
      // seen only by its live writer lease (`_writer_leases`), which every write
      // through the store's accessors and bulk lanes holds; one without a lease (raw
      // SQL on the file) is not seen here, and gets in between apply frames instead.
      for (const scope of pending) {
        const db = stores[scope];
        if (opts.writerActive ? opts.writerActive(db) : await storeWriterActive(db)) {
          return 'deferred';
        }
      }
      const admission = await (opts.admit ?? defaultAdmit)();
      if (admission === null) return 'deferred';
      // Commit only real attempts. A busy manual lock must leave the next
      // trigger eligible, just like a writer lease or a deferred admission.
      const lastAttemptAt = now.toISOString();
      const failed = async (
        scope: CloudVaultScope,
        streamId: string,
        code: string,
        detail: string,
      ) => {
        const { redactNexusDeviceSecrets } = await import('./nexus-device.js');
        const message = redactNexusDeviceSecrets(detail).split('\n', 1)[0]?.slice(0, 500) || code;
        writeState(statePath(cleoHome, ids[scope], apiUrl), {
          ...readAutoSyncState(cleoHome, ids[scope], apiUrl),
          lastAttemptAt,
          lastError: { at: new Date().toISOString(), streamId, code, message },
        });
        log.warn({ reason, scope, code }, 'automatic cloud sync failed');
      };
      // A run that could not sync still uses its slot: the daemon polls every
      // minute and this throttle is all that holds it back.
      const skipped = (scope: CloudVaultScope): void =>
        writeState(statePath(cleoHome, ids[scope], apiUrl), {
          ...readAutoSyncState(cleoHome, ids[scope], apiUrl),
          lastAttemptAt,
        });
      // The sync itself, kept so the lock and admission outlive a timeout (T13500).
      let inFlight: Promise<CloudSyncResult> | undefined;
      try {
        const sync =
          opts.sync ??
          (async (root: string, scope?: CloudVaultScope) => {
            const { cloudSync } = await import('./nexus-vault.js');
            return cloudSync({ projectRoot: root, scope });
          });
        let timer: ReturnType<typeof setTimeout> | undefined;
        inFlight = pending.length === 1 ? sync(projectRoot, pending[0]) : sync(projectRoot);
        const result = await Promise.race([
          inFlight,
          new Promise<never>((_, reject) => {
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
        let outcome: AutoSyncOutcome = 'skipped';
        const current: CloudVaultScope[] = [];
        for (const { scope, streamId, status, refused } of result.streams) {
          if (!pending.includes(scope)) continue;
          if (status === 'failed' || status === 'refused') {
            // failureText emits CODE: message. Leg refusals carry free text.
            const prefix = /^(E_[A-Z0-9_]+):\s*/.exec(refused ?? '');
            const code =
              prefix?.[1] ?? (status === 'refused' ? 'E_NEXUS_SYNC_REFUSED' : 'E_AUTO_SYNC');
            await failed(
              scope,
              streamId ?? ids[scope],
              code,
              refused?.slice(prefix?.[0].length ?? 0) || status,
            );
            outcome = 'failed';
          } else if (status === 'synced') {
            writeState(statePath(cleoHome, ids[scope], apiUrl), {
              lastAttemptAt,
              lastOkAt: new Date().toISOString(),
              lastError: null,
            });
            current.push(scope);
            if (outcome !== 'failed') outcome = 'synced';
          } else skipped(scope);
        }
        if (current.length > 0) {
          const copy =
            opts.copy ??
            (async (root: string, scopes: readonly CloudVaultScope[]) => {
              const { makeDueCopies } = await import('./daily-copy.js');
              return makeDueCopies(root, scopes, { cleoHome, apiUrl });
            });
          await copy(projectRoot, current).catch((err: unknown) => {
            log.warn({ reason, code: errorCode(err) }, 'automatic cloud copy skipped');
          });
        }
        return outcome;
      } catch (err) {
        const code = errorCode(err);
        const offline =
          code === 'E_NEXUS_UNREACHABLE' &&
          err instanceof Error &&
          err.cause === OFFLINE_BEFORE_SYNC;
        if (offline || QUIET_SKIP_CODES.has(code)) {
          for (const scope of pending) skipped(scope);
          return 'skipped';
        }
        // T15192: a manual `cloud sync` holds the machine's sync lock.
        if (code === 'E_NEXUS_VAULT_STORE_BUSY') return 'busy';
        const message = err instanceof Error ? err.message : String(err);
        for (const scope of pending) await failed(scope, ids[scope], code, message);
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
    log.warn({ reason, code: errorCode(err) }, 'automatic cloud sync skipped');
    return 'failed';
  }
}
