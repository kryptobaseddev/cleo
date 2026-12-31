/**
 * `cleo doctor` store-size check (T14856).
 *
 * A project store grows mostly through session payloads: each ended session's
 * debrief and each handoff entry. axiom-app reached 3.1 GB with 1,253 session
 * rows carrying 1.5 GB of payloads before `cleo add` aborted. This check
 * names that state before it hurts and offers the reversible fix,
 * `cleo session archive`.
 *
 * The store is opened read-only (doctor never migrates or writes what it
 * inspects), and sizes come from `octet_length`, which reads record headers,
 * not payloads, so the check costs milliseconds on a multi-gigabyte store.
 *
 * @task T14856
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { formatBytes } from '@cleocode/utils';
import { getTableName } from 'drizzle-orm';
import { EVIDENCE_FOLDER, getCleoHome } from '../paths.js';
import { planSessionPayloadArchive } from '../sessions/session-payload-archive.js';
import {
  automaticCopyUsage,
  keptBackupUsage,
  resolveBackupMaxBytes,
} from '../store/backup-sidecar.js';
import { type CleoDbSnapshotHandle, openCleoDbSnapshot } from '../store/open-cleo-db.js';
import { measureDir } from '../store/portable-bundle-scan.js';
import * as schema from '../store/tasks-schema.js';
import type { DoctorCheck, HealthCheck } from './health.js';

/** Thresholds above which the store is reported as bloated. */
export interface StoreSizeThresholds {
  /** `cleo.db` file size, in bytes. @defaultValue 1 GiB */
  fileBytes: number;
  /** Session debrief + handoff + handoff-entry payload bytes. @defaultValue 256 MiB */
  sessionPayloadBytes: number;
}

/** Default {@link StoreSizeThresholds}. */
export const DEFAULT_STORE_SIZE_THRESHOLDS: StoreSizeThresholds = {
  fileBytes: 1024 ** 3,
  sessionPayloadBytes: 256 * 1024 ** 2,
};

const MB = 1024 * 1024;

/** The archive command doctor offers. */
export const STORE_ARCHIVE_FIX =
  'Run: cleo session archive (add --vacuum to shrink the file; undo with cleo session archive-restore <file>)';

/**
 * Report the project store's size, the size of its automatic copies (T16331) and whether session payloads should be archived.
 *
 * @param projectRoot - the project to check.
 * @param thresholds - overrides for {@link DEFAULT_STORE_SIZE_THRESHOLDS}.
 * @returns one doctor check, `store_size`.
 */
