/**
 * Sentient Loop Tick — Single-iteration tick runner for the Tier-1 daemon.
 *
 * A tick is one complete pass of:
 *   1. Check killSwitch (abort if true)
 *   2. Pick an unblocked task via @cleocode/core/sdk
 *   3. Check killSwitch again (abort if true)
 *   4. Spawn worker via `cleo orchestrate spawn <taskId> --adapter <adapter>`
 *   5. Check killSwitch again before recording result
 *   6. Record success (receipt + stats) or failure (retry/backoff)
 *
 * Each step re-reads the state file so that a killSwitch flipped mid-tick is
 * honoured on the very next instruction (Round 2 audit §1: "mid-experiment
 * kill limbo").
 *
 * Rate limit: driven by the cron schedule (`*\/5 * * * *` → ≤12 ticks/hour ≤
 * 12 spawns/hour). No in-tick sleep is required — cron provides the cadence.
 *
 * Scoped OUT: Tier 2 (propose) and Tier 3 (sandbox auto-merge) per ADR-054.
 *
 * @task T946
 * @see ADR-054 — Sentient Loop Tier-1
 */

import type { Task, TaskType } from '@cleocode/contracts';
import { pushWarning } from '@cleocode/lafs';
import {
  type ReVerifyOptions,
  reVerifyWorkerReport,
  type WorkerReport,
} from '../orchestrate/worker-verify.js';
import {
  CONTEXT_STALENESS_SCAN_INTERVAL_MS,
  type ContextStalenessScanOutcome,
} from './detectors/context-staleness.js';
import { DREAM_CYCLE_INTERVAL_MS } from './dream-cycle.js';
import { HYGIENE_SCAN_INTERVAL_MS } from './hygiene-scan.js';
import { DRIFT_SCAN_INTERVAL_MS } from './stage-drift-tick.js';
import {
  incrementStats,
  patchSentientState,
  readSentientState,
  type SentientState,
  type StuckTaskRecord,
} from './state.js';

// NOTE: `checkAndDream` is lazy-imported inside `maybeTriggerDream` to keep the
// test surface small — tests that don't exercise the dream path never load
// the brain.db stack.
// NOTE: `safeRunStageDriftScan` is lazy-imported inside `maybeTriggerStageDriftScan`
// for the same reason — tests that don't exercise drift never load that module.

// ---------------------------------------------------------------------------
// Dream-cycle trigger constants (T996)
// ---------------------------------------------------------------------------

/**
 * Number of new brain observations since the last consolidation that causes
 * the tick loop to trigger a dream cycle (volume tier).
 * Configurable via the injected `dreamVolumeThreshold` option.
 */
export const DREAM_VOLUME_THRESHOLD_DEFAULT = 50;

/**
 * Number of consecutive no-task ticks before the idle dream trigger fires.
 * Represents "N idle ticks" — when no task has been picked for this many
 * consecutive ticks, the system is considered sufficiently idle.
 */
export const DREAM_IDLE_TICKS_DEFAULT = 5;

// NOTE: `@cleocode/core/sdk` and `@cleocode/core/tasks` are lazy-imported
// inside the helpers that use them (`defaultPickTask`, writeSuccessReceipt,
// writeFailureReceipt). That keeps the test surface tiny — tests that inject
// their own `pickTask` / `spawn` never trigger the real SDK load.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default adapter used when spawning workers. */
export const DEFAULT_ADAPTER = 'claude-code' as const;

/**
 * Backoff delays between successive retries for the same task (milliseconds).
 * Index n = delay before attempt n+1. After exhaustion the task is `stuck`.
 * 30 s → 5 min → 30 min, then the task is marked stuck.
 */
export const RETRY_BACKOFF_MS: readonly number[] = [30_000, 300_000, 1_800_000];

/**
 * Maximum spawn attempts per task before it is classified as `stuck`.
 * Matches RETRY_BACKOFF_MS.length but surfaced as a named constant for
 * readability in tests and status output.
 */
export const MAX_TASK_ATTEMPTS = RETRY_BACKOFF_MS.length;

/**
 * Consecutive `pending` re-verifications (test slot busy) a task may collect
 * before the next one counts as a failed attempt (T12962). Each waits twice
 * as long as the one before, from `RETRY_BACKOFF_MS[0]`, capped at
 * {@link PENDING_VERIFY_MAX_BACKOFF_MS}: 30 s, 1, 2, 4, 8, 16 min.
 */
export const MAX_PENDING_VERIFY = 6;

/** Longest wait between two pending re-verifications of one task (T12962). */
export const PENDING_VERIFY_MAX_BACKOFF_MS = 1_800_000;

/**
 * Threshold for self-pause: if this many tasks become `stuck` within a
 * rolling 1-hour window, the daemon flips killSwitch=true and exits.
 */
export const SELF_PAUSE_STUCK_THRESHOLD = 5;

/** Rolling window (ms) used for stuck-rate calculation. */
export const SELF_PAUSE_WINDOW_MS = 60 * 60 * 1000;

/** Reason stored on the state file when self-pause fires. */
export const SELF_PAUSE_REASON = 'self-pause: 5 stuck tasks in 1 hour';

/** Max wall-clock time for a single spawn before forceful kill (30 min). */
export const SPAWN_TIMEOUT_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Tick outcome types
// ---------------------------------------------------------------------------

/** Discriminant for the tick outcome. */
export type TickOutcomeKind =
  | 'killed' // killSwitch was active at some checkpoint
  | 'off' // starting workers is not switched on
  | 'started' // a worker was started and runs
  | 'waiting' // the limit of workers is reached, or another start must come first
  | 'no-task' // no unblocked task available
  | 'backoff' // a task is in retry backoff, skipped this tick
  | 'success' // spawn exited 0
  | 'failure' // spawn exited non-zero, retry scheduled
  | 'stuck' // attempts exhausted, task marked stuck
  | 'self-paused' // stuck-rate threshold tripped self-pause
  | 'error'; // unexpected error in tick machinery itself

