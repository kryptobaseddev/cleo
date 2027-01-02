/**
 * The full copy of a store in the cloud that nobody has to ask for (T16874).
 *
 * The change journal carries rows, not files, and a stream that lost its history can only be rebuilt
 * from a full copy. So after an automatic sync that worked, a store whose last look is a day old
 * gets one, through the same push as `cleo cloud push`; that push sends nothing when nothing
 * changed. It never forces.
 *
 * What is known here of the last copy is this computer's own record. Without one the answer is
 * "none known here", not "none".
 *
 * @module cloud/daily-copy
 * @task T16874
 */

import { hash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CloudPushResult, CloudVaultScope, CloudWarning } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { getLogger } from '../logger.js';
import { getCleoHome } from '../paths.js';

/**
 * No copy is made by itself while this is `true`. A full copy takes the files of its folder along,
 * and until T16873 is in place that can include a login file. Whoever removes this lock has that
 * change in the same release.
 */
export const AUTOMATIC_COPIES_LOCKED: boolean = true;

/** A store gets at most one copy by itself in this time. */
export const COPY_INTERVAL_MS = 24 * 60 * 60_000;

/** How long after a failure the next try waits. */
export const COPY_RETRY_MS = 60 * 60_000;

/** Warning code: no full copy of a syncing store is known here. */
export const W_CLOUD_COPY_NONE = 'W_CLOUD_COPY_NONE';

/** Warning code: the last automatic copy failed. */
export const W_CLOUD_COPY_FAILED = 'W_CLOUD_COPY_FAILED';

/** What this computer knows of the full copies of one store. */
export interface CloudCopyState {
  /** When the newest copy was made (ISO). */
  copyAt?: string;
  /** When it was last seen that this copy holds everything (ISO). */
  checkedAt?: string;
  /** The last failure, until a copy works. */
  lastError?: { at: string; code: string; message: string };
}

/** The store a copy is of: a project folder, or the CLEO home for the system level. */
export interface CopyStore {
  scope: CloudVaultScope;
  root: string;
}

/** The cache stays out of every copy, as for the automatic sync. */
function stateFile({ scope, root }: CopyStore, cleoHome: string, apiUrl?: string): string {
  const origin = new URL(apiUrl ?? process.env['CLEO_NEXUS_API_URL'] ?? NEXUS_DEFAULT_API_URL)
    .origin;
  let place = resolve(root);
  try {
    place = realpathSync(place);
  } catch {
    // Not there: its path as it was given.
  }
  const key = hash('sha256', JSON.stringify([origin, scope, place]));
  return join(cleoHome, 'cache', 'cloud-copy', `${key}.json`);
}

/**
 * Read what is known of a store's full copies.
 *
 * @param store - The store.
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 * @param apiUrl - Nexus origin, defaulting to the configured server.
 * @returns The state; empty when nothing is known.
 */
export function readCopyState(
  store: CopyStore,
  cleoHome: string = getCleoHome(),
  apiUrl?: string,
): CloudCopyState {
  try {
    const state = JSON.parse(readFileSync(stateFile(store, cleoHome, apiUrl), 'utf8'));
    return state !== null && typeof state === 'object' ? (state as CloudCopyState) : {};
  } catch {
    return {};
  }
}

function writeCopyState(
  store: CopyStore,
  state: CloudCopyState,
  cleoHome: string,
  apiUrl?: string,
): void {
  const file = stateFile(store, cleoHome, apiUrl);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    getLogger('cloud-copy').warn({ err: String(err) }, 'record of the cloud copy not written');
  }
}

/**
 * Note a push that worked, whoever asked for it.
 *
 * @param store - The store.
 * @param result - What the push returned.
 * @param now - The clock.
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 */
export function recordCloudCopy(
  store: CopyStore,
  result: Pick<CloudPushResult, 'apiUrl' | 'snapshot'>,
  now: Date = new Date(),
  cleoHome: string = getCleoHome(),
): void {
  const copyAt = result.snapshot?.createdAt;
  writeCopyState(
    store,
    { ...(copyAt ? { copyAt } : {}), checkedAt: now.toISOString() },
    cleoHome,
    result.apiUrl,
  );
}

/** Whether a store should get a copy now. A time in the future counts as none: the clock was off. */
export function isCopyDue({ checkedAt, lastError }: CloudCopyState, now: Date): boolean {
  const within = (at: string | undefined, ms: number): boolean => {
    const age = now.getTime() - Date.parse(at ?? '');
    return age >= 0 && age < ms;
  };
  return lastError ? !within(lastError.at, COPY_RETRY_MS) : !within(checkedAt, COPY_INTERVAL_MS);
}

/** Whether a build, a test run or another heavy job of CLEO runs or waits on this computer. */
async function heavyJobRuns(): Promise<boolean> {
  try {
    const { entryLiveness, readForeignEntries, readLedger } = await import(
      '../resources/admission-ledger.js'
    );
    return (
      readForeignEntries().length > 0 ||
      readLedger().some((entry) => entryLiveness(entry, Date.now()) === 'alive')
    );
  } catch {
    // Not known: the copy can wait for the next sync.
    return true;
  }
}

