/**
 * Audit log pruning with optional archive-before-delete.
 *
 * Prunes audit_log rows older than a configurable retention period.
 * When archiveBeforePrune is enabled, exports prunable rows to
 * a gzip-compressed JSONL file before deletion.
 *
 * Never throws — logs warnings on failure. Safe for fire-and-forget
 * startup wiring.
 *
 * @task T5339
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  promises as fs,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import type { LoggingConfig } from '@cleocode/contracts';
import type { AdminCleanupResult } from '@cleocode/contracts/operations/admin';
import { and, inArray, lt, notInArray, type SQL, sql } from 'drizzle-orm';
import { getLogger } from './logger.js';
import { getCleoDir } from './paths.js';
import { AC_BINDINGS_PRUNED_ACTION } from './store/ac-binding-prune.js';
import type { auditLog } from './store/schema/audit.js';
import type { tasksAuditLog, TasksAuditLogRow } from './store/schema/cleo-project/audit.js';

const log = getLogger('prune');

/** Archive and deletion totals for one retention pass. */
export interface PruneResult {
  rowsArchived: number;
  rowsDeleted: number;
  archivePath?: string;
  pruneError?: AdminCleanupResult['pruneError'];
}

/**
 * Audit actions that age-based pruning never deletes, whatever their age:
 * receipts code reads back.
 *
 * - `ac.bindings.pruned`: the only surviving record of an evidence binding
 *   whose acceptance criterion was removed. Alias-drift detection
 *   (`E_AC_ALIAS_DRIFTED`, ADR-079-r2 §3) reads them to know what `AC<n>` used
 *   to mean; pruning them would silently turn a drifted alias into a rebind
 *   (T12790).
 * - `saga_reconciled`: a saga's reconcile receipt (`SAGA_RECONCILE_RECEIPT_ACTION`,
 *   sagas/reconcile.ts).
 * - `ranking_changed`: the ranking-input audit trail `cleo history ranking`
 *   lists and `cleo history revert` undoes (`RANKING_CHANGED_ACTION`, D11161).
 *
 * Literals, not imports: the startup prune must not load those modules
 * (a test pins them to the constants). `gate.verify.typed` is kept only for an
 * open task ({@link auditPruneCondition}).
 *
 * @task T12790
 * @task T13777
 */
export const AUDIT_PRUNE_EXEMPT_ACTIONS: readonly string[] = [
  AC_BINDINGS_PRUNED_ACTION,
  'saga_reconciled',
  'ranking_changed',
];

/**
 * The typed-gate receipt completion reads back (gate-runner.ts): kept while
 * its task is neither done nor cancelled.
 *
 * @task T13777
 */
export const AUDIT_GATE_RECEIPT_ACTION = 'gate.verify.typed';

/**
 * The shortest retention age-based pruning honours. The prune deletes rows
 * that sync, so the delete reaches every device: one device or agent set to a
 * day must not erase the fleet's recent history. A smaller
 * `auditRetentionDays` is clamped up to it.
 *
 * @task T13777
 */
export const AUDIT_RETENTION_FLOOR_DAYS = 30;

/** An audit table age-based pruning may target: legacy `audit_log` or `tasks_audit_log`. */
export type PrunableAuditTable = typeof auditLog | typeof tasksAuditLog;

/**
 * The row predicate for age-based pruning of `table`: older than `cutoff`, not
 * an {@link AUDIT_PRUNE_EXEMPT_ACTIONS} action, and not a
 * {@link AUDIT_GATE_RECEIPT_ACTION} receipt of a task still open.
 *
 * Every prune — of either audit table — selects and deletes through this one
 * predicate, so retargeting the prune cannot drop the exemption.
 *
 * @param table  - The audit table being pruned
 * @param cutoff - ISO-8601 instant; rows strictly older are prunable
 * @returns The drizzle `WHERE` condition
 * @task T12790
 */
export function auditPruneCondition(table: PrunableAuditTable, cutoff: string): SQL {
  const condition = and(
    lt(table.timestamp, cutoff),
    notInArray(table.action, [...AUDIT_PRUNE_EXEMPT_ACTIONS]),
    sql`NOT (${table.action} = ${AUDIT_GATE_RECEIPT_ACTION} AND ${table.taskId} IN (SELECT id FROM tasks_tasks WHERE status NOT IN ('done', 'cancelled')))`,
  );
  // `and()` of two defined conditions is always defined.
  if (!condition) throw new Error('auditPruneCondition: empty predicate');
  return condition;
}