export async function checkStoreSize(
  projectRoot: string,
  thresholds: Partial<StoreSizeThresholds> = {},
): Promise<DoctorCheck> {
  const limits = { ...DEFAULT_STORE_SIZE_THRESHOLDS, ...thresholds };
  const dbPath = join(projectRoot, '.cleo', 'cleo.db');
  let fileBytes = 0;
  try {
    fileBytes = statSync(dbPath).size;
  } catch {
    return { check: 'store_size', status: 'ok', message: 'No cleo.db yet' };
  }
  let snapshot: CleoDbSnapshotHandle | undefined;
  try {
    snapshot = openCleoDbSnapshot(dbPath, { readOnly: true });
    const native = snapshot.db;
    const S = getTableName(schema.sessions);
    const H = getTableName(schema.sessionHandoffEntries);
    const sessions = native
      .prepare(
        `SELECT count(*) AS rows,
                coalesce(sum(octet_length(debrief_json)), 0) + coalesce(sum(octet_length(handoff_json)), 0) AS bytes
           FROM "${S}"`,
      )
      .get() as { rows: number; bytes: number };
    const entries = native
      .prepare(
        `SELECT count(*) AS rows, coalesce(sum(octet_length(handoff_json)), 0) AS bytes FROM "${H}"`,
      )
      .get() as { rows: number; bytes: number };
    const plan = planSessionPayloadArchive(native);
    const archivableBytes = plan.reduce((sum, c) => sum + Number(c.bytes), 0);
    const payloadBytes = Number(sessions.bytes) + Number(entries.bytes);
    const copies = automaticCopyUsage(join(projectRoot, '.cleo', 'backups', 'sqlite'));
    const details = {
      fileBytes,
      automaticCopies: copies.files,
      automaticCopyBytes: copies.bytes,
      sessionRows: Number(sessions.rows),
      sessionPayloadBytes: Number(sessions.bytes),
      handoffEntryRows: Number(entries.rows),
      handoffEntryBytes: Number(entries.bytes),
      archivableSessions: plan.length,
      archivableBytes,
    };
    const summary =
      `cleo.db ${mb(fileBytes)} MB; ${details.sessionRows} sessions and ${details.handoffEntryRows} ` +
      `handoff entries hold ${mb(payloadBytes)} MB of payloads; ` +
      `automatic copies: ${copies.files} (${mb(copies.bytes)} MB)`;
    const bloated = fileBytes > limits.fileBytes || payloadBytes > limits.sessionPayloadBytes;
    if (!bloated) return { check: 'store_size', status: 'ok', message: summary, details };
    if (plan.length === 0) {
      return {
        check: 'store_size',
        status: 'warning',
        message: `${summary}; no ended session is old enough to archive yet`,
        details,
        fix: 'Run: cleo session archive --older-than-days 7 --dry-run',
      };
    }
    return {
      check: 'store_size',
      status: 'warning',
      message:
        `${summary}; ${plan.length} old sessions (${mb(archivableBytes)} MB) can be archived ` +
        'to a file and restored later',
      details,
      fix: STORE_ARCHIVE_FIX,
    };
  } catch (err) {
    return {
      check: 'store_size',
      status: 'warning',
      message: `store size check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    snapshot?.close();
  }
}

/**
 * {@link checkStoreSize} as a `getSystemHealth` check (the default `cleo doctor`).
 *
 * @param projectRoot - the project to check.
 * @returns the `store_size` health check; the fix is folded into the message.
 */
export async function storeSizeHealthCheck(projectRoot: string): Promise<HealthCheck> {
  const check = await checkStoreSize(projectRoot);
  return {
    name: 'store_size',
    status: check.status === 'ok' ? 'pass' : check.status === 'error' ? 'fail' : 'warn',
    message: check.fix ? `${check.message}. ${check.fix}` : check.message,
    ...(check.details ? { details: check.details } : {}),
  };
}

/**
 * `cleo doctor` line on the backups somebody keeps (T16713). No rotation takes
 * them and they do not count toward its limit, so their size has to be seen here.
 *
 * @param backupDirs - The backup directories to count (project and global).
 * @param limitBytes - Size from which it warns; by default the rotation limit of each directory.
 * @returns The check, or `null` when nothing is kept.
 * @task T16713
 */
export function keptBackupsHealthCheck(
  backupDirs: readonly string[],
  limitBytes?: number,
): HealthCheck | null {
  const usage = backupDirs.map((dir) => ({
    dir,
    ...keptBackupUsage(dir),
    limit: limitBytes ?? resolveBackupMaxBytes(dir) ?? Number.POSITIVE_INFINITY,
  }));
  const sets = usage.reduce((sum, u) => sum + u.sets, 0);
  if (sets === 0) return null;
  const bytes = usage.reduce((sum, u) => sum + u.bytes, 0);
  const oldest = usage.flatMap((u) => u.oldest ?? []).sort()[0];
  const full = usage.filter((u) => u.bytes > u.limit);
  const day = oldest?.replace(/^(\d{4})(\d\d)(\d\d).*$/, '$1-$2-$3');
  return {
    name: 'kept_backups',
    status: full.length > 0 ? 'warn' : 'pass',
    message:
      `${sets} kept backup(s), ${mb(bytes)} MB${day === undefined ? '' : `, oldest from ${day}`}; no rotation removes them` +
      (full.length > 0
        ? `. More than the limit of the normal history in ${full.map((u) => u.dir).join(', ')}. ` +
          'See cleo backup list; give one back with cleo backup release <id> --reason "<why>"'
        : ''),
    details: { sets, bytes, oldest: oldest ?? null },
  };
}

function mb(bytes: number): number {
  return Math.round(bytes / MB);
}

/** Size from which the line is a warning. */
const LARGE_EVIDENCE_BYTES = 10 * 1024 ** 3;

/** Entries read at most for all tasks together, so that `cleo doctor` stays quick. */
const EVIDENCE_ENTRY_BUDGET = 50_000;

/** Tasks named in the line, largest first. */
const NAMED_TASKS = 3;

/**
 * `cleo doctor` line on the evidence folder (T16581): nothing removes evidence
 * by itself, so its size has to be visible. It is here and not in a module of
 * its own because of the start-up limit of `cleo doctor` (arch gate 39).
 *
 * Size of the evidence of every project on this computer, with the largest tasks.
 *
 * @param home - CLEO home (tests).
 * @returns The check, or `null` when no evidence is kept.
 * @task T16581
 */
export function evidenceSizeHealthCheck(home: string = getCleoHome()): HealthCheck | null {
  const root = join(home, EVIDENCE_FOLDER);
  if (!existsSync(root)) return null;
  const folders = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name));
  try {
    let left = EVIDENCE_ENTRY_BUDGET;
    const tasks = folders(root)
      .flatMap(folders)
      .map((path) => {
        const size = measureDir(path, left);
        left = Math.max(0, left - size.fileCount);
        return { path, ...size };
      })
      .sort((a, b) => b.bytes - a.bytes);
    if (tasks.length === 0) return null;
    const bytes = tasks.reduce((sum, task) => sum + task.bytes, 0);
    const partial = tasks.some((task) => !task.complete);
    const largest = tasks.slice(0, NAMED_TASKS);
    return {
      name: 'evidence_size',
      status: bytes >= LARGE_EVIDENCE_BYTES ? 'warn' : 'pass',
      message:
        `Evidence kept for ${tasks.length} task(s): ${partial ? 'at least ' : ''}${formatBytes(bytes)} in ${root}; ` +
        `largest: ${largest.map((task) => `${task.path} (${formatBytes(task.bytes)})`).join(', ')}`,
      details: { root, tasks: tasks.length, bytes, partial, largest },
    };
  } catch (err) {
    return {
      name: 'evidence_size',
      status: 'info',
      message: `The evidence in ${root} could not be measured: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
