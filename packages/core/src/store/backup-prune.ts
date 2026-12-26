/**
 * Bounded snapshot retention planner and receipted pruner (`cleo backup prune`).
 *
 * Unifies all three retention bounds (T15784 AC1) and provides the operator
 * `--dry-run` / `--apply` workflow with durable receipts (T15784 AC2):
 *
 *   1. **Age spacing** — time-spread slots ({@link selectSnapshotsToKeep}:
 *      latest, quarter-hourly, hourly, daily) prune burst duplicates first.
 *   2. **Count cap** — bounds total retained snapshot sets (`maxCount`).
 *   3. **Total byte budget** — bounds total bytes (`maxBytes`, defaulting to
 *      {@link resolveBackupMaxBytes}).
 *   4. **Legacy backup cleanup** — optionally removes covered legacy
 *      `.cleo/cleo.db.bak-*` and deprecated
 *      `.cleo/backups/snapshot/` files once a newer verified snapshot covers
 *      their store role.
 *
 * Hard safety invariants (NEVER violated, even when `--max-bytes 1` or
 * `--max-count 0` is requested):
 *
 *   - Never deletes the newest verified snapshot of any store role (verified
 *     via {@link probeSnapshot}).
 *   - Never deletes any file held by an open OS process (probed in a single
 *     batch via {@link probeOpenBackupFiles}; fails closed when visibility is
 *     incomplete).
 *   - Never deletes pinned backups, twin-collapse marker targets, rollback
 *     points referenced by `.cleo/audit/` receipts, or snapshots holding
 *     unrecovered live rows ({@link snapshotRecoveryReason}).
 *
 * Receipts are written under `<backupDir>/prune-receipts/` (never under
 * `.cleo/audit/`, because `readReceiptReferences` treats every `.cleo/audit/`
 * file as a rollback pin that permanently prevents future rotation of any
 * snapshot named inside it).
 *
 * @module
 * @task T15784
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  BackupPruneError,
  BackupPruneFileEntry,
  BackupPruneKept,
  BackupPrunePolicy,
  BackupPruneReason,
  BackupPruneReceipt,
  BackupPruneRemoval,
  BackupPruneResult,
  BackupPruneSetKind,
} from '@cleocode/contracts';
import { DEFAULT_SOFT_RETENTION_DAYS } from '../doctor/legacy-backups.js';
import { resolveStoreCleoDir } from '../paths.js';
import {
  type OpenBackupFilesProbe,
  openProcessKeepReason,
  probeOpenBackupFiles,
} from './backup-open-files.js';
import {
  backupSets,
  DEFAULT_BACKUP_MAX_BYTES_CEILING,
  EMPTY_COPY,
  formatBackupTimestamp,
  isPinnedBackup,
  probeSnapshot,
  readMarkerSnapshots,
  readReceiptReferences,
  resolveBackupMaxBytes,
  resolveBackupMaxCount,
} from './backup-sidecar.js';
import { acquireLock } from './lock.js';
import { snapshotRecoveryReason } from './recover-malformed-db.js';
import {
  DEFAULT_SNAPSHOT_RETENTION,
  GATE_LOCK_BASENAME,
  SNAPSHOT_LOCK_STALE_MS,
  type SnapshotRetentionPolicy,
  selectSnapshotsToKeep,
} from './snapshot-gate.js';

/** Subdirectory under `<backupDir>` holding durable JSON prune receipts. */
export const PRUNE_RECEIPTS_DIR_NAME = 'prune-receipts';

/** Options accepted by {@link runBackupPrune}. */
export interface BackupPruneOptions {
  /** Absolute project root (resolves `.cleo/backups/sqlite/` via {@link resolveStoreCleoDir}). */
  readonly projectRoot: string;
  /** Preview mode: when `true` (default), deletes nothing and writes no receipt. */
  readonly dryRun?: boolean;
  /** Required on apply to bind deletion to the reviewed dry run. */
  readonly planHash?: string;
  /** Override maximum retained snapshot set count (defaults to `resolveBackupMaxCount`). */
  readonly maxCount?: number;
  /** Override total byte budget (defaults to `resolveBackupMaxBytes`, or ceiling if store absent). */
  readonly maxBytes?: number;
  /** Override age-spacing slot counts (defaults to {@link DEFAULT_SNAPSHOT_RETENTION}). */
  readonly retention?: SnapshotRetentionPolicy;
  /** Include legacy `.cleo/cleo.db.bak-*` and `.cleo/backups/snapshot/` files (default `true`). */
  readonly includeLegacy?: boolean;
  /** Clock override for deterministic tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Snapshot verification probe override for tests. Defaults to {@link probeSnapshot}. */
  readonly probe?: (path: string) => 'ok' | 'empty' | 'bad';
  /** Open-process handle probe override for tests. Defaults to {@link probeOpenBackupFiles}. */
  readonly openFilesProbe?: OpenBackupFilesProbe;
}