/** Test seams of {@link makeDueCopies}. */
export interface DailyCopyOptions {
  /** Clock. */
  now?: Date;
  /** CLEO home. */
  cleoHome?: string;
  /** Nexus origin. */
  apiUrl?: string;
  /** Whether copies may run by themselves. @defaultValue `!AUTOMATIC_COPIES_LOCKED` */
  allowed?: boolean;
  /** Whether another heavy job runs. */
  busy?: () => Promise<boolean>;
  /** Makes the copy, and never forces. */
  push?: (projectRoot: string, scope: CloudVaultScope) => Promise<CloudPushResult>;
}

/** How {@link makeDueCopies} ended for one store. */
export type DailyCopyOutcome = 'locked' | 'not-due' | 'busy' | 'copied' | 'unchanged' | 'failed';

/**
 * Give every store that is due its full copy, one after the other. Called by the automatic sync
 * while it holds its lock and its admission, for stores that it has just synced. Never throws.
 *
 * @param projectRoot - The project.
 * @param scopes - The stores that were synced.
 * @param opts - Test seams.
 * @returns What happened, per store.
 */
export async function makeDueCopies(
  projectRoot: string,
  scopes: readonly CloudVaultScope[],
  opts: DailyCopyOptions = {},
): Promise<Partial<Record<CloudVaultScope, DailyCopyOutcome>>> {
  const cleoHome = opts.cleoHome ?? getCleoHome();
  const done: Partial<Record<CloudVaultScope, DailyCopyOutcome>> = {};
  for (const scope of scopes) {
    if (!(opts.allowed ?? !AUTOMATIC_COPIES_LOCKED)) {
      done[scope] = 'locked';
      continue;
    }
    const store: CopyStore = { scope, root: scope === 'global' ? cleoHome : projectRoot };
    const state = readCopyState(store, cleoHome, opts.apiUrl);
    if (!isCopyDue(state, opts.now ?? new Date())) {
      done[scope] = 'not-due';
      continue;
    }
    // Asked for each store: the first copy can take minutes.
    if (await (opts.busy ?? heavyJobRuns)()) {
      done[scope] = 'busy';
      continue;
    }
    try {
      const push =
        opts.push ??
        (async (root: string, which: CloudVaultScope) => {
          const { pushNexusVault } = await import('./nexus-vault.js');
          return pushNexusVault({ projectRoot: root, scope: which });
        });
      const result = await push(projectRoot, scope);
      recordCloudCopy(store, result, opts.now, cleoHome);
      done[scope] = result.status === 'pushed' ? 'copied' : 'unchanged';
    } catch (err) {
      const { redactNexusDeviceSecrets } = await import('./nexus-device.js');
      const text = redactNexusDeviceSecrets(err instanceof Error ? err.message : String(err));
      const code =
        err instanceof Error && 'code' in err && typeof err.code === 'string'
          ? err.code
          : 'E_CLOUD_COPY';
      const at = (opts.now ?? new Date()).toISOString();
      const message = text.split('\n', 1)[0]?.slice(0, 500) || code;
      writeCopyState(store, { ...state, lastError: { at, code, message } }, cleoHome, opts.apiUrl);
      getLogger('cloud-copy').warn({ scope, code }, 'automatic cloud copy failed');
      done[scope] = 'failed';
    }
  }
  return done;
}

/** The words for a level. */
const levelOf = (scope: CloudVaultScope): string =>
  scope === 'global' ? 'the system level' : 'this project';

/**
 * What to warn about: no copy known here, or a failed one.
 *
 * @param scope - Which store; it syncs.
 * @param state - What is known of its copies.
 * @param locked - While copies do not run by themselves nothing is asked of the person either: the
 *   copy they would make by hand has the same fault. @defaultValue {@link AUTOMATIC_COPIES_LOCKED}
 * @returns The warning, or `null`.
 */
export function cloudCopyWarning(
  scope: CloudVaultScope,
  state: CloudCopyState,
  locked: boolean = AUTOMATIC_COPIES_LOCKED,
): CloudWarning | null {
  if (locked) return null;
  const retry = `cleo cloud push${scope === 'global' ? ' --scope global' : ''}`;
  if (state.lastError)
    return {
      code: W_CLOUD_COPY_FAILED,
      message: `the automatic full copy of ${levelOf(scope)} failed at ${state.lastError.at} (${state.lastError.code}): ${state.lastError.message}. CLEO tries again by itself; now: ${retry}`,
    };
  if (!state.copyAt)
    return {
      code: W_CLOUD_COPY_NONE,
      message: `no full copy of ${levelOf(scope)} in the cloud is known here. CLEO makes one by itself after the next sync; now: ${retry}`,
    };
  return null;
}
