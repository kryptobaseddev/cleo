/**
 * Brain Maintenance Runner
 *
 * Combines temporal decay, memory consolidation, and embedding backfill
 * into a single idempotent maintenance pass. Designed to be run on a
 * schedule or on-demand via `cleo brain maintenance`.
 *
 * Steps run in order:
 *   1. Temporal decay   — reduce confidence of stale learnings
 *   2. Consolidation    — merge duplicate/similar old observations
 *   3. Embedding backfill — populate vectors for observations without them
 *
 * Each step is individually opt-outable via skip flags, making the
 * operation safe to re-run at any frequency.
 *
 * @task T143
 * @epic T134
 * @why Enable scheduled brain optimization via single command
 * @what Combined maintenance runner with CLI command and progress reporting
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runDeriverBatch } from '../deriver/consumer.js';
import { getLogger, swallowed } from '../logger.js';
import { reconcileOrphanedRefs } from '../store/cross-db-cleanup.js';
import { writeJsonFileAtomic } from '../store/file-utils.js';
import type { MemoryEvictionImage } from '../store/memory-accessor.js';
import { typedAll } from '../store/typed-query.js';
import { applyTemporalDecay, consolidateMemories, runTierPromotion } from './brain-lifecycle.js';
import { populateEmbeddings } from './brain-retrieval.js';
import type { PruneStaleHistoryResult } from './brain-stdp.js';

// Structured (pino) logger — direct stderr write, NOT `console.*`, so these
// best-effort deferred logs do not race vitest worker teardown
// (EnvironmentTeardownError / onUserConsoleLog). (T11281/T10490)
const log = getLogger('maintenance');

// ============================================================================
// Constants
// ============================================================================

/**
 * Default maximum number of rows invalidated per {@link runPruneSweep}
 * invocation. Overridden by the `brain.sweeper.maxPerRun` project config key
 * or the `maxPerRun` option (T13062).
 */
export const DEFAULT_PRUNE_SWEEP_MAX_PER_RUN = 500;

// ============================================================================
// Types
// ============================================================================

/** Temporal decay step result subset used in maintenance output. */
export interface BrainMaintenanceDecayResult {
  /** Number of learnings whose confidence was updated. */
  affected: number;
}

/** Memory consolidation step result subset used in maintenance output. */
export interface BrainMaintenanceConsolidationResult {
  /** Number of new summary observations created. */
  merged: number;
  /** Number of original observations archived. */
  removed: number;
}

/** Orphaned reference reconciliation step result. */
export interface BrainMaintenanceReconciliationResult {
  /** Decisions with stale task/epic references fixed. */
  decisionsFixed: number;
  /** Observations with stale session references fixed. */
  observationsFixed: number;
  /** Memory links with stale task references removed. */
  linksRemoved: number;
}

/** Embedding backfill step result. */
export interface BrainMaintenanceEmbeddingsResult {
  /** Observations successfully embedded. */
  processed: number;
  /** Observations skipped (no provider or no narrative). */
  skipped: number;
  /** Observations that failed embedding. */
  errors: number;
}

/** Tier promotion step result. */
export interface BrainMaintenanceTierPromotionResult {
  /** Number of entries promoted (short→medium or medium→long). */
  promoted: number;
  /** Number of stale short-tier entries soft-evicted. */
  evicted: number;
}

/** Deriver batch step result (T1145). */
export interface BrainMaintenanceDeriverResult {
  /** Number of items successfully derived (completed). */
  processed: number;
  /** Number of items that failed or were re-queued. */
  failed: number;
  /** Number of stale in_progress items re-queued before the batch. */
  staleRequeued: number;
  /**
   * Why the batch did not run, e.g. `E_BRAIN_STORE_MISSING: No brain store
   * for project …` (T14748). Absent when it ran; zero counts then mean an
   * empty queue, never a failure.
   */
  error?: string;
}

/**
 * Options for {@link runPruneSweep}.
 */