/** Internal file representation inside a managed backup set. */
interface PruneSetFile {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  /** Store role copied by this file, or `null` for sidecars. */
  readonly role: string | null;
}

/** Internal representation of a candidate backup set or legacy artefact. */
interface PruneCandidateSet {
  readonly key: string;
  readonly stamp: number;
  readonly kind: BackupPruneSetKind;
  readonly files: PruneSetFile[];
  bytes: number;
  readonly isLegacy: boolean;
}

/** Use the same stamp validation and grouping for operator and automatic retention. */
function collectCanonicalSets(backupDir: string, now: number): PruneCandidateSet[] {
  if (!existsSync(backupDir)) return [];
  const names = readdirSync(backupDir)
    .sort()
    .filter((name) => lstatSync(join(backupDir, name)).isFile());
  return [...backupSets(names, now, true).values()].map((set) => {
    const files = set.files.map((file) => {
      const path = join(backupDir, file.name);
      return { ...file, path, bytes: lstatSync(path).size };
    });
    return { ...set, files, bytes: files.reduce((sum, f) => sum + f.bytes, 0), isLegacy: false };
  });
}

/** Only consider legacy sets when every member is older than the doctor's soft window. */
function collectLegacySets(cleoDir: string, now: number): PruneCandidateSet[] {
  const cutoff = now - DEFAULT_SOFT_RETENTION_DAYS * 86_400_000;
  const out: PruneCandidateSet[] = [];
  if (!existsSync(cleoDir)) return out;
  for (const name of readdirSync(cleoDir).sort()) {
    if (!/^cleo\.db\.bak(?:[-.].+)?$/.test(name) && !name.endsWith('-pre-cleo.db.bak')) continue;
    const path = join(cleoDir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
    out.push({
      key: 'legacy-bak:' + name,
      stamp: stat.mtimeMs,
      kind: 'legacy-bak',
      files: [{ name, path, bytes: stat.size, role: 'cleo.db' }],
      bytes: stat.size,
      isLegacy: true,
    });
  }
  const legacyDir = join(cleoDir, 'backups', 'snapshot');
  for (const set of collectCanonicalSets(legacyDir, now)) {
    const stamp = Math.max(set.stamp, ...set.files.map((f) => lstatSync(f.path).mtimeMs));
    if (stamp >= cutoff) continue;
    out.push({
      ...set,
      key: 'legacy-snapshot:' + set.key,
      kind: 'legacy-snapshot',
      stamp,
      isLegacy: true,
      files: set.files.map((f) => (f.role === 'tasks.db' ? { ...f, role: 'cleo.db' } : f)),
    });
  }
  return out;
}

/** Convert internal files to contract entries. */
function toFileEntries(files: readonly PruneSetFile[]): BackupPruneFileEntry[] {
  return files.map((f) => ({ name: f.name, path: f.path, bytes: f.bytes }));
}

/** Write a JSON receipt atomically under `<backupDir>/prune-receipts/`. */
function writePruneReceipt(backupDir: string, receipt: BackupPruneReceipt): string {
  const receiptsDir = join(backupDir, PRUNE_RECEIPTS_DIR_NAME);
  mkdirSync(receiptsDir, { recursive: true });
  const dest = join(receiptsDir, `${receipt.receiptId}.json`);
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', flush: true });
  renameSync(tmp, dest);
  if (process.platform !== 'win32') {
    const fd = openSync(receiptsDir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  return dest;
}

/**
 * Plan (when `dryRun !== false`) or apply (when `dryRun === false`) bounded
 * snapshot retention and legacy backup pruning for a project.
 *
 * Combines age spacing, count cap, and total byte budget while strictly
 * preserving the newest verified snapshot of every store role, any file held
 * by an open process, pinned backups, twin-collapse marker targets, audit
 * receipt rollback targets, and snapshots with unrecovered live rows.
 *
 * @param opts - Project root, mode (`dryRun`), retention bounds, and test hooks.
 * @returns Full structured prune plan or applied result with receipt path.
 * @task T15784
 */
export async function runBackupPrune(opts: BackupPruneOptions): Promise<BackupPruneResult> {
  const cleoDir = resolveStoreCleoDir(opts.projectRoot);
  const backupDir = join(cleoDir, 'backups', 'sqlite');
  if (opts.dryRun !== false) return prune(opts, cleoDir, backupDir);
  mkdirSync(backupDir, { recursive: true });
  const release = await acquireLock(join(backupDir, GATE_LOCK_BASENAME), {
    retries: 0,
    stale: SNAPSHOT_LOCK_STALE_MS,
  });
  try {
    return prune(opts, cleoDir, backupDir);
  } finally {
    await release();
  }
}

function prune(opts: BackupPruneOptions, cleoDir: string, backupDir: string): BackupPruneResult {
  const dryRun = opts.dryRun !== false;
  const includeLegacy = opts.includeLegacy !== false;
  const nowMs = (opts.now ?? Date.now)();
  const nowDate = new Date(nowMs);
  const probe = opts.probe ?? probeSnapshot;
  const openFilesProbe = opts.openFilesProbe ?? probeOpenBackupFiles;

  const retention = opts.retention ?? DEFAULT_SNAPSHOT_RETENTION;
  const maxCount =
    opts.maxCount !== undefined && Number.isInteger(opts.maxCount) && opts.maxCount >= 0
      ? opts.maxCount
      : resolveBackupMaxCount(backupDir);
  const resolvedMaxBytes =
    opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : (resolveBackupMaxBytes(backupDir) ?? DEFAULT_BACKUP_MAX_BYTES_CEILING);

  const policy: BackupPrunePolicy = {
    maxCount,
    maxBytes: resolvedMaxBytes,
    latest: retention.latest,
    quarterHourly: retention.quarterHourly,
    hourly: retention.hourly,
    daily: retention.daily,
  };

  const canonicalSets = collectCanonicalSets(backupDir, nowMs);
  const legacySets = includeLegacy ? collectLegacySets(cleoDir, nowMs) : [];
  const allSets: PruneCandidateSet[] = [...canonicalSets, ...legacySets];
  const totalBeforeBytes = allSets.reduce((sum, s) => sum + s.bytes, 0);

  // Memoized per-path snapshot verification probe.
  const probed = new Map<string, 'ok' | 'empty' | 'bad'>();
  const stateOf = (filePath: string): 'ok' | 'empty' | 'bad' => {
    let result = probed.get(filePath);
    if (result === undefined) {
      result = probe(filePath);
      probed.set(filePath, result);
    }
    return result;
  };

  // Only the newest verified copy can cover another file, so it always survives the plan.
  const newestVerifiedSetByRole = new Map<
    string,
    { key: string; stamp: number; file: PruneSetFile }
  >();
  for (const set of [...canonicalSets].sort((a, b) => b.stamp - a.stamp)) {
    for (const file of set.files) {
      if (
        file.role !== null &&
        !newestVerifiedSetByRole.has(file.role) &&
        stateOf(file.path) === 'ok'
      ) {
        newestVerifiedSetByRole.set(file.role, { key: set.key, stamp: set.stamp, file });
      }
    }
  }

  // Safety metadata: twin-collapse markers, audit receipts, and open-process handles.
  const markers = readMarkerSnapshots(backupDir);
  const markersUnreadable = markers.error !== null || markers.unreadable.length > 0;
  const lookFor = new Set<string>();
  for (const set of allSets) {
    if (set.kind !== 'vacuum' && !set.isLegacy) lookFor.add(set.key);
    for (const f of set.files) lookFor.add(f.name);
  }
  const receipts = readReceiptReferences(backupDir, lookFor);

  const allPaths = allSets.flatMap((s) => s.files.map((f) => f.path));
  const openProbe = allPaths.length > 0 ? openFilesProbe(allPaths) : null;

  /**
   * Check whether a set is unconditionally protected from deletion, or return
   * its per-role coverage map when deletion is safe.
   */
  const evaluateProtection = (
    set: PruneCandidateSet,
  ):
    | { protectedReason: string; coveredBy: null }
    | { protectedReason: null; coveredBy: Record<string, string> } => {
    if (set.isLegacy && set.files.some((f) => f.name.endsWith('-pre-cleo.db.bak'))) {
      return {
        protectedReason: 'pre-consolidation schema requires manual review',
        coveredBy: null,
      };
    }
    // 1. Open process holds any file in this set (or probe failed closed).
    if (openProbe !== null) {
      const openReason = openProcessKeepReason(
        openProbe,
        set.files.map((f) => f.path),
      );
      if (openReason !== null) return { protectedReason: openReason, coveredBy: null };
    }

    // 2. Twin-collapse markers unreadable → keep all migration sets.
    if (set.kind === 'migration' && markersUnreadable) {
      return {
        protectedReason: 'twin-collapse markers unreadable: every migration set is kept',
        coveredBy: null,
      };
    }

    // 3. Audit receipts unreadable → keep every set.
    if (receipts.error !== null) {
      return {
        protectedReason: `receipts unreadable (${receipts.error}): every set is kept`,
        coveredBy: null,
      };
    }

    // 4. Referenced by an audit receipt.
    const ref =
      receipts.refs.get(set.key) ??
      set.files.map((f) => receipts.refs.get(f.name)).find((r) => r !== undefined);
    if (ref !== undefined) {
      return { protectedReason: `referenced by ${ref}`, coveredBy: null };
    }

    // 5. Referenced by a twin-collapse marker.
    const marked = set.files.find((f) => markers.names.has(f.name));
    if (marked) {
      return {
        protectedReason: `a twin-collapse marker references ${marked.name}`,
        coveredBy: null,
      };
    }

    // 6. Pinned backup.
    if (
      !set.isLegacy &&
      set.kind !== 'vacuum' &&
      set.files.some((f) => isPinnedBackup(backupDir, f.name, set.kind))
    ) {
      return { protectedReason: 'pinned', coveredBy: null };
    }

    // 7. Unrecovered rows in live store.
    const liveStore = join(cleoDir, 'cleo.db');
    const recovery = set.files
      .filter((f) => f.role === 'cleo.db' && stateOf(f.path) !== 'empty')
      .map((f) => snapshotRecoveryReason(liveStore, f.path))
      .find((reason) => reason !== undefined);
    if (recovery) {
      return { protectedReason: recovery, coveredBy: null };
    }

    // 8. Per-role coverage proof (never delete the newest verified snapshot of any role).
    const coveredBy: Record<string, string> = {};
    for (const f of set.files) {
      if (f.role === null) continue;
      if (!set.isLegacy && stateOf(f.path) === 'empty') {
        coveredBy[f.role] = EMPTY_COPY;
        continue;
      }
      const cover = newestVerifiedSetByRole.get(f.role);
      if (cover?.key === set.key) {
        return {
          protectedReason: `newest verified snapshot of ${f.role}`,
          coveredBy: null,
        };
      }
      if (
        !cover ||
        cover.stamp <= set.stamp ||
        (set.isLegacy && lstatSync(cover.file.path).mtimeMs <= set.stamp)
      ) {
        return {
          protectedReason: `no newer verified snapshot of ${f.role}`,
          coveredBy: null,
        };
      }
      coveredBy[f.role] = cover.file.name;
    }

    if (Object.keys(coveredBy).length === 0) {
      return { protectedReason: 'holds no store copy (sidecars only)', coveredBy: null };
    }

    return { protectedReason: null, coveredBy };
  };

  // Pre-evaluate protection & coverage for every set.
  const evalByKey = new Map<
    string,
    { protectedReason: string | null; coveredBy: Record<string, string> | null }
  >();
  for (const set of allSets) {
    evalByKey.set(set.key, evaluateProtection(set));
  }

  // Decide removals in deterministic priority order:
  //   1. Legacy covered artefacts (`.cleo/cleo.db.bak-*`, `.cleo/backups/snapshot/*`)
  //   2. Age spacing (`selectSnapshotsToKeep` over canonical set stamps)
  //   3. Count cap (`maxCount` over surviving canonical sets)
  //   4. Total byte budget (`maxBytes` over all surviving sets, oldest first)
  const plannedRemovals = new Map<
    string,
    { reason: BackupPruneReason; coveredBy: Record<string, string> }
  >();
  const keptReasons = new Map<string, string>();

  const tryMarkRemoval = (set: PruneCandidateSet, reason: BackupPruneReason): boolean => {
    if (plannedRemovals.has(set.key)) return false;
    const ev = evalByKey.get(set.key);
    if (!ev || ev.protectedReason !== null || ev.coveredBy === null) {
      if (ev?.protectedReason && !keptReasons.has(set.key)) {
        keptReasons.set(set.key, ev.protectedReason);
      }
      return false;
    }
    plannedRemovals.set(set.key, { reason, coveredBy: ev.coveredBy });
    return true;
  };

  // Stage 1: Legacy covered files.
  for (const set of legacySets) {
    tryMarkRemoval(set, 'legacy-covered');
  }

  // Stage 2: Age spacing over canonical sets.
  // Use synthetic `set-<stamp>.db` names so `selectSnapshotsToKeep` places every
  // canonical set (vacuum, snapshot, migration, safety) into unified time buckets.
  const oldestFirst = (a: PruneCandidateSet, b: PruneCandidateSet) =>
    a.stamp - b.stamp || a.key.localeCompare(b.key);
  const canonicalOldestFirst = [...canonicalSets].sort(oldestFirst);
  const slotWinners = new Map<string, string>();
  for (const set of canonicalOldestFirst) {
    const utc = new Date(set.stamp)
      .toISOString()
      .slice(0, 19)
      .replaceAll('-', '')
      .replaceAll(':', '')
      .replace('T', '-');
    slotWinners.set('set-' + utc + '.db', set.key);
  }
  const ageKeptNames = selectSnapshotsToKeep([...slotWinners.keys()], { policy: retention });
  const ageKept = new Set([...ageKeptNames].map((name) => slotWinners.get(name)));
  for (const set of canonicalOldestFirst) {
    if (!ageKept.has(set.key)) tryMarkRemoval(set, 'age-spacing');
  }

  // Stage 3: Count cap over surviving canonical sets (oldest first).
  const survivingCanonicalAfterAge = canonicalOldestFirst.filter(
    (s) => !plannedRemovals.has(s.key),
  );
  let remainingCanonicalCount = survivingCanonicalAfterAge.length;
  for (const set of survivingCanonicalAfterAge) {
    if (remainingCanonicalCount <= maxCount) break;
    if (tryMarkRemoval(set, 'count-cap')) {
      remainingCanonicalCount -= 1;
    }
  }

  // Stage 4: Total byte budget across ALL surviving sets (oldest first).
  let projectedBytes = allSets
    .filter((s) => !plannedRemovals.has(s.key))
    .reduce((sum, s) => sum + s.bytes, 0);
  if (projectedBytes > resolvedMaxBytes) {
    const survivingOldestFirst = [...allSets]
      .filter((s) => !plannedRemovals.has(s.key))
      .sort(oldestFirst);
    for (const set of survivingOldestFirst) {
      if (projectedBytes <= resolvedMaxBytes) break;
      if (tryMarkRemoval(set, 'byte-cap')) {
        projectedBytes -= set.bytes;
      }
    }
  }

  // Build ordered removal and kept lists (oldest first for determinism).
  const orderedAll = [...allSets].sort(oldestFirst);
  const plannedList: BackupPruneRemoval[] = [];
  const kept: BackupPruneKept[] = [];
  for (const set of orderedAll) {
    const plan = plannedRemovals.get(set.key);
    if (plan) {
      plannedList.push({
        set: set.key,
        kind: set.kind,
        files: toFileEntries(set.files),
        bytes: set.bytes,
        reason: plan.reason,
        coveredBy: plan.coveredBy,
      });
    } else {
      const ev = evalByKey.get(set.key);
      const reason =
        keptReasons.get(set.key) ??
        (ev?.protectedReason !== null && ev?.protectedReason !== undefined
          ? ev.protectedReason
          : 'within retention policy');
      kept.push({
        set: set.key,
        kind: set.kind,
        files: toFileEntries(set.files),
        bytes: set.bytes,
        reason,
      });
    }
  }

  const reclaimableBytes = plannedList.reduce((sum, r) => sum + r.bytes, 0);

  // Bind the preview to file identities as well as names, sizes and coverage decisions.
  const identities = allPaths.map((path) => {
    const { dev, ino, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    return [dev, ino, mtimeNs, ctimeNs].join(':');
  });
  const planHash = createHash('sha256')
    .update(JSON.stringify({ backupDir, policy, includeLegacy, plannedList, kept, identities }))
    .digest('hex');
  if (dryRun) {
    const totalAfterBytes = totalBeforeBytes - reclaimableBytes;
    return {
      dryRun: true,
      planHash,
      applied: false,
      backupDir,
      policy,
      summary: {
        totalBeforeBytes,
        totalAfterBytes,
        reclaimableBytes,
        reclaimedBytes: 0,
        removeCount: plannedList.length,
        keepCount: kept.length,
        errorCount: 0,
        overCap: totalAfterBytes > resolvedMaxBytes,
      },
      wouldRemove: plannedList,
      removed: [],
      kept,
      errors: [],
      receiptPath: null,
      receipt: null,
    };
  }

  if (opts.planHash !== planHash) {
    // @sync-invariant none:local-only a changed snapshot inventory needs fresh operator review
    throw new Error(
      'Missing or changed backup prune plan. Run `cleo backup prune --dry-run` again and pass its planHash with --apply --plan-hash.',
    );
  }
  const intent: BackupPruneReceipt = {
    receiptId: `prune-${formatBackupTimestamp(nowDate)}-${randomUUID()}`,
    status: 'pending',
    planHash,
    planned: plannedList,
    timestamp: nowDate.toISOString(),
    projectRoot: opts.projectRoot,
    backupDir,
    policy,
    totalBeforeBytes,
    totalAfterBytes: totalBeforeBytes,
    reclaimedBytes: 0,
    removed: [],
    errors: [],
  };
  const receiptPath = writePruneReceipt(backupDir, intent);
  const appliedRemovals: BackupPruneRemoval[] = [];
  const errors: BackupPruneError[] = [];
  let reclaimedBytes = 0;

  for (const entry of plannedList) {
    const unlinkedFiles: BackupPruneFileEntry[] = [];
    let freedForSet = 0;
    for (const file of entry.files) {
      try {
        unlinkSync(file.path);
        unlinkedFiles.push(file);
        freedForSet += file.bytes;
      } catch (err) {
        errors.push({
          path: file.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (unlinkedFiles.length > 0) {
      reclaimedBytes += freedForSet;
      const appliedEntry: BackupPruneRemoval = {
        set: entry.set,
        kind: entry.kind,
        files: unlinkedFiles,
        bytes: freedForSet,
        reason: entry.reason,
        coveredBy: entry.coveredBy,
      };
      appliedRemovals.push(appliedEntry);
      if (existsSync(backupDir)) {
        try {
          appendFileSync(
            join(backupDir, 'rotation.jsonl'),
            `${JSON.stringify({
              at: nowDate.toISOString(),
              reason: `prune:${entry.reason}`,
              maxBytes: resolvedMaxBytes,
              maxCount,
              set: entry.set,
              files: unlinkedFiles.map((f) => f.name),
              bytes: freedForSet,
              coveredBy: entry.coveredBy,
            })}\n`,
          );
        } catch {
          // Receipt below still records the removal.
        }
      }
    }
  }

  const totalAfterBytes = totalBeforeBytes - reclaimedBytes;
  const receipt: BackupPruneReceipt = {
    ...intent,
    status: 'complete',
    totalAfterBytes,
    reclaimedBytes,
    removed: appliedRemovals,
    errors,
  };
  writePruneReceipt(backupDir, receipt);

  return {
    planHash,
    dryRun: false,
    applied: true,
    backupDir,
    policy,
    summary: {
      totalBeforeBytes,
      totalAfterBytes,
      reclaimableBytes,
      reclaimedBytes,
      removeCount: appliedRemovals.length,
      keepCount: kept.length,
      errorCount: errors.length,
      overCap: totalAfterBytes > resolvedMaxBytes,
    },
    wouldRemove: [],
    removed: appliedRemovals,
    kept,
    errors,
    receiptPath,
    receipt,
  };
}
