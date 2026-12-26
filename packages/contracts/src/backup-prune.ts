/**
 * Type contracts for `cleo backup prune` — bounded snapshot retention and
 * receipted operator pruning across count, age spacing, and total byte budget.
 *
 * @task T15784
 */

/**
 * Why a snapshot set or legacy backup file is selected for pruning.
 *
 * - `age-spacing` — outside the time-spread retention slots (latest, quarter-hourly,
 *   hourly, daily)
 * - `count-cap` — exceeds the maximum retained snapshot count
 * - `byte-cap` — exceeds the configured or default total byte budget
 * - `legacy-covered` — legacy `.cleo/cleo.db.bak-*` / `.cleo/backups/snapshot/`
 *   artefact superseded by a newer verified snapshot
 *
 * @public
 */
export type BackupPruneReason = 'age-spacing' | 'count-cap' | 'byte-cap' | 'legacy-covered';

/**
 * Snapshot family or legacy backup classification managed by `cleo backup prune`.
 *
 * @public
 */
export type BackupPruneSetKind =
  | 'vacuum'
  | 'snapshot'
  | 'migration'
  | 'safety'
  | 'legacy-bak'
  | 'legacy-snapshot';

/**
 * One concrete file belonging to a pruned or kept backup set.
 *
 * @public
 */
export interface BackupPruneFileEntry {
  /** File basename. */
  readonly name: string;
  /** Absolute path on disk. */
  readonly path: string;
  /** File size in bytes at scan time. */
  readonly bytes: number;
}

/**
 * A backup set (or legacy backup file) planned for removal or removed by prune.
 *
 * @public
 */
export interface BackupPruneRemoval {
  /** Set identifier (e.g. `vacuum-20261225-074900`, `snapshot-20261225-080500`, or legacy filename). */
  readonly set: string;
  /** Family classification of the set. */
  readonly kind: BackupPruneSetKind;
  /** Concrete files belonging to this set with their sizes. */
  readonly files: readonly BackupPruneFileEntry[];
  /** Total bytes across all files in this set (or bytes freed when applied). */
  readonly bytes: number;
  /** Bound or rule that selected this set for removal. */
  readonly reason: BackupPruneReason;
  /** Per store role held by this set: the newer verified snapshot covering it. */
  readonly coveredBy: Readonly<Record<string, string>>;
}

/**
 * A backup set retained by prune, together with the explicit reason it stayed.
 *
 * @public
 */
export interface BackupPruneKept {
  /** Set identifier. */
  readonly set: string;
  /** Family classification of the set. */
  readonly kind: BackupPruneSetKind;
  /** Concrete files belonging to this set with their sizes. */
  readonly files: readonly BackupPruneFileEntry[];
  /** Total bytes across all files in this set. */
  readonly bytes: number;
  /** Human-readable reason the set was kept (e.g. newest verified, open process, pinned, within budget). */
  readonly reason: string;
}

/**
 * A per-file error encountered while unlinking files during `--apply`.
 *
 * @public
 */
export interface BackupPruneError {
  /** Absolute path that could not be removed. */
  readonly path: string;
  /** Error message returned by the filesystem. */
  readonly error: string;
}

/**
 * Effective retention policy applied by a prune run.
 *
 * @public
 */
export interface BackupPrunePolicy {
  /** Maximum number of snapshot sets kept across the directory. */
  readonly maxCount: number;
  /** Maximum total byte budget across retained snapshots. */
  readonly maxBytes: number;
  /** Number of newest snapshot sets kept unconditionally in age spacing. */
  readonly latest: number;
  /** Number of distinct 15-minute buckets retained in age spacing. */
  readonly quarterHourly: number;
  /** Number of distinct clock hours retained in age spacing. */
  readonly hourly: number;
  /** Number of distinct calendar days retained in age spacing. */
  readonly daily: number;
}

/**
 * Durable receipt written on disk when `cleo backup prune --apply` executes.
 *
 * @public
 */
export interface BackupPruneReceipt {
  /** Pending intent remains available if execution stops before finalization. */
  readonly status: 'pending' | 'complete';
  /** Hash of the operator-reviewed dry run. */
  readonly planHash: string;
  /** All removals authorized before the first unlink. */
  readonly planned: readonly BackupPruneRemoval[];
  /** Unique receipt identifier (`prune-YYYYMMDD-HHmmss-<shortId>`). */
  readonly receiptId: string;
  /** ISO-8601 timestamp when the prune ran. */
  readonly timestamp: string;
  /** Project root whose backups were pruned. */
  readonly projectRoot: string;
  /** Canonical SQLite backup directory evaluated. */
  readonly backupDir: string;
  /** Effective retention policy used. */
  readonly policy: BackupPrunePolicy;
  /** Total bytes across managed backup files before pruning. */
  readonly totalBeforeBytes: number;
  /** Total bytes remaining after pruning. */
  readonly totalAfterBytes: number;
  /** Bytes actually reclaimed on disk. */
  readonly reclaimedBytes: number;
  /** Sets removed on disk. */
  readonly removed: readonly BackupPruneRemoval[];
  /** Any filesystem errors encountered while removing files. */
  readonly errors: readonly BackupPruneError[];
}

/**
 * Aggregated byte and count metrics for a `cleo backup prune` run.
 *
 * @public
 */
export interface BackupPruneSummary {
  /** Total bytes across all managed backups before pruning. */
  readonly totalBeforeBytes: number;
  /** Projected (dry-run) or actual (apply) total bytes remaining. */
  readonly totalAfterBytes: number;
  /** Total bytes planned for reclamation (dry-run or apply). */
  readonly reclaimableBytes: number;
  /** Bytes actually freed on disk (0 during dry-run). */
  readonly reclaimedBytes: number;
  /** Number of sets planned for removal (dry-run) or removed (apply). */
  readonly removeCount: number;
  /** Number of sets kept. */
  readonly keepCount: number;
  /** Number of file-removal errors encountered. */
  readonly errorCount: number;
  /** True when remaining bytes still exceed `policy.maxBytes` because remaining sets are protected. */
  readonly overCap: boolean;
}

/**
 * Envelope payload returned by `cleo backup prune` (`--dry-run` or `--apply`).
 *
 * @public
 */
export interface BackupPruneResult {
  /** Fingerprint of the scanned files, retention policy and decisions. Required for apply. */
  readonly planHash: string;
  /** True when running in preview mode (no files deleted). */
  readonly dryRun: boolean;
  /** True when `--apply` executed deletions and wrote a receipt. */
  readonly applied: boolean;
  /** Canonical SQLite backup directory evaluated. */
  readonly backupDir: string;
  /** Effective retention policy used. */
  readonly policy: BackupPrunePolicy;
  /** Aggregated byte and count summary. */
  readonly summary: BackupPruneSummary;
  /** Sets that would be removed (populated in `--dry-run`, empty when `--apply` already removed them). */
  readonly wouldRemove: readonly BackupPruneRemoval[];
  /** Sets actually removed on disk (empty during `--dry-run`). */
  readonly removed: readonly BackupPruneRemoval[];
  /** Sets retained with explicit reasons. */
  readonly kept: readonly BackupPruneKept[];
  /** Per-file removal errors (always empty during `--dry-run`). */
  readonly errors: readonly BackupPruneError[];
  /** Absolute path of the written receipt on `--apply`, or `null` during `--dry-run`. */
  readonly receiptPath: string | null;
  /** Full receipt written on `--apply`, or `null` during `--dry-run`. */
  readonly receipt: BackupPruneReceipt | null;
}