export interface PruneSweepOptions {
  /**
   * When true (the default), count qualifying rows and change nothing.
   * Pass `false` to invalidate them. The dream cycle (Step 9f) passes `false`;
   * manual callers get a dry run unless they opt in (T13062).
   *
   * @defaultValue true
   */
  dryRun?: boolean;
  /**
   * Cap on rows invalidated across all tables per invocation. Falls back to
   * the `brain.sweeper.maxPerRun` project config key, then to
   * {@link DEFAULT_PRUNE_SWEEP_MAX_PER_RUN} (500).
   */
  maxPerRun?: number;
  /** Lowers the cap, whichever it is, to what the whole consolidation run may still end (T16866). */
  atMost?: number;
}

/**
 * Receipt of one applied {@link runPruneSweep}: every invalidated row id per
 * table and the `invalid_at` value written. `cleo memory supersede-rollback` takes the run back
 * from the file at {@link PruneSweepReceipt.path}.
 */
export interface PruneSweepReceipt {
  /** The `invalid_at` value written to every row of this run. */
  invalidatedAt: string;
  /** Invalidated row ids, keyed by table name. */
  ids: Record<string, string[]>;
  /** The receipt file, written before the change; absent when nothing was invalidated. */
  path?: string;
}

/**
 * Result from a single {@link runPruneSweep} invocation.
 */
export interface PruneSweepResult {
  /**
   * Rows given `invalid_at` in observations, learnings and patterns. Always 0 in
   * dry-run mode. Nothing is ever deleted (T13062).
   */
  invalidated: number;
  /** Qualifying rows before the cap is applied (both modes). */
  wouldInvalidate: number;
  /** Whether the run was a dry-run (no mutations made). */
  dryRun: boolean;
  /** Effective per-run cap. */
  cap: number;
  /** Per-table rows invalidated (or qualifying, in dry-run mode). */
  byTable: Record<string, number>;
  /** Receipt of the invalidated rows; absent in dry-run mode. */
  receipt?: PruneSweepReceipt;
}

/**
 * Aggregated result from a full brain maintenance run.
 *
 * All counts are zero when a step is skipped via the corresponding
 * `skip*` option.
 */
export interface BrainMaintenanceResult {
  /** Results from the temporal decay step. */
  decay: BrainMaintenanceDecayResult;
  /** Results from the memory consolidation step. */
  consolidation: BrainMaintenanceConsolidationResult;
  /** Results from the cross-DB orphaned reference reconciliation step. */
  reconciliation: BrainMaintenanceReconciliationResult;
  /** Results from the tier promotion step. */
  tierPromotion: BrainMaintenanceTierPromotionResult;
  /** Results from the embedding backfill step. */
  embeddings: BrainMaintenanceEmbeddingsResult;
  /** Results from the Step 9f prune sweep (T995). */
  pruneSweep: PruneSweepResult;
  /** Results from the deriver batch step (T1145). */
  deriver: BrainMaintenanceDeriverResult;
  /** Total wall-clock duration of the maintenance run in milliseconds. */
  duration: number;
}

/**
 * Options for {@link runBrainMaintenance}.
 *
 * All `skip*` flags default to `false` — the full maintenance pass runs
 * unless specific steps are disabled.
 */
