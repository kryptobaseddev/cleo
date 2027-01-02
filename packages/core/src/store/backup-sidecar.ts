/**
 * The `.cleo/backups/sqlite/` system-backup file scheme shared by manual
 * backups (`system/backup.ts#createBackup`) and the store's own migration
 * snapshots (`store/pre-repair-snapshot.ts`): the `YYYYMMDD-HHmmss`
 * timestamp, the per-type rotation, and the `.meta.json` sidecar that
 * `cleo backup list` reads.
 *
 * A leaf module (node:fs, the logger, and a read-only node:sqlite read of the
 * twin-collapse markers during rotation), so store code that runs inside a domain bind
 * can write an inventoried snapshot without importing `system/backup.ts`,
 * which imports the domain binders.
 *
 * @module
 * @task T10315
 * @task T12535 — extracted from `system/backup.ts`
 */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { getLogger } from '../logger.js';
import {
  openStoreRecoverySnapshot,
  snapshotRecoveryReason,
  storeSnapshotIdentity,
} from './recover-malformed-db.js';

/**
 * Format a Date as `YYYYMMDD-HHmmss` (local time) — mirrors the helper of
 * the same name in `sqlite-backup.ts` so both auto-snapshot and manual
 * snapshot files in `.cleo/backups/sqlite/` share one timestamp convention.
 *
 * @task T10315 — unified with `sqlite-backup.ts:formatTimestamp`.
 */
export function formatBackupTimestamp(d: Date): string {
  const pad = (n: number, len = 2): string => String(n).padStart(len, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** When a `YYYYMMDD-HHmmss` stamp was made: local time, as {@link formatBackupTimestamp} writes it. */
export function backupStampTime(stamp: string): Date {
  const part = (from: number, to: number) => Number(stamp.slice(from, to));
  return new Date(part(0, 4), part(4, 6) - 1, part(6, 8), part(9, 11), part(11, 13), part(13, 15));
}

/** How far a clock may be ahead before a time in the future is no time. */
const FUTURE_MS = 24 * 60 * 60 * 1000;

/**
 * When a backup was made, in ms: by its metadata, else by the stamp in its name,
 * else by the file. The one order of all kinds (T16812); a copied folder has the
 * times of the copy, so the file comes last. A time more than a day ahead is
 * passed over; when all are, the backup is older than any other (T16817). Limit:
 * so are those made while the clock ran more than a day ahead, once it is right
 * again; nothing beside them holds the order they were made in.
 *
 * @param backupDir - The folder of the backup.
 * @param backupId - Its id.
 * @param file - One of its files.
 * @returns The time, 0 when nothing tells it.
 */
export function backupMadeAt(backupDir: string, backupId: string, file: string): number {
  const stamp = /\d{8}-\d{6}/.exec(backupId)?.[0];
  const times = [
    () => Date.parse(readSidecar(backupDir, backupId)?.timestamp ?? ''),
    () => (stamp === undefined ? Number.NaN : backupStampTime(stamp).getTime()),
    () => statSync(join(backupDir, file)).mtimeMs,
  ];
  for (const time of times) {
    const at = time();
    if (at <= Date.now() + FUTURE_MS) return at;
  }
  return 0;
}

/**
 * Backup files of one folder, newest first ({@link backupMadeAt}).
 *
 * @param backupDir - The folder.
 * @param names - File names in it.
 */
export function newestBackupsFirst(backupDir: string, names: readonly string[]): string[] {
  return names
    .map((name) => ({ name, at: backupMadeAt(backupDir, storeCopyId(name) ?? name, name) }))
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
    .map(({ name }) => name);
}

/**
 * An in-progress snapshot file `<name>.tmp-<pid>`, or a SQLite sidecar
 * (`-journal`, `-wal`, `-shm`) that `VACUUM INTO` may leave beside it.
 */
const TEMP_SNAPSHOT_RE = /\.db\.tmp-(\d+)(?:-journal|-wal|-shm)?$/;

/**
 * Whether a file name is that of a copy still being written, or of a SQLite sidecar:
 * `<name>.tmp`, `<name>.tmp-<pid>`, `<store>.import-tmp-<ms>`, `<store>.recovery-tmp`,
 * and `-wal`, `-shm`, `-journal` of any file. Such a file is no backup, however whole
 * it looks: its writer renames or deletes it, and a sweep deletes what a dead one left
 * (T16817). Every other name counts: the types of backups are open, and older versions
 * and people gave names no list has. So does `tmp-<stamp>`, a backup of a type `tmp`.
 *
 * @param name - The file name.
 */
export function isUnfinishedCopy(name: string): boolean {
  return /\.(?:import-|recovery-)?tmp(?:$|[.-](?!\d{8}-\d{6}$))|-(?:wal|shm|journal)$/.test(name);
}

/** Age after which any temp snapshot is a leftover, even if its pid was reused. */
const TEMP_SNAPSHOT_MAX_AGE_MS = 60 * 60_000;

/** Whether a process with this pid exists (EPERM means it exists but is not ours). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/**
 * Remove temp snapshots left by a process killed mid-write: those whose pid
 * is dead, or that are older than {@link TEMP_SNAPSHOT_MAX_AGE_MS}. Never
 * throws.
 *
 * @task T12508
 */
export function removeDeadTempSnapshots(backupDir: string): void {
  try {
    for (const name of readdirSync(backupDir)) {
      const m = TEMP_SNAPSHOT_RE.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      const path = join(backupDir, name);
      const stale =
        pid !== process.pid &&
        (!isPidAlive(pid) || Date.now() - statSync(path).mtimeMs > TEMP_SNAPSHOT_MAX_AGE_MS);
      if (stale) rmSync(path, { force: true });
    }
  } catch {
    // Cleanup is best-effort.
  }
}

/**
 * Rotate backups in a directory: delete the oldest BACKUPS until no more than
 * `maxSnapshots` remain. Files are grouped by backup id (`<file>.<backupId>`),
 * and a backup's files are kept or deleted together (T13710: counting files
 * let one backup with many payloads delete its own store snapshot).
 *
 * Only rotates files matching the `createBackup` filename scheme
 * (`<file>.<type>-YYYYMMDD-HHmmss` for the canonical timestamp shape OR
 * `<file>.<type>-<iso-with-dashes>` for backward compatibility) so it never
 * touches files produced by `vacuumIntoBackupAll` in the same directory.
 * Non-fatal — filesystem errors are silently swallowed.
 * Recovery rows absent or older in live pin their whole backup group past the cap.
 *
 * A pinned backup, and a pre-collapse snapshot a twin-collapse marker of the
 * project store references (pinned or not: 2026.9.21 wrote them without a
 * pin), is never rotated and does not count toward the cap. When a marker
 * cannot be read (malformed, or the store busy), which snapshot it names is
 * unknown: every `migration` backup is kept and a warning is logged, while
 * other backup types still rotate (pre-collapse snapshots are always
 * `migration` backups). `cleo doctor` names an unreadable marker. What
 * {@link readHeldBackups} holds is kept past the cap as well. Age is what
 * {@link backupMadeAt} says.
 *
 * @task T9194
 * @task T10315 — added scoping predicate so rotation never reaches
 *                vacuum-snapshot files that share `.cleo/backups/sqlite/`.
 * @task T12727 — marker-referenced snapshots are never rotated.
 * @task T12770 — an unreadable marker keeps only `migration` backups, and says so.
 * @task T12729 — a rotated backup's `<backupId>.meta.json` sidecar goes with it.
 * @task T13710 — the cap counts backups, not files.
 * @returns The files and sidecars deleted, and why rotation kept backups past the cap.
 */
export function rotateBackupDir(
  backupDir: string,
  maxSnapshots: number,
  backupType: string,
): BackupRotation {
  const deleted: string[] = [];
  const retained: Record<string, string> = {};
  try {
    // Match `<anything>.${backupType}-<timestamp>` where timestamp is either
    // canonical (`YYYYMMDD-HHmmss`) or legacy-ISO (`YYYY-MM-DDTHH-MM-SS-mmmZ`).
    // Excludes:
    //   - `.meta.json` sidecars (filtered explicitly below)
    //   - copies still being written ({@link isUnfinishedCopy})
    //   - vacuum-snapshot files (`tasks-YYYYMMDD-HHmmss.db`, `brain-...`) —
    //     those start with the prefix, not `.<file>.${backupType}-`.
    const escapedType = backupType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ownedPattern = new RegExp(`\\.${escapedType}-`);
    const groups = new Map<string, { names: string[]; madeAt: number }>();
    for (const f of readdirSync(backupDir)) {
      if (f.endsWith('.meta.json') || isUnfinishedCopy(f) || !ownedPattern.test(f)) continue;
      // A pinned backup (T12535) is never rotated and does not count toward the cap.
      if (isPinnedBackup(backupDir, f, backupType)) continue;
      const id = backupIdOf(f, backupType) ?? f;
      const group = groups.get(id);
      if (group === undefined)
        groups.set(id, { names: [f], madeAt: backupMadeAt(backupDir, id, f) });
      else group.names.push(f);
    }
    const files = [...groups.values()].sort((a, b) => a.madeAt - b.madeAt); // oldest first
    let held: HeldBackups | undefined;

    if (files.length > maxSnapshots) {
      const markers = readMarkerSnapshots(backupDir);
      const unreadable = markers.error !== null || markers.unreadable.length > 0;
      if (unreadable) {
        const skipped = backupType === PRE_COLLAPSE_BACKUP_TYPE;
        getLogger('backup-rotation').warn(
          { backupDir, backupType, unreadable: markers.unreadable, error: markers.error, skipped },
          skipped
            ? 'twin-collapse marker unreadable: keeping every migration backup (run cleo doctor)'
            : 'twin-collapse marker unreadable: rotating (a pre-collapse snapshot is a migration backup)',
        );
        if (skipped)
          return {
            deleted,
            retained,
            sidecars: sweepOrphanSidecars(backupDir, backupType),
            keptAll: markers.error !== null ? 'store-unreadable' : 'marker-unreadable',
            unreadable: markers.unreadable,
            error: markers.error,
          };
      }
      held = readHeldBackups(backupDir);
      for (let i = files.length - 1; i >= 0; i--) {
        const names = files[i]?.names ?? [];
        const id = backupIdOf(names[0] ?? '', backupType) ?? '';
        if (held.reason(id) !== null || names.some((n) => markers.names.has(n))) files.splice(i, 1);
      }
    }

    while (files.length > maxSnapshots) {
      const oldest = files.shift();
      if (!oldest) break;
      for (const name of oldest.names) {
        // The rows that are missing first: that it is the newest copy does not tell them.
        const recovery = name.startsWith('cleo.db.')
          ? snapshotRecoveryReason(join(backupDir, '..', '..', 'cleo.db'), join(backupDir, name))
          : undefined;
        const reasons = [recovery, held?.lastContent(name)].filter(Boolean);
        if (reasons.length > 0) retained[name] = reasons.join('; ');
      }
      if (oldest.names.some((name) => retained[name])) {
        getLogger('backup-rotation').warn(
          { backupDir, retained },
          'Keeping recovery snapshots past the rotation cap',
        );
        continue;
      }
      for (const name of oldest.names) {
        try {
          unlinkSync(join(backupDir, name));
          deleted.push(name);
        } catch {
          /* non-fatal */
        }
      }
    }
  } catch {
    // non-fatal — rotation failures must never block the backup operation
  }
  // A rotated backup's sidecar (`<backupId>.meta.json`) goes once none of its
  // files is left, and so does any earlier orphan (T12729).
  return {
    deleted,
    retained,
    sidecars: sweepOrphanSidecars(backupDir, backupType),
    keptAll: null,
    unreadable: [],
    error: null,
  };
}

/**
 * Remove the `<backupId>.meta.json` sidecars of `backupType` whose backup has
 * no file left (`<file>.<backupId>` for each file the sidecar lists), so
 * `cleo backup list` stops listing them (T12729). Builds before T12729
 * deleted `<file>.<backupId>.meta.json` on rotation, a name no sidecar has,
 * so every rotated backup left one behind. A pinned sidecar, one that does
 * not parse (it cannot be shown unpinned) and one listing no files are never
 * removed.
 * Non-fatal.
 *
 * @param backupDir - The backup directory.
 * @param backupType - The backup type whose sidecars are swept.
 * @returns The sidecar files removed.
 */
export function sweepOrphanSidecars(backupDir: string, backupType: string): string[] {
  const removed: string[] = [];
  try {
    const names = readdirSync(backupDir);
    const present = new Set(names);
    for (const name of names) {
      if (!name.startsWith(`${backupType}-`) || !name.endsWith('.meta.json')) continue;
      const id = name.slice(0, -'.meta.json'.length);
      const sidecar = readSidecar(backupDir, id);
      if (sidecar === null || sidecar.pinned === true || sidecar.backupId !== id) continue;
      // A backup that captured nothing has no file to lose.
      if (sidecar.files.length === 0) continue;
      if (sidecar.files.some((f) => present.has(`${f}.${id}`))) continue;
      try {
        unlinkSync(join(backupDir, name));
        removed.push(name);
      } catch {
        /* non-fatal */
      }
    }
  } catch {
    // non-fatal — a sweep failure must never block the backup operation
  }
  return removed;
}

/** What {@link rotateBackupDir} did. */
export interface BackupRotation {
  /** Snapshots kept past the count cap because their recovery rows are not in the live store. */
  readonly retained: Readonly<Record<string, string>>;
  /** Backup files deleted. */
  readonly deleted: readonly string[];
  /** Sidecars removed because their backup has no file left (T12729). */
  readonly sidecars: readonly string[];
  /**
   * Why every backup of the type was kept past the cap: a marker that does
   * not parse, or a store that could not be read (busy, corrupt). `null` when
   * rotation ran.
   */
  readonly keptAll: 'marker-unreadable' | 'store-unreadable' | null;
  /** The unreadable marker keys (`<kvTable>:twin_collapse:<table>`). */
  readonly unreadable: readonly string[];
  /** The error reading the store (for example `database is locked`), or `null`. */
  readonly error: string | null;
}

/** The backup type every pre-collapse snapshot is written as. */
const PRE_COLLAPSE_BACKUP_TYPE = 'migration';

/** Key prefix of a twin-collapse marker (`twin_collapse:<table>`) in a kv table. */
const MARKER_PREFIX = 'twin_collapse:';

/** The twin-collapse markers of a project store, as rotation reads them. */
export interface MarkerSnapshots {
  /** File names of the pre-collapse snapshots the readable markers reference. */
  readonly names: ReadonlySet<string>;
  /** Marker keys whose value does not parse (`<kvTable>:twin_collapse:<table>`). */
  readonly unreadable: readonly string[];
  /** Why the store could not be read at all (busy, corrupt), or `null`. */
  readonly error: string | null;
}

/**
 * The pre-collapse snapshots the twin-collapse markers of the project store
 * (`<backupDir>/../../cleo.db`) reference, and the markers that cannot be
 * read. No store there: no markers.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @returns The referenced file names, the unreadable marker keys, and any read error.
 * @task T12727
 * @task T12770
 */
export function readMarkerSnapshots(backupDir: string): MarkerSnapshots {
  const store = join(backupDir, '..', '..', 'cleo.db');
  const names = new Set<string>();
  const unreadable: string[] = [];
  if (!existsSync(store)) return { names, unreadable, error: null };
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (path: string, opts: { readOnly: boolean }) => DatabaseSync;
    };
    db = new Ctor(store, { readOnly: true }); // db-open-allowed: leaf module; read-only marker read during rotation
    for (const table of ['tasks_schema_meta', 'brain_schema_meta']) {
      const present = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      if (present === undefined) continue;
      const rows = db
        .prepare(`SELECT key, value FROM ${table} WHERE substr(key, 1, ?) = ?`)
        .all(MARKER_PREFIX.length, MARKER_PREFIX) as Array<{ key: string; value: string }>;
      for (const { key, value } of rows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          parsed = undefined;
        }
        const snapshot =
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as { snapshot?: unknown }).snapshot
            : Symbol.for('unreadable');
        if (snapshot === undefined || snapshot === null) continue;
        if (typeof snapshot === 'string' && snapshot.length > 0) names.add(basename(snapshot));
        else unreadable.push(`${table}:${key}`);
      }
    }
    return { names, unreadable, error: null };
  } catch (error) {
    return { names, unreadable, error: error instanceof Error ? error.message : String(error) };
  } finally {
    db?.close();
  }
}

