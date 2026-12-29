/**
 * Back up and restore the docs byte surfaces (T13704): the content a project
 * store backup alone cannot serve `docs fetch` from.
 *
 *   - `.cleo/blobs/manifest.db` (blob-store metadata) and
 *     `.cleo/blobs/blobs/<sha256>` (the bytes);
 *   - `.cleo/attachments/index.db` and the legacy byte tree under
 *     `.cleo/attachments/` (`sha256/<2>/<62><ext>`, `keep/...`),
 *   - the Docs logs and modernization journals needed to reconstruct pre-adoption history (T16420).
 *
 * The two databases are snapshotted per backup with `VACUUM INTO`, checked
 * with `PRAGMA integrity_check`, and stored as flat `<label>.<backupId>`
 * payloads beside the store snapshot. The byte files go into ONE shared
 * content-addressed pool, `.cleo/backups/blobs/<sha256>`, written once and
 * shared by every backup (T13710: a real store holds ~10k files, so per-backup
 * copies made rotation delete the backups themselves). Each backup lists what
 * it references in a `docs-bytes.json.<backupId>` sidecar; rotation removes a
 * whole backup, sidecar included, and {@link sweepDocsBytePool} then unlinks
 * only pool files no surviving sidecar references.
 *
 * Restore verifies every byte before placing it: each pool file must hash to
 * its recorded sha256, each database snapshot must match its recorded sha256
 * and pass `integrity_check` on the staged copy that is then renamed into
 * place. Anything that fails is listed; a restore with failures is partial,
 * never clean (T13709).
 *
 * Synchronous on purpose: callers hold no async lock across it, and the pool
 * lock is a {@link withLockSync} lock whose stale age covers a full pass.
 *
 * @module store/docs-bytes-backup
 * @task T13704
 * @task T13708
 * @task T13709
 * @task T13710
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { StoreRestoreDocsBytes } from '@cleocode/contracts';
import { z } from 'zod';
import {
  DOCS_DUPLICATE_LOG,
  DOCS_MUTATION_LOG,
  DOCS_PRUNE_LOG,
  DOCS_REPAIR_LOG,
  DOCS_REVISION_LOG,
} from '../docs/audit-paths.js';
import { getLogger } from '../logger.js';
import { type BackupSidecar, isBackupSidecar } from './backup-sidecar.js';
import { withLockSync } from './lock.js';
import { integrityCheck, vacuumSnapshot } from './portable-bundle-scan.js';
import { storeOpenElsewhere } from './writer-lease.js';

/** Label of the per-backup sidecar listing the docs bytes it references (`<label>.<backupId>`). */
export const DOCS_BYTES_SIDECAR_LABEL = 'docs-bytes.json';

/** The docs databases, snapshotted per backup as `<label>.<backupId>`. Paths relative to `.cleo/`. */
const DOCS_DBS = [
  { label: 'blobs.manifest.db', path: 'blobs/manifest.db' },
  { label: 'attachments.index.db', path: 'attachments/index.db' },
] as const;

/** The byte trees pooled by content address. Paths relative to `.cleo/`. */
const DOCS_BYTE_TREES = ['blobs/blobs', 'attachments'] as const;

// The rest of audit/ includes a device-local secret. Never walk it.
const HISTORY_LOGS = [
  DOCS_MUTATION_LOG,
  DOCS_REVISION_LOG,
  DOCS_PRUNE_LOG,
  DOCS_REPAIR_LOG,
  DOCS_DUPLICATE_LOG,
];

function isHistoryPath(rel: string): boolean {
  return (
    HISTORY_LOGS.includes(rel) ||
    (rel.startsWith('modernize/') &&
      !rel.includes('\\') &&
      !rel.includes(':') &&
      !rel.includes('\0') &&
      rel
        .split('/')
        .every(
          (part) =>
            part !== '' &&
            part !== '.' &&
            part !== '..' &&
            !part.endsWith(' ') &&
            !part.endsWith('.'),
        ))
  );
}

/** SQLite sidecars of a live database: never copied as bytes. */
const DB_SIDECARS = ['-wal', '-shm', '-journal'] as const;

/** A full pass over ~10k files blocks for seconds; the pool lock is never taken as stale before this. */
const POOL_LOCK_STALE_MS = 10 * 60_000;

const sha256Hex = /^[0-9a-f]{64}$/;

