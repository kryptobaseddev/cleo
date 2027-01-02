/**
 * Steward maintenance pass: `cleo maintain` (D11255 deliverable 2, core slice).
 *
 * One pass visits every NEXUS-registered project on this machine and runs
 * the reversible BRAIN consolidation (`runConsolidation`, trigger
 * `maintenance`) on each project's own store. Per store it:
 *
 * 1. takes the store's dream lock (`dream-lock.ts`), the same lock every
 *    dream entry takes, so any number of concurrent triggers give at most one
 *    run per store; a second run skips the store with
 *    {@link MAINTAIN_SKIP_LOCKED};
 * 2. writes a durable attempt row (`background_jobs`, operation
 *    {@link MAINTAIN_OPERATION}, a `local-only` table) with its start time,
 *    pid and phase BEFORE any BRAIN change, and closes it `complete` (with the
 *    pass progress: {@link MaintainPassProgress}) or `failed` with a named code;
 * 3. marks attempts left `running` by a killed run, whose lease outlived its
 *    TTL, failed with {@link MAINTAIN_FAIL_STALE}, then proceeds.
 *
 * A visit that fails before it can write an attempt row (the store cannot be
 * opened) records the failure in {@link MAINTAIN_FAILURE_RECORD}, so the
 * watchdog (`maintain-health.ts`) still shows it (T14751).
 *
 * The pass runs projects in bounded batches of one store each, the one whose
 * last visit is longest ago first. A store that a pass could not finish waits
 * its turn like the others, so it never keeps them from theirs (T15928). The time and memory budget is checked between
 * consolidation steps, so one large store cannot run unbounded, and the store
 * budget between stores. The defaults are sized from the T13058 probe: one
 * consolidation of a 928-observation backlog took 58.7 s at 476 MB max RSS.
 *
 * Steps that act on the global NEXUS store (plasticity decay) run once per
 * pass, never once per project.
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
import type { BackgroundJob, DurableJobStore } from '../store/background-jobs.js';
import type { RunConsolidationResult } from './brain-lifecycle.js';
import { DREAM_LOCK_LOST, DREAM_LOCK_TTL_MS } from './dream-lock.js';
import { MAINTAIN_FAILURE_RECORD, MAINTAIN_OPERATION } from './maintain-health.js';

export { MAINTAIN_FAILURE_RECORD, MAINTAIN_OPERATION };

/** Skip code: another run (maintain or a dream) holds this store's dream lock. */
export const MAINTAIN_SKIP_LOCKED = 'E_MAINTAIN_LOCKED';

/** Skip code: the registered project has no store on this machine. */
export const MAINTAIN_SKIP_NO_STORE = 'E_MAINTAIN_NO_STORE';

/**
 * Failure code: the project has a `.cleo` directory but no store; nothing is
 * opened or created, and no attempt row can be written (T14748).
 */
export const MAINTAIN_FAIL_NO_BRAIN_STORE = 'E_BRAIN_STORE_MISSING';

/** Failure code: the consolidation threw; the attempt row is closed failed. */
export const MAINTAIN_FAIL_CONSOLIDATION = 'E_MAINTAIN_CONSOLIDATION_FAILED';

/** Failure code: the store lock was lost mid-run; the run stopped between steps. */
export const MAINTAIN_FAIL_LOCK_LOST = 'E_MAINTAIN_LOCK_LOST';

/** Failure code: the store could not be opened or the attempt row not written. */
export const MAINTAIN_FAIL_STORE = 'E_MAINTAIN_STORE_FAILED';

/** Failure code written on an attempt a killed run left running past its TTL. */
export const MAINTAIN_FAIL_STALE = 'E_MAINTAIN_STALE';

/** Lease of an attempt row; renewed every third of it, less often than the lock refresh. */
export const MAINTAIN_LEASE_MS = DREAM_LOCK_TTL_MS;

/** Skip code: opening the store would migrate it. */
export const MAINTAIN_SKIP_MIGRATION = 'E_MAINTAIN_MIGRATION_PENDING';