/**
 * The directory under `.cleo/` whose JSON and JSONL receipts name rollback
 * points (`backupReceiptPath` of a docs doctor prune or repair, …).
 */
const RECEIPT_DIR = 'audit';

/** The backups the receipts under `.cleo/audit/` name, as rotation reads them. */
export interface ReceiptReferences {
  /** Backup file name or backup id → the `<receipt file>:<field>` that names it. */
  readonly refs: ReadonlyMap<string, string>;
  /** Why a receipt could not be read, or `null`. */
  readonly error: string | null;
}

/**
 * The rollback points the receipts under `<root>/.cleo/audit/` name (T14278):
 * a receipt field whose value is one of `names` (a backup id) or a path whose
 * file name is one of them. Such a snapshot holds the state before a repair,
 * which no newer copy has, so the byte cap keeps it. A line that does not
 * parse refers to every name it contains. Free text inside a parsed field
 * (a note) is not a reference: a repair names its backup in a field.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @param names - The backup file names and backup ids to look for.
 * @returns Each referenced name with the first receipt field naming it, and any read error.
 * @task T14278
 */
export function readReceiptReferences(
  backupDir: string,
  names: ReadonlySet<string>,
): ReceiptReferences {
  const cleoDir = join(backupDir, '..', '..');
  const refs = new Map<string, string>();
  const note = (name: string, where: string) => {
    if (!refs.has(name)) refs.set(name, where);
  };
  const visit = (value: unknown, field: string, where: string): void => {
    if (typeof value === 'string') {
      const hit = names.has(value) ? value : basename(value);
      if (names.has(hit)) note(hit, `${where}:${field}`);
    } else if (Array.isArray(value)) {
      for (const [i, v] of value.entries()) visit(v, `${field}[${i}]`, where);
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value))
        visit(v, field === '' ? k : `${field}.${k}`, where);
    }
  };
  const record = (text: string, where: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      for (const name of names) if (text.includes(name)) note(name, `${where} (unparsed)`);
      return;
    }
    visit(parsed, '', where);
  };
  const walk = (rel: string): void => {
    const abs = join(cleoDir, rel);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith('.jsonl')) {
        readFileSync(join(cleoDir, child), 'utf-8')
          .split('\n')
          .forEach((line, i) => {
            if (line.trim() !== '') record(line, `${child}#${i + 1}`);
          });
      } else if (entry.name.endsWith('.json')) {
        record(readFileSync(join(cleoDir, child), 'utf-8'), child);
      }
    }
  };
  if (!existsSync(join(cleoDir, RECEIPT_DIR))) return { refs, error: null };
  try {
    walk(RECEIPT_DIR);
    return { refs, error: null };
  } catch (error) {
    return { refs, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Contents of a `<backupId>.meta.json` sidecar, as `cleo backup list` reads it. */
export interface BackupSidecar {
  /** `<type>-YYYYMMDD-HHmmss`. */
  readonly backupId: string;
  /** Backup category (`snapshot`, `safety`, `migration`). */
  readonly type: string;
  /** ISO-8601 creation time. */
  readonly timestamp: string;
  /** Free-text note shown by `cleo backup list`. */
  readonly note?: string;
  /** Files captured, each stored as `<file>.<backupId>` next to the sidecar. */
  readonly files: readonly string[];
  /** What its store copy held when it was made (T16817); absent in older backups. */
  readonly holds?: BackupContent;
  /**
   * Never rotated (T12535): the snapshot a twin collapse took before it
   * changed the store. It is the only copy of any row the collapse replaced,
   * so it outlives the rotation cap until an owner removes it.
   */
  readonly pinned?: boolean;
  /** Why it is pinned (shown by `cleo backup list`). */
  readonly pinnedReason?: string;
  /** When an owner released the pin (T12767); rotation treats it as any backup. */
  readonly releasedAt?: string;
  /** Why it was released. */
  readonly releasedReason?: string;
  /** What was given up with that: the kinds it was the larger backup of, from before a loss (T16817). */
  readonly releasedKinds?: readonly unknown[];
}

/**
 * Write a `.meta.json` sidecar atomically (tmp file, then rename).
 *
 * @param backupDir - The `.cleo/backups/sqlite/` directory.
 * @param sidecar - The sidecar contents.
 * @task T12535
 */
export function writeBackupSidecar(backupDir: string, sidecar: BackupSidecar): void {
  const dest = join(backupDir, `${sidecar.backupId}.meta.json`);
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(sidecar, null, 2));
  renameSync(tmp, dest);
}

/**
 * The backup id (`<type>-<timestamp>`) of a backup file named
 * `<file>.<type>-<timestamp>`, or `null` when the name has no such suffix.
 */
function backupIdOf(fileName: string, backupType: string): string | null {
  const at = fileName.indexOf(`.${backupType}-`);
  return at < 0 ? null : fileName.slice(at + 1);
}

/**
 * Shape of a `.meta.json` sidecar as read back from disk. Unknown fields are
 * kept (older and newer builds add their own); a sidecar that does not match
 * reads as absent, so a malformed file can never pin (or unpin) a backup.
 * Exported for the zod-equivalence test (T15077).
 *
 * @param value - A parsed sidecar file.
 * @returns True when it is a well-formed sidecar.
 */
export function isBackupSidecar(value: unknown): value is BackupSidecar {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const nonEmpty = (key: string): boolean =>
    typeof record[key] === 'string' && (record[key] as string).length > 0;
  const optional = (key: string, type: 'string' | 'boolean'): boolean =>
    record[key] === undefined || typeof record[key] === type;
  return (
    nonEmpty('backupId') &&
    nonEmpty('type') &&
    nonEmpty('timestamp') &&
    Array.isArray(record.files) &&
    record.files.every((entry) => typeof entry === 'string') &&
    optional('note', 'string') &&
    optional('pinned', 'boolean') &&
    optional('pinnedReason', 'string') &&
    optional('releasedAt', 'string') &&
    optional('releasedReason', 'string') &&
    (record.releasedKinds === undefined || Array.isArray(record.releasedKinds))
  );
}

/** Read a backup's sidecar, or `null` when it is missing, unreadable or malformed. */
function readSidecar(backupDir: string, backupId: string): BackupSidecar | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(backupDir, `${backupId}.meta.json`), 'utf-8'),
    );
    return isBackupSidecar(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Whether a backup file is pinned (its sidecar says `pinned: true`).
 *
 * @param backupDir - The backup directory.
 * @param fileName - The backup file (`<file>.<type>-<timestamp>`).
 * @param backupType - Its backup type.
 * @returns `true` when pinned.
 * @task T12535
 */
export function isPinnedBackup(backupDir: string, fileName: string, backupType: string): boolean {
  const id = backupIdOf(fileName, backupType);
  return id !== null && readSidecar(backupDir, id)?.pinned === true;
}

/**
 * Pin the backup a file belongs to, so rotation never deletes it. Writes the
 * sidecar (`pinned: true`, `pinnedReason`), creating it for a snapshot that has
 * none. Idempotent and best effort: returns whether the backup is pinned now.
 *
 * @param snapshotPath - The backup file (`<dir>/<file>.<type>-<timestamp>`).
 * @param backupType - Its backup type (`migration` for twin-collapse snapshots).
 * @param reason - Why it is pinned.
 * @returns `true` when the backup is pinned after the call.
 * @task T12535
 */
export function pinBackup(snapshotPath: string, backupType: string, reason: string): boolean {
  try {
    if (!existsSync(snapshotPath)) return false;
    const backupDir = dirname(snapshotPath);
    const file = basename(snapshotPath);
    const id = backupIdOf(file, backupType);
    if (id === null) return false;
    const current = readSidecar(backupDir, id);
    if (current?.pinned === true) return true;
    writeBackupSidecar(backupDir, {
      backupId: id,
      type: current?.type ?? backupType,
      timestamp: current?.timestamp ?? new Date(backupMadeAt(backupDir, id, file)).toISOString(),
      ...(current?.note !== undefined ? { note: current.note } : {}),
      files: current?.files ?? [file.slice(0, file.length - id.length - 1)],
      pinned: true,
      pinnedReason: reason,
    });
    return true;
  } catch {
    return false;
  }
}

/** The id `cleo backup list` gives a session-end run; group 1 is its stamp. */
const SESSION_END_ID = /^session-end-(\d{8}-\d{6})$/;

/** The mark that keeps a session-end run, whose copies have no sidecar (T16713). */
function sessionEndMark(backupDir: string, stamp: string): string {
  return join(backupDir, `session-end-${stamp}.kept.json`);
}

/**
 * Why somebody keeps the session-end run of `stamp`, or `null` when nobody
 * does. A mark that cannot be read still keeps the run.
 *
 * @param backupDir - The backup directory.
 * @param stamp - `YYYYMMDD-HHmmss` of the run.
 * @task T16713
 */
export function sessionEndKeptReason(backupDir: string, stamp: string): string | null {
  const mark = sessionEndMark(backupDir, stamp);
  if (!existsSync(mark)) return null;
  try {
    const parsed = JSON.parse(readFileSync(mark, 'utf-8')) as { reason?: unknown } | null;
    if (typeof parsed?.reason === 'string') return parsed.reason;
  } catch {
    // unreadable: kept all the same
  }
  return 'kept (the reason cannot be read)';
}

/** The files of a backup id that are present in `backupDir`, sidecar and marks left out. */
function filesOfBackup(backupDir: string, backupId: string): string[] {
  if (!existsSync(backupDir)) return [];
  const stamp = SESSION_END_ID.exec(backupId)?.[1];
  return readdirSync(backupDir).filter((name) =>
    stamp === undefined
      ? name.endsWith(`.${backupId}`)
      : /^[a-z][a-z0-9_-]*-\d{8}-\d{6}\.db$/.test(name) && name.endsWith(`-${stamp}.db`),
  );
}

/**
 * Keep a whole backup from every rotation until {@link releaseBackupSet}
 * (T16713): a pin in the sidecar, or for a session-end run a mark beside its
 * copies. A backup that is pinned already keeps its first reason.
 *
 * @param backupDir - The backup directory.
 * @param backupId - The id `cleo backup list` shows.
 * @param reason - Why it is kept.
 * @returns The reason in force, or `null` when the directory has no such backup.
 * @throws When the mark cannot be written, or the backup went away meanwhile.
 * @task T16713
 */
export function keepBackupSet(backupDir: string, backupId: string, reason: string): string | null {
  if (filesOfBackup(backupDir, backupId).length === 0) return null;
  const stamp = SESSION_END_ID.exec(backupId)?.[1];
  if (stamp !== undefined) {
    const present = sessionEndKeptReason(backupDir, stamp);
    if (present !== null) return present;
    rmSync(releasedMark(backupDir, stamp), { force: true });
    const mark = sessionEndMark(backupDir, stamp);
    const tmp = `${mark}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ backupId, reason, at: new Date().toISOString() }));
    renameSync(tmp, mark);
  } else {
    const current = readSidecar(backupDir, backupId);
    if (current === null) return null;
    if (current.pinned === true) return current.pinnedReason ?? 'pinned';
    const { releasedAt: _at, releasedReason: _why, releasedKinds: _what, ...kept } = current;
    writeBackupSidecar(backupDir, { ...kept, pinned: true, pinnedReason: reason });
  }
  // A rotation that started before the mark can still have removed it.
  if (filesOfBackup(backupDir, backupId).length === 0)
    // @sync-invariant none:local-only a local backup file is gone; no synced row is written
    throw new Error(`backup ${backupId} was rotated away before it could be kept`);
  return reason;
}

/**
 * Give a kept backup back to the rotation (T16713). Removes no backup. Of one that
 * nobody kept, but that stays as the larger one from before a loss, it gives that up
 * (T16817); to end a keep says nothing about a loss, then or later.
 *
 * @param backupDir - The backup directory.
 * @param backupId - The id `cleo backup list` shows.
 * @param reason - Why it is released (recorded in the sidecar).
 * @returns `released`, `not-kept` (nobody had kept it), or `null` when the directory has no such backup.
 * @task T16713
 */
export function releaseBackupSet(
  backupDir: string,
  backupId: string,
  reason: string,
): 'released' | 'not-kept' | null {
  const larger = new ContentKeeper(backupDir)
    .kept()
    .filter((one) => one.larger && one.copy.id === backupId)
    .map(({ kind }) => kind);
  const kinds = [...givenUpKinds(backupDir, backupId), ...larger];
  const stamp = SESSION_END_ID.exec(backupId)?.[1];
  if (stamp !== undefined) {
    if (sessionEndKeptReason(backupDir, stamp) !== null) {
      unlinkSync(sessionEndMark(backupDir, stamp));
      return 'released';
    }
    if (filesOfBackup(backupDir, backupId).length === 0) return null;
    if (kinds.length > 0)
      writeFileSync(
        releasedMark(backupDir, stamp),
        JSON.stringify({ backupId, reason, at: new Date().toISOString(), releasedKinds: kinds }),
      );
    return 'not-kept';
  }
  const current = readSidecar(backupDir, backupId);
  if (current === null) return null;
  const kept = current.pinned === true;
  if (!kept && kinds.length === 0) return 'not-kept';
  const released = unpinBackup(join(backupDir, `cleo.db.${backupId}`), current.type, reason);
  if (kept) return 'released';
  writeBackupSidecar(backupDir, { ...released, releasedKinds: kinds });
  return 'not-kept';
}

/**
 * End every giving-up of a larger backup in a folder (T16817): a restore puts tasks
 * back, so what is lost after it is another loss.
 *
 * @param backupDir - The folder of the backups.
 * @task T16817
 */
export function forgetReleasedContent(backupDir: string): void {
  if (!existsSync(backupDir)) return;
  for (const name of readdirSync(backupDir)) {
    if (/^session-end-.*\.released\.json$/.test(name))
      rmSync(join(backupDir, name), { force: true });
    if (!name.endsWith('.meta.json')) continue;
    const sidecar = readSidecar(backupDir, name.slice(0, -'.meta.json'.length));
    if (sidecar?.releasedKinds === undefined) continue;
    const { releasedKinds: _what, ...rest } = sidecar;
    writeBackupSidecar(backupDir, rest);
  }
}

/** The files of every backup somebody keeps, sidecar and mark included, by backup id. */
function keptBackupFiles(backupDir: string): Map<string, string[]> {
  const kept = new Map<string, string[]>();
  if (!existsSync(backupDir)) return kept;
  for (const name of readdirSync(backupDir)) {
    const id = /^(.+)\.(?:meta|kept)\.json$/.exec(name)?.[1];
    if (id === undefined) continue;
    if (name.endsWith('.meta.json') && readSidecar(backupDir, id)?.pinned !== true) continue;
    kept.set(id, [name, ...filesOfBackup(backupDir, id)]);
  }
  return kept;
}

/**
 * How many backups of a directory are kept from every rotation, and their size (T16713).
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`, or its global counterpart.
 * @returns Number, bytes and the stamp of the oldest one.
 * @task T16713
 */
export function keptBackupUsage(backupDir: string): {
  sets: number;
  bytes: number;
  oldest: string | null;
} {
  const kept = keptBackupFiles(backupDir);
  let bytes = 0;
  for (const name of [...kept.values()].flat()) {
    try {
      bytes += lstatSync(join(backupDir, name)).size;
    } catch {
      // released or removed meanwhile
    }
  }
  const stamps = [...kept.keys()].flatMap((id) => /\d{8}-\d{6}/.exec(id)?.[0] ?? []);
  return { sets: kept.size, bytes, oldest: stamps.sort()[0] ?? null };
}

/**
 * A test for files a cleanup outside the rotation must leave alone: files of a
 * kept backup, and of one {@link readHeldBackups} holds. Reads each directory once.
 *
 * @task T16713
 */
export function keptFileTest(): (path: string) => boolean {
  const seen = new Map<string, { names: ReadonlySet<string>; held: HeldBackups }>();
  return (path) => {
    const dir = dirname(path);
    let known = seen.get(dir);
    if (known === undefined) {
      known = {
        names: new Set([...keptBackupFiles(dir).values()].flat()),
        held: readHeldBackups(dir),
      };
      seen.set(dir, known);
    }
    const id = /\.([a-z]+-\d{8}-\d{6})$/.exec(path)?.[1];
    return (
      known.names.has(basename(path)) ||
      (id !== undefined && known.held.reason(id) !== null) ||
      known.held.lastContent(basename(path)) !== null
    );
  };
}

/**
 * When the oldest sync conflict that is still open was recorded, as a backup
 * stamp; `null` without one.
 *
 * @throws When the store cannot be read.
 */
function firstOpenConflictStamp(backupDir: string): string | null {
  const store = join(backupDir, '..', '..', 'cleo.db');
  if (!existsSync(store)) return null;
  const { DatabaseSync: Ctor } = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (path: string, opts: { readOnly: boolean }) => DatabaseSync;
  };
  const db = new Ctor(store, { readOnly: true }); // db-open-allowed: leaf module; read-only conflict read during rotation
  try {
    if (
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sync_conflict'")
        .get() === undefined
    )
      return null;
    const row = db
      .prepare('SELECT min(created_at) AS at FROM _sync_conflict WHERE resolved_at IS NULL')
      .get() as { at: string | null };
    return row.at === null ? null : formatBackupTimestamp(new Date(row.at));
  } finally {
    db.close();
  }
}

/**
 * How much a store copy holds of what only a backup brings back (T16817):
 * `tasks` for a project store; `memory` (brain rows) and `projects` for the
 * global one. Empty when nothing says which store it is, or it is damaged.
 */
export type BackupContent = Readonly<Partial<Record<'tasks' | 'memory' | 'projects', number>>>;

/** Below this many rows no drop but the one to zero counts as a loss: people do delete tasks. */
const COUNTED_ROWS = 4;

/**
 * Read what a store copy holds: some counts, no full read, no file left beside it.
 *
 * @param path - The copy.
 * @returns Its content.
 * @throws When the file is there but this process cannot read it now.
 * @task T16817
 */
export function readBackupContent(path: string): BackupContent {
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (path: string, opts: { readOnly: boolean }) => DatabaseSync;
    };
    db = new Ctor(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true }); // db-open-allowed: leaf module; read-only counts of a backup copy
    const store = db;
    const tables = new Set(
      store
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row['name']),
    );
    const rows = (names: readonly string[]): number =>
      names
        .filter((name) => tables.has(name))
        .reduce(
          (sum, name) =>
            sum + Number(store.prepare(`SELECT count(*) AS n FROM ${name}`).get()?.['n']),
          0,
        );
    if (tables.has('tasks_tasks')) return { tasks: rows(['tasks_tasks']) };
    if (!tables.has('nexus_project_registry')) return {};
    return {
      memory: rows(['brain_observations', 'brain_learnings', 'brain_patterns', 'brain_decisions']),
      projects: rows(['nexus_project_registry']),
    };
  } catch (err) {
    if (isDamage(err)) return {};
    throw err;
  } finally {
    db?.close();
  }
}

