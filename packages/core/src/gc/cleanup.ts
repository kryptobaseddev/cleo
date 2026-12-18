/**
 * CLEO orphan cleanup utilities — worktrees and temp directories.
 *
 * Provides two independent cleanup operations:
 *
 * 1. `pruneOrphanWorktrees` — removes worktree directories under
 *    `~/.local/share/cleo/worktrees/<projectHash>/` whose task IDs
 *    are not in the active-task set.
 *
 * 2. `pruneOrphanTempDirs` — removes CLEO-generated temp directories
 *    under `os.tmpdir()` that match any known CLEO prefix and are
 *    older than a configurable age threshold (default: 2 hours).
 *
 * Both operations are safe by design:
 * - Only remove paths that match CLEO-specific patterns.
 * - Never throw — failures are returned in the result's `errors` array.
 * - `dryRun: true` returns what would be removed without deleting.
 *
 * Consumed by:
 * - `cleo gc worktrees` / `cleo gc temp` (Group D)
 * - `cleo doctor` orphan audit (Group C)
 *
 * @task T9043
 */

import type { Dirent } from 'node:fs';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { getCleoPlatformPaths } from '@cleocode/paths';
import {
  readScratchRecord,
  type SweepScratchOptions,
  type SweepScratchResult,
  sweepScratch,
} from '../paths.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';

// ---------------------------------------------------------------------------
// Shared CLEO temp-dir prefix registry
//
// This is the single canonical list used by:
//   - packages/core/src/__tests__/setup-global.ts (global Vitest sweeper)
//   - pruneOrphanTempDirs() (runtime GC)
//   - auditOrphanTempDirs() (cleo doctor)
//
// When a new prefix is introduced anywhere in the monorepo, add it here.
// ---------------------------------------------------------------------------

/**
 * All CLEO-generated temp directory prefixes that may accumulate in os.tmpdir().
 *
 * Compiled from a monorepo-wide audit of `mkdtemp`/`mkdtempSync` usages.
 *
 * @task T9043
 */
export const CLEO_TEMP_PREFIXES: readonly string[] = [
  // Production (non-test) prefixes
  'cleo-injection-chain-', // T1914 injection chain setup
  'cleo-unpack-', // packages/core/src/store/backup-unpack.ts
  'cleo-pack-', // packages/core/src/store/backup-pack.ts
  // Test-time prefixes (can accumulate when tests crash)
  'cleo-init-e2e-',
  'cleo-merge-ks-',
  'cleo-test-',
  'cleo-get-transcript-',
  'cleo-claude-install-',
  'cleo-claude-project-',
  'cleo-cursor-install-',
  'cleo-opencode-install-',
  'cleo-w9-',
  'cleo-worktree-test-',
  'cleo-os-explicit-root-',
  'cleo-os-init-root-',
  'cleo-os-caller-root-',
  'cleo-os-doctor-root-',
  'cleo-os-doctor-nested-',
  'cleo-lifecycle-',
  'cleo-w2-6-fix-',
  'cleo-brain-export-',
  'cleo-inspect-test-',
  'cleo-doctor-projects-',
  'cleo-t1858-',
  'cleo-migrate-av2-',
  'cleo-walk-',
  'cleo-gitignore-test-',
  'cleo-t365-',
  'cleo-docs-integration-',
  'cleo-playbook-fixture-',
  'cleo-audit-prune-',
  'cleo-seed-global-',
  'cleo-symlink-test-',
  'cleo-config-test-',
] as const;

/**
 * Prefix of the per-fork sandbox `vitest.setup.ts` creates. A fork removes
 * its own sandbox in teardown, but a fork killed mid-file (SIGKILL, OOM) still
 * leaves one, so GC prunes it by age. Deliberately NOT in
 * {@link CLEO_TEMP_PREFIXES}: the global Vitest sweeper removes those regardless
 * of age, which would delete the live sandbox of a concurrent test run.
 *
 * @task T15062
 */
export const VITEST_FORK_SANDBOX_PREFIX = 'cleo-vitest-fork-';

/** True when an entry name is a CLEO temp dir that age-based GC may prune. */
function isPrunableTempName(name: string): boolean {
  return (
    name.startsWith(VITEST_FORK_SANDBOX_PREFIX) ||
    CLEO_TEMP_PREFIXES.some((p) => name.startsWith(p))
  );
}

