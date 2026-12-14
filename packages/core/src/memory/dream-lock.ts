/**
 * Per-store dream lock: at most one BRAIN consolidation per project store at
 * a time, across every process and every entry (`cleo maintain`, the volume
 * and idle triggers, `cleo memory dream|consolidate|dedup --apply`, the
 * sentient Dream B pass).
 *
 * The lock is a proper-lockfile directory `<cleoDir>/dream.lock` with a TTL of
 * {@link DREAM_LOCK_TTL_MS}. Its holder refreshes it every
 * {@link DREAM_LOCK_REFRESH_MS}, three times as often as an attempt lease is
 * renewed, so the lock never goes stale before the lease while its holder
 * lives. A holder that dies stops refreshing and the next taker reclaims the
 * lock once the TTL passes. Losing the lock aborts {@link DreamLock.signal},
 * which a running consolidation checks between steps.
 *
 * Replaces the in-process `dreamInFlight` / `lastDreamAt` globals (T14747).
 *
 * @task T14749
 * @task T14747
 */

import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import type { RunConsolidationOptions, RunConsolidationResult } from './brain-lifecycle.js';

/** Time to live of the dream lock: a holder silent this long is presumed dead. */
export const DREAM_LOCK_TTL_MS = 60_000;

/** How often a live holder refreshes the lock's mtime. */
export const DREAM_LOCK_REFRESH_MS = 10_000;

/** Code of a dream refused or skipped because another run holds the store's lock. */
export const DREAM_LOCKED = 'E_DREAM_LOCKED';

/** Reason a consolidation stops when its holder lost the dream lock. */
export const DREAM_LOCK_LOST = 'E_DREAM_LOCK_LOST: the store dream lock was lost';

/** A held dream lock. */
export interface DreamLock {
  /** The lock directory. */
  readonly path: string;
  /** Aborted when the lock is lost (compromised); the run must stop. */
  readonly signal: AbortSignal;
  /** Release the lock; abandons it instead when it was lost. Never throws. */
  release(): Promise<void>;
}

/** The lock target of a project's store (`<target>.lock` is the directory). */
async function lockTarget(projectRoot: string): Promise<string> {
  const { resolveCleoDir } = await import('../paths.js');
  return join(resolveCleoDir(projectRoot), 'dream');
}

/**
 * Take the store's dream lock without waiting.
 *
 * @param projectRoot - Project whose store to lock.
 * @returns The held lock, or `null` when another live run holds it.
 */
export async function tryAcquireDreamLock(projectRoot: string): Promise<DreamLock | null> {
  const { acquireAbandonableLock } = await import('../store/lock.js');
  const target = await lockTarget(projectRoot);
  const controller = new AbortController();
  let held: import('../store/lock.js').AbandonableLock;
  try {
    held = await acquireAbandonableLock(target, {
      stale: DREAM_LOCK_TTL_MS,
      update: DREAM_LOCK_REFRESH_MS,
      retries: 0,
      onCompromised: (err) => controller.abort(err),
    });
  } catch {
    return null;
  }
  return {
    path: `${target}.lock`,
    signal: controller.signal,
    release: async () => {
      await (controller.signal.aborted
        ? held.abandon()
        : held.release().catch(() => held.abandon()));
    },
  };
}

/**
 * Whether a live run holds the store's dream lock (read-only).
 *
 * @param projectRoot - Project whose store to check.
 * @returns `true` while another holder refreshes the lock.
 */
export async function isDreamLocked(projectRoot: string): Promise<boolean> {
  const { isLocked } = await import('../store/lock.js');
  return isLocked(await lockTarget(projectRoot), { stale: DREAM_LOCK_TTL_MS });
}

/**
 * A `shouldStop` that stops a consolidation when its dream lock is lost, or
 * when `extra` names another reason.
 *
 * @param lock - The held lock.
 * @param extra - Further stop check (e.g. a time budget).
 * @returns The stop check for {@link RunConsolidationOptions.shouldStop}.
 */
export function stopOnLockLoss(lock: DreamLock, extra?: () => string | null): () => string | null {
  return () => (lock.signal.aborted ? DREAM_LOCK_LOST : (extra?.() ?? null));
}

/**
 * Run one consolidation under the store's dream lock.
 *
 * @param projectRoot - Project whose store to consolidate.
 * @param sessionId - Session forwarded to Step 9a.
 * @param trigger - Trigger recorded on the consolidation event.
 * @param options - Consolidation options; `shouldStop` also stops on lock loss.
 * @returns The consolidation result.
 * @throws CleoError ({@link DREAM_LOCKED}) when another run holds the lock.
 */
export async function runLockedConsolidation(
  projectRoot: string,
  sessionId: string | null,
  trigger: 'session_end' | 'maintenance' | 'scheduled' | 'manual',
  options: RunConsolidationOptions = {},
): Promise<RunConsolidationResult> {
  const lock = await tryAcquireDreamLock(projectRoot);
  if (!lock) {
    // @sync-invariant none:input-shape a concurrent run holds the store lock; nothing was written
    throw new CleoError(
      ExitCode.LOCK_TIMEOUT,
      `${DREAM_LOCKED}: another dream or maintain run holds this store's dream lock`,
      { fix: 'Wait for the running dream or `cleo maintain` pass to finish, then retry.' },
    );
  }
  try {
    const { runConsolidation } = await import('./brain-lifecycle.js');
    return await runConsolidation(projectRoot, sessionId, trigger, {
      ...options,
      shouldStop: stopOnLockLoss(lock, options.shouldStop),
    });
  } finally {
    await lock.release();
  }
}