/** Budget of one maintain pass. */
export interface MaintainBudget {
  /** Wall-clock budget of the pass; checked between consolidation steps. */
  maxDurationMs: number;
  /** Resident set size ceiling; checked between consolidation steps. */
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

/** Why a pass ended. */
export type MaintainStopReason = 'complete' | 'time-budget' | 'memory-budget' | 'batch-budget';

/**
 * How far a pass got, as of the end of one store's visit. Stored in that
 * store's attempt row result (`pass`), so the record survives the process.
 */
export interface MaintainPassProgress {
  /** Id of the pass (shared by every attempt row it wrote). */
  passId: string;
  /** `complete` while the pass continues or finished; else the budget that stopped it. */
  stoppedBy: MaintainStopReason;
  /** Roots of the stores visited so far, this one included. */
  storesDone: string[];
  /** Roots of the stores still to visit (left for the next pass when stopped). */
  storesRemaining: string[];
}

/** What happened to one store in a pass. */
export interface MaintainProjectReport extends MaintainTarget {
  /**
   * `succeeded` closed its attempt row complete. `failed` closed it failed when
   * one was written (`attemptId` set); a failure before it (no store,
   * `E_BRAIN_STORE_MISSING`, or a store that could not be opened) wrote none.
   * `skipped` wrote nothing. `checked`: a check-only pass found a readable
   * store at its current schema and wrote nothing.
   */
  status: 'succeeded' | 'failed' | 'skipped' | 'checked';
  /** Named skip or failure code; absent on success. */
  code?: string;
  /** Detail of a skip or failure, or of an attempt bookkeeping problem. */
  message?: string;
  /** Id of the attempt row this run wrote. */
  attemptId?: string;
  /** Consolidation step the budget (or a lost lock) stopped this store before, and why. */
  stoppedBefore?: { step: string; reason: string };
  /** Attempts of killed runs this run marked {@link MAINTAIN_FAIL_STALE}. */
  staleAttemptsFailed: number;
  /** Duration of this store's visit in milliseconds. */
  durationMs: number;
}

/** Result of one maintain pass. */
export interface MaintainResult {
  /** Id of the pass, also in each attempt row's result. */
  passId: string;
  /** ISO-8601 start of the pass. */
  startedAt: string;
  /** ISO-8601 end of the pass. */
  finishedAt: string;
  /** Budget the pass ran under. */
  budget: MaintainBudget;
  /** `complete` when every store was visited in full, else the budget that stopped it. */
  stoppedBy: MaintainStopReason;
  /** Stores visited, in visit order. */
  projects: MaintainProjectReport[];
  /** Roots of the stores the budget left for the next pass, in order. */
  remaining: string[];
  /** Global NEXUS plasticity decay, run once for the pass; null when it did not run. */
  nexusEdgesDecayed: number | null;
  /** Counts by outcome. */
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    skipped: number;
    checked: number;
  };
}

/** Options of {@link runMaintain}. */
export interface MaintainOptions {
  /** Budget overrides; unset fields keep {@link DEFAULT_MAINTAIN_BUDGET}. */
  budget?: Partial<MaintainBudget>;
  /** Stores to visit; defaults to the local NEXUS-registered projects. */
  targets?: MaintainTarget[];
  /**
   * Only check that each store can be read and is at its current schema: no
   * lock, no attempt row, no BRAIN change, and no `maxProjects` limit. The
   * scheduled pass runs this way until consolidation is fit to run unattended
   * (T15928).
   */
  checkOnly?: boolean;
}

/** Pass context handed to one store's visit. */
export interface MaintainVisitContext {
  /** Budget stop reason now, or null while budget remains. */
  budgetStop: () => Exclude<MaintainStopReason, 'complete' | 'batch-budget'> | null;
  /** See {@link MaintainOptions.checkOnly}. */
  checkOnly?: boolean;
  /** Progress as of the end of this visit, given whether the budget stopped it inside. */
  progress: (stoppedInside: MaintainStopReason | null) => MaintainPassProgress;
}

/** Marker file written when a visit to a store starts (ordering hint only). */
const LAST_VISIT_MARKER = 'maintain-last-visit';

/** Record a failure that left no attempt row; best-effort, the report still carries it. */
function recordNoRowFailure(cleoDir: string, report: MaintainProjectReport): void {
  try {
    writeFileSync(
      join(cleoDir, MAINTAIN_FAILURE_RECORD),
      `${JSON.stringify({ at: new Date().toISOString(), code: report.code, message: report.message ?? '' })}\n`,
    );
  } catch {
    // The returned report names the failure; the record is for the watchdog only.
  }
}

