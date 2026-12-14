/**
 * Reversible archive of old session payloads (T14856).
 *
 * The `sessions` table is where a busy project's store grows: every ended
 * session keeps its debrief (axiom-app: 777 MB across 860 debriefs, the
 * largest 1.5 MB). Nothing reads those payloads once a session is weeks old,
 * yet each one made whole-table session reads heavier until `cleo add`
 * aborted with exit 134.
 *
 * {@link archiveSessionPayloads} moves a session's `debrief_json` and
 * `handoff_json` out of the database into a JSONL file under
 * `.cleo/archive/session-payloads/` and keeps every row: no session, task link
 * or work-history row is deleted, so nothing cascades. Handoff ENTRIES
 * (`session_handoff_entries`) are write-once by design (T1609) and are never
 * touched; `cleo doctor` reports their size separately. The archive file is written and fsynced BEFORE any row
 * changes, so a crash at any point leaves the payloads in at least one place.
 * {@link restoreSessionPayloads} writes them back from that file.
 *
 * Only ended or orphaned sessions older than `olderThanDays` are touched, and
 * the newest `keepNewest` ended sessions are always left whole, because the
 * briefing and handoff readers look at recent sessions.
 *
 * @task T14856
 */

import { closeSync, createReadStream, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getTableName } from 'drizzle-orm';
import { getDb, getNativeTasksDb } from '../store/sqlite.js';
import * as schema from '../store/tasks-schema.js';

/** Where archive files are written, relative to the project root. */
export const SESSION_PAYLOAD_ARCHIVE_DIR = join('.cleo', 'archive', 'session-payloads');

/** Default age, in days, before an ended session's payloads are archived. */
export const DEFAULT_ARCHIVE_OLDER_THAN_DAYS = 30;

/** Default number of newest ended sessions always left whole. */
export const DEFAULT_ARCHIVE_KEEP_NEWEST = 50;

/** Options for {@link archiveSessionPayloads}. */
export interface ArchiveSessionPayloadsOptions {
  /** Archive sessions that ended more than this many days ago. */
  olderThanDays?: number;
  /** Always keep the newest N ended sessions whole. */
  keepNewest?: number;
  /** Report what would move and write nothing. */
  dryRun?: boolean;
  /** Run `VACUUM` afterwards so the database file shrinks on disk. */
  vacuum?: boolean;
  /** Clock override for tests. */
  now?: Date;
}

/** What {@link archiveSessionPayloads} moved (or would move, on a dry run). */
export interface ArchiveSessionPayloadsResult {
  dryRun: boolean;
  /** Sessions whose payloads moved. */
  sessions: number;
  /** Payload bytes moved out of the database. */
  bytes: number;
  /** Archive file, relative to the project root; null when nothing moved or on a dry run. */
  file: string | null;
  /** Whether `VACUUM` ran. */
  vacuumed: boolean;
  /** The command that puts the payloads back. */
  restoreCommand: string | null;
}

/** Result of {@link restoreSessionPayloads}. */
export interface RestoreSessionPayloadsResult {
  file: string;
  sessions: number;
}

/** One line of an archive file. */
interface ArchiveLine {
  kind: 'session';
  id: string;
  debrief_json: string | null;
  handoff_json: string | null;
}

const BATCH = 20;

/**
 * The sessions {@link archiveSessionPayloads} would archive, with their payload
 * bytes. Reads ids and `octet_length` only, so it never loads a payload and
 * works on a read-only handle (`cleo doctor` uses it that way).
 *
 * @param native - an open handle on the project's cleo.db.
 * @param options - age, keep and clock options.
 * @returns one entry per archivable session.
 */
export function planSessionPayloadArchive(
  native: DatabaseSync,
  options: Pick<ArchiveSessionPayloadsOptions, 'olderThanDays' | 'keepNewest' | 'now'> = {},
): { id: string; bytes: number }[] {
  const S = getTableName(schema.sessions);
  const olderThanDays = Math.max(0, options.olderThanDays ?? DEFAULT_ARCHIVE_OLDER_THAN_DAYS);
  const keepNewest = Math.max(0, options.keepNewest ?? DEFAULT_ARCHIVE_KEEP_NEWEST);
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - olderThanDays * 86_400_000).toISOString();
  return native
    .prepare(
      `SELECT s.id AS id,
              coalesce(octet_length(s.debrief_json), 0) + coalesce(octet_length(s.handoff_json), 0) AS bytes
         FROM "${S}" s
        WHERE s.status IN ('ended', 'orphaned')
          AND coalesce(s.ended_at, s.started_at) < ?
          AND s.id NOT IN (
                SELECT id FROM "${S}" WHERE ended_at IS NOT NULL
                 ORDER BY ended_at DESC, id DESC LIMIT ?)
          AND (s.debrief_json IS NOT NULL OR s.handoff_json IS NOT NULL)
        ORDER BY s.id`,
    )
    .all(cutoff, keepNewest) as { id: string; bytes: number }[];
}

