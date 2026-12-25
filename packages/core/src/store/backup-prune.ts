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
 *      `.cleo/cleo.db.bak-*`, `.cleo/*-pre-cleo.db.bak`, and deprecated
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

import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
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
import { resolveStoreCleoDir } from '../paths.js';
import {
  type OpenBackupFilesProbe,
  openProcessKeepReason,
  probeOpenBackupFiles,
} from './backup-open-files.js';
import {
  DEFAULT_BACKUP_MAX_BYTES_CEILING,
  EMPTY_COPY,
  formatBackupTimestamp,
  isPinnedBackup,
  normalizeBackupStamp,
  probeSnapshot,
  readMarkerSnapshots,
  readReceiptReferences,
  resolveBackupMaxBytes,
  resolveBackupMaxCount,
} from './backup-sidecar.js';
import { sweepDocsBytePool } from './docs-bytes-backup.js';
import { snapshotRecoveryReason } from './recover-malformed-db.js';
import {
  DEFAULT_SNAPSHOT_RETENTION,
  type SnapshotRetentionPolicy,
  selectSnapshotsToKeep,
} from './snapshot-gate.js';

/** Subdirectory under `<backupDir>` holding durable JSON prune receipts. */
export const PRUNE_RECEIPTS_DIR_NAME = 'prune-receipts';

/** Vacuum snapshot prefixes grouped as project store backups. */
const VACUUM_PREFIXES = new Set(['tasks', 'brain', 'conduit']);

/** Typed system-backup prefixes managed in `.cleo/backups/sqlite/`. */
const MANAGED_TYPED_KINDS = new Set<'snapshot' | 'migration' | 'safety'>([
  'snapshot',
  'migration',
  'safety',
]);

/** Options accepted by {@link runBackupPrune}. */
export interface BackupPruneOptions {
  /** Absolute project root (resolves `.cleo/backups/sqlite/` via {@link resolveStoreCleoDir}). */
  readonly projectRoot: string;
  /** Preview mode: when `true` (default), deletes nothing and writes no receipt. */
  readonly dryRun?: boolean;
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
  readonly stamp: string;
  readonly kind: BackupPruneSetKind;
  readonly files: PruneSetFile[];
  bytes: number;
  readonly isLegacy: boolean;
}

/** Safe file byte size (0 on stat error). */
function safeFileSize(filePath: string): number {
  try {
    return lstatSync(filePath).size;
  } catch {
    return 0;
  }
}

/** Safe file mtime-derived `YYYYMMDD-HHmmss` stamp for legacy files without a canonical stamp. */
function stampFromMtime(filePath: string): string {
  try {
    return formatBackupTimestamp(lstatSync(filePath).mtime);
  } catch {
    return '19700101-000000';
  }
}

/** Map a canonical backup file to its logical store role, or `null` for sidecars. */
function roleOfCanonical(kind: BackupPruneSetKind, base: string): string | null {
  if (kind === 'vacuum') return base === 'tasks' ? 'cleo.db' : `${base}.db`;
  return base;
}

/** Whether a top-level `.cleo/` filename is a legacy store `.bak` artefact (`cleo.db.bak-*`, `*-pre-cleo.db.bak`). */
function isLegacyTopLevelBak(name: string): boolean {
  if (name === 'cleo.db' || name === 'cleo.db-wal' || name === 'cleo.db-shm') return false;
  if (/^cleo\.db\.bak(?:[-.].+)?$/.test(name)) return true;
  if (name.endsWith('-pre-cleo.db.bak')) return true;
  return false;
}

/** Logical store role for a top-level legacy `.bak` file. */
function legacyBakRole(name: string): string {
  if (name.startsWith('cleo.db.bak') || name === 'cleo-pre-cleo.db.bak') return 'cleo.db';
  if (name === 'tasks-pre-cleo.db.bak') return 'cleo.db';
  if (name === 'brain-pre-cleo.db.bak') return 'brain.db';
  if (name === 'conduit-pre-cleo.db.bak') return 'conduit.db';
  return name.replace(/-pre-cleo\.db\.bak$/, '.db');
}

