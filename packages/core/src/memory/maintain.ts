/**
 * Steward maintenance pass: `cleo maintain` (D11255 deliverable 2, core slice).
 *
 * One pass visits every NEXUS-registered project on this machine and runs
 * the reversible BRAIN consolidation (`runConsolidation`, trigger
 * `maintenance`) on each project's own store. Per store it:
 *
 * 1. takes a store-level file lock (`.cleo/maintain.lock`) with a TTL that
 *    its holder refreshes (the heartbeat), so any number of concurrent
 *    triggers give at most one run per store; a second run skips the store
 *    with {@link MAINTAIN_SKIP_LOCKED};
 * 2. writes a durable attempt row (`background_jobs`, operation
 *    {@link MAINTAIN_OPERATION}, a `local-only` table) with its start time,
 *    pid and phase BEFORE any BRAIN change, and closes it `complete` or
 *    `failed` with a named code;
 * 3. marks attempts left `running` by a killed run, whose lease outlived its
 *    TTL, failed with {@link MAINTAIN_FAIL_STALE}, then proceeds.
 *
 * The pass runs projects in bounded batches of one store each, oldest
 * success first (a store a killed or budget-stopped pass never reached runs
 * first next time), and stops before the next store once its time, memory
 * or batch budget is spent, reporting how far it got. The defaults are sized
 * from the T13058 probe: one consolidation of a 928-observation backlog took
 * 58.7 s at 476 MB max RSS.
 *
 * Only reversible changes are made: consolidation invalidates, supersedes or
 * zero-weights rows and never deletes from a portable table (T13060 · T13061
 * · T13062 · T13063). `brain compact` and purges are never run here.
 *
 * @task T14749
 * @epic T14723
 */

import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackgroundJob } from '../store/background-jobs.js';

/** `background_jobs.operation` of a maintain attempt row. */
export const MAINTAIN_OPERATION = 'brain.maintain';

/** Skip code: another run holds this store's maintain lock. */
export const MAINTAIN_SKIP_LOCKED = 'E_MAINTAIN_LOCKED';

/** Skip code: the registered project has no store on this machine. */
export const MAINTAIN_SKIP_NO_STORE = 'E_MAINTAIN_NO_STORE';

/** Failure code: the consolidation threw; the attempt row is closed failed. */
export const MAINTAIN_FAIL_CONSOLIDATION = 'E_MAINTAIN_CONSOLIDATION_FAILED';

/** Failure code: the store could not be opened or the attempt row not written. */
export const MAINTAIN_FAIL_STORE = 'E_MAINTAIN_STORE_FAILED';

/** Failure code written on an attempt a killed run left running past its TTL. */
export const MAINTAIN_FAIL_STALE = 'E_MAINTAIN_STALE';

/** Time to live of the store lock and the attempt lease; holders refresh both. */
export const MAINTAIN_LOCK_TTL_MS = 60_000;

/** Budget of one maintain pass. */
export interface MaintainBudget {
  /** Wall-clock budget of the pass; no new store starts after it is spent. */
  maxDurationMs: number;
  /** Resident set size ceiling; no new store starts once RSS reaches it. */
  maxRssBytes: number;
  /** Most stores (batches) visited by one pass. */
  maxProjects: number;
}

/**
 * Default budget, from the T13058 probe (58.7 s and 476 MB max RSS for one
 * consolidation of a 928-observation backlog): five such stores' time, and
 * about twice the measured RSS.
 */
export const DEFAULT_MAINTAIN_BUDGET: Readonly<MaintainBudget> = Object.freeze({
  maxDurationMs: 5 * 60_000,
  maxRssBytes: 1024 * 1024 * 1024,
  maxProjects: 25,
});

/** One store a pass may visit. */
export interface MaintainTarget {
  /** Portable project id, the attempt row's scope. */
  projectId: string;
  /** Display name. */
  name: string;
  /** Absolute project root. */
  path: string;
}

/** What happened to one store in a pass. */
export interface MaintainProjectReport extends MaintainTarget {
  /** `succeeded` and `failed` closed an attempt row; `skipped` wrote nothing. */
  status: 'succeeded' | 'failed' | 'skipped';
  /** Named skip or failure code; absent on success. */
  code?: string;
  /** Detail of a skip or failure. */
  message?: string;
  /** Id of the attempt row this run wrote. */
  attemptId?: string;
  /** Attempts of killed runs this run marked {@link MAINTAIN_FAIL_STALE}. */
  staleAttemptsFailed: number;
  /** Duration of this store's visit in milliseconds. */
  durationMs: number;
}