/** Structured outcome of a single tick. */
export interface TickOutcome {
  /** Discriminant describing how the tick ended. */
  kind: TickOutcomeKind;
  /** Task id that was the subject of this tick (if any). */
  taskId: string | null;
  /** Human-readable detail (one line). */
  detail: string;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Options for {@link runTick}. */
export interface TickOptions {
  /** Absolute path to the project root (contains `.cleo/`). */
  projectRoot: string;
  /** Absolute path to sentient-state.json. */
  statePath: string;
  /**
   * Adapter to pass to `cleo orchestrate spawn --adapter`. Defaults to
   * {@link DEFAULT_ADAPTER}. Overridden in tests via options.spawn.
   */
  adapter?: string;
  /**
   * Dry-run mode: skip the actual `cleo orchestrate spawn` subprocess and
   * treat the pick as a no-op (still records picked stat). Used by
   * `cleo sentient tick --dry-run`.
   */
  dryRun?: boolean;
  /**
   * Override for the spawn function — lets tests inject a deterministic fake
   * without starting real workers. An exit code without `running` is a worker that has ended.
   * With it the switch for starting workers is not read.
   *
   * When omitted, the default implementation spawns
   * `cleo orchestrate spawn <taskId> --adapter <adapter>` and resolves with
   * the child's exit code.
   */
  spawn?: (taskId: string, adapter: string) => Promise<SpawnResult>;
  /**
   * Override for the "pick next unblocked task" source. Lets tests return
   * a deterministic task without constructing a SQLite fixture.
   */
  pickTask?: (projectRoot: string) => Promise<Task | null>;
  /**
   * Scope the picker to tasks that are members of a specific Saga (or its
   * member Epics' children). When set, `defaultPickTask` fetches the Saga's
   * member Epic IDs and restricts candidates to tasks whose `parentId` is one
   * of those Epics. Dependency-wave ordering within the filtered set is applied.
   *
   * Used by the headless / walk-away variant (`cleo daemon install --saga <id>`
   * and `cleo daemon start --foreground --saga <id>`).
   *
   * @task T11497 E5-HEADLESS
   */
  scopeSagaId?: string;
  /**
   * Scope the picker to tasks whose `parentId` is exactly this Epic ID.
   * Dependency-wave ordering within the filtered set is applied.
   * Takes precedence over `scopeSagaId` when both are set.
   *
   * Used by the headless / walk-away variant (`cleo daemon install --epic <id>`
   * and `cleo daemon start --foreground --epic <id>`).
   *
   * @task T11497 E5-HEADLESS
   */
  scopeEpicId?: string;
  /**
   * New observation count since last consolidation that triggers the volume
   * dream cycle. Defaults to {@link DREAM_VOLUME_THRESHOLD_DEFAULT}.
   * Pass 0 to disable volume trigger. Injected by tests.
   */
  dreamVolumeThreshold?: number;
  /**
   * Number of consecutive no-task ticks before the idle dream trigger fires.
   * Defaults to {@link DREAM_IDLE_TICKS_DEFAULT}.
   * Pass 0 to disable idle trigger. Injected by tests.
   */
  dreamIdleTicks?: number;
  /**
   * Override for the dream trigger function — lets tests assert dream calls
   * without touching the real brain.db stack.
   * Signature mirrors `checkAndDream` from `@cleocode/core`.
   */
  checkAndDream?: (
    projectRoot: string,
    opts?: { volumeThreshold?: number; inline?: boolean },
  ) => Promise<{ triggered: boolean; tier: string | null; skippedReason?: string }>;
  /**
   * When set to `false`, skips the deriver batch trigger in `safeRunTick`.
   * Useful in tests that don't need the deriver path loaded.
   * Default: true (deriver batch fires when queue has pending items).
   *
   * @task T1145
   */
  runDeriverBatch?: boolean;
  /**
   * When set to `false`, skips the bounded embedding backfill in `safeRunTick`.
   * Default: true (one bounded batch per tick when observations are pending).
   *
   * @task T13126
   */
  runEmbeddingBackfill?: boolean;
  /**
   * Override for the orchestrator-side worker re-verification gate (T1589).
   *
   * When omitted, the default {@link reVerifyWorkerReport} runs the tests in
   * the worker's worktree — affected scope first, the full `tool:test` on a
   * planning refusal or in the project root when that tree is unknown
   * (T12962) — and compares the worker's claimed
   * touched-files against `git status --porcelain`. Tests inject a stub to
   * force accept/reject without spawning real subprocesses.
   *
   * @task T1589
   */
  reVerify?: (
    report: WorkerReport,
    options: ReVerifyOptions,
  ) => Promise<{ accepted: boolean; pending?: true }>;
  /**
   * Disable the worker re-verification gate entirely. Defaults to `false`
   * (gate enabled). Only set to `true` for `--dry-run` ticks or controlled
   * test paths that have already verified the worker by other means.
   *
   * @task T1589
   */
  skipReVerify?: boolean;
  /**
   * Override for the stage-drift scan function.  Injected by tests to avoid
   * opening a real tasks.db.  When omitted the default
   * {@link safeRunStageDriftScan} from `./stage-drift-tick.js` is used.
   *
   * Pass `null` to disable the drift scan entirely (e.g. unit tests that
   * don't exercise the drift path).
   *
   * @task T1635
   */
  stageDriftScan?: ((projectRoot: string, statePath: string) => Promise<void>) | null;
  /**
   * Interval (ms) between stage-drift scan passes.
   * Defaults to {@link DRIFT_SCAN_INTERVAL_MS} (30 min).
   * Pass 0 to scan on every tick (useful for integration tests).
   *
   * @task T1635
   */
  stageDriftIntervalMs?: number;
  /**
   * Override for the hygiene scan function. Injected by tests to avoid opening
   * a real tasks.db or brain.db. When omitted, the default
   * {@link safeRunHygieneScan} from `./hygiene-scan.js` is used.
   *
   * Pass `null` to disable the hygiene scan entirely (e.g. unit tests that
   * don't exercise the hygiene path).
   *
   * @task T1636
   */
  hygieneScan?: ((projectRoot: string, statePath: string) => Promise<void>) | null;
  /**
   * Interval (ms) between hygiene scan passes.
   * Defaults to {@link HYGIENE_SCAN_INTERVAL_MS} (4 hours).
   * Pass 0 to scan on every tick (useful for integration tests).
   *
   * @task T1636
   */
  hygieneScanIntervalMs?: number;
  /**
   * Override for the dream cycle function. Injected by tests to avoid opening
   * a real brain.db or making real LLM calls. When omitted, the default
   * {@link safeRunDreamCycle} from `./dream-cycle.js` is used.
   *
   * Pass `null` to disable the dream cycle entirely (e.g. unit tests that
   * don't exercise the dream cycle path).
   *
   * @task T1680
   */
  dreamCycle?:
    | ((
        options: import('./dream-cycle.js').DreamCycleOptions,
      ) => Promise<import('./dream-cycle.js').DreamCycleOutcome>)
    | null;
  /**
   * Interval (ms) between dream cycle runs.
   * Defaults to {@link DREAM_CYCLE_INTERVAL_MS} (4 hours).
   * Pass 0 to run on every tick (useful for integration tests).
   *
   * @task T1680
   */
  dreamCycleIntervalMs?: number;
  /**
   * Override for the context-staleness scan function. Injected by tests to
   * avoid reading `.cleo/project-context.json` from disk. When omitted the
   * default {@link safeRunContextStalenessScan} from
   * `./detectors/context-staleness.js` is used.
   *
   * Pass `null` to disable the staleness scan entirely (e.g. unit tests that
   * don't exercise this path).
   *
   * @task T9896
   */
  contextStalenessScan?:
    | ((projectRoot: string, statePath: string) => Promise<ContextStalenessScanOutcome>)
    | null;
  /**
   * Interval (ms) between context-staleness scan passes.
   * Defaults to {@link CONTEXT_STALENESS_SCAN_INTERVAL_MS} (6 hours).
   * Pass 0 to scan on every tick (useful for integration tests).
   *
   * @task T9896
   */
  contextStalenessIntervalMs?: number;
}

/** Result of a spawn invocation. */
export interface SpawnResult {
  /** Process exit code (0 = success). */
  exitCode: number;
  /** Captured stdout, truncated by the caller if needed. */
  stdout: string;
  /** Captured stderr, truncated by the caller if needed. */
  stderr: string;
  /** The worker runs: no end, so neither a success nor a failed attempt (T16849). */
  running?: true;
  /** Nothing was started, and not for a fault of the task: full, held or under way (T16849). */
  waiting?: true;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Fresh-load state and return true if killSwitch is active. Used at every
 * checkpoint to avoid mid-tick kill limbo (Round 2 audit §1).
 */
async function killSwitchActive(statePath: string): Promise<boolean> {
  const state = await readSentientState(statePath);
  return state.killSwitch === true;
}

/**
 * Build the list of stuck timestamps that fall inside the rolling window.
 */
function pruneStuckWindow(timestamps: readonly number[], now: number): number[] {
  const cutoff = now - SELF_PAUSE_WINDOW_MS;
  return timestamps.filter((t) => t >= cutoff);
}

/**
 * Canonical task-id shape. Mirrors `TASK_ID_PATTERN` in `tasks/id-generator.ts`.
 *
 * @task T12077
 */
const PICKABLE_TASK_ID = /^T\d{3,}$/;

/**
 * Reject candidates whose id is not a canonical task id.
 *
 * The sentient loop spawns a worker against whatever it picks, so a malformed
 * id is not merely useless — it burns a tick, and if it sorts early it burns
 * EVERY tick. This project's database contains exactly such a row: a task
 * whose id is the absolute project root (`/mnt/projects/cleocode`), created
 * 2026-05-28 by a caller that passed a projectRoot where a taskId was
 * expected. Because it begins with `/` it sorts ahead of every `T####` id, so
 * dependency-wave ordering placed it first in wave 0 and the picker would
 * select it forever.
 *
 * Filtering here keeps the loop live even when the task table has a bad row —
 * the loop should degrade to "skip that one", never to "spin on it".
 *
 * @param task - a candidate task.
 * @returns true when the id is a canonical `T####`.
 *
 * @task T12077
 */
function isPickableTaskId(task: Task): boolean {
  return typeof task.id === 'string' && PICKABLE_TASK_ID.test(task.id);
}

/**
 * Task types the sentient loop may execute.
 *
 * T12079: `saga` and `epic` are CONTAINERS — they group work, they are not
 * work. Spawning a worker against one asks an agent to "do" a grouping, which
 * cannot succeed; the attempt burns a retry, and after three it marks the
 * container stuck. Five stuck items in an hour trips `SELF_PAUSE_STUCK_THRESHOLD`
 * and the whole loop pauses itself — so a handful of unfiltered containers can
 * take the autonomous layer offline.
 *
 * The picker had NO type filter. It survived in this repo only by alphabetical
 * luck (wave-0 ordering happened to surface `T1009`, a task). In a fresh
 * project the root saga sorts first — `T001` — so the very first tick picks a
 * container and fails, every time.
 */
const EXECUTABLE_TASK_TYPES: ReadonlySet<TaskType> = new Set<TaskType>(['task', 'subtask']);

/**
 * Whether a candidate is executable work rather than a container.
 *
 * An unset type is treated as executable: `tasks.add` infers `task` when the
 * type is omitted, so a null here means "leaf" rather than "unknown".
 *
 * @param task - a candidate task.
 * @returns true when the loop may spawn a worker for it.
 *
 * @task T12079
 */
function isExecutableType(task: Task): boolean {
  if (task.type == null) return true;
  return EXECUTABLE_TASK_TYPES.has(task.type);
}

/**
 * Default SDK-backed task picker. Delegates to the orchestration domain via
 * the @cleocode/core/sdk facade.
 *
 * Tier-1 scope: picks the first ready task in dependency-wave order. When a
 * `scopeEpicId` or `scopeSagaId` is supplied the candidate set is restricted
 * to tasks within that Epic or Saga respectively, enabling the headless /
 * walk-away daemon variant (T11497 E5-HEADLESS AC1).
 *
 * Ordering: wave 0 (no unmet deps) is preferred; within a wave tasks are
 * sorted alphabetically by ID for determinism (reproducible for tests).
 *
 * @param projectRoot - Absolute path to the project root.
 * @param scope - Optional saga or epic scope filter.
 * @param skip - Tasks to leave out, so that one that must wait does not hold up the others.
 */
async function defaultPickTask(
  projectRoot: string,
  scope?: { sagaId?: string; epicId?: string },
  skip: (task: Task) => boolean = () => false,
): Promise<Task | null> {
  // Lazy import so unit tests that inject `pickTask` never trigger the SDK
  // load (which pulls in the full @cleocode/core graph).
  const { Cleo } = await import('@cleocode/core/sdk');
  const { getReadyTasks, loadReadinessDependencyLookup } = await import(
    '../tasks/dependency-check.js'
  );
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  // graph-ops is an intra-package import (not part of the @cleocode/core/tasks barrel).
  const { computeDependencyWaves } = await import('../tasks/graph-ops.js');
  const { collectionOf } = await import('../tasks/collection.js');

  const cleo = await Cleo.init(projectRoot);

  // Resolve the allowed parent IDs when a scope filter is active.
  let allowedParentIds: Set<string> | null = null;

  if (scope?.epicId) {
    // Epic scope: only tasks directly under this epic.
    allowedParentIds = new Set([scope.epicId]);
  } else if (scope?.sagaId) {
    // Saga scope: resolve member epic IDs via parent_id containment (T10638).
    // Lazy import keeps the happy-path test surface tight.
    const { resolveSagaMemberIds } = await import('../sagas/storage.js');
    const accessor = await getTaskAccessor(projectRoot);
    try {
      const memberIds = await resolveSagaMemberIds(accessor, scope.sagaId);
      if (memberIds === null || memberIds.length === 0) {
        // Saga not found or has no members — nothing to pick.
        return null;
      }
      allowedParentIds = new Set(memberIds);
    } finally {
      await accessor.close();
    }
  }

  // Use find() to get candidate tasks. We specifically avoid 'proposed' by
  // only filtering on pending/active/blocked. getReadyTasks() from the
  // dependency-check module is authoritative for "unblocked".
  // T12077: read the collection through the shared resolver.
  //
  // This previously read `pending.data.tasks`, which is wrong TWICE over:
  // `cleo.tasks.find()` returns the payload BARE (no `data` envelope), and its
  // collection key is `results`, not `tasks`. `allCandidates` was therefore
  // always `[]`, `defaultPickTask` always returned null, and `runTick` always
  // returned `no-task`.
  //
  // The failure is silent by construction — an absent key is indistinguishable
  // from an empty result set — so the sentient loop reported "no unblocked
  // tasks available" on every tick it ever ran (24 ticks, 0 tasks picked, over
  // three months) while 836 candidates were in fact ready. It read as "there
  // is nothing to do", not as a defect, which is why it sat unnoticed.
  const pending = await cleo.tasks.find({ status: 'pending', limit: 500 });
  const allCandidates: Task[] = collectionOf<Task>(pending)
    .filter(isPickableTaskId)
    .filter(isExecutableType)
    .filter((task) => !skip(task));

  // Apply scope filter when active.
  const candidates =
    allowedParentIds !== null
      ? allCandidates.filter((t) => t.parentId != null && allowedParentIds!.has(t.parentId))
      : allCandidates;

  if (candidates.length === 0) return null;

  const accessor = await getTaskAccessor(projectRoot);
  const dependencyLookup = await loadReadinessDependencyLookup(candidates, accessor);
  const ready = getReadyTasks(candidates, dependencyLookup);
  if (ready.length === 0) return null;

  // Dependency-wave ordering: wave 0 (no unmet deps) is picked first.
  // Within a wave, tasks are sorted alphabetically by ID for determinism.
  // This replaces the previous lowest-id-first global sort (T11497 AC1).
  const waves = computeDependencyWaves(ready);
  if (waves.length > 0 && waves[0]!.taskIds.length > 0) {
    const waveZeroIds = waves[0]!.taskIds; // already sorted alphabetically by computeDependencyWaves
    const taskMap = new Map(ready.map((t) => [t.id, t]));
    const first = taskMap.get(waveZeroIds[0]!);
    if (first) return first;
  }

  // Fallback: alphabetical sort (cycle-safe, no wave computed).
  ready.sort((a, b) => a.id.localeCompare(b.id));
  return ready[0] ?? null;
}

/**
 * Record a successful spawn to the brain via `memory.observe`.
 * Swallows errors: receipt write must never break the tick.
 */
async function writeSuccessReceipt(
  projectRoot: string,
  taskId: string,
  exitCode: number,
): Promise<void> {
  try {
    const { Cleo } = await import('@cleocode/core/sdk');
    const cleo = await Cleo.init(projectRoot);
    await cleo.memory.observe({
      text: `sentient-tier1: task ${taskId} completed successfully (exit=${exitCode})`,
      title: `sentient-receipt: ${taskId}`,
    });
  } catch {
    // Receipt is best-effort; do not fail the tick.
  }
}

// ---------------------------------------------------------------------------
// Dream-cycle trigger state (T996)
// ---------------------------------------------------------------------------

/**
 * Number of consecutive no-task ticks since the last successful task pick.
 * Used by the idle dream trigger: when this counter reaches `dreamIdleTicks`,
 * `checkAndDream` is called with the idle tier.
 *
 * Reset to 0 whenever a task is successfully picked.
 */
let consecutiveIdleTicks = 0;

// ---------------------------------------------------------------------------
// Worktree prune state (T1161)
// ---------------------------------------------------------------------------

/**
 * How many ticks between each worktree prune pass.
 *
 * Prune runs every N ticks to clean up stale worktree directories from
 * experiments that have already completed or been abandoned. Default: 10 ticks.
 */
export const WORKTREE_PRUNE_INTERVAL_TICKS = 10;

/**
 * Module-level tick counter for the worktree prune cadence.
 * Incremented on every `safeRunTick` call.
 * @internal
 */
let _worktreePruneTickCount = 0;

// ---------------------------------------------------------------------------
// Stage-drift scan state (T1635)
// ---------------------------------------------------------------------------

/**
 * Unix-epoch-ms timestamp of the last stage-drift scan pass.
 * Used to gate the scan to at most once every {@link DRIFT_SCAN_INTERVAL_MS}.
 * Set to 0 so the first tick always triggers an initial scan.
 * @internal
 */
let _lastStageDriftScanAt = 0;

// ---------------------------------------------------------------------------
// Context-staleness scan state (T9896)
// ---------------------------------------------------------------------------

/**
 * Unix-epoch-ms timestamp of the last context-staleness scan pass.
 * Gated to at most once every {@link CONTEXT_STALENESS_SCAN_INTERVAL_MS}.
 * Starts at 0 so the first tick always triggers an initial scan.
 * @internal
 */
let _lastContextStalenessScanAt = 0;

// ---------------------------------------------------------------------------
// Hygiene scan state (T1636)
// ---------------------------------------------------------------------------

/**
 * Unix-epoch-ms timestamp of the last hygiene scan pass.
 * Used to gate the scan to at most once every {@link HYGIENE_SCAN_INTERVAL_MS}.
 * Set to 0 so the first tick always triggers an initial scan.
 * @internal
 */
let _lastHygieneScanAt = 0;

// ---------------------------------------------------------------------------
// Dream cycle state (T1680)
// ---------------------------------------------------------------------------

/**
 * Unix-epoch-ms timestamp of the last real-LLM dream cycle run.
 * Used to gate the cycle to at most once every {@link DREAM_CYCLE_INTERVAL_MS}.
 * Set to 0 so the first tick always triggers an initial run.
 * @internal
 */
let _lastDreamCycleScanAt = 0;

/**
 * Evaluate volume + idle dream triggers and call `checkAndDream` when either
 * fires. Errors are swallowed — dream trigger must never crash the tick.
 *
 * @param projectRoot - Project root for brain.db resolution.
 * @param opts - Tick options (provides thresholds + injectable checkAndDream).
 * @param pickedTask - Whether a task was picked this tick (resets idle counter).
 */
async function maybeTriggerDream(
  projectRoot: string,
  opts: TickOptions,
  pickedTask: boolean,
): Promise<void> {
  const volumeThreshold = opts.dreamVolumeThreshold ?? DREAM_VOLUME_THRESHOLD_DEFAULT;
  const idleTicksThreshold = opts.dreamIdleTicks ?? DREAM_IDLE_TICKS_DEFAULT;

  // Disable both triggers when thresholds are 0 (test escape hatch).
  if (volumeThreshold <= 0 && idleTicksThreshold <= 0) return;

  if (pickedTask) {
    consecutiveIdleTicks = 0;
  } else {
    consecutiveIdleTicks += 1;
  }

  const dreamer =
    opts.checkAndDream ??
    (async (root: string, dreamerOpts?: { volumeThreshold?: number; inline?: boolean }) => {
      const { checkAndDream } = await import('../memory/dream-cycle.js');
      return checkAndDream(root, dreamerOpts);
    });

  try {
    await dreamer(projectRoot, {
      volumeThreshold: volumeThreshold > 0 ? volumeThreshold : undefined,
      inline: false,
    }).catch((err: unknown) => {
      // T9771: route dream-trigger failure to LAFS meta.warnings.
      pushWarning({
        code: 'W_DREAM_TRIGGER_FAILED',
        message: 'sentient/tick: dream trigger error',
        severity: 'warn',
        context: {
          source: 'sentient/tick',
          phase: 'dreamer.catch',
          error: err instanceof Error ? err.message : String(err),
        },
      });
    });
  } catch (err) {
    // T9771: route dream-trigger throw to LAFS meta.warnings.
    pushWarning({
      code: 'W_DREAM_TRIGGER_FAILED',
      message: 'sentient/tick: dream trigger threw',
      severity: 'warn',
      context: {
        source: 'sentient/tick',
        phase: 'dreamer.throw',
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

/**
 * Record a failure to the brain via `memory.observe`.
 * Swallows errors: receipt write must never break the tick.
 */
async function writeFailureReceipt(
  projectRoot: string,
  taskId: string,
  attempt: number,
  exitCode: number,
  reason: string,
): Promise<void> {
  try {
    const { Cleo } = await import('@cleocode/core/sdk');
    const cleo = await Cleo.init(projectRoot);
    await cleo.memory.observe({
      text:
        `sentient-tier1: task ${taskId} failed (attempt=${attempt}/${MAX_TASK_ATTEMPTS}, ` +
        `exit=${exitCode}). reason=${reason.slice(0, 500)}`,
      title: `sentient-failure: ${taskId}`,
    });
  } catch {
    // Receipt is best-effort.
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run a single tick of the sentient loop.
 *
 * Every checkpoint re-reads state so that a killSwitch flipped mid-tick is
 * honoured on the next instruction.
 *
 * @param options - Tick options (see {@link TickOptions})
 * @returns Structured outcome describing how the tick ended.
 */
export async function runTick(options: TickOptions): Promise<TickOutcome> {
  const { statePath } = options;
  const now = Date.now();

  // -- Checkpoint 1: killSwitch before any work ------------------------------
  if (await killSwitchActive(statePath)) {
    await incrementStats(statePath, { ticksKilled: 1 });
    await patchSentientState(statePath, { lastTickAt: new Date(now).toISOString() });
    return { kind: 'killed', taskId: null, detail: 'killSwitch active before pick' };
  }

  // T16849: without the switch a tick starts nothing, so a daemon never spends money by itself.
  if (options.spawn === undefined && options.dryRun !== true) {
    const { runWorkerTurn } = await import('./worker-runner.js');
    const turn = await runWorkerTurn(options, {
      settle: (taskId, result) => recordEnd(options, taskId, result),
      start: (spawn, skip, epicId) =>
        pickAndStart({ ...options, spawn, ...(epicId ? { scopeEpicId: epicId } : {}) }, skip),
    });
    await incrementStats(statePath, { ticksExecuted: 1 });
    await patchSentientState(statePath, { lastTickAt: new Date(now).toISOString() });
    return turn;
  }
  return pickAndStart(options);
}

/**
 * Pick the next ready task and start a worker for it, then record what is known at once: a start
 * that runs, one that must wait, or one that has already ended.
 */
async function pickAndStart(
  options: TickOptions,
  skip?: (task: Task) => boolean,
): Promise<TickOutcome> {
  const { projectRoot, statePath } = options;
  const adapter = options.adapter ?? DEFAULT_ADAPTER;
  const now = Date.now();

  // -- Pick next unblocked task ---------------------------------------------
  // When options.pickTask is injected (tests / custom pickers), use it directly.
  // Otherwise delegate to defaultPickTask, forwarding the scope filter (T11497 AC1).
  const scope =
    options.scopeEpicId !== undefined || options.scopeSagaId !== undefined
      ? { epicId: options.scopeEpicId, sagaId: options.scopeSagaId }
      : undefined;
  const picker = options.pickTask
    ? (pr: string) => options.pickTask!(pr)
    : (pr: string) => defaultPickTask(pr, scope, skip);
  let task: Task | null;
  try {
    task = await picker(projectRoot);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await incrementStats(statePath, { ticksExecuted: 1 });
    await patchSentientState(statePath, { lastTickAt: new Date(now).toISOString() });
    return { kind: 'error', taskId: null, detail: `picker threw: ${message}` };
  }

  if (task === null) {
    await incrementStats(statePath, { ticksExecuted: 1 });
    await patchSentientState(statePath, { lastTickAt: new Date(now).toISOString() });
    return { kind: 'no-task', taskId: null, detail: 'no unblocked tasks available' };
  }

  // -- Respect per-task backoff ---------------------------------------------
  const preSpawnState = await readSentientState(statePath);
  const existingStuck: StuckTaskRecord | undefined = preSpawnState.stuckTasks[task.id];
  if (existingStuck && existingStuck.nextRetryAt > now) {
    await incrementStats(statePath, { ticksExecuted: 1 });
    await patchSentientState(statePath, { lastTickAt: new Date(now).toISOString() });
    return {
      kind: 'backoff',
      taskId: task.id,
      detail: `task ${task.id} in backoff until ${new Date(existingStuck.nextRetryAt).toISOString()}`,
    };
  }

  // -- Checkpoint 2: killSwitch before spawn --------------------------------
  if (await killSwitchActive(statePath)) {
    await incrementStats(statePath, { ticksKilled: 1 });
    await patchSentientState(statePath, { lastTickAt: new Date(now).toISOString() });
    return { kind: 'killed', taskId: task.id, detail: 'killSwitch active before spawn' };
  }

  // -- Mark task active ------------------------------------------------------
  await incrementStats(statePath, { tasksPicked: 1 });
  await patchSentientState(statePath, { activeTaskId: task.id });

  // -- Spawn worker ---------------------------------------------------------
  const skipReVerify = options.skipReVerify === true || options.dryRun === true;
  // T12962: the worker already exited 0 and only its re-verification is
  // outstanding (the test slot was busy): run the verification, not the
  // worker. With the gate skipped there is nothing to re-run, so the worker
  // runs and its own exit decides.
  const pendingVerify = existingStuck?.pendingVerify ?? 0;
  let spawnResult: SpawnResult;
  if (options.dryRun === true) {
    spawnResult = {
      exitCode: 0,
      stdout: '[dry-run] spawn skipped',
      stderr: '',
    };
  } else if (pendingVerify > 0 && !skipReVerify) {
    spawnResult = {
      exitCode: 0,
      stdout: `[re-verify] worker exited 0 earlier; verification pending ${pendingVerify}x, re-running it only`,
      stderr: '',
    };
  } else {
    try {
      // @sync-invariant none:local-only a tick without a starter starts nothing; nothing is written
      if (!options.spawn) throw new Error('no way to start a worker was given');
      spawnResult = await options.spawn(task.id, adapter);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      spawnResult = { exitCode: 1, stdout: '', stderr: `spawn threw: ${message}` };
    }
  }

  // A worker that runs, or a start that must wait, says nothing about the task yet.
  if (spawnResult.running || spawnResult.waiting) {
    await patchSentientState(statePath, { activeTaskId: null });
    return spawnResult.running
      ? { kind: 'started', taskId: task.id, detail: spawnResult.stdout }
      : { kind: 'waiting', taskId: task.id, detail: spawnResult.stderr };
  }

  // -- Checkpoint 3: killSwitch before recording ----------------------------
  if (await killSwitchActive(statePath)) {
    await incrementStats(statePath, { ticksKilled: 1 });
    await patchSentientState(statePath, {
      lastTickAt: new Date(Date.now()).toISOString(),
      activeTaskId: null,
    });
    return {
      kind: 'killed',
      taskId: task.id,
      detail: 'killSwitch active after spawn; result not recorded',
    };
  }

  return recordEnd(options, task.id, spawnResult);
}

/** Record the end of a worker: verify a success, count a failure, and say what follows. */
async function recordEnd(
  options: TickOptions,
  taskId: string,
  spawnResult: SpawnResult,
): Promise<TickOutcome> {
  const { projectRoot, statePath } = options;
  const now = Date.now();
  const skipReVerify = options.skipReVerify === true || options.dryRun === true;
  const before = await readSentientState(statePath);
  const existingStuck: StuckTaskRecord | undefined = before.stuckTasks[taskId];
  const pendingVerify = existingStuck?.pendingVerify ?? 0;

  if (spawnResult.exitCode === 0) {
    // T1589 / T11498 (E6-TRUSTWORTHY-COMPLETION): orchestrator-side
    // re-verification gate. Worker self-reports exit=0 but we MUST NOT trust
    // it without re-running gates against ground truth (lie #4 in
    // HONEST-HANDOFF-2026-04-28.md).
    //
    // REQUIRED (AC1): this gate is ALWAYS active in production unless the tick
    // is running under `--dry-run` or `skipReVerify` is explicitly set to true.
    // `options.reVerify` overrides the verifier for tests; production callers
    // leave it unset and the real `reVerifyWorkerReport` fills in as the default.
    // The previous conditional `options.reVerify !== undefined` made the gate a
    // no-op when callers omitted the override — the `?? reVerifyWorkerReport`
    // default makes it unconditional (T11498 AC1).
    if (!skipReVerify) {
      const verifier = options.reVerify ?? reVerifyWorkerReport;
      const report: WorkerReport = {
        taskId,
        selfReportSuccess: true,
        evidenceAtoms: ['tool:test'],
        touchedFiles: [],
      };
      const verdict = await verifier(report, { projectRoot });
      const pendingCount = pendingVerify + 1;
      const pendingExhausted = verdict.pending === true && pendingCount > MAX_PENDING_VERIFY;
      if (!verdict.accepted && verdict.pending === true && !pendingExhausted) {
        // T12962: the re-verification could not run yet (test slot busy). That
        // says nothing about the worker, so it costs no attempt: keep the
        // attempt count, and retry only the verification after an exponential
        // backoff counted from the verdict (the spawn may have run long).
        const backoff = Math.min(
          (RETRY_BACKOFF_MS[0] ?? 30_000) * 2 ** (pendingCount - 1),
          PENDING_VERIFY_MAX_BACKOFF_MS,
        );
        const retryAt = Date.now() + backoff;
        const pendingReason =
          `worker re-verify pending (T12962): test slot busy; ` +
          `pending ${pendingCount}/${MAX_PENDING_VERIFY}, retry later`;
        const postPending = await readSentientState(statePath);
        await patchSentientState(statePath, {
          stuckTasks: {
            ...postPending.stuckTasks,
            [taskId]: {
              attempts: existingStuck?.attempts ?? 0,
              lastFailureAt: existingStuck?.lastFailureAt ?? new Date(now).toISOString(),
              nextRetryAt: retryAt,
              lastReason: pendingReason,
              pendingVerify: pendingCount,
            },
          },
          activeTaskId: null,
          lastTickAt: new Date(now).toISOString(),
        });
        await incrementStats(statePath, { ticksExecuted: 1 });
        return {
          kind: 'backoff',
          taskId,
          detail: `${pendingReason}; retry scheduled at ${new Date(retryAt).toISOString()}`,
        };
      }
      if (!verdict.accepted) {
        const currentAttempts = existingStuck?.attempts ?? 0;
        const nextAttempts = currentAttempts + 1;
        // T12962: a verification that stayed pending past the cap is escalated
        // as a failed attempt; the next attempt runs the worker again.
        const failureReason = pendingExhausted
          ? `worker re-verify rejected (T1589/T11498, T12962): verification still pending after ${MAX_PENDING_VERIFY} retries`
          : `worker re-verify rejected (T1589/T11498): exit=0 but gates failed`;
        await writeFailureReceipt(
          projectRoot,
          taskId,
          nextAttempts,
          spawnResult.exitCode,
          failureReason,
        );
        await incrementStats(statePath, { tasksFailed: 1, ticksExecuted: 1 });
        // Record backoff / stuck entry exactly like the normal failure path so
        // the re-verify gate integrates into the existing retry machinery.
        const backoff =
          RETRY_BACKOFF_MS[nextAttempts - 1] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1];
        const stuckRecord: StuckTaskRecord = {
          attempts: nextAttempts,
          lastFailureAt: new Date(now).toISOString(),
          nextRetryAt: nextAttempts >= MAX_TASK_ATTEMPTS ? Number.MAX_SAFE_INTEGER : now + backoff,
          lastReason: failureReason,
        };
        const postReject = await readSentientState(statePath);
        await patchSentientState(statePath, {
          stuckTasks: { ...postReject.stuckTasks, [taskId]: stuckRecord },
          activeTaskId: null,
          lastTickAt: new Date(now).toISOString(),
        });
        return {
          kind: 'failure',
          taskId,
          detail: failureReason,
        };
      }
    }

    await writeSuccessReceipt(projectRoot, taskId, spawnResult.exitCode);
    // Clear stuck entry on success.
    const post = await readSentientState(statePath);
    const { [taskId]: _removed, ...rest } = post.stuckTasks;
    void _removed;
    await patchSentientState(statePath, {
      stuckTasks: rest,
      activeTaskId: null,
      lastTickAt: new Date(Date.now()).toISOString(),
    });
    await incrementStats(statePath, { tasksCompleted: 1, ticksExecuted: 1 });
    return {
      kind: 'success',
      taskId,
      detail: `task ${taskId} completed (exit=0)`,
    };
  }

  // -- Failure path: increment attempts, record backoff or stuck -----------
  const currentAttempts = existingStuck?.attempts ?? 0;
  const nextAttempts = currentAttempts + 1;
  const failureReason = spawnResult.stderr.slice(-500) || `exit=${spawnResult.exitCode}`;

  await writeFailureReceipt(projectRoot, taskId, nextAttempts, spawnResult.exitCode, failureReason);
  await incrementStats(statePath, { tasksFailed: 1, ticksExecuted: 1 });

  if (nextAttempts >= MAX_TASK_ATTEMPTS) {
    // Mark task stuck. Record timestamp in rolling window; self-pause if ≥ threshold.
    const windowed = pruneStuckWindow(before.stuckTimestamps, now);
    windowed.push(now);

    const stuckRecord: StuckTaskRecord = {
      attempts: nextAttempts,
      lastFailureAt: new Date(now).toISOString(),
      nextRetryAt: Number.MAX_SAFE_INTEGER, // owner-only release
      lastReason: failureReason,
    };

    const post = await readSentientState(statePath);
    const updatedStuckTasks: Record<string, StuckTaskRecord> = {
      ...post.stuckTasks,
      [taskId]: stuckRecord,
    };

    const shouldSelfPause = windowed.length >= SELF_PAUSE_STUCK_THRESHOLD;

    await patchSentientState(statePath, {
      stuckTasks: updatedStuckTasks,
      stuckTimestamps: windowed,
      activeTaskId: null,
      lastTickAt: new Date(now).toISOString(),
      ...(shouldSelfPause ? { killSwitch: true, killSwitchReason: SELF_PAUSE_REASON } : {}),
    });

    if (shouldSelfPause) {
      return {
        kind: 'self-paused',
        taskId,
        detail:
          `task ${taskId} is stuck; self-pause fired ` +
          `(${windowed.length}/${SELF_PAUSE_STUCK_THRESHOLD} stucks in window)`,
      };
    }

    return {
      kind: 'stuck',
      taskId,
      detail:
        `task ${taskId} stuck after ${nextAttempts} attempts; ` +
        `start it again with \`cleo sentient workers retry ${taskId}\``,
    };
  }

  // Schedule next retry with backoff.
  const backoff =
    RETRY_BACKOFF_MS[nextAttempts - 1] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1];
  const stuckRecord: StuckTaskRecord = {
    attempts: nextAttempts,
    lastFailureAt: new Date(now).toISOString(),
    nextRetryAt: now + backoff,
    lastReason: failureReason,
  };
  const post = await readSentientState(statePath);
  await patchSentientState(statePath, {
    stuckTasks: { ...post.stuckTasks, [taskId]: stuckRecord },
    activeTaskId: null,
    lastTickAt: new Date(now).toISOString(),
  });

  return {
    kind: 'failure',
    taskId,
    detail:
      `task ${taskId} failed (attempt=${nextAttempts}/${MAX_TASK_ATTEMPTS}); ` +
      `retry scheduled at ${new Date(now + backoff).toISOString()}`,
  };
}

/**
 * Evaluate the stage-drift scan cadence and fire {@link safeRunStageDriftScan}
 * when enough time has elapsed since the last scan.
 *
 * Respects the injectable `options.stageDriftScan` override (null = disabled).
 * Errors are swallowed — drift scan must never crash the tick.
 *
 * @param projectRoot - Absolute project root.
 * @param statePath   - Path to sentient-state.json.
 * @param options     - Tick options (provides injectable and interval override).
 *
 * @internal
 * @task T1635
 */
async function maybeTriggerStageDriftScan(
  projectRoot: string,
  statePath: string,
  options: TickOptions,
): Promise<void> {
  // Null explicitly disables the scan (test escape hatch).
  if (options.stageDriftScan === null) return;

  const intervalMs = options.stageDriftIntervalMs ?? DRIFT_SCAN_INTERVAL_MS;
  const now = Date.now();

  if (now - _lastStageDriftScanAt < intervalMs) return;

  // Update the timestamp before awaiting so concurrent ticks don't double-fire.
  _lastStageDriftScanAt = now;

  try {
    if (options.stageDriftScan) {
      // Injected override (tests).
      await options.stageDriftScan(projectRoot, statePath);
    } else {
      // Default: lazy-import and run.
      const { safeRunStageDriftScan } = await import('./stage-drift-tick.js');
      await safeRunStageDriftScan({ projectRoot, statePath });
    }
  } catch {
    // Drift scan is best-effort: errors must never propagate to the tick caller.
  }
}

/**
 * Evaluate the context-staleness scan cadence and fire
 * {@link safeRunContextStalenessScan} when enough time has elapsed.
 *
 * Respects the injectable `options.contextStalenessScan` override
 * (`null` = disabled). Errors are swallowed — staleness detection must never
 * crash the tick.
 *
 * @param projectRoot - Absolute project root.
 * @param statePath   - Path to sentient-state.json.
 * @param options     - Tick options (provides injectable + interval override).
 *
 * @internal
 * @task T9896
 */
async function maybeTriggerContextStalenessScan(
  projectRoot: string,
  statePath: string,
  options: TickOptions,
): Promise<void> {
  // Null explicitly disables the scan (test escape hatch).
  if (options.contextStalenessScan === null) return;

  const intervalMs = options.contextStalenessIntervalMs ?? CONTEXT_STALENESS_SCAN_INTERVAL_MS;
  const now = Date.now();

  if (now - _lastContextStalenessScanAt < intervalMs) return;

  // Update the timestamp before awaiting so concurrent ticks don't double-fire.
  _lastContextStalenessScanAt = now;

  try {
    if (options.contextStalenessScan) {
      // Injected override (tests).
      await options.contextStalenessScan(projectRoot, statePath);
    } else {
      // Default: lazy-import and run.
      const { safeRunContextStalenessScan } = await import('./detectors/context-staleness.js');
      await safeRunContextStalenessScan({ projectRoot, statePath });
    }
  } catch {
    // Staleness scan is best-effort: errors must never propagate to the tick caller.
  }
}

/**
 * Evaluate the hygiene scan cadence and fire {@link safeRunHygieneScan}
 * when enough time has elapsed since the last scan.
 *
 * Respects the injectable `options.hygieneScan` override (null = disabled).
 * Errors are swallowed — hygiene scan must never crash the tick.
 *
 * @param projectRoot - Absolute project root.
 * @param statePath   - Path to sentient-state.json.
 * @param options     - Tick options (provides injectable and interval override).
 *
 * @internal
 * @task T1636
 */
async function maybeTriggerHygieneScan(
  projectRoot: string,
  statePath: string,
  options: TickOptions,
): Promise<void> {
  // Null explicitly disables the scan (test escape hatch).
  if (options.hygieneScan === null) return;

  const intervalMs = options.hygieneScanIntervalMs ?? HYGIENE_SCAN_INTERVAL_MS;
  const now = Date.now();

  if (now - _lastHygieneScanAt < intervalMs) return;

  // Update the timestamp before awaiting so concurrent ticks don't double-fire.
  _lastHygieneScanAt = now;

  try {
    if (options.hygieneScan) {
      // Injected override (tests).
      await options.hygieneScan(projectRoot, statePath);
    } else {
      // Default: lazy-import and run.
      const { safeRunHygieneScan } = await import('./hygiene-scan.js');
      await safeRunHygieneScan({ projectRoot, statePath });
    }
  } catch {
    // Hygiene scan is best-effort: errors must never propagate to the tick caller.
  }
}

/**
 * Evaluate the dream cycle cadence and fire {@link safeRunDreamCycle}
 * when enough time has elapsed since the last run.
 *
 * Respects the injectable `options.dreamCycle` override (null = disabled).
 * Errors are swallowed — dream cycle must never crash the tick.
 *
 * @param projectRoot - Absolute project root.
 * @param statePath   - Path to sentient-state.json.
 * @param options     - Tick options (provides injectable and interval override).
 *
 * @internal
 * @task T1680
 */
async function maybeTriggerDreamCycleScan(
  projectRoot: string,
  statePath: string,
  options: TickOptions,
): Promise<void> {
  // Null explicitly disables the dream cycle (test escape hatch).
  if (options.dreamCycle === null) return;

  const intervalMs = options.dreamCycleIntervalMs ?? DREAM_CYCLE_INTERVAL_MS;
  const now = Date.now();

  if (now - _lastDreamCycleScanAt < intervalMs) return;

  // Update the timestamp before awaiting so concurrent ticks don't double-fire.
  _lastDreamCycleScanAt = now;

  try {
    if (options.dreamCycle) {
      // Injected override (tests).
      await options.dreamCycle({ projectRoot, statePath });
    } else {
      // Default: lazy-import and run.
      const { safeRunDreamCycle } = await import('./dream-cycle.js');
      await safeRunDreamCycle({ projectRoot, statePath });
    }
  } catch {
    // Dream cycle is best-effort: errors must never propagate to the tick caller.
  }
}

/**
 * Convenience wrapper used by the daemon cron handler and the `cleo sentient
 * tick` CLI command. Reads state, runs a tick, swallows any unexpected
 * exception so the cron scheduler never sees a rejection.
 *
 * After the tick completes, evaluates volume + idle dream triggers via
 * {@link maybeTriggerDream}. Dream errors are swallowed independently so
 * they never affect the tick outcome.
 *
 * @param options - Tick options
 * A project with no brain store does not tick: the outcome is `error` with
 * the `E_BRAIN_STORE_MISSING` refusal as its detail, every tick, and nothing
 * opens (creates) the store (T14748).
 *
 * @returns The tick outcome (or an `error` outcome if the tick itself threw).
 */
export async function safeRunTick(options: TickOptions): Promise<TickOutcome> {
  // T14748: a project with no store does not tick. Probed every tick, before
  // anything opens cleo.db: the task picker would create an empty store, and
  // every later tick would read an empty queue instead of the missing store.
  const { assertProjectBrainStore } = await import('../store/memory-sqlite.js');
  try {
    await assertProjectBrainStore(options.projectRoot);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const { getLogger } = await import('../logger.js');
    getLogger('sentient').warn({ projectRoot: options.projectRoot, error }, 'tick refused');
    return { kind: 'error', taskId: null, detail: error };
  }

  // T12001 (Never-OOM AC3): the whole tick — pick + spawn + the background
  // dream / deriver / hygiene / drift / worktree-prune scans — is db-heavy.
  // Gate the interval through the governor's `db-heavy` class; under memory
  // pressure skip this tick cleanly (recorded skip reason, NO user-visible
  // error) and let the next cron interval retry. `off` mode is pass-through.
  // Lazy-imported to keep the test surface small (matches this file's pattern).
  // Fail open (#1777 R8-1): an unwritable governor state runs the tick ungated.
  const { admitFailOpen, governor } = await import('../resources/governor.js');
  const { admission: dbHeavy } = await admitFailOpen('db-heavy', () =>
    governor.tryAcquire('db-heavy'),
  );
  if (dbHeavy.deferred) {
    try {
      await incrementStats(options.statePath, { ticksExecuted: 1 });
    } catch {
      // ignore — stats increment is best-effort
    }
    return {
      kind: 'backoff',
      taskId: null,
      detail: `tickSkipped:pressure (db-heavy deferred, retryAfterMs=${dbHeavy.retryAfterMs})`,
    };
  }

  let outcome: TickOutcome;
  try {
    outcome = await runTick(options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await incrementStats(options.statePath, { ticksExecuted: 1 });
    } catch {
      // ignore
    }
    outcome = { kind: 'error', taskId: null, detail: `tick threw: ${message}` };
  }

  // Dream trigger: fire volume + idle checks after every tick.
  // A task was "picked" when the tick progressed past the no-task check
  // (i.e. kind is not 'no-task', 'killed', or 'error').
  const pickedTask =
    outcome.kind !== 'no-task' &&
    outcome.kind !== 'killed' &&
    outcome.kind !== 'error' &&
    outcome.taskId !== null;

  await maybeTriggerDream(options.projectRoot, options, pickedTask).catch(() => {
    // Dream errors must never propagate to the tick caller.
  });

  // Deriver batch: process pending deriver queue items each tick (T1145).
  // Lazy-imported to keep test surface small — tests that don't exercise
  // the deriver path never load the deriver module.
  // Best-effort: deriver errors must never affect tick outcome.
  if (options.runDeriverBatch !== false) {
    Promise.resolve()
      .then(async () => {
        try {
          // T14748: THIS project's store (safeRunTick refused a missing one).
          const { openProjectBrainNativeDb } = await import('../store/memory-sqlite.js');
          const db = await openProjectBrainNativeDb(options.projectRoot);
          const { hasQueuePending } = await import('../deriver/status.js');
          if (hasQueuePending({ db })) {
            const { runDeriverBatch: _runDeriverBatch } = await import('../deriver/consumer.js');
            await _runDeriverBatch(options.projectRoot, { db });
          }
        } catch (err) {
          // Deriver is best-effort and never blocks the tick, but a failure
          // (e.g. E_BRAIN_STORE_MISSING) is recorded, not read as an empty queue:
          // in the log (the daemon has no warning collector) and as a warning.
          const error = err instanceof Error ? err.message : String(err);
          const { getLogger } = await import('../logger.js');
          getLogger('sentient').warn(
            { projectRoot: options.projectRoot, error },
            'deriver batch failed',
          );
          pushWarning({
            // @sync-invariant none:local-only the warning reports a background deriver batch that did not run; nothing is rejected
            code: 'W_DERIVER_BATCH_FAILED',
            message: 'sentient/tick: deriver batch failed',
            severity: 'warn',
            context: {
              source: 'sentient/tick',
              projectRoot: options.projectRoot,
              error,
            },
          });
        }
      })
      .catch(() => {
        // Ignore.
      });
  }

  // Embedding backfill (T13126): one-shot processes store observations
  // unembedded; the daemon, a long-lived host, embeds a bounded batch per tick.
  // It reads a pending count first (no model load when none are pending) and
  // takes the governor's background class itself. Best-effort and detached.
  if (options.runEmbeddingBackfill !== false) {
    import('../memory/embedding-backfill.js')
      .then(({ runBoundedEmbeddingBackfill }) => runBoundedEmbeddingBackfill(options.projectRoot))
      .catch(() => {
        // Ignore: the rows stay findable by BM25 until the next batch.
      });
  }

  // Stage-drift scan: fire when enough time has elapsed (T1635).
  // Best-effort: errors never affect tick outcome.
  maybeTriggerStageDriftScan(options.projectRoot, options.statePath, options).catch(() => {
    // Ignore.
  });

  // Context-staleness scan: fire when enough time has elapsed (T9896).
  // Best-effort: errors never affect tick outcome.
  maybeTriggerContextStalenessScan(options.projectRoot, options.statePath, options).catch(() => {
    // Ignore.
  });

  // Hygiene scan: fire when enough time has elapsed (T1636).
  // Runs once per dream cycle (default 4 h) — longer cadence than stage-drift.
  // Best-effort: errors never affect tick outcome.
  maybeTriggerHygieneScan(options.projectRoot, options.statePath, options).catch(() => {
    // Ignore.
  });

  // Real-LLM dream cycle: collect + cluster + synthesise BRAIN observations (T1680).
  // Default cadence: 4 h (same as hygiene scan). Fire-and-forget.
  // Best-effort: errors never affect tick outcome.
  maybeTriggerDreamCycleScan(options.projectRoot, options.statePath, options).catch(() => {
    // Ignore.
  });

  // Worktree prune: run every WORKTREE_PRUNE_INTERVAL_TICKS ticks (T1161).
  _worktreePruneTickCount += 1;
  if (_worktreePruneTickCount % WORKTREE_PRUNE_INTERVAL_TICKS === 0) {
    // Fire-and-forget: prune errors must never affect tick outcome.
    Promise.resolve()
      .then(async () => {
        try {
          const { pruneWorktreesForProject } = await import('./worktree-dispatch.js');
          // T14268: keep the worktree of every task in progress: a live claim
          // lease, or a session's focus (a lease that lapsed mid-run). An empty
          // set would delete ALL worktrees — catastrophic for active agents.
          const { inProgressTaskIds } = await import('../task-work/claims.js');
          pruneWorktreesForProject(
            options.projectRoot,
            await inProgressTaskIds(options.projectRoot),
          );
        } catch {
          // Prune is best-effort: log nothing, never block.
        }
      })
      .catch(() => {
        // Ignore.
      });
  }

  // Release the db-heavy slot now the tick + scan dispatch has returned. The
  // body above is exception-safe (runTick is caught into an outcome; every
  // background scan is fire-and-forget with its own .catch), so a
  // release-before-return is sufficient — and a leaked slot self-heals via the
  // governor's stale-lock recovery regardless.
  await dbHeavy.release().catch(() => {
    /* idempotent — slot already reaped */
  });

  return outcome;
}

/**
 * Type-narrowing helper used by tests and status rendering to identify tick
 * outcomes that consumed a retry attempt.
 */
export function isFailureOutcome(
  outcome: TickOutcome,
): outcome is TickOutcome & { kind: 'failure' | 'stuck' | 'self-paused' } {
  return outcome.kind === 'failure' || outcome.kind === 'stuck' || outcome.kind === 'self-paused';
}

/**
 * Returns a shallow view of the current state's kill status.
 * Exposed for diagnostic/test consumers.
 */
export async function getKillStatus(
  statePath: string,
): Promise<Pick<SentientState, 'killSwitch' | 'killSwitchReason'>> {
  const state = await readSentientState(statePath);
  return { killSwitch: state.killSwitch, killSwitchReason: state.killSwitchReason };
}

/**
 * Reset dream-cycle in-process state.
 *
 * Intended for test teardown only — clears `consecutiveIdleTicks` so that
 * successive test cases start from a clean slate.
 *
 * @internal
 */
export function _resetDreamTickState(): void {
  consecutiveIdleTicks = 0;
}

/**
 * Reset worktree prune tick counter.
 *
 * Intended for test teardown only — allows tests to reset the prune cadence
 * counter so successive test cases start from a clean slate.
 *
 * @internal
 */
export function _resetWorktreePruneTickCount(): void {
  _worktreePruneTickCount = 0;
}

/**
 * Return the current worktree prune tick counter value.
 *
 * Read-only accessor for test assertions.
 *
 * @internal
 */
export function _getWorktreePruneTickCount(): number {
  return _worktreePruneTickCount;
}

/**
 * Return the current consecutive-idle-tick counter value.
 *
 * Read-only accessor for test assertions. The counter is reset to 0 whenever
 * a task is picked, and incremented on each no-task tick.
 *
 * @internal
 */
export function _getConsecutiveIdleTicks(): number {
  return consecutiveIdleTicks;
}

/**
 * Reset the stage-drift scan timestamp.
 *
 * Intended for test teardown only — allows tests to reset the scan cadence
 * so successive test cases start from a clean slate (next tick fires immediately).
 *
 * @internal
 * @task T1635
 */
export function _resetStageDriftScanAt(): void {
  _lastStageDriftScanAt = 0;
}

/**
 * Return the unix-epoch-ms timestamp of the last stage-drift scan.
 *
 * Read-only accessor for test assertions.
 *
 * @internal
 * @task T1635
 */
export function _getLastStageDriftScanAt(): number {
  return _lastStageDriftScanAt;
}

/**
 * Reset the hygiene scan timestamp.
 *
 * Intended for test teardown only — allows tests to reset the scan cadence
 * so successive test cases start from a clean slate (next tick fires immediately).
 *
 * @internal
 * @task T1636
 */
export function _resetHygieneScanAt(): void {
  _lastHygieneScanAt = 0;
}

/**
 * Return the unix-epoch-ms timestamp of the last hygiene scan.
 *
 * Read-only accessor for test assertions.
 *
 * @internal
 * @task T1636
 */
export function _getLastHygieneScanAt(): number {
  return _lastHygieneScanAt;
}

/**
 * Reset the dream cycle scan timestamp.
 *
 * Intended for test teardown only — allows tests to reset the scan cadence
 * so successive test cases start from a clean slate (next tick fires immediately).
 *
 * @internal
 * @task T1680
 */
export function _resetDreamCycleScanAt(): void {
  _lastDreamCycleScanAt = 0;
}

/**
 * Return the unix-epoch-ms timestamp of the last dream cycle scan.
 *
 * Read-only accessor for test assertions.
 *
 * @internal
 * @task T1680
 */
export function _getLastDreamCycleScanAt(): number {
  return _lastDreamCycleScanAt;
}

// ---------------------------------------------------------------------------
// T1030 — Tier 3 merge ritual orchestrator
// ---------------------------------------------------------------------------
// Runs the experimental auto-merge ritual on a cadence. Each tick:
//   1. kill-switch check (pre-pick)       → killed if active
//   2. enabled guard                      → skipped:disabled
//   3. cadence guard (TIER3_CADENCE_MS)   → skipped:cadence-not-elapsed
//   4. pickTask                           → no-eligible-tasks if null
//   5. kill-switch check (post-pick)      → killed if active
//   6. captureBaseline + getHeadSha       → anchor rollback point
//   7. spawnSandbox                       → worktree for experimental patch
//   8. kill-switch check (post-spawn)     → killed if active
//   9. waitForPatch                       → synchronise on patch completion
//  10. kill-switch check (pre-verify)     → killed if active
//  11. verifyInWorktree                   → aborted:verify-failed if fails
//  12. signExperiment                     → signs merge intent
//  13. gitFfMerge --ff-only               → aborted:merge-aborted if fails
//  14. markTaskAutoMerged                 → records success in tasks.db
//  15. bump tier3Stats.mergesCompleted    → return merged
//
// Any kill-switch activation before verify aborts cleanly WITHOUT merging.
// NEVER auto-rebases; only FF is attempted (ADR-054 §Tier-3 invariant).

/** T1030: Tier 3 cadence — 15 minutes between merge attempts. */
export const TIER3_CADENCE_MS = 15 * 60 * 1000;

/** Task reference passed between tick steps. */
type Tier3Task = import('@cleocode/contracts').Task;

/** Options for {@link runTier3Tick}. All side-effecting deps are injectable. */
export interface Tier3TickOptions {
  /** Absolute path to the project root (target branch worktree). */
  projectRoot: string;
  /** Absolute path to sentient-state.json. */
  statePath: string;
  /** Whether Tier 3 is enabled. When false, tick no-ops with skipped:disabled. */
  enabled: boolean;
  /**
   * ISO-8601 timestamp of last tick. Used for cadence gating; callers
   * typically pass `state.tier3LastTickAt`.
   */
  lastTickAt: string | null;
  /** Optional override for target branch (defaults to 'main'). */
  targetBranch?: string;
  /** Picker returning the next Tier-3-eligible task or null. */
  pickTask: (projectRoot: string) => Promise<Tier3Task | null>;
  /** Anchor the rollback baseline before spawning the sandbox. */
  captureBaseline: (projectRoot: string, commitSha: string) => Promise<{ receiptId: string }>;
  /** Resolve the current HEAD SHA of the target branch. */
  getHeadSha: (projectRoot: string) => Promise<string>;
  /** Spawn the experimental sandbox and return its metadata. */
  spawnSandbox: (task: Tier3Task, projectRoot: string) => Promise<SandboxSpawnRecord>;
  /** Block until the sandbox's patch completes. */
  waitForPatch: (spawn: SandboxSpawnRecord) => Promise<PatchRecord>;
  /** Run verification gates inside the experiment worktree. */
  verifyInWorktree: (spawn: SandboxSpawnRecord, patch: PatchRecord) => Promise<VerifyRecord>;
  /** Sign the experiment (receipt for the merge intent). */
  signExperiment: (spawn: SandboxSpawnRecord, verify: VerifyRecord) => Promise<SignRecord>;
  /** Record task as auto-merged in tasks.db after successful merge. */
  markTaskAutoMerged: (projectRoot: string, taskId: string, mergedSha: string) => Promise<void>;
}

/** Spawn record produced by the sandbox orchestrator. */
export interface SandboxSpawnRecord {
  /** Stable UUID for the experiment run. */
  experimentId: string;
  /** Absolute path to the experiment worktree (FF source). */
  worktree: string;
  /** Receipt id produced by {@link captureBaseline} or the spawner. */
  receiptId: string;
}

/** Patch record emitted when the sandbox completes its change. */
export interface PatchRecord {
  /** Files modified by the patch (relative to worktree root). */
  patchFiles: string[];
  /** One-line human-readable patch summary. */
  patchSummary: string;
  /** Content hash of the applied patch (hex). */
  patchSha: string;
  /** Receipt id linking the patch to its sign/verify chain. */
  receiptId: string;
}

/** Verify record summarising IVTR gate outcomes. */
export interface VerifyRecord {
  /** Whether ALL gates passed. */
  passed: boolean;
  /** Per-gate outcomes. */
  gates: readonly {
    readonly gate: string;
    readonly passed: boolean;
    readonly evidenceAtoms?: readonly string[];
  }[];
  /** Post-run metrics captured by the verifier. */
  afterMetrics?: Record<string, unknown>;
  /** Receipt id linking verify output to the signed experiment. */
  receiptId: string;
}

/** Sign record produced when the experiment is committed to merge intent. */
export interface SignRecord {
  /** Hex-encoded 64-byte Ed25519 signature over the canonical receipt. */
  signature: string;
  /** Receipt id of the sign step. */
  receiptId: string;
}

/** Outcome returned by {@link runTier3Tick}. */
export interface Tier3TickOutcome {
  /** Kind of outcome. */
  kind: 'skipped' | 'killed' | 'no-eligible-tasks' | 'aborted' | 'merged';
  /** Human-readable detail (included in every outcome). */
  detail: string;
  /** Task id for outcomes that picked a task. */
  taskId?: string;
  /** HEAD SHA after merge (only for `merged` outcomes). */
  mergedSha?: string;
}

/**
 * T1030: Run one iteration of the Tier-3 auto-merge ritual.
 *
 * Invariants:
 *   - NEVER auto-rebases; ONLY FF merge via {@link gitFfMerge}.
 *   - Kill-switch checkpoints at pre-pick, post-pick, post-spawn, pre-verify.
 *   - verify-failed → aborts BEFORE sign / merge.
 *   - ff-failed → aborts AFTER sign (sign records intent; merge fails).
 *   - Happy path bumps `state.tier3Stats.mergesCompleted` + `tier3LastTickAt`.
 *
 * @task T1030
 */
export async function runTier3Tick(options: Tier3TickOptions): Promise<Tier3TickOutcome> {
  const { checkKillSwitch, KillSwitchActivatedError } = await import('./kill-switch.js');
  const { patchSentientState, readSentientState } = await import('./state.js');

  async function bumpTier3(
    path: string,
    delta: Partial<import('./state.js').Tier3Stats>,
  ): Promise<void> {
    const current = await readSentientState(path);
    await patchSentientState(path, {
      tier3Stats: {
        ticksKilled: current.tier3Stats.ticksKilled + (delta.ticksKilled ?? 0),
        abortsTotal: current.tier3Stats.abortsTotal + (delta.abortsTotal ?? 0),
        mergesCompleted: current.tier3Stats.mergesCompleted + (delta.mergesCompleted ?? 0),
      },
    });
  }

  async function handleKilled(
    step: 'pre-pick' | 'post-pick' | 'post-spawn' | 'pre-verify',
    taskId?: string,
  ): Promise<Tier3TickOutcome> {
    await bumpTier3(options.statePath, { ticksKilled: 1 });
    await patchSentientState(options.statePath, {
      tier3LastTickAt: new Date().toISOString(),
    });
    return { kind: 'killed', detail: step, ...(taskId ? { taskId } : {}) };
  }

  // Step 0: kill-switch BEFORE disabled/cadence checks.
  try {
    await checkKillSwitch('pre-pick', options.statePath);
  } catch (err) {
    if (err instanceof KillSwitchActivatedError) return handleKilled('pre-pick');
    throw err;
  }

  // Step 1: enabled guard.
  if (!options.enabled) return { kind: 'skipped', detail: 'disabled' };

  // Step 2: cadence guard.
  if (options.lastTickAt) {
    const elapsed = Date.now() - new Date(options.lastTickAt).getTime();
    if (elapsed < TIER3_CADENCE_MS) {
      return { kind: 'skipped', detail: 'cadence-not-elapsed' };
    }
  }

  // Step 3: pick task.
  const task = await options.pickTask(options.projectRoot);
  if (!task) {
    await patchSentientState(options.statePath, {
      tier3LastTickAt: new Date().toISOString(),
    });
    return { kind: 'no-eligible-tasks', detail: 'no tier3-eligible tasks' };
  }

  // Step 4: post-pick kill check.
  try {
    await checkKillSwitch('post-pick', options.statePath);
  } catch (err) {
    if (err instanceof KillSwitchActivatedError) return handleKilled('post-pick', task.id);
    throw err;
  }

  // Step 5: baseline capture.
  const headSha = await options.getHeadSha(options.projectRoot);
  await options.captureBaseline(options.projectRoot, headSha);

  // Step 6: spawn sandbox.
  const spawn = await options.spawnSandbox(task, options.projectRoot);

  // Step 7: post-spawn kill check.
  try {
    await checkKillSwitch('post-spawn', options.statePath);
  } catch (err) {
    if (err instanceof KillSwitchActivatedError) return handleKilled('post-spawn', task.id);
    throw err;
  }

  // Step 8: wait for patch.
  const patch = await options.waitForPatch(spawn);

  // Step 9: pre-verify kill check.
  try {
    await checkKillSwitch('pre-verify', options.statePath);
  } catch (err) {
    if (err instanceof KillSwitchActivatedError) return handleKilled('pre-verify', task.id);
    throw err;
  }

  // Step 10: verify.
  const verify = await options.verifyInWorktree(spawn, patch);
  if (!verify.passed) {
    await bumpTier3(options.statePath, { abortsTotal: 1 });
    await patchSentientState(options.statePath, {
      tier3LastTickAt: new Date().toISOString(),
    });
    const failedGates = verify.gates
      .filter((g) => !g.passed)
      .map((g) => g.gate)
      .join(', ');
    return {
      kind: 'aborted',
      detail: `verify failed: ${failedGates || 'unknown'}`,
      taskId: task.id,
    };
  }

  // Step 11: sign experiment.
  await options.signExperiment(spawn, verify);

  // Step 12: FF merge.
  const { gitFfMerge } = await import('./merge.js');
  const mergeResult = await gitFfMerge({
    experimentWorktree: spawn.worktree,
    targetBranch: options.targetBranch ?? 'main',
    cwd: options.projectRoot,
  });

  if (!mergeResult.merged) {
    await bumpTier3(options.statePath, { abortsTotal: 1 });
    await patchSentientState(options.statePath, {
      tier3LastTickAt: new Date().toISOString(),
    });
    return {
      kind: 'aborted',
      detail: `merge aborted: ${mergeResult.reason ?? 'unknown'}`,
      taskId: task.id,
    };
  }

  // Step 13: mark task as auto-merged.
  await options.markTaskAutoMerged(options.projectRoot, task.id, mergeResult.headSha);

  // Step 14: success — bump counters, record tick timestamp.
  await bumpTier3(options.statePath, { mergesCompleted: 1 });
  await patchSentientState(options.statePath, {
    tier3LastTickAt: new Date().toISOString(),
  });

  return {
    kind: 'merged',
    detail: 'merged',
    taskId: task.id,
    mergedSha: mergeResult.headSha,
  };
}