/** Discover all canonical backup sets inside `.cleo/backups/sqlite/`. */
function collectCanonicalSets(backupDir: string): PruneCandidateSet[] {
  if (!existsSync(backupDir)) return [];
  const sets = new Map<string, PruneCandidateSet>();
  const add = (key: string, stamp: string, kind: BackupPruneSetKind, file: PruneSetFile): void => {
    let set = sets.get(key);
    if (set === undefined) {
      set = { key, stamp, kind, files: [], bytes: 0, isLegacy: false };
      sets.set(key, set);
    }
    set.files.push(file);
    set.bytes += file.bytes;
  };

  const names = readdirSync(backupDir)
    .filter((n) => !n.endsWith('.tmp') && n !== PRUNE_RECEIPTS_DIR_NAME)
    .sort();
  for (const name of names) {
    const fullPath = join(backupDir, name);
    try {
      if (!lstatSync(fullPath).isFile()) continue;
    } catch {
      continue;
    }
    const bytes = safeFileSize(fullPath);

    const vacuum = /^([a-z][a-z0-9_]*)-(\d{8}-\d{6})\.db$/.exec(name);
    if (vacuum && VACUUM_PREFIXES.has(vacuum[1] ?? '')) {
      const stamp = vacuum[2] ?? '';
      add(`vacuum-${stamp}`, stamp, 'vacuum', {
        name,
        path: fullPath,
        bytes,
        role: roleOfCanonical('vacuum', vacuum[1] ?? ''),
      });
      continue;
    }

    const typed =
      /^(.+)\.(snapshot|migration|safety)-(\d{8}-\d{6}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z?)$/.exec(
        name,
      );
    if (typed) {
      const kind = typed[2] as 'snapshot' | 'migration' | 'safety';
      const rawStamp = typed[3] ?? '';
      const stamp = normalizeBackupStamp(rawStamp);
      if (MANAGED_TYPED_KINDS.has(kind) && stamp !== null) {
        add(`${kind}-${rawStamp}`, stamp, kind, {
          name,
          path: fullPath,
          bytes,
          role: roleOfCanonical(kind, typed[1] ?? ''),
        });
      }
      continue;
    }

    const meta =
      /^(snapshot|migration|safety)-(\d{8}-\d{6}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z?)\.meta\.json$/.exec(
        name,
      );
    if (meta) {
      const kind = meta[1] as 'snapshot' | 'migration' | 'safety';
      const rawStamp = meta[2] ?? '';
      const stamp = normalizeBackupStamp(rawStamp);
      if (MANAGED_TYPED_KINDS.has(kind) && stamp !== null) {
        add(`${kind}-${rawStamp}`, stamp, kind, {
          name,
          path: fullPath,
          bytes,
          role: null,
        });
      }
    }
  }
  return [...sets.values()];
}