/** SQLITE_CORRUPT and SQLITE_NOTADB speak of the file; anything else of this process. */
function isDamage(err: unknown): boolean {
  const code = err instanceof Error && 'errcode' in err ? Number(err.errcode) & 0xff : 0;
  return code === 11 || code === 26;
}

/** The content a sidecar records, when it records any. */
function recordedContent(backupDir: string, backupId: string): BackupContent | undefined {
  const holds: unknown = readSidecar(backupDir, backupId)?.holds;
  if (typeof holds !== 'object' || holds === null) return undefined;
  const known = Object.entries(holds).filter(([, rows]) => typeof rows === 'number');
  return known.length > 0 ? Object.fromEntries(known) : undefined;
}

/** The kinds of content, in the order a message names them. */
const CONTENT_KINDS = ['tasks', 'memory', 'projects'] as const;

type ContentKind = (typeof CONTENT_KINDS)[number];

/** Whether `has` rows are what is left of `had` after a loss: less than half of {@link COUNTED_ROWS} or more. */
const muchLess = (had: number, has: number): boolean => had >= COUNTED_ROWS && has < had / 2;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Whose backup it is, by the `project-info.json` that `cleo backup add` captures
 * beside it (T16812). Without that file nothing tells, whatever the kind of the
 * backup: a session-end or pre-restore copy never has one. Only two minted ids
 * tell a stranger: ids of the older forms change when a project moves.
 *
 * @param backupDir - The folder of the backup.
 * @param backupId - Its id.
 * @param projectRoot - The project that asks.
 */