/** Why a pass ended. */
export type MaintainStopReason = 'complete' | 'time-budget' | 'memory-budget' | 'batch-budget';

/** Result of one maintain pass. */
export interface MaintainResult {
  /** ISO-8601 start of the pass. */
  startedAt: string;
  /** ISO-8601 end of the pass. */
  finishedAt: string;
  /** Budget the pass ran under. */
  budget: MaintainBudget;
  /** `complete` when every store was visited, else the budget that stopped it. */
  stoppedBy: MaintainStopReason;
  /** Stores visited, in visit order. */
  projects: MaintainProjectReport[];
  /** Roots of the stores the budget left for the next pass, in order. */
  remaining: string[];
  /** Counts by outcome. */
  summary: { total: number; succeeded: number; failed: number; skipped: number };
}

/** Options of {@link runMaintain}. */
export interface MaintainOptions {
  /** Budget overrides; unset fields keep {@link DEFAULT_MAINTAIN_BUDGET}. */
  budget?: Partial<MaintainBudget>;
  /** Stores to visit; defaults to the local NEXUS-registered projects. */
  targets?: MaintainTarget[];
}

/** The local (non-remote) NEXUS-registered projects. */
async function registeredTargets(): Promise<MaintainTarget[]> {
  const { nexusList } = await import('../nexus/registry.js');
  return (await nexusList())
    .filter((project) => !project.remote)
    .map((project) => ({ projectId: project.projectId, name: project.name, path: project.path }));
}

/** Marker file touched when a store's maintain attempt succeeds (ordering hint only). */
const LAST_SUCCESS_MARKER = 'maintain-last-success';

/**
 * Epoch ms of the store's last successful maintain attempt, 0 when none.
 * Read from the marker file so ordering opens no store; the attempt rows
 * remain the record.
 */
function lastSuccessAt(target: MaintainTarget): number {
  try {
    return statSync(join(target.path, '.cleo', LAST_SUCCESS_MARKER)).mtimeMs;
  } catch {
    return 0;
  }
}

/** Mark attempts a killed run left running past their lease failed. */
function failStaleAttempts(
  store: import('../store/background-jobs.js').DurableJobStore,
  now: number,
): number {
  const stale = store
    .list('running')
    .filter(
      (job: BackgroundJob) =>
        job.operation === MAINTAIN_OPERATION &&
        job.leaseExpiresAt !== null &&
        job.leaseExpiresAt <= now,
    );
  for (const job of stale) {
    store.claim(job.id, now);
    store.fail(
      job.id,
      `${MAINTAIN_FAIL_STALE}: attempt by ${job.claimedBy ?? 'an unknown run'} stopped heartbeating; its lease expired at ${new Date(job.leaseExpiresAt ?? now).toISOString()}`,
      now,
    );
  }
  return stale.length;
}

/**
 * Run one locked, attempt-recorded maintenance visit of a single store.
 *
 * @param target - The store to maintain.
 * @returns What happened; never throws for a store-level failure.
 */