/**
 * Default maximum age (in milliseconds) for orphaned CLEO temp directories.
 *
 * Directories older than this threshold are eligible for pruning.
 * Default: 2 hours. Suitable for both CI and interactive dev sessions.
 *
 * @task T9043
 */
export const DEFAULT_TEMP_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * Validated options for `cleo gc temp`, or the reason they were refused.
 *
 * @task T15062
 */
export type GcTempOptionsResult =
  | { ok: true; maxAgeMs: number; tempDir: string }
  | { ok: false; error: string };

/** The physical path of `path`, or its absolute form when it does not exist. */
function physicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The directories `cleo gc temp --temp-dir` may scan: `os.tmpdir()`,
 * `/private/tmp` (where test sandboxes land on macOS) and CLEO's own temp root.
 *
 * @task T15062
 */
export function gcTempAllowedRoots(): string[] {
  return [tmpdir(), '/private/tmp', getCleoPlatformPaths().temp]; // scratch-allowed: lists temp roots to prune
}

/**
 * Validate the raw `cleo gc temp` flags before anything is pruned.
 *
 * `maxAgeHours` must be a positive finite number: a NaN age passes every
 * `ageMs < maxAgeMs` check as false, which would prune every match, live
 * fork sandboxes included. `tempDir` must resolve (symlinks followed) to one
 * of `allowedRoots` or a directory inside one, so the prefix match can never
 * reach an arbitrary tree.
 *
 * @param raw - The flag values as typed; undefined means the default.
 * @param allowedRoots - Roots `tempDir` must resolve inside.
 * @returns The validated options, or the refusal reason.
 *
 * @task T15062
 */