const sidecarSchema = z.object({
  version: z.literal(1),
  absentHistoryLogs: z.array(z.string().refine((path) => HISTORY_LOGS.includes(path))).optional(),
  dbs: z.array(
    z.object({ label: z.string(), path: z.string(), sha256: z.string().regex(sha256Hex) }),
  ),
  files: z.array(z.object({ path: z.string(), sha256: z.string().regex(sha256Hex) })),
});

/** The `docs-bytes.json.<backupId>` sidecar: what one backup references. */
type DocsBytesSidecar = z.infer<typeof sidecarSchema>;

/** What {@link backupDocsBytes} captured. */
export interface DocsBytesBackupSummary {
  /** Database labels snapshotted and verified (`blobs.manifest.db`, `attachments.index.db`). */
  readonly dbs: readonly string[];
  /** Byte files referenced from the pool. */
  readonly files: number;
  /** Byte files newly written to the pool (the rest were already there). */
  readonly pooled: number;
  /** What could not be captured. */
  readonly skipped: readonly string[];
}

/** The shared byte pool of a backup directory (`.cleo/backups/sqlite` -> `.cleo/backups/blobs`). */
export function docsBytePoolDir(backupDir: string): string {
  return join(dirname(backupDir), 'blobs');
}

function sha256OfFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * The sha256 a byte file's path claims, or `null` when the path is not
 * content-addressed: `blobs/blobs/<sha>`, or `attachments/{sha256,keep}/<2>/<62>[.ext]`.
 */
function contentAddress(rel: string): string | null {
  const parts = rel.split('/');
  if ((parts[0] === 'blobs' || parts[0] === 'modernize') && parts.length === 3) {
    return sha256Hex.test(parts[2] ?? '') ? (parts[2] ?? null) : null;
  }
  if (parts[0] !== 'attachments' || parts.length !== 4) return null;
  if (parts[1] !== 'sha256' && parts[1] !== 'keep') return null;
  const name = parts[3] ?? '';
  const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
  const sha = `${parts[2]}${stem}`;
  return sha256Hex.test(sha) ? sha : null;
}

/** Every regular file under `dir`, as paths relative to `cleoDir` with `/` separators. */
function walkFiles(cleoDir: string, dir: string, out: string[], rejected: string[]): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory()) {
    rejected.push(`${dir.slice(cleoDir.length + 1)}: unsafe directory`);
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(cleoDir, abs, out, rejected);
    else if (entry.isFile() && !entry.name.includes('\\')) {
      const rel = abs
        .slice(cleoDir.length + 1)
        .split('\\')
        .join('/');
      if (rel.startsWith('modernize/') && !isHistoryPath(rel))
        rejected.push('modernize: unsupported history path');
      else out.push(rel);
    } else rejected.push(`${abs.slice(cleoDir.length + 1)}: unsafe byte entry`);
  }
}

/** Whether `rel` is one of the docs databases or a sidecar of one (snapshotted, never copied raw). */
function isDocsDbFile(rel: string): boolean {
  return DOCS_DBS.some(
    (db) => rel === db.path || DB_SIDECARS.some((suffix) => rel === `${db.path}${suffix}`),
  );
}

/** Read one optional log once. Do not follow a redirect to a secret or pool changing bytes. */
function readHistory(cleoDir: string, rel: string): Buffer | undefined {
  let path = cleoDir;
  for (const part of rel.split('/').slice(0, -1)) {
    path = join(path, part);
    const dir = lstatSync(path, { throwIfNoEntry: false });
    if (!dir) return;
    // @sync-invariant none:local-only reject links in a local history path
    if (!dir.isDirectory()) throw new Error('unsafe history directory');
  }
  path = join(cleoDir, rel);
  // Revision squashing rewrites the previous line, so an old byte prefix is not a snapshot.
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) return;
    // @sync-invariant none:local-only refuse links and special files
    if (!file.isFile() || file.nlink !== 1) throw new Error('unsafe history file');
    const fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const bytes = readFileSync(fd);
      const end = fstatSync(fd);
      if (
        end.dev !== file.dev ||
        end.ino !== file.ino ||
        end.nlink !== 1 ||
        end.size !== bytes.length ||
        file.size !== end.size ||
        file.ctimeMs !== end.ctimeMs
      ) {
        continue;
      }
      return bytes;
    } finally {
      closeSync(fd);
    }
  }
  // @sync-invariant none:local-only an unstable capture cannot prove recovery
  throw new Error('history changed during three capture attempts');
}