/**
 * Whether opening the store would migrate it: it is legacy-only, or it holds
 * tables and a lineage that ran in it is behind this CLI. Read-only. A pass nobody started
 * leaves that to the next command run in the project (T15926). An empty store
 * has nothing to migrate.
 */
async function wouldMigrate(cleoDir: string): Promise<boolean> {
  const dbPath = join(cleoDir, 'cleo.db');
  if (!existsSync(dbPath)) return true;
  const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  const { readMigrationFilesCached } = await import('../store/migration-files.js');
  const { pendingMigrations } = await import('../store/worktree-build-guard.js');
  const { resolveCorePackageMigrationsFolder } = await import(
    '../store/resolve-migrations-folder.js'
  );
  const snapshot = openCleoDbSnapshot(dbPath);
  try {
    const { db } = snapshot;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) return false;
    return ['drizzle-cleo-project', 'drizzle-tasks', 'drizzle-brain'].some((lineage) => {
      const local = readMigrationFilesCached(resolveCorePackageMigrationsFolder(lineage));
      const pending = pendingMigrations(db, local).length;
      // A lineage that never ran here only creates its tables.
      return pending > 0 && pending < local.length;
    });
  } finally {
    snapshot.close();
  }
}

/** The local (non-remote) NEXUS-registered projects. */
async function registeredTargets(): Promise<MaintainTarget[]> {
  const { nexusList } = await import('../nexus/registry.js');
  return (await nexusList())
    .filter((project) => !project.remote)
    .map((project) => ({ projectId: project.projectId, name: project.name, path: project.path }));
}

/** The project's `.cleo` directory. */
async function cleoDirOf(target: MaintainTarget): Promise<string> {
  const { resolveCleoDir } = await import('../paths.js');
  return resolveCleoDir(target.path);
}

/**
 * Epoch ms of the store's last maintain visit, finished or not, 0 when none. Read from
 * the marker file so ordering opens no store; the attempt rows remain the
 * record.
 */
async function lastVisitAt(target: MaintainTarget): Promise<number> {
  try {
    return statSync(join(await cleoDirOf(target), LAST_VISIT_MARKER)).mtimeMs;
  } catch {
    return 0;
  }
}