/**
 * Move old ended-session payloads out of the database, keeping every row.
 *
 * @param projectRoot - project whose `.cleo/cleo.db` to archive.
 * @param options - see {@link ArchiveSessionPayloadsOptions}.
 * @returns what moved and how to restore it.
 *
 * @example
 * ```ts
 * const plan = await archiveSessionPayloads(root, { dryRun: true });
 * if (plan.sessions > 0) await archiveSessionPayloads(root);
 * ```
 */
export async function archiveSessionPayloads(
  projectRoot: string,
  options: ArchiveSessionPayloadsOptions = {},
): Promise<ArchiveSessionPayloadsResult> {
  await getDb(projectRoot);
  const native = getNativeTasksDb(projectRoot);
  // @sync-invariant none:local-only a missing local handle; nothing has been written
  if (!native) throw new Error('cleo.db is not open for this project');
  const S = getTableName(schema.sessions);
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const candidates = planSessionPayloadArchive(native, options);

  const bytes = candidates.reduce((sum, c) => sum + Number(c.bytes), 0);
  const empty: ArchiveSessionPayloadsResult = {
    dryRun,
    sessions: candidates.length,
    bytes,
    file: null,
    vacuumed: false,
    restoreCommand: null,
  };
  if (dryRun || candidates.length === 0) return empty;

  // 1. Write and fsync the archive before any row changes.
  const dir = resolve(projectRoot, SESSION_PAYLOAD_ARCHIVE_DIR);
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const absFile = join(dir, `sessions-${stamp}.jsonl`);
  const file = relative(projectRoot, absFile);
  const readSession = native.prepare(
    `SELECT id, debrief_json, handoff_json FROM "${S}" WHERE id = ?`,
  );
  const fd = openSync(absFile, 'wx');
  try {
    for (const { id } of candidates) {
      const row = readSession.get(id) as {
        id: string;
        debrief_json: string | null;
        handoff_json: string | null;
      };
      writeLine(fd, {
        kind: 'session',
        id: row.id,
        debrief_json: row.debrief_json,
        handoff_json: row.handoff_json,
      });
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  // 2. Clear the payloads in small transactions; the rows themselves stay.
  const clearSession = native.prepare(
    `UPDATE "${S}" SET debrief_json = NULL, handoff_json = NULL WHERE id = ?`,
  );
  for (let i = 0; i < candidates.length; i += BATCH) {
    native.exec('BEGIN IMMEDIATE');
    try {
      for (const { id } of candidates.slice(i, i + BATCH)) {
        clearSession.run(id);
      }
      native.exec('COMMIT');
    } catch (err) {
      native.exec('ROLLBACK');
      throw err;
    }
  }

  let vacuumed = false;
  if (options.vacuum) {
    // VACUUM rebuilds the whole database in a temp copy. CLEO opens stores
    // with temp_store=MEMORY, which put a 2.6 GB rebuild of axiom-app in RAM
    // (3.8 GB RSS). Build it on disk instead, then put the setting back.
    const previous = (native.prepare('PRAGMA temp_store').get() as { temp_store?: number })
      ?.temp_store;
    native.exec('PRAGMA temp_store = FILE');
    try {
      native.exec('VACUUM');
    } finally {
      native.exec(`PRAGMA temp_store = ${Number(previous ?? 0)}`);
    }
    vacuumed = true;
  }
  return {
    ...empty,
    file,
    vacuumed,
    restoreCommand: `cleo session archive-restore ${file}`,
  };
}

/**
 * Put archived session payloads back from an archive file.
 *
 * Idempotent: a payload is restored only where its columns are still empty.
 *
 * @param projectRoot - project whose `.cleo/cleo.db` to restore into.
 * @param file - archive file, absolute or relative to the project root.
 * @returns how many sessions were restored.
 */
export async function restoreSessionPayloads(
  projectRoot: string,
  file: string,
): Promise<RestoreSessionPayloadsResult> {
  await getDb(projectRoot);
  const native = getNativeTasksDb(projectRoot);
  // @sync-invariant none:local-only a missing local handle; nothing has been written
  if (!native) throw new Error('cleo.db is not open for this project');
  const S = getTableName(schema.sessions);
  const absFile = resolve(projectRoot, file);
  const restoreSession = native.prepare(
    `UPDATE "${S}" SET debrief_json = coalesce(debrief_json, ?), handoff_json = coalesce(handoff_json, ?)
      WHERE id = ? AND debrief_json IS NULL AND handoff_json IS NULL`,
  );
  let sessions = 0;
  // Line by line: an archive can be far larger than the heap.
  const { createInterface } = await import('node:readline');
  const lines = createInterface({ input: createReadStream(absFile, 'utf8'), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    const line = JSON.parse(raw) as ArchiveLine;
    if (line.kind !== 'session') continue;
    const restored = restoreSession.run(line.debrief_json, line.handoff_json, line.id);
    sessions += Number(restored.changes);
  }
  return { file: relative(projectRoot, absFile), sessions };
}

function writeLine(fd: number, line: ArchiveLine): void {
  writeSync(fd, `${JSON.stringify(line)}\n`);
}