export interface BrainMaintenanceOptions {
  /** Skip the temporal decay step. Default: false. */
  skipDecay?: boolean;
  /** Skip the memory consolidation step. Default: false. */
  skipConsolidation?: boolean;
  /** Skip the cross-DB orphaned reference reconciliation step. Default: false. */
  skipReconciliation?: boolean;
  /** Skip the tier promotion step (short→medium, medium→long). Default: false. */
  skipTierPromotion?: boolean;
  /** Skip the embedding backfill step. Default: false. */
  skipEmbeddings?: boolean;
  /** Skip the Step 9f prune sweep (T995). Default: false. */
  skipPruneSweep?: boolean;
  /**
   * Run Step 9f in dry-run mode (count only, no invalidation). Defaults to
   * `true`: a manual maintenance run only reports prune candidates unless the
   * caller opts in with `false` (T13062).
   *
   * @defaultValue true
   */
  pruneSweepDryRun?: boolean;
  /** Skip the deriver batch step (T1145). Default: false. */
  skipDeriver?: boolean;
  /**
   * Progress callback invoked before each step starts and after
   * completion of each sub-item.
   *
   * @param step - Human-readable step name (e.g. "decay", "consolidation", "embeddings")
   * @param current - Items processed so far within the current step (0 before step starts)
   * @param total - Total items expected for the current step (0 if unknown before start)
   */
  onProgress?: (step: string, current: number, total: number) => void;
}

// ============================================================================
// Step 9f: Prune Sweep
// ============================================================================

/**
 * Prune sweep: invalidate brain entries that are confirmed noise (Step 9f).
 *
 * A row qualifies when ALL of:
 *   - `invalid_at IS NULL`   (still current)
 *   - `prune_candidate = 1`  (flagged by `correlateOutcomes` Step 9a.5)
 *   - `quality_score < 0.2`  (low quality)
 *   - `citation_count = 0`   (never cited)
 *   - age > 30 days          (`julianday('now') - julianday(created_at) > 30`)
 *   - not verified by the owner (T16865)
 * Decisions are never swept.
 *
 * A qualifying row is never deleted: it gets `invalid_at` and its id goes on
 * the returned {@link PruneSweepReceipt}, so the change is reversible and a
 * synced store records a row change rather than a bare tombstone. Invalid rows
 * are already excluded from search and retrieval (`isCurrentMemoryEntry`);
 * their embeddings are removed only by the explicit
 * `compactInvalidatedMemory` (T13062).
 *
 * Safety mechanisms:
 *   - **Dry-run by default** (`options.dryRun`) — counts qualifying rows and
 *     returns without mutating the database.
 *   - **Per-run cap** (`options.maxPerRun`, else `brain.sweeper.maxPerRun`,
 *     else 500) — bounds the rows invalidated per invocation.
 *   - **Receipt** — the ids and `invalid_at` value of every changed row; the
 *     dream cycle stores the result in `brain_consolidation_events` (Step 9e).
 *
 * Idempotent: an invalidated row no longer qualifies.
 *
 * @param projectRoot - Absolute path to the project root (locates brain.db)
 * @param options     - Dry-run and per-run cap controls
 * @returns           - Invalidated/qualifying counts, per-table breakdown and receipt
 *
 * @task T995
 * @task T13062
 * @epic T991
 */