export function validateGcTempOptions(
  raw: { maxAgeHours?: string; tempDir?: string },
  allowedRoots: readonly string[] = gcTempAllowedRoots(),
): GcTempOptionsResult {
  const maxAgeHours = raw.maxAgeHours === undefined ? 2 : Number(raw.maxAgeHours);
  if (raw.maxAgeHours?.trim() === '' || !Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    return {
      ok: false,
      error: `--max-age-hours must be a positive finite number, got "${raw.maxAgeHours}"`,
    };
  }
  const tempDir = physicalPath(raw.tempDir ?? tmpdir()); // scratch-allowed: temp root to prune
  const inside = allowedRoots
    .map(physicalPath)
    .some((root) => tempDir === root || tempDir.startsWith(root.endsWith(sep) ? root : root + sep));
  if (!inside) {
    return {
      ok: false,
      error: `--temp-dir must resolve inside one of ${allowedRoots.join(', ')}; got ${tempDir}`,
    };
  }
  return { ok: true, maxAgeMs: maxAgeHours * 60 * 60 * 1000, tempDir };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Result of an orphan cleanup operation.
 *
 * @task T9043
 */
export interface CleanupResult {
  /** Number of entries removed (or that would be removed in dry-run). */
  removed: number;
  /** Absolute paths that were removed (or would be removed). */
  removedPaths: string[];
  /** Number of worktrees kept because their content or commits are not proven preserved (T13924). */
  quarantined: number;
  /** Absolute paths of those kept worktrees, left on disk untouched. */
  quarantinedPaths: string[];
  /** Entries that were skipped (dry-run or preserved). */
  skipped: number;
  /** Errors encountered during removal (non-fatal). */
  errors: Array<{ path: string; reason: string }>;
  /** Whether this was a dry run. */
  dryRun: boolean;
  /**
   * True when pruning was skipped entirely because the preserve set was empty
   * while worktrees exist (fail-closed guard, T11996).
   */
  skippedFailClosed?: boolean;
}

/**
 * Options for `pruneOrphanWorktrees`.
 *
 * @task T9043
 */
export interface PruneOrphanWorktreesOptions {
  /**
   * Root directory containing per-project-hash worktree subdirs.
   * Typically `~/.local/share/cleo/worktrees/`.
   */
  worktreesRoot: string;
  /**
   * Project hash to scope to. When provided, only
   * `<worktreesRoot>/<projectHash>/` is scanned.
   * When omitted, all project hashes under `worktreesRoot` are scanned.
   */
  projectHash?: string;
  /**
   * Task IDs whose worktrees must be preserved.
   *
   * Any worktree directory whose name is NOT in this set will be removed.
   * Pass an empty set to remove all non-active worktrees.
   */
  activeTaskIds: Set<string>;
  /**
   * When true, report removals without deleting anything.
   *
   * @default false
   */
  dryRun?: boolean;
}

/**
 * Options for `pruneOrphanTempDirs`.
 *
 * @task T9043
 */
export interface PruneOrphanTempDirsOptions {
  /**
   * Maximum age of a CLEO temp directory before it is eligible for removal.
   *
   * @default DEFAULT_TEMP_MAX_AGE_MS (2 hours)
   */
  maxAgeMs?: number;
  /**
   * Override for the system temp directory (for testing).
   *
   * @default os.tmpdir()
   */
  tempDir?: string;
  /**
   * When true, report removals without deleting anything.
   *
   * @default false
   */
  dryRun?: boolean;
}

/**
 * An audited orphan entry (used by cleo doctor checks).
 *
 * @task T9043
 */
export interface OrphanEntry {
  /** Absolute path to the orphaned directory. */
  path: string;
  /** Age of the directory in milliseconds (based on mtime). */
  ageMs: number;
  /** Human-readable age (e.g. "3h 15m"). */
  ageLabel: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Format a duration in milliseconds as a human-readable label.
 *
 * @param ms - Duration in milliseconds.
 * @returns Label such as "3h 15m" or "45m" or "2d".
 */
function formatAge(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

// ---------------------------------------------------------------------------
// Public API — worktree pruning
// ---------------------------------------------------------------------------

/**
 * Prune orphaned agent worktree directories.
 *
 * Scans `worktreesRoot` (or `worktreesRoot/<projectHash>`) for directories
 * whose names are NOT in `activeTaskIds` and removes them.
 *
 * Safety invariants (T11996, T13924):
 * - Fail-closed: if `activeTaskIds` is empty AND worktrees exist, skip pruning
 *   entirely and return `skippedFailClosed: true`. This prevents mass-deletion
 *   when the task store is unavailable or freshly initialised.
 * - Each candidate goes through the worktree package's `disposeWorktree`
 *   engine: a worktree whose content or commits are not proven preserved
 *   (dirty, untracked or ignored files, commits on no remote and no other
 *   branch, or a failed probe) is kept on disk and reported in `quarantined`;
 *   one the dependents/evidence guard keeps, or whose removal failed, is
 *   reported in `errors`.
 *
 * @param options - See `PruneOrphanWorktreesOptions`.
 * @returns Cleanup result.
 *
 * @task T9043
 * @task T11996
 */
export async function pruneOrphanWorktrees(
  options: PruneOrphanWorktreesOptions,
): Promise<CleanupResult> {
  const { worktreesRoot, projectHash, activeTaskIds, dryRun = false } = options;
  // Lazy: setup-global imports this module, and gate jobs run without worktree's dist (T13696).
  const { disposeWorktree } = await import('@cleocode/worktree');

  const removed: string[] = [];
  const quarantined: string[] = [];
  const errors: Array<{ path: string; reason: string }> = [];
  let skipped = 0;
  let skippedFailClosed = false;

  if (!existsSync(worktreesRoot)) {
    return {
      removed: 0,
      removedPaths: [],
      quarantined: 0,
      quarantinedPaths: [],
      skipped,
      errors,
      dryRun,
    };
  }

  // Determine which per-project directories to scan.
  let projectDirs: string[];
  if (projectHash) {
    const singleDir = join(worktreesRoot, projectHash);
    projectDirs = existsSync(singleDir) ? [singleDir] : [];
  } else {
    let entries: string[];
    try {
      entries = readdirSync(worktreesRoot);
    } catch {
      return {
        removed: 0,
        removedPaths: [],
        quarantined: 0,
        quarantinedPaths: [],
        skipped: 0,
        errors,
        dryRun,
      };
    }
    projectDirs = entries
      .map((e) => join(worktreesRoot, e))
      .filter((p) => {
        try {
          return statSync(p).isDirectory();
        } catch {
          return false;
        }
      });
  }

  for (const projectDir of projectDirs) {
    let taskEntries: string[];
    try {
      taskEntries = readdirSync(projectDir);
    } catch {
      continue;
    }

    // T11996 Fail-closed: if preserve set is empty AND worktrees exist, skip
    // this project entirely to prevent mass-deletion when the task store is
    // unreadable or the DB is freshly initialised. Write an audit warning.
    const existingWorktrees = taskEntries.filter((e) => {
      try {
        return statSync(join(projectDir, e)).isDirectory();
      } catch {
        return false;
      }
    });

    if (activeTaskIds.size === 0 && existingWorktrees.length > 0) {
      // Write a structured audit warning to the quarantine audit log so the
      // operator can investigate. ZERO desktop output per binding amendment 6.
      // A dry run writes nothing, this audit line included (T15067).
      if (!dryRun) {
        try {
          const quarantineDir = join(worktreesRoot, '..', 'quarantine', 'worktrees');
          mkdirSync(quarantineDir, { recursive: true });
          const auditPath = join(quarantineDir, '..', 'audit.jsonl');
          const entry = JSON.stringify({
            ts: new Date().toISOString(),
            action: 'prune-skip-fail-closed',
            projectDir,
            existingWorktreeCount: existingWorktrees.length,
            reason:
              'preserve set empty while worktrees exist — skipping to prevent mass-deletion (T11996 fail-closed)',
            agentId: resolveAuditActor(),
          });
          appendFileSync(auditPath, `${entry}\n`, { encoding: 'utf-8' });
        } catch {
          // audit is best-effort
        }
      }
      skipped += existingWorktrees.length;
      skippedFailClosed = true;
      continue;
    }

    for (const taskId of taskEntries) {
      if (activeTaskIds.has(taskId)) {
        skipped++;
        continue;
      }

      const worktreePath = join(projectDir, taskId);
      try {
        if (!statSync(worktreePath).isDirectory()) {
          skipped++;
          continue;
        }
      } catch {
        skipped++;
        continue;
      }

      // T13924: the one disposal engine. No task store here, so the guard
      // relies on the dependents scan and on any keep marker an earlier
      // disposal wrote; the repository is read from the worktree itself.
      const disposal = disposeWorktree({ worktreePath, taskId, reason: 'gc-orphan', dryRun });
      if (dryRun && disposal.keptReason === undefined) removed.push(worktreePath);
      else if (disposal.removed) removed.push(worktreePath);
      else if (
        disposal.unpreserved !== undefined &&
        disposal.kept === undefined &&
        disposal.failed === undefined
      )
        quarantined.push(worktreePath);
      else errors.push({ path: worktreePath, reason: disposal.keptReason ?? 'kept' });
    }
  }

  return {
    removed: removed.length,
    removedPaths: removed,
    quarantined: quarantined.length,
    quarantinedPaths: quarantined,
    skipped,
    errors,
    dryRun,
    ...(skippedFailClosed ? { skippedFailClosed: true } : {}),
  };
}

/**
 * Ids of the project's tasks that are not terminal (not done, cancelled or
 * archived): the preserve set for {@link pruneOrphanWorktrees} and the
 * orphan-worktree doctor audit, so both judge the same worktrees.
 *
 * @param projectRoot - Project root whose task store is read.
 * @returns The non-terminal task ids.
 * @task T15067
 */
export async function loadActiveTaskIds(projectRoot: string): Promise<Set<string>> {
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const { tasks } = await accessor.queryTasks({ excludeStatus: [...TERMINAL_TASK_STATUSES] });
  return new Set(tasks.map((t) => t.id));
}

// ---------------------------------------------------------------------------
// Public API — temp dir pruning
// ---------------------------------------------------------------------------

/**
 * Prune orphaned CLEO-generated temp directories.
 *
 * Scans `os.tmpdir()` for directories whose names start with any prefix in
 * `CLEO_TEMP_PREFIXES` and whose mtime is older than `maxAgeMs`. This is
 * safe because all CLEO temp dirs are transient; any that survive longer
 * than the threshold were left by crashed or aborted processes.
 *
 * @param options - See `PruneOrphanTempDirsOptions`.
 * @returns Cleanup result.
 *
 * @task T9043
 */
export function pruneOrphanTempDirs(options: PruneOrphanTempDirsOptions = {}): CleanupResult {
  const { maxAgeMs = DEFAULT_TEMP_MAX_AGE_MS, tempDir = tmpdir(), dryRun = false } = options; // scratch-allowed: temp root to prune

  const removed: string[] = [];
  const errors: Array<{ path: string; reason: string }> = [];
  let skipped = 0;
  const now = Date.now();

  let entries: Dirent<string>[];
  try {
    entries = readdirSync(tempDir, { withFileTypes: true }) as Dirent<string>[];
  } catch {
    return {
      removed: 0,
      removedPaths: [],
      quarantined: 0,
      quarantinedPaths: [],
      skipped,
      errors,
      dryRun,
    };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    if (!isPrunableTempName(entry.name)) continue;

    const fullPath = join(tempDir, entry.name);

    // Age check — skip dirs that are too young to be orphaned.
    let ageMs: number;
    try {
      const st = statSync(fullPath);
      ageMs = now - st.mtimeMs;
    } catch {
      skipped++;
      continue;
    }

    if (ageMs < maxAgeMs) {
      skipped++;
      continue;
    }

    if (dryRun) {
      removed.push(fullPath);
    } else {
      try {
        rmSync(fullPath, { recursive: true, force: true });
        removed.push(fullPath);
      } catch (err) {
        errors.push({
          path: fullPath,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    removed: removed.length,
    removedPaths: removed,
    quarantined: 0,
    quarantinedPaths: [],
    skipped,
    errors,
    dryRun,
  };
}

// ---------------------------------------------------------------------------
// Public API — audit (read-only, for cleo doctor)
// ---------------------------------------------------------------------------

/**
 * List orphaned CLEO-generated temp directories without removing them.
 *
 * Used by `auditOrphanTempDirs` doctor check. Returns entries whose age
 * exceeds the threshold, sorted oldest-first.
 *
 * @param maxAgeMs - Age threshold in milliseconds (default: 2 hours).
 * @param tempDir - Override for os.tmpdir() (testing).
 * @returns Array of orphan entries sorted oldest-first.
 *
 * @task T9043
 */
export function listOrphanTempDirs(
  maxAgeMs: number = DEFAULT_TEMP_MAX_AGE_MS,
  tempDir: string = tmpdir(), // scratch-allowed: temp root to audit
): OrphanEntry[] {
  const orphans: OrphanEntry[] = [];
  const now = Date.now();

  let entries: Dirent<string>[];
  try {
    entries = readdirSync(tempDir, { withFileTypes: true }) as Dirent<string>[];
  } catch {
    return orphans;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isPrunableTempName(entry.name)) continue;

    const fullPath = join(tempDir, entry.name);
    try {
      const st = statSync(fullPath);
      const ageMs = now - st.mtimeMs;
      if (ageMs >= maxAgeMs) {
        orphans.push({ path: fullPath, ageMs, ageLabel: formatAge(ageMs) });
      }
    } catch {
      // skip unreadable
    }
  }

  return orphans.sort((a, b) => b.ageMs - a.ageMs);
}

/**
 * List orphaned worktree directories without removing them.
 *
 * Used by `auditOrphanWorktrees` doctor check. Returns all task-directory
 * entries not in `activeTaskIds`, sorted by path.
 *
 * @param worktreesRoot - Root of the CLEO worktrees hierarchy.
 * @param activeTaskIds - Set of currently active task IDs to exclude.
 * @param projectHash - Scope to a single project hash (optional).
 * @returns Array of orphan entries sorted by path.
 *
 * @task T9043
 */
export function listOrphanWorktrees(
  worktreesRoot: string,
  activeTaskIds: Set<string>,
  projectHash?: string,
): OrphanEntry[] {
  const orphans: OrphanEntry[] = [];
  const now = Date.now();

  if (!existsSync(worktreesRoot)) return orphans;

  let projectDirs: string[];
  if (projectHash) {
    const singleDir = join(worktreesRoot, projectHash);
    projectDirs = existsSync(singleDir) ? [singleDir] : [];
  } else {
    try {
      projectDirs = readdirSync(worktreesRoot)
        .map((e) => join(worktreesRoot, e))
        .filter((p) => {
          try {
            return statSync(p).isDirectory();
          } catch {
            return false;
          }
        });
    } catch {
      return orphans;
    }
  }

  for (const projectDir of projectDirs) {
    let taskEntries: string[];
    try {
      taskEntries = readdirSync(projectDir);
    } catch {
      continue;
    }

    for (const taskId of taskEntries) {
      if (activeTaskIds.has(taskId)) continue;

      const worktreePath = join(projectDir, taskId);
      try {
        const st = statSync(worktreePath);
        if (!st.isDirectory()) continue;
        const ageMs = now - st.mtimeMs;
        orphans.push({ path: worktreePath, ageMs, ageLabel: formatAge(ageMs) });
      } catch {
        // skip
      }
    }
  }

  return orphans.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------
// Public API — scratch reclaim (T15068)
// ---------------------------------------------------------------------------

/** Options for {@link reclaimScratch}. */
export interface ReclaimScratchOptions extends SweepScratchOptions {
  /** Liveness and start-time probe override (tests). @defaultValue the worktree package's `probeProcess` */
  probe?: (pid: number) => { alive: boolean; startedAt: string | null };
}

/** Result of {@link reclaimScratch}. */
export interface ReclaimScratchResult extends SweepScratchResult {
  /** Scratch worktrees disposed of (or that would be, in a dry run). */
  disposedWorktrees: string[];
  /** Scratch worktrees kept, with the reason (owner alive or unproven, or disposal refused). */
  keptWorktrees: Array<{ path: string; reason: string }>;
}

/**
 * Sweep CLEO's scratch root ({@link sweepScratch}), then dispose of the scratch
 * worktrees it holds (the merged-gate checkouts) whose owner is proven dead.
 *
 * A worktree is disposed of only when its record names this host and its
 * owner pid is gone, or that pid now belongs to a process with another start
 * time (a reused pid). Removal goes through the worktree package's
 * `disposeWorktree` (arch gate 41), which keeps a worktree whose work is not
 * provably preserved; the record goes once the worktree is gone.
 *
 * @param options - Root, clock, dry-run and probe overrides.
 * @returns The sweep result plus the worktrees disposed of and kept.
 *
 * @task T15068
 */
export async function reclaimScratch(
  options: ReclaimScratchOptions = {},
): Promise<ReclaimScratchResult> {
  const sweep = sweepScratch(options);
  const result: ReclaimScratchResult = { ...sweep, disposedWorktrees: [], keptWorktrees: [] };
  if (sweep.heldWorktrees.length === 0) return result;
  // Lazy: setup-global imports this module, and gate jobs run without worktree's dist (T13696).
  const { disposeWorktree, probeProcess } = await import('@cleocode/worktree');
  const probe = options.probe ?? probeProcess;
  const host = hostname();
  for (const worktreePath of sweep.heldWorktrees) {
    const record = readScratchRecord(`${worktreePath}.json`);
    if (record === null || record.host !== host) {
      result.keptWorktrees.push({
        path: worktreePath,
        reason: record === null ? 'no owner record' : `owner on host ${record.host}`,
      });
      continue;
    }
    const owner = probe(record.pid);
    const reused =
      owner.alive &&
      typeof record.pidStart === 'string' &&
      owner.startedAt !== null &&
      owner.startedAt !== record.pidStart;
    if (owner.alive && !reused) {
      result.keptWorktrees.push({ path: worktreePath, reason: `owner pid ${record.pid} alive` });
      continue;
    }
    const disposal = disposeWorktree({
      worktreePath,
      taskId: null,
      reason: 'gc-scratch',
      dryRun: options.dryRun === true,
    });
    if (disposal.keptReason !== undefined) {
      result.keptWorktrees.push({ path: worktreePath, reason: disposal.keptReason });
      continue;
    }
    if (disposal.removed) {
      try {
        rmSync(`${worktreePath}.json`, { force: true });
      } catch (err) {
        result.errors.push({
          path: `${worktreePath}.json`,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    result.disposedWorktrees.push(worktreePath);
  }
  return result;
}