/** Discover legacy `.cleo/cleo.db.bak-*` and `.cleo/backups/snapshot/*` artefacts. */
function collectLegacySets(cleoDir: string): PruneCandidateSet[] {
  const out: PruneCandidateSet[] = [];
  if (existsSync(cleoDir)) {
    for (const name of readdirSync(cleoDir).sort()) {
      if (!isLegacyTopLevelBak(name)) continue;
      const fullPath = join(cleoDir, name);
      try {
        if (!lstatSync(fullPath).isFile()) continue;
      } catch {
        continue;
      }
      const bytes = safeFileSize(fullPath);
      out.push({
        key: `legacy-bak:${name}`,
        stamp: stampFromMtime(fullPath),
        kind: 'legacy-bak',
        files: [{ name, path: fullPath, bytes, role: legacyBakRole(name) }],
        bytes,
        isLegacy: true,
      });
    }
  }

  const legacySnapshotDir = join(cleoDir, 'backups', 'snapshot');
  if (existsSync(legacySnapshotDir)) {
    const legacyGroups = new Map<string, PruneCandidateSet>();
    for (const name of readdirSync(legacySnapshotDir).sort()) {
      if (name.endsWith('.tmp')) continue;
      const fullPath = join(legacySnapshotDir, name);
      try {
        if (!lstatSync(fullPath).isFile()) continue;
      } catch {
        continue;
      }
      const bytes = safeFileSize(fullPath);
      const typed =
        /^(.+?)\.(snapshot|safety|migration)-(\d{8}-\d{6}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z?)$/.exec(
          name,
        );
      const meta =
        /^(snapshot|safety|migration)-(\d{8}-\d{6}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z?)\.meta\.json$/.exec(
          name,
        );
      if (typed || meta) {
        const groupId = typed ? `${typed[2]}-${typed[3]}` : `${meta?.[1]}-${meta?.[2]}`;
        const rawStamp = typed ? (typed[3] ?? '') : (meta?.[2] ?? '');
        const stamp = normalizeBackupStamp(rawStamp) ?? stampFromMtime(fullPath);
        const role = typed ? (typed[1] === 'tasks.db' ? 'cleo.db' : (typed[1] ?? null)) : null;
        const key = `legacy-snapshot:${groupId}`;
        let group = legacyGroups.get(key);
        if (!group) {
          group = {
            key,
            stamp,
            kind: 'legacy-snapshot',
            files: [],
            bytes: 0,
            isLegacy: true,
          };
          legacyGroups.set(key, group);
        }
        group.files.push({ name, path: fullPath, bytes, role });
        group.bytes += bytes;
        continue;
      }
      const role = name.endsWith('.meta.json') ? null : name.endsWith('.db') ? 'cleo.db' : name;
      out.push({
        key: `legacy-snapshot:${name}`,
        stamp: stampFromMtime(fullPath),
        kind: 'legacy-snapshot',
        files: [{ name, path: fullPath, bytes, role }],
        bytes,
        isLegacy: true,
      });
    }
    for (const group of legacyGroups.values()) out.push(group);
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
  writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, 'utf-8');
  renameSync(tmp, dest);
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
export function runBackupPrune(opts: BackupPruneOptions): BackupPruneResult {
  const dryRun = opts.dryRun !== false;
  const includeLegacy = opts.includeLegacy !== false;
  const nowMs = (opts.now ?? Date.now)();
  const nowDate = new Date(nowMs);
  const probe = opts.probe ?? probeSnapshot;
  const openFilesProbe = opts.openFilesProbe ?? probeOpenBackupFiles;

  const cleoDir = resolveStoreCleoDir(opts.projectRoot);
  const backupDir = join(cleoDir, 'backups', 'sqlite');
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

  const canonicalSets = collectCanonicalSets(backupDir);
  const legacySets = includeLegacy ? collectLegacySets(cleoDir) : [];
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

  // Every copy of each role across canonical sets, newest first (legacy files
  // never cover canonical snapshots, whereas canonical verified snapshots cover
  // legacy files and older canonical snapshots).
  const canonicalCopiesByRole = new Map<
    string,
    Array<{ name: string; path: string; stamp: string; key: string }>
  >();
  for (const set of canonicalSets) {
    for (const f of set.files) {
      if (f.role === null) continue;
      const list = canonicalCopiesByRole.get(f.role) ?? [];
      list.push({ name: f.name, path: f.path, stamp: set.stamp, key: set.key });
      canonicalCopiesByRole.set(f.role, list);
    }
  }
  for (const list of canonicalCopiesByRole.values()) {
    list.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
  }

  // Identify the newest VERIFIED copy of every role: its owning set is NEVER deleted.
  const newestVerifiedSetByRole = new Map<string, { key: string; name: string }>();
  for (const [role, copies] of canonicalCopiesByRole) {
    const newestOk = copies.find((c) => stateOf(c.path) === 'ok');
    if (newestOk) newestVerifiedSetByRole.set(role, { key: newestOk.key, name: newestOk.name });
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
      if (stateOf(f.path) === 'empty') {
        coveredBy[f.role] = EMPTY_COPY;
        continue;
      }
      if (!set.isLegacy && newestVerifiedSetByRole.get(f.role)?.key === set.key) {
        return {
          protectedReason: `newest verified snapshot of ${f.role}`,
          coveredBy: null,
        };
      }
      const cover = (canonicalCopiesByRole.get(f.role) ?? []).find(
        (c) =>
          c.key !== set.key &&
          (set.isLegacy ? true : c.stamp > set.stamp) &&
          stateOf(c.path) === 'ok',
      );
      if (cover === undefined) {
        return {
          protectedReason: `no newer verified snapshot of ${f.role}`,
          coveredBy: null,
        };
      }
      coveredBy[f.role] = cover.name;
    }

    if (!set.isLegacy && Object.keys(coveredBy).length === 0) {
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
  const syntheticNameFor = (set: PruneCandidateSet): string => `set-${set.stamp}.db`;
  const canonicalOldestFirst = [...canonicalSets].sort((a, b) =>
    a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.key.localeCompare(b.key),
  );
  // Deduplicate identical stamps by keeping the newest key in the synthetic name map.
  const keepStamps = new Set<string>();
  const uniqueSyntheticNames = [...new Set(canonicalOldestFirst.map(syntheticNameFor))];
  const ageKeptNames = selectSnapshotsToKeep(uniqueSyntheticNames, {
    policy: retention,
    nowStamp: formatBackupTimestamp(nowDate),
  });
  for (const name of ageKeptNames) {
    const m = /^set-(\d{8}-\d{6})\.db$/.exec(name);
    if (m?.[1]) keepStamps.add(m[1]);
  }

  // When multiple sets share one kept stamp (e.g. a vacuum and manual snapshot
  // at the same second), only the last one wins the slot.
  const stampWinner = new Map<string, string>();
  for (const set of canonicalOldestFirst) {
    if (keepStamps.has(set.stamp)) stampWinner.set(set.stamp, set.key);
  }
  for (const set of canonicalOldestFirst) {
    if (stampWinner.get(set.stamp) === set.key) continue;
    tryMarkRemoval(set, 'age-spacing');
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
      .sort((a, b) =>
        a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.key.localeCompare(b.key),
      );
    for (const set of survivingOldestFirst) {
      if (projectedBytes <= resolvedMaxBytes) break;
      if (tryMarkRemoval(set, 'byte-cap')) {
        projectedBytes -= set.bytes;
      }
    }
  }

  // Build ordered removal and kept lists (oldest first for determinism).
  const orderedAll = [...allSets].sort((a, b) =>
    a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.key.localeCompare(b.key),
  );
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

  if (dryRun) {
    const totalAfterBytes = totalBeforeBytes - reclaimableBytes;
    return {
      dryRun: true,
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

  // Apply mode: unlink planned files, record rotation log, write receipt.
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

  // Best-effort sweep of unreferenced docs byte pool blobs after pruning snapshots.
  if (existsSync(backupDir)) {
    try {
      sweepDocsBytePool(backupDir);
    } catch {
      // non-fatal
    }
  }

  const totalAfterBytes = totalBeforeBytes - reclaimedBytes;
  const receiptId = `prune-${formatBackupTimestamp(nowDate)}-${randomUUID().slice(0, 8)}`;
  const receipt: BackupPruneReceipt = {
    receiptId,
    timestamp: nowDate.toISOString(),
    projectRoot: opts.projectRoot,
    backupDir,
    policy,
    totalBeforeBytes,
    totalAfterBytes,
    reclaimedBytes,
    removed: appliedRemovals,
    errors,
  };
  const receiptPath = writePruneReceipt(backupDir, receipt);

  return {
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