export async function maintainProject(target: MaintainTarget): Promise<MaintainProjectReport> {
  const started = Date.now();
  const report = (
    status: MaintainProjectReport['status'],
    extra: Partial<MaintainProjectReport> = {},
  ): MaintainProjectReport => ({
    ...target,
    status,
    staleAttemptsFailed: 0,
    ...extra,
    durationMs: Date.now() - started,
  });

  if (!existsSync(join(target.path, '.cleo'))) {
    return report('skipped', {
      code: MAINTAIN_SKIP_NO_STORE,
      message: `no .cleo directory at ${target.path}`,
    });
  }

  const { acquireAbandonableLock } = await import('../store/lock.js');
  let lock: import('../store/lock.js').AbandonableLock;
  let compromised = false;
  try {
    lock = await acquireAbandonableLock(join(target.path, '.cleo', 'maintain'), {
      stale: MAINTAIN_LOCK_TTL_MS,
      retries: 0,
      onCompromised: () => {
        compromised = true;
      },
    });
  } catch {
    return report('skipped', {
      code: MAINTAIN_SKIP_LOCKED,
      message: `another maintain run holds ${join(target.path, '.cleo', 'maintain.lock')}`,
    });
  }

  let heartbeat: NodeJS.Timeout | undefined;
  try {
    let store: import('../store/background-jobs.js').DurableJobStore;
    let attemptId: string;
    let staleAttemptsFailed = 0;
    try {
      const [{ getDb }, { DurableJobStore }, { randomUUID }] = await Promise.all([
        import('../store/sqlite.js'),
        import('../store/background-jobs.js'),
        import('node:crypto'),
      ]);
      store = new DurableJobStore(await getDb(target.path), {
        projectId: target.projectId,
        actor: `cleo maintain pid ${process.pid}`,
        leaseMs: MAINTAIN_LOCK_TTL_MS,
      });
      staleAttemptsFailed = failStaleAttempts(store, Date.now());
      // The attempt row is written before any BRAIN change.
      attemptId = randomUUID();
      store.insert(attemptId, MAINTAIN_OPERATION, Date.now());
      store.checkpoint(
        attemptId,
        JSON.stringify({ pid: process.pid, phase: 'consolidate', startedAt: started }),
        Date.now(),
      );
    } catch (err) {
      return report('failed', {
        code: MAINTAIN_FAIL_STORE,
        message: err instanceof Error ? err.message : String(err),
      });
    }

    heartbeat = setInterval(() => {
      try {
        store.heartbeat(attemptId, Date.now());
      } catch {
        // The file lock is the exclusion; a missed lease refresh only lets a
        // later run see this attempt as stale if this process dies.
      }
    }, MAINTAIN_LOCK_TTL_MS / 3);
    heartbeat.unref();

    try {
      const { runConsolidation } = await import('./brain-lifecycle.js');
      const result = await runConsolidation(target.path, null, 'maintenance');
      clearInterval(heartbeat);
      store.complete(attemptId, result, Date.now());
      try {
        writeFileSync(join(target.path, '.cleo', LAST_SUCCESS_MARKER), `${attemptId}\n`);
      } catch {
        // Ordering hint only: the complete attempt row is the record.
      }
      return report('succeeded', { attemptId, staleAttemptsFailed });
    } catch (err) {
      clearInterval(heartbeat);
      const message = err instanceof Error ? err.message : String(err);
      try {
        store.fail(attemptId, `${MAINTAIN_FAIL_CONSOLIDATION}: ${message}`, Date.now());
      } catch {
        // Lease lost: the row stays running and the next run marks it stale.
      }
      return report('failed', {
        code: MAINTAIN_FAIL_CONSOLIDATION,
        message,
        attemptId,
        staleAttemptsFailed,
      });
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await (compromised ? lock.abandon() : lock.release().catch(() => lock.abandon()));
  }
}

/**
 * Run one bounded maintenance pass across every registered project.
 *
 * @param options - Budget overrides and, for callers that already know them,
 *   the stores to visit.
 * @returns How far the pass got and what happened to each visited store.
 * @example
 * ```ts
 * const result = await runMaintain({ budget: { maxProjects: 5 } });
 * ```
 */
export async function runMaintain(options: MaintainOptions = {}): Promise<MaintainResult> {
  const startedAt = Date.now();
  const budget: MaintainBudget = { ...DEFAULT_MAINTAIN_BUDGET, ...options.budget };
  const targets = options.targets ?? (await registeredTargets());

  const ordered = targets
    .map((t) => ({ t, at: lastSuccessAt(t) }))
    .sort((a, b) => a.at - b.at)
    .map(({ t }) => t);

  const projects: MaintainProjectReport[] = [];
  let stoppedBy: MaintainStopReason = 'complete';
  for (const target of ordered) {
    if (projects.length >= budget.maxProjects) stoppedBy = 'batch-budget';
    else if (Date.now() - startedAt >= budget.maxDurationMs) stoppedBy = 'time-budget';
    else if (process.memoryUsage().rss >= budget.maxRssBytes) stoppedBy = 'memory-budget';
    if (stoppedBy !== 'complete') break;
    projects.push(await maintainProject(target));
  }

  const count = (status: MaintainProjectReport['status']): number =>
    projects.filter((p) => p.status === status).length;
  return {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    budget,
    stoppedBy,
    projects,
    remaining: ordered.slice(projects.length).map((t) => t.path),
    summary: {
      total: ordered.length,
      succeeded: count('succeeded'),
      failed: count('failed'),
      skipped: count('skipped'),
    },
  };
}