/** Publish one private archive and verify its complete JSONL stream before pruning. */
async function archiveAuditRows(
  cleoDir: string,
  rows: TasksAuditLogRow[],
): Promise<string | undefined> {
  const directory = join(cleoDir, 'backups', 'logs');
  await fs.mkdir(directory, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const path = join(directory, `audit-${date}-${randomUUID()}.jsonl.gz`);
  const temporary = `${path}.tmp`;
  const expected = createHash('sha256');
  function* lines() {
    for (const row of rows) {
      const line = `${JSON.stringify(row)}\n`;
      expected.update(line);
      yield line;
    }
  }

  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    await pipeline(Readable.from(lines()), createGzip(), file.createWriteStream({ flush: true }));
    // Even a repeated ID must never replace an earlier archive.
    if (existsSync(path)) return undefined;
    await fs.rename(temporary, path);
  } finally {
    await file.close();
    await fs.rm(temporary, { force: true });
  }
  if (process.platform !== 'win32') {
    const dir = await fs.open(directory, 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  const actual = createHash('sha256');
  let count = 0;
  await pipeline(
    createReadStream(path),
    createGunzip(),
    new Writable({
      write(chunk: Buffer, _encoding, next) {
        actual.update(chunk);
        for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) count++;
        next();
      },
    }),
  );
  if (count !== rows.length || !actual.digest().equals(expected.digest())) {
    return undefined;
  }
  return path;
}

/**
 * Prune old project audit rows.
 *
 * 1. If auditRetentionDays is 0 or undefined, skip age-based pruning.
 * 2. Compute cutoff timestamp from auditRetentionDays, clamped up to
 *    {@link AUDIT_RETENTION_FLOOR_DAYS}: the deletes sync to every device.
 * 3. Unless explicitly disabled, publish and verify a unique archive.
 * 4. Recheck eligibility and delete only unchanged rows in a single transaction.
 *
 * Rows whose action is in {@link AUDIT_PRUNE_EXEMPT_ACTIONS} are never
 * selected, archived or deleted (T12790).
 *
 * Idempotent — safe to call multiple times.
 * Never throws. Reports a prune error and zero deletions on failure.
 *
 * @param cleoDir  - Absolute path to .cleo directory
 * @param config   - LoggingConfig with auditRetentionDays and archiveBeforePrune
 */
export async function pruneAuditLog(cleoDir: string, config: LoggingConfig): Promise<PruneResult> {
  const result: PruneResult = { rowsArchived: 0, rowsDeleted: 0 };
  try {
    if (!config.auditRetentionDays || config.auditRetentionDays <= 0) {
      log.debug('auditRetentionDays is 0 or unset; skipping audit prune');
      return result;
    }

    const days = Math.max(config.auditRetentionDays, AUDIT_RETENTION_FLOOR_DAYS);
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();

    // Derive projectRoot from cleoDir (cleoDir = /path/to/project/.cleo)
    const projectRoot = join(cleoDir, '..');

    const { getDb } = await import('./store/sqlite.js');
    const { auditLog } = await import('./store/tasks-schema.js');

    const db = await getDb(projectRoot);

    const eligible = auditPruneCondition(auditLog, cutoff);
    if (config.archiveBeforePrune === false) {
      result.rowsDeleted = Number(db.delete(auditLog).where(eligible).run().changes);
      return result;
    }

    const rows = db.select().from(auditLog).where(eligible).all();
    if (rows.length === 0) return result;
    try {
      const path = await archiveAuditRows(cleoDir, rows);
      if (!path) {
        log.warn('Audit archive collision or content mismatch. Keeping rows.');
        return { ...result, pruneError: 'archive_failed' };
      }
      result.archivePath = path;
      result.rowsArchived = rows.length;
    } catch (err) {
      log.warn({ err }, 'Audit archive failed verification or could not be written. Keeping rows.');
      return { ...result, pruneError: 'archive_failed' };
    }

    // Archive I/O runs outside the writer lock. Compare every column again under it.
    result.rowsDeleted = db.transaction(
      (tx) => {
        let deleted = 0;
        const batchSize = 500;
        for (let offset = 0; offset < rows.length; offset += batchSize) {
          const batch = rows.slice(offset, offset + batchSize);
          const snapshot = new Map(batch.map((row) => [row.id, row]));
          const current = tx
            .select()
            .from(auditLog)
            .where(inArray(auditLog.id, [...snapshot.keys()]))
            .all();
          const ids = current
            .filter((row) => isDeepStrictEqual(row, snapshot.get(row.id)))
            .map((row) => row.id);
          if (ids.length === 0) continue;
          const change = tx
            .delete(auditLog)
            .where(and(eligible, inArray(auditLog.id, ids)))
            .run();
          deleted += Number(change.changes);
        }
        return deleted;
      },
      { behavior: 'immediate' },
    );
    log.info({ ...result, cutoff }, 'Pruned audit log');
    return result;
  } catch (err) {
    log.warn({ err }, 'Audit log pruning failed');
    return { ...result, pruneError: 'prune_failed' };
  }
}

/** File under `.cleo/logs/` holding the time of the last automatic prune (T13828). */
export const AUTO_AUDIT_PRUNE_STAMP = 'audit-prune.last';

/** The least time between two automatic prunes of one project: a day (T13828). */
export const AUTO_AUDIT_PRUNE_INTERVAL_MS = 86_400_000;

/**
 * The automatic audit prune (T13828): {@link pruneAuditLog} with the project's
 * `logging` config, at most once per {@link AUTO_AUDIT_PRUNE_INTERVAL_MS} per
 * project. Session end runs it after its snapshot; `cleo admin cleanup
 * --target logs` still prunes on demand.
 *
 * The stamp is written before the prune, so concurrent session ends skip
 * rather than all prune. Never throws.
 *
 * @param projectRoot - The project root.
 * @param now - The current time (tests).
 * @returns The prune result, or `null` when a prune ran within the interval or it failed.
 */
export async function autoPruneAuditLog(
  projectRoot: string,
  now: Date = new Date(),
): Promise<PruneResult | null> {
  try {
    const cleoDir = getCleoDir(projectRoot);
    const stamp = join(cleoDir, 'logs', AUTO_AUDIT_PRUNE_STAMP);
    let last = Number.NaN;
    try {
      last = Date.parse(readFileSync(stamp, 'utf8').trim());
    } catch {
      // never pruned automatically
    }
    if (now.getTime() - last < AUTO_AUDIT_PRUNE_INTERVAL_MS) return null;
    mkdirSync(join(cleoDir, 'logs'), { recursive: true });
    writeFileSync(stamp, `${now.toISOString()}\n`);
    const { loadConfig } = await import('./config.js');
    return await pruneAuditLog(cleoDir, (await loadConfig(projectRoot)).logging);
  } catch (err) {
    log.warn({ err, projectRoot }, 'automatic audit prune failed');
    return null;
  }
}