/** Mark attempts a killed run left running past their lease failed. */
function failStaleAttempts(store: DurableJobStore, now: number): number {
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
 * Close an attempt whose work committed. When only the lease bookkeeping
 * lapsed (the heartbeat missed while the store was busy), the row is
 * reclaimed and closed; the work is never reported failed for that.
 *
 * @returns Null on success, else why the row could not be closed.
 */
function closeCompleted(store: DurableJobStore, attemptId: string, result: object): string | null {
  try {
    store.complete(attemptId, result, Date.now());
    return null;
  } catch {
    try {
      store.claim(attemptId, Date.now());
      store.complete(attemptId, result, Date.now());
      return null;
    } catch (err) {
      return `work committed, but the attempt row could not be closed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

/**
 * Run one locked, attempt-recorded maintenance visit of a single store.
 * Steps acting on the global NEXUS store are left to the pass.
 *
 * @param target - The store to maintain.
 * @param context - Pass budget and progress; a lone visit has no budget.
 * @returns What happened; never throws for a store-level failure.
 */
export async function maintainProject(
  target: MaintainTarget,
  context: MaintainVisitContext = {
    budgetStop: () => null,
    progress: (stoppedInside) => ({
      passId: 'single',
      stoppedBy: stoppedInside ?? 'complete',
      storesDone: [target.path],
      storesRemaining: [],
    }),
  },
): Promise<MaintainProjectReport> {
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

  const cleoDir = await cleoDirOf(target);
  if (!existsSync(cleoDir)) {
    return report('skipped', {
      code: MAINTAIN_SKIP_NO_STORE,
      message: `no .cleo directory at ${cleoDir}`,
    });
  }

  // Before every check that may end the visit: a store that waits for a migration, is locked or
  // cannot be opened uses a place in the batch too, so this was its turn (T15928).
  if (!context.checkOnly) {
    try {
      writeFileSync(join(cleoDir, LAST_VISIT_MARKER), `${new Date(started).toISOString()}\n`);
    } catch {
      // Ordering hint only: the attempt row is the record.
    }
  }

  // T14748: a project whose `.cleo` has no store fails by name. Probed before
  // the lock and `getDb`, which would create an empty store (or restore one)
  // and report success with zero counts. No store, so no attempt row: the
  // failure is recorded in the pass report.
  try {
    const { assertProjectBrainStore } = await import('../store/memory-sqlite.js');
    await assertProjectBrainStore(target.path);
  } catch (err) {
    const failed = report('failed', {
      code: MAINTAIN_FAIL_NO_BRAIN_STORE,
      message: err instanceof Error ? err.message : String(err),
    });
    if (!context.checkOnly) recordNoRowFailure(cleoDir, failed);
    return failed;
  }

  try {
    if (await wouldMigrate(cleoDir)) {
      return report('skipped', {
        code: MAINTAIN_SKIP_MIGRATION,
        message: `the store at ${cleoDir} needs a migration; the next cleo command run in that project does it`,
      });
    }
  } catch (err) {
    const failed = report('failed', {
      code: MAINTAIN_FAIL_STORE,
      message: err instanceof Error ? err.message : String(err),
    });
    if (!context.checkOnly) recordNoRowFailure(cleoDir, failed);
    return failed;
  }
  if (context.checkOnly) return report('checked');

  const { tryAcquireDreamLock, stopOnLockLoss } = await import('./dream-lock.js');
  const lock = await tryAcquireDreamLock(target.path);
  if (!lock) {
    return report('skipped', {
      code: MAINTAIN_SKIP_LOCKED,
      message: `another maintain or dream run holds ${join(cleoDir, 'dream.lock')}`,
    });
  }

  let heartbeat: NodeJS.Timeout | undefined;
  try {
    let store: DurableJobStore;
    let attemptId: string;
    let staleAttemptsFailed = 0;
    try {
      const [{ getDb }, { DurableJobStore: JobStore }, { randomUUID }] = await Promise.all([
        import('../store/sqlite.js'),
        import('../store/background-jobs.js'),
        import('node:crypto'),
      ]);
      store = new JobStore(await getDb(target.path), {
        projectId: target.projectId,
        actor: `cleo maintain pid ${process.pid}`,
        leaseMs: MAINTAIN_LEASE_MS,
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
      const failed = report('failed', {
        code: MAINTAIN_FAIL_STORE,
        message: err instanceof Error ? err.message : String(err),
      });
      recordNoRowFailure(cleoDir, failed);
      return failed;
    }

    heartbeat = setInterval(() => {
      try {
        store.heartbeat(attemptId, Date.now());
      } catch {
        // The dream lock is the exclusion; a missed lease refresh is recovered
        // when the row is closed (closeCompleted).
      }
    }, MAINTAIN_LEASE_MS / 3);
    heartbeat.unref();

    let result: RunConsolidationResult;
    try {
      const { runConsolidation, UNATTENDED_MAX_ENDED } = await import('./brain-lifecycle.js');
      result = await runConsolidation(target.path, null, 'maintenance', {
        includeGlobalSteps: false,
        callModels: false,
        learnWeights: false,
        maxEnded: UNATTENDED_MAX_ENDED,
        shouldStop: stopOnLockLoss(lock, context.budgetStop),
      });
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
    clearInterval(heartbeat);

    const stop = result.stoppedBefore;
    if (stop?.reason === DREAM_LOCK_LOST) {
      // Another run may hold the store now: stop and record it, never retry here.
      try {
        store.fail(
          attemptId,
          `${MAINTAIN_FAIL_LOCK_LOST}: stopped before step ${stop.step}`,
          Date.now(),
        );
      } catch {
        // Lease lost too: the next run marks the row stale.
      }
      return report('failed', {
        code: MAINTAIN_FAIL_LOCK_LOST,
        message: `the store dream lock was lost; stopped before step ${stop.step}`,
        attemptId,
        staleAttemptsFailed,
        stoppedBefore: stop,
      });
    }

    const stoppedInside: MaintainStopReason | null = stop
      ? stop.reason === 'memory-budget'
        ? 'memory-budget'
        : 'time-budget'
      : null;
    const bookkeeping = closeCompleted(store, attemptId, {
      ...result,
      pass: context.progress(stoppedInside),
    });
    return report('succeeded', {
      attemptId,
      staleAttemptsFailed,
      ...(stop && { stoppedBefore: stop }),
      ...(bookkeeping !== null && { message: bookkeeping }),
    });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await lock.release();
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
  const { randomUUID } = await import('node:crypto');
  const passId = randomUUID();
  const budget: MaintainBudget = { ...DEFAULT_MAINTAIN_BUDGET, ...options.budget };
  const targets = options.targets ?? (await registeredTargets());

  const ordered = (await Promise.all(targets.map(async (t) => ({ t, at: await lastVisitAt(t) }))))
    .sort((a, b) => a.at - b.at)
    .map(({ t }) => t);

  const budgetStop = (): 'time-budget' | 'memory-budget' | null => {
    if (Date.now() - startedAt >= budget.maxDurationMs) return 'time-budget';
    if (process.memoryUsage().rss >= budget.maxRssBytes) return 'memory-budget';
    return null;
  };
  // The stop decision after a store, written into that store's attempt row.
  const stopAfter = (done: number, stoppedInside: MaintainStopReason | null) => {
    if (stoppedInside) return stoppedInside;
    if (done >= ordered.length) return 'complete';
    if (!options.checkOnly && visited >= budget.maxProjects) return 'batch-budget';
    return budgetStop() ?? 'complete';
  };

  const projects: MaintainProjectReport[] = [];
  let stoppedBy: MaintainStopReason = 'complete';
  // A project with no store costs nothing, so it uses no place in the batch;
  // missing ones sort first and would otherwise fill every pass (T15926).
  let visited = 0;
  for (const target of ordered) {
    const done = projects.length + 1;
    if (existsSync(join(target.path, '.cleo'))) visited++;
    const report = await maintainProject(target, {
      budgetStop,
      checkOnly: options.checkOnly,
      // A store the budget stopped inside is not done: it stays remaining.
      progress: (stoppedInside) => ({
        passId,
        stoppedBy: stopAfter(done, stoppedInside),
        storesDone: [...projects.map((p) => p.path), ...(stoppedInside ? [] : [target.path])],
        storesRemaining: [
          ...(stoppedInside ? [target.path] : []),
          ...ordered.slice(done).map((t) => t.path),
        ],
      }),
    }).catch(
      (err: unknown): MaintainProjectReport => ({
        // One unusable project (a removed worktree, say) never ends the pass.
        ...target,
        status: 'failed',
        code: MAINTAIN_FAIL_STORE,
        message: err instanceof Error ? err.message : String(err),
        staleAttemptsFailed: 0,
        durationMs: 0,
      }),
    );
    projects.push(report);
    const reason = report.stoppedBefore?.reason;
    stoppedBy = stopAfter(
      done,
      reason === 'time-budget' || reason === 'memory-budget' ? reason : null,
    );
    if (stoppedBy !== 'complete') break;
  }

  // The global NEXUS steps run once per pass, after every visited store.
  let nexusEdgesDecayed: number | null = null;
  if (projects.some((p) => p.status === 'succeeded')) {
    try {
      const { applyPlasticityDecay } = await import('./nexus-plasticity.js');
      nexusEdgesDecayed = (await applyPlasticityDecay()).updated;
    } catch {
      // Best-effort, as in runConsolidation Step 6c; idempotent on retry.
    }
  }

  const count = (status: MaintainProjectReport['status']): number =>
    projects.filter((p) => p.status === status).length;
  const unfinished = projects
    .filter((p) => p.status === 'succeeded' && p.stoppedBefore)
    .map((p) => p.path);
  return {
    passId,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    budget,
    stoppedBy,
    projects,
    remaining: [...unfinished, ...ordered.slice(projects.length).map((t) => t.path)],
    nexusEdgesDecayed,
    summary: {
      total: ordered.length,
      succeeded: count('succeeded'),
      failed: count('failed'),
      skipped: count('skipped'),
      checked: count('checked'),
    },
  };
}