export async function runPruneSweep(
  projectRoot: string,
  options?: PruneSweepOptions,
): Promise<PruneSweepResult> {
  const dryRun = options?.dryRun ?? true;
  const cap = Math.min(
    options?.maxPerRun ?? (await readConfiguredSweepCap(projectRoot)),
    options?.atMost ?? Number.POSITIVE_INFINITY,
  );

  const byTable: Record<string, number> = {};
  let wouldInvalidate = 0;

  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) {
    return { invalidated: 0, wouldInvalidate: 0, dryRun, cap, byTable: {} };
  }

  // A decision is never noise, so its table is left out on purpose (T16865).
  const tables = [
    { table: 'brain_patterns', dateCol: 'extracted_at' },
    { table: 'brain_learnings', dateCol: 'created_at' },
    { table: 'brain_observations', dateCol: 'created_at' },
  ] as const;

  const predicate = (dateCol: string): string =>
    `invalid_at IS NULL
       AND prune_candidate = 1
       AND COALESCE(verified, 0) = 0
       AND COALESCE(quality_score, 0.5) < 0.2
       AND COALESCE(citation_count, 0) = 0
       AND julianday('now') - julianday(${dateCol}) > 30`;

  // ---- Phase 1: count qualifying rows (always, for observability) ----

  for (const { table, dateCol } of tables) {
    try {
      const row = nativeDb
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${predicate(dateCol)}`)
        .get() as { cnt?: number | bigint } | undefined;
      const count = Number(row?.cnt ?? 0);
      wouldInvalidate += count;
      byTable[table] = count;
    } catch (err) {
      swallowed('brain-maintenance.runPruneSweep', err);
      // table may not have prune_candidate column yet — best-effort
      byTable[table] = 0;
    }
  }

  if (dryRun) {
    log.info(
      `[prune-sweep] dry-run: would invalidate ${wouldInvalidate} entries across 3 tables (cap=${cap})`,
    );
    return { invalidated: 0, wouldInvalidate, dryRun, cap, byTable };
  }

  // ---- Phase 2: invalidate with per-run cap (never DELETE, T13062) ----

  const images: MemoryEvictionImage[] = [];
  for (const { table, dateCol } of tables) {
    try {
      images.push(
        ...typedAll<Omit<MemoryEvictionImage, 'table'>>(
          nativeDb.prepare(
            `SELECT id, updated_at AS updatedAt FROM ${table} WHERE ${predicate(dateCol)} LIMIT ?`,
          ),
          Math.min(wouldInvalidate, cap - images.length),
        ).map((row) => ({ ...row, table })),
      );
    } catch (err) {
      swallowed('brain-maintenance.runPruneSweep', err);
      // best-effort: column may not exist in older schemas
    }
  }
  const actualByTable: Record<string, number> = Object.fromEntries(
    tables.map(({ table }) => [table, 0]),
  );
  const ids: Record<string, string[]> = {};
  let invalidated = 0;
  let receipt: PruneSweepReceipt = { invalidatedAt: new Date().toISOString(), ids };
  if (images.length > 0) {
    // T16866: the receipt is a file that is written before the change, as in the other steps.
    const { evictWithReceipt } = await import('./stale-eviction.js');
    const run = evictWithReceipt(nativeDb, projectRoot, 'prune-sweep', images);
    for (const { table, id } of images) {
      if (!run.changed.has(`${table}:${id}`)) continue;
      ids[table] = [...(ids[table] ?? []), id];
      actualByTable[table] = (actualByTable[table] ?? 0) + 1;
      invalidated++;
    }
    receipt = { invalidatedAt: run.evictedAt, ids, path: run.receiptPath };
  }

  log.info(
    `[prune-sweep] step-9f: invalidated ${invalidated} entries (would-qualify=${wouldInvalidate}, cap=${cap})`,
  );

  return { invalidated, wouldInvalidate, dryRun, cap, byTable: actualByTable, receipt };
}

/**
 * Read the `brain.sweeper.maxPerRun` cap; a missing, unreadable or invalid
 * value falls back to {@link DEFAULT_PRUNE_SWEEP_MAX_PER_RUN}.
 */
async function readConfiguredSweepCap(projectRoot: string): Promise<number> {
  try {
    const { loadConfig } = await import('../config.js');
    const value = (await loadConfig(projectRoot)).brain?.sweeper?.maxPerRun;
    return typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? value
      : DEFAULT_PRUNE_SWEEP_MAX_PER_RUN;
  } catch {
    return DEFAULT_PRUNE_SWEEP_MAX_PER_RUN;
  }
}

// ============================================================================
// Explicit compaction (T13062)
// ============================================================================

/** Options for {@link compactInvalidatedMemory}. */
export interface CompactInvalidatedMemoryOptions {
  /** Delete for real. Default `false`: a dry run that changes nothing. */
  apply?: boolean;
  /** Receipt path override; defaults to {@link defaultCompactReceiptPath}. */
  receiptPath?: string;
}

/** Result (and, when applied, receipt contents) of {@link compactInvalidatedMemory}. */
export interface CompactInvalidatedMemoryResult {
  /** Whether this was a dry run. */
  dryRun: boolean;
  /** ISO time of the run. */
  compactedAt: string;
  /**
   * `brain_embeddings` rows whose memory row was invalidated more than
   * `COMPACT_MIN_AGE_DAYS` days ago: removed when applied, listed
   * otherwise. `null` when the vector layer is unavailable.
   */
  embeddingIds: string[] | null;
  /**
   * History rows older than `COMPACT_MIN_AGE_DAYS` days (never `prune`
   * receipts): deleted when applied (with their ids), counted otherwise.
   */
  history: PruneStaleHistoryResult;
  /** Receipt written before any delete; `null` on a dry run. */
  receiptPath: string | null;
}

/**
 * Default receipt path of an applied {@link compactInvalidatedMemory}.
 *
 * @param projectRoot - Project root.
 * @param compactedAt - ISO time of the run.
 * @returns Absolute path under `.cleo/backups/brain-compact/`.
 * @example
 * ```ts
 * defaultCompactReceiptPath(root, '2026-12-06T00:00:00.000Z');
 * ```
 * @task T13062
 */
export function defaultCompactReceiptPath(projectRoot: string, compactedAt: string): string {
  return join(
    projectRoot,
    '.cleo',
    'backups',
    'brain-compact',
    `brain-compact-${compactedAt.replace(/[:.]/g, '-')}.json`,
  );
}

/**
 * Explicit, receipted compaction of BRAIN rows the dream cycle only retires.
 *
 * The dream cycle never deletes memory (T13062): it invalidates memories and counts
 * history rows past retention. This is the one path that removes them, and
 * per owner decision D11257 only rows retired more than
 * `COMPACT_MIN_AGE_DAYS` (90) days ago:
 *   - `brain_embeddings` rows of memories (decisions, patterns, learnings,
 *     observations) invalidated more than 90 days ago. Vector search already
 *     excludes them; the memory rows themselves are kept.
 *   - `brain_plasticity_events` / `brain_weight_history` rows older than 90
 *     days (`pruneStaleHistory`; no row cap). `prune` weight-history rows are
 *     the receipts of Step 9c prunes and are never deleted; neither are the
 *     prune-sweep receipts in `brain_consolidation_events`.
 *
 * A dry run (the default) lists what would go. With `apply`, a receipt naming
 * every embedding id and every history row id is written before anything is
 * deleted, then rewritten as `complete` with the ids actually deleted.
 *
 * @param projectRoot - Project root (locates the store).
 * @param options - `apply` deletes; `receiptPath` overrides the default.
 * @returns What was (or would be) removed, and the receipt path.
 * @example
 * ```ts
 * const plan = await compactInvalidatedMemory(root);          // dry run
 * const done = await compactInvalidatedMemory(root, { apply: true });
 * ```
 * @task T13062
 */
export async function compactInvalidatedMemory(
  projectRoot: string,
  options: CompactInvalidatedMemoryOptions = {},
): Promise<CompactInvalidatedMemoryResult> {
  const apply = options.apply === true;
  const compactedAt = new Date().toISOString();
  const { COMPACT_MIN_AGE_DAYS, pruneStaleHistory } = await import('./brain-stdp.js');
  const { getBrainDb, getBrainNativeDb, isBrainVecLoaded } = await import(
    '../store/memory-sqlite.js'
  );
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  let embeddingIds: string[] | null = null;
  if (nativeDb && isBrainVecLoaded(projectRoot)) {
    const invalidated = [
      'brain_decisions',
      'brain_patterns',
      'brain_learnings',
      'brain_observations',
    ]
      .map(
        (table) =>
          `SELECT id FROM ${table} WHERE invalid_at IS NOT NULL AND julianday('now') - julianday(invalid_at) > ${COMPACT_MIN_AGE_DAYS}`,
      )
      .join(' UNION ALL ');
    embeddingIds = nativeDb
      .prepare(`SELECT id FROM brain_embeddings WHERE id IN (${invalidated}) ORDER BY id`)
      .all()
      .flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));
  }

  const plannedHistory = await pruneStaleHistory(projectRoot, {
    dryRun: true,
    listIds: apply,
    minRetentionDays: COMPACT_MIN_AGE_DAYS,
  });
  if (!apply) {
    return { dryRun: true, compactedAt, embeddingIds, history: plannedHistory, receiptPath: null };
  }

  const receiptPath = options.receiptPath ?? defaultCompactReceiptPath(projectRoot, compactedAt);
  const receipt = {
    status: 'started',
    compactedAt,
    embeddingIds,
    history: plannedHistory,
  };
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeJsonFileAtomic(receiptPath, receipt);

  if (nativeDb && embeddingIds && embeddingIds.length > 0) {
    const { deleteEmbeddingRowsNative } = await import('../store/memory-accessor.js');
    deleteEmbeddingRowsNative(nativeDb, embeddingIds);
  }
  const history = await pruneStaleHistory(projectRoot, { minRetentionDays: COMPACT_MIN_AGE_DAYS });

  writeJsonFileAtomic(receiptPath, { ...receipt, status: 'complete', history });
  return { dryRun: false, compactedAt, embeddingIds, history, receiptPath };
}

// ============================================================================
// Runner
// ============================================================================

/**
 * Run a combined brain maintenance pass: decay, consolidation, and embeddings.
 *
 * The three steps always run in the same order:
 *   1. `applyTemporalDecay` — decay stale learning confidence values
 *   2. `consolidateMemories` — merge clustered old observations
 *   3. `populateEmbeddings` — backfill missing vectors
 *
 * Each step is optional via the `skip*` flags. The function is idempotent:
 * re-running it when there is nothing to process returns zero counts.
 *
 * @param projectRoot - Absolute path to the project root (used to locate brain.db)
 * @param options - Optional skip flags and progress callback
 * @returns Aggregated counts from each step plus total wall-clock duration
 * @throws {CleoError} `E_BRAIN_STORE_MISSING` before any step runs when the
 *   project has no brain store (T14748).
 *
 * @example
 * ```ts
 * const result = await runBrainMaintenance('/my/project', {
 *   onProgress: (step, current, total) => {
 *     console.log(`[${step}] ${current}/${total}`);
 *   },
 * });
 * console.log(`Done in ${result.duration}ms`);
 * ```
 *
 * @task T143
 * @epic T134
 */
export async function runBrainMaintenance(
  projectRoot: string,
  options?: BrainMaintenanceOptions,
): Promise<BrainMaintenanceResult> {
  const {
    skipDecay = false,
    skipConsolidation = false,
    skipReconciliation = false,
    skipTierPromotion = false,
    skipEmbeddings = false,
    skipPruneSweep = false,
    pruneSweepDryRun = true,
    skipDeriver = false,
    onProgress,
  } = options ?? {};

  // T14748: fail before any step runs when the project has no store; the
  // first step would otherwise create an empty one and every step report 0.
  const { assertProjectBrainStore } = await import('../store/memory-sqlite.js');
  await assertProjectBrainStore(projectRoot);

  const startTime = Date.now();

  // Default zero values for each step (used when step is skipped).
  const decayResult: BrainMaintenanceDecayResult = { affected: 0 };
  const consolidationResult: BrainMaintenanceConsolidationResult = { merged: 0, removed: 0 };
  const reconciliationResult: BrainMaintenanceReconciliationResult = {
    decisionsFixed: 0,
    observationsFixed: 0,
    linksRemoved: 0,
  };
  const tierPromotionResult: BrainMaintenanceTierPromotionResult = { promoted: 0, evicted: 0 };
  const embeddingsResult: BrainMaintenanceEmbeddingsResult = {
    processed: 0,
    skipped: 0,
    errors: 0,
  };
  let pruneSweepResult: PruneSweepResult = {
    invalidated: 0,
    wouldInvalidate: 0,
    dryRun: pruneSweepDryRun,
    cap: DEFAULT_PRUNE_SWEEP_MAX_PER_RUN,
    byTable: {},
  };
  const deriverResult: BrainMaintenanceDeriverResult = {
    processed: 0,
    failed: 0,
    staleRequeued: 0,
  };

  // Step 1: Temporal decay
  if (!skipDecay) {
    onProgress?.('decay', 0, 1);
    const raw = await applyTemporalDecay(projectRoot);
    decayResult.affected = raw.updated;
    onProgress?.('decay', 1, 1);
  }

  // Step 2: Memory consolidation
  if (!skipConsolidation) {
    onProgress?.('consolidation', 0, 1);
    const raw = await consolidateMemories(projectRoot);
    consolidationResult.merged = raw.merged;
    consolidationResult.removed = raw.archived;
    onProgress?.('consolidation', 1, 1);
  }

  // Step 3: Cross-DB orphaned reference reconciliation
  if (!skipReconciliation) {
    onProgress?.('reconciliation', 0, 1);
    const raw = await reconcileOrphanedRefs(projectRoot);
    reconciliationResult.decisionsFixed = raw.decisionsFixed;
    reconciliationResult.observationsFixed = raw.observationsFixed;
    reconciliationResult.linksRemoved = raw.linksRemoved;
    onProgress?.('reconciliation', 1, 1);
  }

  // Step 4: Tier promotion — promote short→medium and medium→long based on
  // age, quality score, citation count, and verification status (T614).
  if (!skipTierPromotion) {
    onProgress?.('tier-promotion', 0, 1);
    const raw = await runTierPromotion(projectRoot);
    tierPromotionResult.promoted = raw.promoted.length;
    tierPromotionResult.evicted = raw.evicted.length;
    onProgress?.('tier-promotion', 1, 1);
  }

  // Step 5: Embedding backfill (with per-item progress relay)
  if (!skipEmbeddings) {
    const raw = await populateEmbeddings(projectRoot, {
      onProgress: (current, total) => {
        onProgress?.('embeddings', current, total);
      },
    });
    embeddingsResult.processed = raw.processed;
    embeddingsResult.skipped = raw.skipped;
    embeddingsResult.errors = raw.errors;
  }

  // Step 9f: Hard-sweeper — DELETE confirmed noise (T995)
  // Runs last so that all prior quality signals (decay, consolidation, tier
  // promotion) have been applied before committing irreversible deletes.
  // Best-effort — a DB path failure MUST NOT abort the maintenance run.
  if (!skipPruneSweep) {
    try {
      onProgress?.('prune-sweep', 0, 1);
      pruneSweepResult = await runPruneSweep(projectRoot, { dryRun: pruneSweepDryRun });
      onProgress?.('prune-sweep', 1, 1);
    } catch (err) {
      log.warn({ err }, 'Step 9f prune sweep failed');
    }
  }

  // Step 6: Deriver batch — process pending derivation work items (T1145)
  // Best-effort — errors must not abort the maintenance run.
  if (!skipDeriver) {
    try {
      onProgress?.('deriver', 0, 1);
      const raw = await runDeriverBatch(projectRoot);
      deriverResult.processed = raw.processed;
      deriverResult.failed = raw.failed;
      deriverResult.staleRequeued = raw.staleRequeued;
      onProgress?.('deriver', 1, 1);
    } catch (err) {
      deriverResult.error = err instanceof Error ? err.message : String(err);
      log.warn({ err, projectRoot }, 'Deriver batch step failed');
    }
  }

  return {
    decay: decayResult,
    consolidation: consolidationResult,
    reconciliation: reconciliationResult,
    tierPromotion: tierPromotionResult,
    embeddings: embeddingsResult,
    pruneSweep: pruneSweepResult,
    deriver: deriverResult,
    duration: Date.now() - startTime,
  };
}