export function projectOfBackup(
  backupDir: string,
  backupId: string,
  projectRoot: string,
): 'this' | 'another' | 'unknown' {
  try {
    const info: unknown = JSON.parse(
      readFileSync(join(backupDir, `project-info.json.${backupId}`), 'utf-8'),
    );
    if (typeof info !== 'object' || info === null || !('projectId' in info)) return 'unknown';
    const id = info.projectId;
    const declared = readDeclaredProjectIdentity(projectRoot);
    const own = [declared?.projectId, declared?.infoProjectId].filter((one) => one !== undefined);
    if (typeof id !== 'string' || own.length === 0) return 'unknown';
    if (own.includes(id)) return 'this';
    return [id, ...own].every((one) => UUID.test(one)) ? 'another' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** One store copy of a backup folder. */
interface StoreCopy {
  readonly path: string;
  readonly name: string;
  readonly id: string;
  readonly at: number;
}

/** The backup id of a store copy, by its name; `null` for any other file. */
function storeCopyId(name: string): string | null {
  const vacuum = /^[a-z][a-z0-9_-]*-(\d{8}-\d{6})\.db$/.exec(name)?.[1];
  if (vacuum !== undefined) return `session-end-${vacuum}`;
  const typed = /^(?:cleo|tasks|brain)\.db\.(.+)$/.exec(name)?.[1];
  return typed === undefined || isUnfinishedCopy(name) ? null : typed;
}

/**
 * The store copies of a folder, newest first. One of the old folders beside
 * `sqlite/` (`snapshot/`, `safety/`, `migration/`) is read together with it.
 */
function storeCopies(backupDir: string): StoreCopy[] {
  const dirs = [backupDir];
  if (['snapshot', 'safety', 'migration'].includes(basename(backupDir)))
    dirs.push(join(dirname(backupDir), 'sqlite'));
  return dirs
    .filter((dir) => existsSync(dir))
    .flatMap((dir) =>
      readdirSync(dir).flatMap((name) => {
        const id = storeCopyId(name);
        return id === null
          ? []
          : [{ path: join(dir, name), name, id, at: backupMadeAt(dir, id, name) }];
      }),
    )
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
}

/** A backup that stays, and why. */
interface KeptCopy {
  readonly copy: StoreCopy;
  readonly kind: ContentKind;
  /** The larger one from before a loss: the one that `cleo backup release` lets go. */
  readonly larger: boolean;
  readonly reason: string;
}

/** The mark that somebody gave a session-end run up, whose copies have no sidecar (T16817). */
const releasedMark = (backupDir: string, stamp: string): string =>
  join(backupDir, `session-end-${stamp}.released.json`);

/** The kinds of content of a backup that somebody gave up ({@link releaseBackupSet}). */
function givenUpKinds(backupDir: string, backupId: string): readonly unknown[] {
  const stamp = SESSION_END_ID.exec(backupId)?.[1];
  if (stamp === undefined) return readSidecar(backupDir, backupId)?.releasedKinds ?? [];
  try {
    const mark: unknown = JSON.parse(readFileSync(releasedMark(backupDir, stamp), 'utf-8'));
    return typeof mark === 'object' &&
      mark !== null &&
      'releasedKinds' in mark &&
      Array.isArray(mark.releasedKinds)
      ? mark.releasedKinds
      : [];
  } catch {
    return [];
  }
}

/**
 * Decides which backups of a folder stay for what they hold (T16817), once and
 * for the whole pass, before anything is deleted. For each kind of content:
 *
 * - the newest sound backup that holds any of it, always;
 * - beside it the one that holds the most, when that is {@link COUNTED_ROWS} rows
 *   or more and over twice as many: the state before a loss, also before one in
 *   steps. `cleo backup release` lets it go.
 *
 * Both may go only when a later pass finds others in their place, so what is on
 * the disk after any pass holds them. A damaged copy is neither; the check reads
 * the whole file, once, as its result is recorded.
 */
class ContentKeeper {
  private readonly backupDir: string;
  private readonly contents = new Map<string, BackupContent>();
  private copies: StoreCopy[] | undefined;
  private decided: KeptCopy[] | undefined;

  constructor(backupDir: string) {
    this.backupDir = resolve(backupDir);
  }

  all(): StoreCopy[] {
    this.copies ??= storeCopies(this.backupDir);
    return this.copies;
  }

  /** What a copy holds: by its record, else read once. Another project's copy holds nothing of ours. */
  content(copy: StoreCopy): BackupContent {
    let content = this.contents.get(copy.path);
    if (content === undefined) {
      const dir = dirname(copy.path);
      content =
        projectOfBackup(dir, copy.id, join(dir, '..', '..', '..')) === 'another'
          ? {}
          : (recordedContent(dir, copy.id) ?? readBackupContent(copy.path));
      this.contents.set(copy.path, content);
    }
    return content;
  }

  /** Rows of one kind; a copy that cannot be read now stands for nothing (and is not deleted either). */
  rows(copy: StoreCopy, kind: ContentKind): number {
    try {
      return this.content(copy)[kind] ?? 0;
    } catch {
      return 0;
    }
  }

  kept(): readonly KeptCopy[] {
    this.decided ??= CONTENT_KINDS.flatMap((kind) => this.decide(kind));
    return this.decided;
  }

  private decide(kind: ContentKind): KeptCopy[] {
    const kept: KeptCopy[] = [];
    const keep = (copy: StoreCopy, reason: string, larger = false) =>
      kept.push({ copy, kind, larger, reason });
    const text = (copy: StoreCopy) => contentText({ [kind]: this.rows(copy, kind) });
    const holders = this.all().filter((copy) => this.rows(copy, kind) > 0);
    // A store that a restore kept can have commits beside it, so its own file proves little.
    const isUndo = ({ id }: StoreCopy) => id.startsWith('pre-restore-');
    const copies = holders.filter((copy) => !isUndo(copy));
    const newest = copies.find(({ path }) => copyVerified(path));
    const undo = holders.find(isUndo);
    if (undo !== undefined && (newest === undefined || undo.at > newest.at))
      keep(undo, `the store a restore replaced, with ${text(undo)}`);
    if (newest === undefined) {
      if (undo === undefined && copies[0] !== undefined)
        keep(copies[0], `damaged, but no other backup holds ${text(copies[0])} or any`);
      return kept;
    }
    keep(newest, `the newest backup that holds any: ${text(newest)}`);
    const left = this.rows(newest, kind);
    const larger = copies
      .filter(
        (copy) =>
          copy.at < newest.at &&
          muchLess(this.rows(copy, kind), left) &&
          !givenUpKinds(dirname(copy.path), copy.id).includes(kind),
      )
      .sort((a, b) => this.rows(b, kind) - this.rows(a, kind) || b.at - a.at)
      .find(({ path }) => copyVerified(path));
    if (larger !== undefined)
      keep(larger, `from before a loss: ${text(larger)}, and ${left} in ${newest.id}`, true);
    return kept;
  }

  reason(name: string): string | null {
    const copy = this.all().find(
      (one) => one.name === name && dirname(one.path) === this.backupDir,
    );
    if (copy === undefined || Object.values(this.content(copy)).every((rows) => rows === 0))
      return null;
    const mine = this.kept().find(
      ({ copy: { id, path } }) => id === copy.id && dirname(path) === this.backupDir,
    );
    return mine?.reason ?? null;
  }
}

/**
 * Why a backup stays for what it holds, whether or not somebody keeps it (T16817).
 *
 * @param backupDir - The folder of the backup.
 * @param backupId - Its id.
 * @returns The reason, and whether `cleo backup release` can give it up; `null` when it may rotate.
 * @task T16817
 */
export function whyBackupStays(
  backupDir: string,
  backupId: string,
): { reason: string; larger: boolean } | null {
  const mine = new ContentKeeper(backupDir).kept().filter(({ copy }) => copy.id === backupId);
  const why = mine.find(({ larger }) => !larger) ?? mine[0];
  return why === undefined ? null : { reason: why.reason, larger: why.larger };
}

/** `25 tasks`, or `40 memory entries and 3 projects`. */
function contentText(content: BackupContent): string {
  const words = { tasks: 'task(s)', memory: 'memory entries', projects: 'project(s)' };
  return CONTENT_KINDS.flatMap((kind) =>
    content[kind] === undefined ? [] : [`${content[kind]} ${words[kind]}`],
  ).join(' and ');
}

/**
 * What to say when a backup just made holds none, or less than half, of the tasks
 * an earlier one holds (T16817): said once, by the first `cleo backup add` after
 * the drop, so nobody who deleted tasks on purpose hears it at every backup. Asked
 * after the rotation, so it names what is still there.
 *
 * @param backupDir - The folder of the backup.
 * @param backupId - The backup just made.
 * @returns The sentences, naming the backups that are kept, or `null`.
 * @task T16817
 */
export async function droppedContentNotice(
  backupDir: string,
  backupId: string,
): Promise<string | null> {
  try {
    const keeper = new ContentKeeper(backupDir);
    const copies = keeper.all();
    const at = copies.findIndex(({ id }) => id === backupId);
    const made = copies[at];
    if (made === undefined) return null;
    const lost = (kind: ContentKind, had: number): boolean => {
      const has = keeper.rows(made, kind);
      return (had > 0 && has === 0) || muchLess(had, has);
    };
    const since = copies.slice(at + 1).filter(({ id }) => !id.startsWith('pre-restore-'));
    const last = since.findIndex(({ id }) => id.startsWith('snapshot-'));
    const heard = since.slice(0, last < 0 ? undefined : last + 1);
    const kinds = CONTENT_KINDS.filter((kind) =>
      heard.some((older) => lost(kind, keeper.rows(older, kind))),
    );
    const kept = keeper
      .kept()
      .filter(({ copy, kind }) => kinds.includes(kind) && lost(kind, keeper.rows(copy, kind)));
    const first = kept[0];
    if (first === undefined) return null;
    const scope = first.kind === 'tasks' ? '' : ' --scope global';
    // Loaded here: every open of a store loads this module (gate 39).
    const { shellQuote } = await import('../lib/shell-quote.js');
    const from = first.copy.id.startsWith('session-end-')
      ? `--snapshot ${shellQuote(first.copy.path)}`
      : `--id ${first.copy.id}`;
    const holds = kept.map(
      ({ copy, kind, reason }) =>
        `${copy.id}${reason.startsWith('damaged') ? ' (damaged)' : ''} holds ${contentText({ [kind]: keeper.rows(copy, kind) })}`,
    );
    const larger = kept.find((one) => one.larger)?.copy.id;
    return (
      `This backup holds ${contentText(keeper.content(made))}; ${holds.join(', ')}, kept from rotation. ` +
      `If that is a loss: cleo restore backup${scope} ${from} --dry-run` +
      (larger === undefined
        ? ''
        : `. If it was on purpose, this lets the larger one go: cleo backup release ${larger}${scope} --reason "<why>"`)
    );
  } catch {
    return null;
  }
}

/** Which backups a rotation must leave alone ({@link readHeldBackups}). */
export interface HeldBackups {
  /**
   * Why a file must stay for what it holds ({@link ContentKeeper}). The set is
   * decided at the first question, so ask before the pass deletes anything, and
   * only about a file that is to go: the answer reads what the others hold.
   *
   * @param name - The file name.
   */
  readonly lastContent: (name: string) => string | null;
  /**
   * Why a backup is held, or `null` when it may rotate.
   *
   * @param id - `<type>-<stamp>`, or `session-end-<stamp>` for a session-end run.
   */
  readonly reason: (id: string) => string | null;
}

/**
 * The backups no rotation may remove although nothing in their sidecar says
 * so (T16713): a session-end run somebody keeps, and, while the store has open
 * sync conflicts, the newest readable copy of it from before the first of
 * them. When the conflicts cannot be read, every backup is held. Every rotation
 * and every clean-up asks here, and before it deletes a file it also asks for
 * the last copy of the tasks ({@link HeldBackups.lastContent}, T16817).
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`, or its global counterpart.
 * @task T16713
 */
export function readHeldBackups(backupDir: string): HeldBackups {
  let error: string | null = null;
  let baseline: string | null = null;
  try {
    const before = firstOpenConflictStamp(backupDir);
    if (before !== null) {
      baseline =
        readdirSync(backupDir)
          .flatMap((name) => {
            const m = /^(?:tasks-(\d{8}-\d{6})\.db|(?:cleo|tasks)\.db\.(.+-(\d{8}-\d{6})))$/.exec(
              name,
            );
            const stamp = m?.[1] ?? m?.[3];
            if (stamp === undefined || stamp >= before) return [];
            return [{ name, stamp, id: m?.[2] ?? `session-end-${stamp}` }];
          })
          .sort((a, b) => (a.stamp < b.stamp ? 1 : -1))
          .find(({ name }) => copyVerified(join(backupDir, name)))?.id ?? null;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const keeper = new ContentKeeper(backupDir);
  return {
    lastContent: (name) => {
      try {
        return keeper.reason(name);
      } catch (err) {
        return `the other backups cannot be read (${err instanceof Error ? err.message : String(err)})`;
      }
    },
    reason: (id) => {
      const stamp = SESSION_END_ID.exec(id)?.[1];
      const kept = stamp === undefined ? null : sessionEndKeptReason(backupDir, stamp);
      if (kept !== null) return `kept: ${kept}`;
      if (error !== null) return `open sync conflicts cannot be read (${error})`;
      return id === baseline ? 'newest copy from before the first open sync conflict' : null;
    },
  };
}

/**
 * Release a backup's pin (T12767) so rotation treats it as any other backup:
 * rewrites its sidecar with `pinned: false`, `releasedAt` and
 * `releasedReason`, dropping `pinnedReason`. Writes the sidecar only, never
 * the backup; creates the sidecar when there is none.
 *
 * @param snapshotPath - The backup file (`<dir>/<file>.<type>-<timestamp>`).
 * @param backupType - Its backup type.
 * @param reason - Why it is released.
 * @returns The sidecar as written.
 * @throws When the backup name does not carry `backupType`, or the write fails.
 * @task T12767
 */
export function unpinBackup(
  snapshotPath: string,
  backupType: string,
  reason: string,
): BackupSidecar {
  const backupDir = dirname(snapshotPath);
  const file = basename(snapshotPath);
  const id = backupIdOf(file, backupType);
  if (id === null) throw new Error(`${file} is not a ${backupType} backup`);
  const current = readSidecar(backupDir, id);
  const { pinnedReason: _dropped, ...kept } = current ?? {
    backupId: id,
    type: backupType,
    timestamp: new Date(
      existsSync(snapshotPath) ? backupMadeAt(backupDir, id, file) : Date.now(),
    ).toISOString(),
    files: [file.slice(0, file.length - id.length - 1)],
  };
  const sidecar: BackupSidecar = {
    ...kept,
    pinned: false,
    releasedAt: new Date().toISOString(),
    releasedReason: reason,
  };
  writeBackupSidecar(backupDir, sidecar);
  return sidecar;
}

/**
 * Put back a sidecar exactly as it was before {@link unpinBackup} (or remove
 * it when there was none). Best effort, for a release that is rolled back.
 *
 * @param snapshotPath - The backup file.
 * @param backupType - Its backup type.
 * @param previous - The sidecar before the release, or `null`.
 * @task T12767
 */
export function restoreBackupSidecar(
  snapshotPath: string,
  backupType: string,
  previous: BackupSidecar | null,
): void {
  try {
    const backupDir = dirname(snapshotPath);
    const id = backupIdOf(basename(snapshotPath), backupType);
    if (id === null) return;
    if (previous !== null) writeBackupSidecar(backupDir, previous);
    else unlinkSync(join(backupDir, `${id}.meta.json`));
  } catch {
    /* best effort */
  }
}

/**
 * A backup's sidecar as read back, or `null` (missing, unreadable, malformed).
 *
 * @param snapshotPath - The backup file.
 * @param backupType - Its backup type.
 * @task T12767
 */
export function readBackupSidecar(snapshotPath: string, backupType: string): BackupSidecar | null {
  const id = backupIdOf(basename(snapshotPath), backupType);
  return id === null ? null : readSidecar(dirname(snapshotPath), id);
}

// ---------------------------------------------------------------------------
// The byte cap (T14278): one policy over every snapshot family in the dir
// ---------------------------------------------------------------------------

/** The default `backup.maxBytes`: this many times the live store's size. */
export const DEFAULT_BACKUP_MAX_BYTES_FACTOR = 5;

/** Vacuum-snapshot prefixes managed by the cap (one snapshot run each). */
const VACUUM_PREFIXES = new Set(['tasks', 'brain', 'conduit']);

/** Backup types whose sets the cap manages. */
const CAPPED_TYPES = new Set(['snapshot', 'migration']);

/**
 * The store role a file copies, or `null` for a sidecar. `tasks-*.db` and
 * `cleo.db.<type>-*` are both copies of the project `cleo.db`; every other
 * file is its own role (`brain-*` and `conduit-*` included, whether or not a
 * run hard-linked them to the project store).
 */
function roleOf(kind: string, base: string): string | null {
  if (kind === 'meta') return null;
  if (kind === 'vacuum') return base === 'tasks' ? 'cleo.db' : `${base}.db`;
  return base;
}

/** The `coveredBy` entry of a role whose copy in the set is empty: nothing is lost. */
export const EMPTY_COPY = '(empty copy: nothing to lose)';

/** One file of a backup set. */
interface SetFile {
  readonly name: string;
  /** The store role it copies, or `null` for a sidecar. */
  readonly role: string | null;
}

/** One backup set: every file of one snapshot run. */
interface BackupSet {
  /** `vacuum-<stamp>` or `<type>-<stamp>`. */
  readonly key: string;
  /** `YYYYMMDD-HHmmss`. */
  readonly stamp: string;
  /** `vacuum`, `snapshot` or `migration`. */
  readonly kind: string;
  readonly files: SetFile[];
  bytes: number;
}

/** One set the cap removes (or would), with the newer verified copy of each role it held. */
export interface ByteCapRemoval {
  readonly set: string;
  readonly files: readonly string[];
  readonly bytes: number;
  /** Per store role in the set: the newer snapshot of that same role that verifies. */
  readonly coveredBy: Readonly<Record<string, string>>;
}

/** A set the cap keeps although it is over the cap, and why. */
export interface ByteCapKept {
  readonly set: string;
  readonly bytes: number;
  readonly reason: string;
}

/** The cap's plan, or what it did. */
export interface ByteCapResult {
  readonly maxBytes: number;
  readonly totalBefore: number;
  readonly totalAfter: number;
  readonly removed: readonly ByteCapRemoval[];
  /** Older sets kept while the directory is still over the cap, with the reason. */
  readonly kept: readonly ByteCapKept[];
  /** Still over the cap: nothing more is provably redundant. */
  readonly overCap: boolean;
  /** True for a plan (nothing deleted). */
  readonly dryRun: boolean;
}

/**
 * What a snapshot file holds (T14278): `ok` when it is a usable copy of its
 * role (a database opens read-only with at least one schema object; a JSON
 * file parses; any other file is non-empty), `empty` when it holds nothing
 * (zero bytes, or a database with no schema object: the copy of an empty
 * store), `bad` when it cannot be read.
 *
 * @param path - The snapshot file.
 * @returns `ok`, `empty` or `bad`.
 */
export function probeSnapshot(path: string): 'ok' | 'empty' | 'bad' {
  const name = basename(path);
  let bytes: number;
  try {
    bytes = statSync(path).size;
  } catch {
    return 'bad';
  }
  if (bytes === 0) return 'empty';
  const isDb = /\.db(\.|-|$)/.test(name);
  if (!isDb && /\.json(\.|$)/.test(name)) {
    try {
      JSON.parse(readFileSync(path, 'utf-8'));
      return 'ok';
    } catch {
      return 'bad';
    }
  }
  if (!isDb) return 'ok';
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (path: string, opts: { readOnly: boolean }) => DatabaseSync;
    };
    db = new Ctor(path, { readOnly: true }); // db-open-allowed: leaf module; read-only probe that a snapshot opens before older ones are pruned
    const row = db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as { n: number };
    return row.n > 0 ? 'ok' : 'empty';
  } catch {
    return 'bad';
  } finally {
    db?.close();
  }
}

/**
 * Whether a snapshot file is a usable copy of its role ({@link probeSnapshot} `ok`).
 *
 * @param path - The snapshot file.
 * @returns True when it verifies.
 */
export function snapshotOpens(path: string): boolean {
  return probeSnapshot(path) === 'ok';
}

/** Per backup directory: the copies whose content passed, by name, with the file identity checked. */
const VERIFIED_COPIES_FILE = '.verified-copies.json';

/** Before the identity of a copy whose content failed: it is not read again either (T16817). */
const DAMAGED = 'damaged:';

/** The recorded checks of a backup directory; empty when missing or unreadable. */
function readVerifiedCopies(backupDir: string): Record<string, string> {
  try {
    const parsed: Record<string, string> | null = JSON.parse(
      readFileSync(join(backupDir, VERIFIED_COPIES_FILE), 'utf-8'),
    );
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Whether a database copy holds a readable store: it has a schema and passes
 * `PRAGMA quick_check`, which reads every page ({@link snapshotOpens} reads the
 * schema only and passes a copy with damaged data pages). The check costs one
 * full read of the file, so the result is recorded in the backup directory with
 * the file's identity (size, times, inode, header) and not repeated, in any
 * process, until the file changes.
 *
 * @param path - The copy, in its final place.
 * @returns True when its content was checked and is sound.
 * @task T16331
 */
export function copyVerified(path: string): boolean {
  if (!snapshotOpens(path)) return false;
  const backupDir = dirname(path);
  const name = basename(path);
  const record = (result: string): void => {
    const present = Object.entries(readVerifiedCopies(backupDir)).filter(([file]) =>
      existsSync(join(backupDir, file)),
    );
    try {
      writeFileSync(
        join(backupDir, VERIFIED_COPIES_FILE),
        JSON.stringify({ ...Object.fromEntries(present), [name]: result }),
      );
    } catch {
      // Not recorded: the next reader checks again.
    }
  };
  let db: DatabaseSync | undefined;
  let identity: string | undefined;
  try {
    identity = storeSnapshotIdentity(path).cacheKey;
    const known = readVerifiedCopies(backupDir)[name];
    if (known === identity) return true;
    if (known === DAMAGED + identity) return false;
    db = openStoreRecoverySnapshot(path);
    const rows = db.prepare('PRAGMA quick_check').all();
    const sound = rows.length === 1 && rows[0]?.['quick_check'] === 'ok';
    record(sound ? identity : DAMAGED + identity);
    return sound;
  } catch (err) {
    if (identity !== undefined && isDamage(err)) record(DAMAGED + identity);
    return false;
  } finally {
    db?.close();
  }
}

/** Group a backup directory's files into capped sets; other files belong to none. */
function backupSets(names: readonly string[]): Map<string, BackupSet> {
  const sets = new Map<string, BackupSet>();
  const add = (key: string, stamp: string, kind: string, file: SetFile): void => {
    let set = sets.get(key);
    if (set === undefined) {
      set = { key, stamp, kind, files: [], bytes: 0 };
      sets.set(key, set);
    }
    set.files.push(file);
  };
  for (const name of names) {
    const vacuum = /^([a-z][a-z0-9_]*)-(\d{8}-\d{6})\.db$/.exec(name);
    if (vacuum && VACUUM_PREFIXES.has(vacuum[1] ?? '')) {
      add(`vacuum-${vacuum[2]}`, vacuum[2] ?? '', 'vacuum', {
        name,
        role: roleOf('vacuum', vacuum[1] ?? ''),
      });
      continue;
    }
    const typed = /^(.+)\.(snapshot|migration)-(\d{8}-\d{6})$/.exec(name);
    if (typed && CAPPED_TYPES.has(typed[2] ?? '')) {
      add(`${typed[2]}-${typed[3]}`, typed[3] ?? '', typed[2] ?? '', {
        name,
        role: roleOf(typed[2] ?? '', typed[1] ?? ''),
      });
      continue;
    }
    const meta = /^(snapshot|migration)-(\d{8}-\d{6})\.meta\.json$/.exec(name);
    if (meta) add(`${meta[1]}-${meta[2]}`, meta[2] ?? '', meta[1] ?? '', { name, role: null });
  }
  return sets;
}

/**
 * Plan, and unless `dryRun` apply, the byte cap on `.cleo/backups/sqlite`
 * (T14278): one policy over every snapshot family in the directory
 * (session-end `tasks-*`, `backup add` `*.snapshot-*`, and the store's own
 * `*.migration-*` snapshots, which join the rotation here).
 *
 * Coverage is proven per store role (the 2026-10-19 lesson: a newer snapshot
 * of one store never covers another store's only copy). A set may go only
 * when, for EVERY store role it holds (the project `cleo.db`, `brain`,
 * `conduit`, the blob manifest, the attachments index, each JSON copy …), a
 * strictly newer copy of that same role exists and verifies, or the set's
 * copy of it is empty (zero bytes, or a database with no schema object:
 * nothing to lose; recorded as {@link EMPTY_COPY}). So the newest
 * verified copy of every role is never removed. Project-store recovery rows must
 * also be present in live before their snapshot can go. Also never removed: a pinned
 * backup (T12535), a pre-collapse snapshot a twin-collapse marker references,
 * any migration set while the markers cannot be read, what
 * {@link readHeldBackups} holds, a rollback point a
 * receipt under `.cleo/audit/` names ({@link readReceiptReferences}), and
 * every set while a receipt cannot be read. Oldest sets go
 * first, only while the directory is over the cap; each removal is appended
 * to `<backupDir>/rotation.jsonl` with its covering file per role. Backups
 * somebody keeps do not count toward the cap; `cleo doctor` shows their size.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @param maxBytes - The cap.
 * @param opts - `dryRun` plans only; `probe` overrides {@link probeSnapshot} (tests).
 * @returns The removals (planned or done) and the sets kept over the cap, with reasons.
 * @task T14278
 */
export function enforceBackupByteCap(
  backupDir: string,
  maxBytes: number,
  opts: { dryRun?: boolean; probe?: (path: string) => 'ok' | 'empty' | 'bad' } = {},
): ByteCapResult {
  const dryRun = opts.dryRun === true;
  const probe = opts.probe ?? probeSnapshot;
  const probed = new Map<string, 'ok' | 'empty' | 'bad'>();
  const state = (name: string): 'ok' | 'empty' | 'bad' => {
    let result = probed.get(name);
    if (result === undefined) {
      result = probe(join(backupDir, name));
      probed.set(name, result);
    }
    return result;
  };
  // Before a set goes, the copy that covers it must hold readable content (T16331).
  const opens = (name: string): boolean =>
    state(name) === 'ok' &&
    (opts.probe !== undefined || !/\.db(\.|-|$)/.test(name) || copyVerified(join(backupDir, name)));
  // Sorted: readdir order differs by filesystem, and the plan must not.
  const names = readdirSync(backupDir)
    .filter((n) => !isUnfinishedCopy(n))
    .sort();
  const size = (name: string): number => {
    try {
      return lstatSync(join(backupDir, name)).size;
    } catch {
      return 0;
    }
  };
  const sets = backupSets(names);
  // What somebody keeps takes no room of the normal history (T16713).
  const keptNames = new Set([...keptBackupFiles(backupDir).values()].flat());
  let total = 0;
  for (const name of names) if (!keptNames.has(name)) total += size(name);
  for (const set of sets.values()) set.bytes = set.files.reduce((n, f) => n + size(f.name), 0);
  const totalBefore = total;
  const removed: ByteCapRemoval[] = [];
  const kept: ByteCapKept[] = [];
  const finish = (): ByteCapResult => ({
    maxBytes,
    totalBefore,
    totalAfter: total,
    removed,
    kept,
    overCap: total > maxBytes,
    dryRun,
  });
  if (total <= maxBytes) return finish();

  // Every copy of each role, newest first.
  const copiesOf = new Map<string, Array<{ name: string; stamp: string }>>();
  for (const set of sets.values()) {
    for (const f of set.files) {
      if (f.role === null) continue;
      const list = copiesOf.get(f.role) ?? [];
      list.push({ name: f.name, stamp: set.stamp });
      copiesOf.set(f.role, list);
    }
  }
  for (const list of copiesOf.values()) list.sort((a, b) => (a.stamp < b.stamp ? 1 : -1));

  const markers = readMarkerSnapshots(backupDir);
  const markersUnreadable = markers.error !== null || markers.unreadable.length > 0;
  const lookFor = new Set<string>();
  for (const set of sets.values()) {
    if (set.kind !== 'vacuum') lookFor.add(set.key);
    for (const f of set.files) lookFor.add(f.name);
  }
  const receipts = readReceiptReferences(backupDir, lookFor);
  const held = readHeldBackups(backupDir);
  const oldestFirst = [...sets.values()].sort((a, b) => (a.stamp < b.stamp ? -1 : 1));
  for (const set of oldestFirst) {
    if (total <= maxBytes) break;
    const keep = (reason: string) => kept.push({ set: set.key, bytes: set.bytes, reason });
    if (set.kind === PRE_COLLAPSE_BACKUP_TYPE && markersUnreadable) {
      keep('twin-collapse markers unreadable: every migration set is kept');
      continue;
    }
    if (receipts.error !== null) {
      keep(`receipts unreadable (${receipts.error}): every set is kept`);
      continue;
    }
    const ref =
      receipts.refs.get(set.key) ??
      set.files.map((f) => receipts.refs.get(f.name)).find((r) => r !== undefined);
    if (ref !== undefined) {
      keep(`referenced by ${ref}`);
      continue;
    }
    const marked = set.files.find((f) => markers.names.has(f.name));
    if (marked) {
      keep(`a twin-collapse marker references ${marked.name}`);
      continue;
    }
    if (
      set.kind !== 'vacuum' &&
      set.files.some((f) => isPinnedBackup(backupDir, f.name, set.kind))
    ) {
      keep('pinned');
      continue;
    }
    const why = held.reason(set.kind === 'vacuum' ? `session-end-${set.stamp}` : set.key);
    if (why !== null) {
      keep(why);
      continue;
    }
    const recovery = set.files
      .filter((f) => f.role === 'cleo.db' && state(f.name) !== 'empty')
      .map((f) =>
        snapshotRecoveryReason(join(backupDir, '..', '..', 'cleo.db'), join(backupDir, f.name)),
      )
      .find((reason) => reason !== undefined);
    if (recovery) {
      keep(recovery);
      continue;
    }
    const coveredBy: Record<string, string> = {};
    let uncovered: string | null = null;
    for (const f of set.files) {
      if (f.role === null) continue;
      // An empty copy (a run whose source was empty) holds nothing to lose.
      if (state(f.name) === 'empty') {
        coveredBy[f.role] = EMPTY_COPY;
        continue;
      }
      const cover = (copiesOf.get(f.role) ?? []).find((c) => c.stamp > set.stamp && opens(c.name));
      if (cover === undefined) {
        uncovered = f.role;
        break;
      }
      coveredBy[f.role] = cover.name;
    }
    if (uncovered !== null) {
      keep(`no newer verified snapshot of ${uncovered}`);
      continue;
    }
    const last = set.files.map((f) => held.lastContent(f.name)).find((why) => why !== null);
    if (last !== undefined) {
      keep(last);
      // Like a backup somebody keeps, it takes no room of the normal history.
      total -= set.bytes;
      continue;
    }
    if (Object.keys(coveredBy).length === 0) {
      keep('holds no store copy (sidecars only)');
      continue;
    }
    let freed = 0;
    for (const f of set.files) {
      const bytes = size(f.name);
      if (dryRun) {
        freed += bytes;
        continue;
      }
      try {
        unlinkSync(join(backupDir, f.name));
        freed += bytes;
      } catch {
        // vanished or locked: counted as kept
      }
    }
    total -= freed;
    const removal: ByteCapRemoval = {
      set: set.key,
      files: set.files.map((f) => f.name),
      bytes: freed,
      coveredBy,
    };
    removed.push(removal);
    if (!dryRun) {
      try {
        appendFileSync(
          join(backupDir, 'rotation.jsonl'),
          `${JSON.stringify({ at: new Date().toISOString(), reason: 'byte-cap', maxBytes, ...removal })}\n`,
        );
      } catch {
        // the result still names it
      }
    }
  }
  if (total > maxBytes && !dryRun) {
    getLogger('backup-rotation').warn(
      { backupDir, total, maxBytes, kept: kept.length },
      'backups over the byte cap: nothing more is provably redundant',
    );
  }
  return finish();
}

/** The `backup` section of the project's `.cleo/config.json`; empty when it cannot be read. */
function backupConfig(backupDir: string): { maxBytes?: unknown; autoMinAgeMinutes?: unknown } {
  try {
    const config = JSON.parse(
      readFileSync(join(backupDir, '..', '..', 'config.json'), 'utf-8'),
    ) as { backup?: { maxBytes?: unknown; autoMinAgeMinutes?: unknown } };
    return config.backup ?? {};
  } catch {
    return {};
  }
}

/** The default `backup.autoMinAgeMinutes`: one hour. */
export const DEFAULT_AUTO_BACKUP_MIN_AGE_MINUTES = 60;

/**
 * How old the newest verified copy must be before an AUTOMATIC snapshot
 * (session end, after a write) makes another one: `backup.autoMinAgeMinutes`
 * from the project's `.cleo/config.json`, else
 * {@link DEFAULT_AUTO_BACKUP_MIN_AGE_MINUTES}. `0` turns the rule off. Copies
 * before a risky step and copies made by hand never consult it.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @returns The minimum age in milliseconds.
 * @task T16331
 */
export function resolveAutoBackupMinAgeMs(backupDir: string): number {
  const configured = backupConfig(backupDir).autoMinAgeMinutes;
  const minutes =
    typeof configured === 'number' && configured >= 0
      ? configured
      : DEFAULT_AUTO_BACKUP_MIN_AGE_MINUTES;
  return minutes * 60_000;
}

/** A copy CLEO made by itself: `<prefix>-<stamp>.db` or a migration copy. */
const AUTOMATIC_COPY_RE =
  /^(?:[a-z][a-z0-9_-]*-\d{8}-\d{6}\.db|.+\.migration-\d{8}-\d{6}(?:-\d+)?)$/;

/**
 * Count and size of the copies CLEO made by itself in a backup directory
 * (session end, after a write, before a risky step); `cleo backup add` copies
 * are not counted.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @returns The number of files and their total size; zeros when there is no directory.
 * @task T16331
 */
export function automaticCopyUsage(backupDir: string): { files: number; bytes: number } {
  const usage = { files: 0, bytes: 0 };
  if (!existsSync(backupDir)) return usage;
  for (const name of readdirSync(backupDir)) {
    if (!AUTOMATIC_COPY_RE.test(name)) continue;
    try {
      usage.bytes += statSync(join(backupDir, name)).size;
      usage.files += 1;
    } catch {
      // rotated away meanwhile
    }
  }
  return usage;
}

/**
 * The byte cap for a backup directory (T14278): `backup.maxBytes` from the
 * project's `.cleo/config.json`, else {@link DEFAULT_BACKUP_MAX_BYTES_FACTOR}
 * times the live store's size; `null` when neither can be read.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @returns The cap in bytes, or `null`.
 * @task T14278
 */
export function resolveBackupMaxBytes(backupDir: string): number | null {
  const cleoDir = join(backupDir, '..', '..');
  const configured = backupConfig(backupDir).maxBytes;
  if (typeof configured === 'number' && configured > 0) return configured;
  try {
    const maxBytes = DEFAULT_BACKUP_MAX_BYTES_FACTOR * statSync(join(cleoDir, 'cleo.db')).size;
    return maxBytes > 0 ? maxBytes : null;
  } catch {
    return null;
  }
}

/**
 * Apply the byte cap after a snapshot (T14278), or plan it (`dryRun`, what
 * `cleo backup list --rotation` prints). Synchronous, so every snapshot writer
 * (the migration snapshot included) runs it right after writing. Non-fatal:
 * any failure leaves every backup in place.
 *
 * @param backupDir - `<root>/.cleo/backups/sqlite`.
 * @param opts - `dryRun` plans only.
 * @returns The cap's outcome, or `null` when it could not run.
 * @task T14278
 */
export function applyBackupByteCap(
  backupDir: string,
  opts: { dryRun?: boolean } = {},
): ByteCapResult | null {
  try {
    const maxBytes = resolveBackupMaxBytes(backupDir);
    if (maxBytes === null) return null;
    return enforceBackupByteCap(backupDir, maxBytes, { dryRun: opts.dryRun === true });
  } catch {
    return null;
  }
}