/** Check history before swapping the project database, including on a dry run. */
export function docsHistoryFailures(backupDir: string, backupId: string): string[] {
  const sidecar = readSidecarFile(join(backupDir, `${DOCS_BYTES_SIDECAR_LABEL}.${backupId}`));
  const failures: string[] = [];
  for (const file of sidecar?.files ?? []) {
    if (!isHistoryPath(file.path)) continue;
    try {
      const address = contentAddress(file.path);
      if (
        (address !== null && address !== file.sha256) ||
        sha256OfFile(join(docsBytePoolDir(backupDir), file.sha256)) !== file.sha256
      ) {
        failures.push(`${file.path}: sha256 mismatch`);
      }
    } catch {
      failures.push(`${file.path}: missing or unsafe history`);
    }
  }
  return failures;
}

/** Copy `from` to a private name beside `to`, then rename it into place. */
function copyAtomic(from: string | Buffer, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.tmp-${process.pid}-${Date.now()}`;
  try {
    if (typeof from === 'string') copyFileSync(from, tmp, constants.COPYFILE_EXCL);
    else writeFileSync(tmp, from, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, to);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function withPoolLock<T>(backupDir: string, fn: () => T): T {
  const pool = docsBytePoolDir(backupDir);
  mkdirSync(pool, { recursive: true });
  return withLockSync(pool, fn, {
    waitMs: 60_000,
    stale: POOL_LOCK_STALE_MS,
    label: 'the backup blob pool',
  });
}

/**
 * Snapshot the docs byte surfaces of `cleoDir` into backup `backupId` (T13704):
 * VACUUM INTO + integrity_check for each docs database, every byte file into
 * the shared pool (written once), and the `docs-bytes.json.<backupId>`
 * sidecar listing what the backup references. Best effort per file: what
 * fails is reported in `skipped`, never silently dropped.
 *
 * @param cleoDir - The project's `.cleo/` directory.
 * @param backupDir - `.cleo/backups/sqlite`.
 * @param backupId - The backup the snapshot belongs to.
 * @returns What was captured, or `null` when there are no docs byte surfaces.
 */
export function backupDocsBytes(
  cleoDir: string,
  backupDir: string,
  backupId: string,
): DocsBytesBackupSummary | null {
  if (
    !existsSync(join(cleoDir, 'blobs')) &&
    !existsSync(join(cleoDir, 'attachments')) &&
    !lstatSync(join(cleoDir, 'modernize'), { throwIfNoEntry: false }) &&
    !lstatSync(join(cleoDir, 'audit'), { throwIfNoEntry: false })
  )
    return null;
  return withPoolLock(backupDir, () => {
    const pool = docsBytePoolDir(backupDir);
    const skipped: string[] = [];
    const sidecar: DocsBytesSidecar = { version: 1, dbs: [], files: [] };

    for (const db of DOCS_DBS) {
      const src = join(cleoDir, db.path);
      if (!existsSync(src)) continue;
      const dest = join(backupDir, `${db.label}.${backupId}`);
      const tmp = `${dest}.tmp`;
      try {
        rmSync(tmp, { force: true });
        vacuumSnapshot(src, tmp);
        const integrity = integrityCheck(tmp);
        // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
        if (integrity !== 'ok') throw new Error(`integrity_check: ${integrity}`);
        const sha256 = sha256OfFile(tmp);
        renameSync(tmp, dest);
        sidecar.dbs.push({ label: db.label, path: db.path, sha256 });
      } catch (err) {
        rmSync(tmp, { force: true });
        skipped.push(`${db.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const files: string[] = [...HISTORY_LOGS];
    const absentHistoryLogs: string[] = [];
    walkFiles(cleoDir, join(cleoDir, 'modernize'), files, skipped);
    for (const tree of DOCS_BYTE_TREES) walkFiles(cleoDir, join(cleoDir, tree), files, skipped);
    let pooled = 0;
    for (const rel of files) {
      if (isDocsDbFile(rel)) continue;
      try {
        // A content-addressed name already in the pool was verified when it
        // was written: reference it without reading the live file again.
        const claimed = contentAddress(rel);
        const history = isHistoryPath(rel);
        if (!history && claimed !== null && existsSync(join(pool, claimed))) {
          sidecar.files.push({ path: rel, sha256: claimed });
          continue;
        }
        const abs = join(cleoDir, rel);
        const bytes = history ? readHistory(cleoDir, rel) : undefined;
        if (history && !bytes) {
          if (rel.startsWith('modernize/')) skipped.push(`${rel}: history file disappeared`);
          else absentHistoryLogs.push(rel);
          continue;
        }
        const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : sha256OfFile(abs);
        if (history && claimed !== null && claimed !== sha256) {
          skipped.push(`${rel}: sha256 mismatch`);
          continue;
        }
        const dest = join(pool, sha256);
        if (!existsSync(dest) || (history && sha256OfFile(dest) !== sha256)) {
          copyAtomic(bytes ?? abs, dest);
          pooled++;
        }
        sidecar.files.push({ path: rel, sha256 });
      } catch (err) {
        skipped.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (sidecar.dbs.length === 0 && sidecar.files.length === 0 && skipped.length === 0) return null;
    if (absentHistoryLogs.length) sidecar.absentHistoryLogs = absentHistoryLogs;
    const dest = join(backupDir, `${DOCS_BYTES_SIDECAR_LABEL}.${backupId}`);
    const tmp = `${dest}.tmp`;
    writeFileSync(tmp, JSON.stringify(sidecar));
    renameSync(tmp, dest);
    if (skipped.length > 0) {
      getLogger('backup').warn({ backupId, skipped }, 'docs byte surfaces partly captured');
    }
    return {
      dbs: sidecar.dbs.map((d) => d.label),
      files: sidecar.files.length,
      pooled,
      skipped,
    };
  });
}

/**
 * Unlink every pool file that no `docs-bytes.json.<backupId>` sidecar left in
 * `backupDir` references (T13710); run after rotation. When any sidecar
 * cannot be read, what it references is unknown, so nothing is removed.
 *
 * @param backupDir - `.cleo/backups/sqlite`.
 * @returns The pool files removed.
 */
export function sweepDocsBytePool(backupDir: string): string[] {
  const pool = docsBytePoolDir(backupDir);
  if (!existsSync(pool)) return [];
  return withPoolLock(backupDir, () => {
    const referenced = new Set<string>();
    for (const name of readdirSync(backupDir)) {
      if (!name.startsWith(`${DOCS_BYTES_SIDECAR_LABEL}.`) || name.endsWith('.tmp')) continue;
      const sidecar = readSidecarFile(join(backupDir, name));
      if (sidecar === null) {
        getLogger('backup').warn({ sidecar: name }, 'unreadable docs-bytes sidecar: pool kept');
        return [];
      }
      for (const f of sidecar.files) referenced.add(f.sha256);
    }
    const removed: string[] = [];
    for (const name of readdirSync(pool)) {
      if (referenced.has(name) || !sha256Hex.test(name)) continue;
      try {
        unlinkSync(join(pool, name));
        removed.push(name);
      } catch {
        // non-fatal: an unreferenced pool file only costs space
      }
    }
    return removed;
  });
}

function readSidecarFile(path: string): DocsBytesSidecar | null {
  try {
    const parsed = sidecarSchema.safeParse(JSON.parse(readFileSync(path, 'utf-8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Whether backup `backupId` carries docs byte surfaces (a `docs-bytes.json` sidecar).
 *
 * @param backupDir - `.cleo/backups/sqlite`.
 * @param backupId - The backup.
 */
export function hasDocsBytes(backupDir: string, backupId: string): boolean {
  return existsSync(join(backupDir, `${DOCS_BYTES_SIDECAR_LABEL}.${backupId}`));
}

/**
 * The live docs databases another connection holds open (a restore over
 * them would be lost to that connection's writes).
 *
 * @param cleoDir - The project's `.cleo/` directory.
 * @returns Absolute paths of the busy databases.
 */
export function docsDbsOpenElsewhere(cleoDir: string): string[] {
  return DOCS_DBS.map((db) => join(cleoDir, db.path)).filter((p) => storeOpenElsewhere(p));
}

/**
 * Restore the docs byte surfaces of backup `backupId` into `cleoDir`, placing
 * only verified bytes (T13708, T13709). Each database snapshot must match its
 * recorded sha256 and pass `integrity_check` on the staged copy, and its live
 * file must not be open elsewhere; each pool file must hash to its recorded
 * sha256. Failures are listed in `failed`, and `complete` is `false` when
 * there are any.
 *
 * @param cleoDir - The project's `.cleo/` directory.
 * @param backupDir - `.cleo/backups/sqlite`.
 * @param backupId - The backup to restore from.
 * @returns What was placed and what failed, or `null` when the backup holds no docs bytes.
 */
export function restoreDocsBytes(
  cleoDir: string,
  backupDir: string,
  backupId: string,
): StoreRestoreDocsBytes | null {
  const sidecarPath = join(backupDir, `${DOCS_BYTES_SIDECAR_LABEL}.${backupId}`);
  if (!existsSync(sidecarPath)) return null;
  const sidecar = readSidecarFile(sidecarPath);
  if (sidecar === null) {
    return {
      complete: false,
      dbsRestored: [],
      filesRestored: 0,
      failed: [`${DOCS_BYTES_SIDECAR_LABEL}.${backupId}: unreadable sidecar`],
    };
  }
  const dbsRestored: string[] = [];
  const failed: string[] = [];

  for (const db of sidecar.dbs) {
    // The sidecar is data read from disk: a db entry must name a known docs
    // database exactly, or it could replace cleo.db or escape `.cleo/`.
    if (!DOCS_DBS.some((known) => known.label === db.label && known.path === db.path)) {
      failed.push(`${db.path}: not a docs database (${db.label})`);
      continue;
    }
    const dest = join(cleoDir, db.path);
    const staged = `${dest}.restore-${process.pid}-${Date.now()}`;
    try {
      const from = join(backupDir, `${db.label}.${backupId}`);
      // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
      if (!existsSync(from)) throw new Error('snapshot missing from the backup');
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(from, staged);
      // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
      if (sha256OfFile(staged) !== db.sha256) throw new Error('sha256 mismatch');
      const integrity = integrityCheck(staged);
      // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
      if (integrity !== 'ok') throw new Error(`integrity_check: ${integrity}`);
      // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
      if (storeOpenElsewhere(dest)) throw new Error('open in another process');
      for (const suffix of DB_SIDECARS) rmSync(`${dest}${suffix}`, { force: true });
      renameSync(staged, dest);
      dbsRestored.push(db.path);
    } catch (err) {
      failed.push(`${db.path}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      for (const p of [staged, ...DB_SIDECARS.map((s) => `${staged}${s}`)]) {
        rmSync(p, { force: true });
      }
    }
  }

  const pool = docsBytePoolDir(backupDir);
  let filesRestored = 0;
  let auditNotice: string | undefined;
  const historyCopies: Record<string, string> = {};
  for (const file of sidecar.files) {
    // Restrict audit history to exact file names. The checkpoint key stays local.
    const history = isHistoryPath(file.path);
    const inTree =
      (file.path.startsWith('blobs/blobs/') || file.path.startsWith('attachments/')) &&
      !file.path.includes('\\') &&
      !isAbsolute(file.path) &&
      !file.path.split('/').includes('..') &&
      !isDocsDbFile(file.path);
    if (!inTree && !history) {
      failed.push(`${file.path}: not a docs byte path`);
      continue;
    }
    const dest = join(cleoDir, file.path);
    let staged: string | undefined;
    try {
      const from = join(pool, file.sha256);
      // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
      if (!existsSync(from)) throw new Error('missing from the backup pool');
      const existing = history ? readHistory(cleoDir, file.path) : undefined;
      if (history && contentAddress(file.path) && contentAddress(file.path) !== file.sha256) {
        // @sync-invariant none:local-only modernize undo bodies are addressed by digest
        throw new Error('history address mismatch');
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = `${dest}.restore-${process.pid}-${Date.now()}`;
      copyFileSync(from, tmp, constants.COPYFILE_EXCL);
      staged = tmp;
      // @sync-invariant none:local-only caught below and listed; a local backup/restore file, no synced row
      if (sha256OfFile(staged) !== file.sha256) throw new Error('sha256 mismatch');
      if (history) {
        // A restore never rewinds audit evidence on a live project.
        if (existing && createHash('sha256').update(existing).digest('hex') !== file.sha256) {
          const copy = file.path + '.restored-' + backupId;
          const previous = readHistory(cleoDir, copy);
          if (previous && createHash('sha256').update(previous).digest('hex') !== file.sha256) {
            // @sync-invariant none:local-only preserve both the local file and an existing recovery copy
            throw new Error('different recovery copy already exists');
          }
          if (!previous) copyFileSync(staged, join(cleoDir, copy), constants.COPYFILE_EXCL);
          historyCopies[file.path] = copy;
        } else if (!existing) copyFileSync(staged, dest, constants.COPYFILE_EXCL);
        if (file.path === DOCS_MUTATION_LOG) {
          auditNotice =
            'Docs audit log is readable. Checkpoint signatures have not been verified. Another machine cannot verify them without the original device key, which is excluded from backups.';
        }
      } else renameSync(staged, dest);
      filesRestored++;
    } catch (err) {
      failed.push(`${file.path}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (staged) rmSync(staged, { force: true });
    }
  }

  return {
    complete: failed.length === 0,
    dbsRestored,
    filesRestored,
    failed,
    ...(auditNotice && { auditNotice }),
    ...(Object.keys(historyCopies).length > 0 && { historyCopies }),
    ...(sidecar.absentHistoryLogs && { absentHistoryLogs: sidecar.absentHistoryLogs }),
  };
}

/**
 * Labels of the docs databases that exist live under `cleoDir`: a safety
 * copy of them must hold each of these before anything replaces them.
 *
 * @param cleoDir - The project's `.cleo/` directory.
 * @returns The live database labels (`blobs.manifest.db`, `attachments.index.db`).
 */
export function liveDocsDbLabels(cleoDir: string): string[] {
  return DOCS_DBS.filter((db) => existsSync(join(cleoDir, db.path))).map((db) => db.label);
}

/** What `createBackup` records of the docs capture in `<backupId>.meta.json`. */
export interface DocsBytesMeta {
  /** Database labels captured. */
  readonly dbs?: readonly string[];
  /** Byte files referenced. */
  readonly files?: number;
  /** What could not be captured. */
  readonly skipped?: readonly string[];
  /** Why the capture failed as a whole. */
  readonly error?: string;
}

const metaSchema = z.object({
  captureErrors: z.array(z.object({ target: z.string().min(1), error: z.string() })).optional(),
  docsBytes: z
    .object({
      dbs: z.array(z.string()).optional(),
      files: z.number().optional(),
      skipped: z.array(z.string()).optional(),
      error: z.string().optional(),
    })
    .optional(),
});

/** Validate the backup identity and capture record before restoring any files. */
export function readRestoreMetadata(
  backupDir: string,
  backupId: string,
): (BackupSidecar & z.infer<typeof metaSchema>) | null {
  try {
    const raw = JSON.parse(readFileSync(join(backupDir, `${backupId}.meta.json`), 'utf-8'));
    if (!isBackupSidecar(raw) || raw.backupId !== backupId) return null;
    const parsed = metaSchema.safeParse(raw);
    return parsed.success ? { ...raw, ...parsed.data } : null;
  } catch {
    return null;
  }
}

/**
 * Where backup `backupId` falls short of the docs capture its
 * `<backupId>.meta.json` records (T13709): a capture that failed or skipped
 * files, or a `docs-bytes.json` sidecar that is missing or lists fewer
 * databases or files than recorded. A backup whose meta records no docs
 * capture (older builds) yields nothing.
 *
 * @param backupDir - `.cleo/backups/sqlite`.
 * @param backupId - The backup.
 * @param metadata - The validated capture record, read on demand when omitted.
 * @returns One warning per shortfall.
 */
export function docsBytesMetaWarnings(
  backupDir: string,
  backupId: string,
  metadata = readRestoreMetadata(backupDir, backupId),
): string[] {
  const meta = metadata?.docsBytes;
  if (meta === undefined) return [];
  const warnings: string[] = [];
  if (meta.error !== undefined) warnings.push(`docs bytes were not captured: ${meta.error}`);
  for (const s of meta.skipped ?? []) warnings.push(`docs bytes were not captured: ${s}`);
  const recorded = (meta.dbs?.length ?? 0) + (meta.files ?? 0);
  if (recorded === 0) return warnings;
  const sidecarPath = join(backupDir, `${DOCS_BYTES_SIDECAR_LABEL}.${backupId}`);
  if (!existsSync(sidecarPath)) {
    warnings.push(
      `${DOCS_BYTES_SIDECAR_LABEL}.${backupId} is missing (the backup recorded docs bytes)`,
    );
    return warnings;
  }
  const sidecar = readSidecarFile(sidecarPath);
  // An unreadable sidecar is reported by restoreDocsBytes.
  if (sidecar === null) return warnings;
  const missingDbs = (meta.dbs ?? []).filter((l) => !sidecar.dbs.some((d) => d.label === l));
  if (missingDbs.length > 0 || sidecar.files.length < (meta.files ?? 0)) {
    warnings.push(
      `${DOCS_BYTES_SIDECAR_LABEL}.${backupId} is incomplete: ${sidecar.files.length}/${meta.files ?? 0} files${missingDbs.length > 0 ? `, missing ${missingDbs.join(', ')}` : ''}`,
    );
  }
  return warnings;
}
