/**
 * SQLite-based implementation of the DataAccessor interface.
 *
 * Materializes TaskFile/ArchiveFile/SessionsFile from SQLite tables,
 * allowing core modules to continue using whole-file data structures
 * while storage is backed by the relational database.
 *
 * Uses existing sqlite.ts engine (node:sqlite / drizzle-orm) and
 * tasks-sqlite.ts / session-store.ts for row-level operations.
 *
 * @epic T4454
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  AcRow,
  ArchiveReasonValue,
  Session,
  SessionCountFilter,
  SessionLoadFilter,
  Task,
  TaskClaim,
  TaskInsertIdentity,
  TaskRowIdentity,
  TaskStatus,
  TaskText,
} from '@cleocode/contracts';
import { ARCHIVE_REASON_TOMBSTONE } from '@cleocode/contracts/enums.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  and,
  desc,
  eq,
  getTableColumns,
  getTableName,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { CleoError } from '../errors.js';
import {
  captureProjectScope as captureTaskAccessorScope,
  getProjectRoot,
  type WorktreeScope,
  worktreeScope,
} from '../project-scope.js';
import { acTextHash, buildAcRowId } from '../tasks/ac-identity.js';
import {
  generateAuditLogId,
  pruneAcBindingsForAcIds,
  pruneAcBindingsForTask,
  pruneOrphanAcBindings,
  selectOrphanAcBindings,
} from './ac-binding-prune.js';
import { withBackgroundOpCommitBoundary } from './background-ops.js';
import {
  archivedTaskToRow,
  rowToSession,
  rowToTask,
  taskTextFromRow,
  taskToRow,
} from './converters.js';
import { cleanupBrainRefsOnSessionDelete } from './cross-db-cleanup.js';
import type {
  ArchiveFile,
  DataAccessor,
  QueryTasksResult,
  TaskAuditLogQuery,
  TaskAuditLogRow,
  TaskClaimGeneration,
  TaskClaimGuard,
  TaskClaimRequest,
  TaskFieldUpdates,
  TaskQueryFilters,
  TaskWriteGuard,
  TransactionAccessor,
} from './data-accessor.js';
import type { ArchiveFields } from './db-helpers.js';
import {
  batchUpdateDependencies,
  dropEndedSessionLeases,
  flushEndedSessionLeases,
  insertNewTask,
  loadDependenciesForTasks,
  loadRelationsForTasks,
  loadRelationsMapForTaskIds,
  noteSessionStatusWritten,
  parseLabels,
  taskWriteError,
  updateDependencies,
  updateTaskLabels,
  upsertSession,
  upsertTask,
} from './db-helpers.js';
import { assertExodusWriteSafe } from './dual-scope-db.js';
import {
  fillRowUids,
  parseStoreTimestamp,
  registerRowIdentityWriters,
  rowIdentityShared,
} from './row-identity.js';
import { rowUidFillEnabled } from './row-identity-flag.js';
import { ROW_IDENTITY } from './row-identity-registry.js';
import { tasksAuditLog } from './schema/cleo-project/audit.js';
import { resolveCurrentSession } from './session-store.js';
import { closeDb, getDb, getDbPath, getNativeTasksDb } from './sqlite.js';
import { TERMINAL_TASK_STATUSES } from './status-registry.js';
import { clearCaptureFrame, finishCaptureFrame, openCaptureFrame } from './sync/capture.js';
import { currentWriteActorJson } from './sync/write-actor.js';
import {
  claimAllows,
  claimClockNow,
  claimColumnsOf,
  claimFromColumns,
  derivedStatusSqlParts,
  isClaimExpired,
  leaseExpiresAtFrom,
  liveClaimSqlParts,
  sameClaimAgent,
  type TaskClaimColumns,
  taskClaimedError,
  taskClaimLeaseMs,
} from './task-claim.js';
import {
  nextTaskVersion,
  type TaskVersionSource,
  taskConflictError,
  taskVersion,
} from './task-version.js';
import * as schema from './tasks-schema.js';
import { assertTwinCollapseWritable, bareCounterOf, mirrorCounterToBare } from './twin-collapse.js';
import { runHeartbeatWrite, withWriteRetry } from './with-retry.js';

/**
 * Per-process monotonic counter for unique nested SAVEPOINT names (T9814).
 * Only used when DataAccessor.transaction() is called from within an
 * already-open outer transaction (depth > 0). Outer transactions use
 * BEGIN IMMEDIATE/COMMIT/ROLLBACK (depth = 0).
 */
let _txSavepointCounter = 0;

/**
 * AC rows of the given tasks from `task_acceptance_criteria`, ordered by task
 * then ordinal: one query for `getAcRows` (one task) and `getAcRowsForTasks`
 * (a chunk of tasks, T12883).
 */
async function selectAcRows(
  db: Awaited<ReturnType<typeof getDb>>,
  taskIds: readonly string[],
): Promise<AcRow[]> {
  if (taskIds.length === 0) return [];
  const rows = await db
    .select({
      id: schema.taskAcceptanceCriteria.id,
      taskId: schema.taskAcceptanceCriteria.taskId,
      ordinal: schema.taskAcceptanceCriteria.ordinal,
      kind: schema.taskAcceptanceCriteria.kind,
      sourceKey: schema.taskAcceptanceCriteria.sourceKey,
      targetTaskId: schema.taskAcceptanceCriteria.targetTaskId,
      projection: schema.taskAcceptanceCriteria.projection,
      text: schema.taskAcceptanceCriteria.text,
      createdAt: schema.taskAcceptanceCriteria.createdAt,
      updatedAt: schema.taskAcceptanceCriteria.updatedAt,
      contentHash: schema.taskAcceptanceCriteria.contentHash,
      uid: schema.taskAcceptanceCriteria.uid,
      birthFp: schema.taskAcceptanceCriteria.birthFp,
    })
    .from(schema.taskAcceptanceCriteria)
    .where(inArray(schema.taskAcceptanceCriteria.taskId, [...taskIds]))
    .orderBy(schema.taskAcceptanceCriteria.taskId, schema.taskAcceptanceCriteria.ordinal)
    .all();
  return rows.map((r) => ({
    id: r.id,
    taskId: r.taskId,
    ordinal: r.ordinal,
    kind: r.kind,
    sourceKey: r.sourceKey ?? `text:${r.ordinal}`,
    targetTaskId: r.targetTaskId ?? null,
    projection: r.projection,
    text: r.text,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt ?? null,
    contentHash: r.contentHash ?? null,
    uid: r.uid ?? null,
    birthFp: r.birthFp ?? null,
  }));
}

/**
 * Evidence bindings for a set of CURRENT AC ids (T12341).
 *
 * A binding is matched through the criterion's uid (`ac_uid`), which survives
 * an AC edit, and falls back to `ac_id` for a binding whose uid is not filled.
 * A binding recorded against an older text of a criterion is reported under
 * the criterion's current id, so callers keyed by AC id keep working, and is
 * marked `stale` when the text hash it recorded (`ac_text_hash`) differs from
 * the criterion's current text: evidence for different text never satisfies a
 * gate (spec §8.2).
 */
async function selectAcBindings(
  db: Awaited<ReturnType<typeof getDb>>,
  acIds: readonly string[],
): Promise<
  Array<{
    id: string;
    evidenceAtomId: string;
    acId: string;
    bindingType: 'direct' | 'satisfies' | 'coverage';
    createdAt: string;
    stale?: boolean;
  }>
> {
  if (acIds.length === 0) return [];
  const b = schema.evidenceAcBindings;
  const ac = schema.taskAcceptanceCriteria;
  const ids = acIds as string[];
  const columns = {
    id: b.id,
    evidenceAtomId: b.evidenceAtomId,
    acId: b.acId,
    currentAcId: ac.id,
    currentAcText: ac.text,
    recordedTextHash: b.acTextHash,
    bindingType: b.bindingType,
    createdAt: b.createdAt,
  };
  // Two indexed lookups rather than one OR across the join: by the current
  // criterion's uid, then by the recorded ac_id.
  const byUid = await db
    .select(columns)
    .from(b)
    .innerJoin(ac, eq(ac.uid, b.acUid))
    .where(inArray(ac.id, ids))
    .all();
  const byId = await db
    .select(columns)
    .from(b)
    .leftJoin(ac, eq(ac.uid, b.acUid))
    .where(inArray(b.acId, ids))
    .all();
  const rows = [...byUid, ...byId];
  const wanted = new Set(ids);
  const seen = new Set<string>();
  const out = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const stale =
      r.recordedTextHash !== null &&
      r.currentAcText !== null &&
      acTextHash(r.currentAcText) !== r.recordedTextHash;
    out.push({
      id: r.id,
      evidenceAtomId: r.evidenceAtomId,
      acId: r.currentAcId && wanted.has(r.currentAcId) ? r.currentAcId : r.acId,
      bindingType: r.bindingType,
      createdAt: r.createdAt,
      ...(stale ? { stale: true } : {}),
    });
  }
  return out;
}

// ---- Schema meta helpers ----

/** Read a JSON blob from the schema_meta table by key. */
async function getMetaValue<T>(cwd: string | undefined, key: string): Promise<T | null> {
  const db = await getDb(cwd);
  const rows = await db
    .select()
    .from(schema.schemaMeta)
    .where(eq(schema.schemaMeta.key, key))
    .all();
  if (rows.length === 0 || !rows[0]) return null;
  try {
    return JSON.parse(rows[0].value) as T;
  } catch {
    return null;
  }
}

/** Write metadata through the same ownership queue as task mutations. */
export async function setMetaValue(
  cwd: string | undefined,
  key: string,
  value: unknown,
): Promise<void> {
  const accessor = await createSqliteDataAccessor(cwd);
  await accessor.setMetaValue(key, value);
}

/**
 * Compare and replace one local metadata value without waiting for a write lock.
 * A null expected value means the key must be absent. Busy stores and existing
 * in-process transactions are skipped for a later heartbeat.
 *
 * @param cwd - Project directory.
 * @param key - Metadata key to replace.
 * @param expected - Value the key must still hold.
 * @param value - Replacement value.
 * @param options - `also`: further keys written in the same transaction;
 *   `busyTimeoutMs`: lock wait. @defaultValue 0
 * @returns Whether the value was written, replaced by another writer, or skipped on a lock.
 */
export async function tryCompareAndSetMetaValue(
  cwd: string | undefined,
  key: string,
  expected: unknown,
  value: unknown,
  options: { also?: Readonly<Record<string, unknown>>; busyTimeoutMs?: number } = {},
): Promise<'written' | 'superseded' | 'locked'> {
  const db = await getDb(cwd);
  const native = getNativeTasksDb(cwd);
  const expectedJson = JSON.stringify(expected ?? null);
  const writes = Object.entries({ ...options.also, [key]: value });
  return (
    runHeartbeatWrite(
      db,
      native,
      () => {
        if (!native) return 'locked' as const;
        native.exec('BEGIN IMMEDIATE');
        try {
          const row = native
            .prepare('SELECT value FROM main.tasks_schema_meta WHERE key = ?')
            .get(key) as { value: string } | undefined;
          let current: unknown = null;
          try {
            current = row ? (JSON.parse(row.value) as unknown) : null;
          } catch {
            current = null;
          }
          if (JSON.stringify(current) !== expectedJson) return 'superseded' as const;
          assertTwinCollapseWritable(native, 'schema_meta');
          for (const [metaKey, metaValue] of writes) {
            const json = JSON.stringify(metaValue);
            db.insert(schema.schemaMeta)
              .values({ key: metaKey, value: json })
              .onConflictDoUpdate({ target: schema.schemaMeta.key, set: { value: json } })
              .run();
          }
          native.exec('COMMIT');
          return 'written' as const;
        } finally {
          if (native.isTransaction) native.exec('ROLLBACK');
        }
      },
      options.busyTimeoutMs ?? 0,
    ) ?? 'locked'
  );
}

/** Write metadata while the caller owns the transaction. */
async function writeMetaValue(cwd: string | undefined, key: string, value: unknown): Promise<void> {
  const db = await getDb(cwd);
  // T12535: fail fast on a store degraded by a failed twin collapse.
  assertTwinCollapseWritable(getNativeTasksDb(cwd), 'schema_meta');
  const json = JSON.stringify(value);
  await db
    .insert(schema.schemaMeta)
    .values({ key, value: json })
    .onConflictDoUpdate({
      target: schema.schemaMeta.key,
      set: { value: json },
    })
    .run();
  // T12535: a counter key (file_meta.generation, …) is raised in the bare row
  // too, for the older build that still reads it there.
  const native = getNativeTasksDb(cwd);
  if (native) mirrorCounterToBare(native, key);
}

// The other raw `tasks_schema_meta` writers stay outside this accessor on
// purpose (gate 28 baseline, T12535): `seedTasksMeta` (sqlite.ts), the snapshot
// gate (snapshot-gate.ts) and the exodus seed delete (exodus/migrate.ts) would
// each need an import of this module, and this module imports sqlite.ts, which
// imports sqlite-backup.ts, which imports snapshot-gate.ts — a cycle.

/**
 * Advance the task-id sequence (`tasks_schema_meta`, key `task_id_sequence`)
 * on the caller's native handle and read the new counter back.
 *
 * Synchronous on purpose: `allocateNextTaskId` calls it inside its own
 * SAVEPOINT, together with the stored-id inventory that supplies `floor`, so
 * no other caller can rewind the counter between the two statements.
 *
 * @param nativeDb - The project `cleo.db` native handle holding the savepoint.
 * @param floor - Lower bound for the counter (the highest stored numeric id).
 * @returns The advanced counter, or `undefined` when the sequence row is missing.
 * @task T12535
 */
export function advanceTaskIdSequence(nativeDb: DatabaseSync, floor: number): number | undefined {
  assertTwinCollapseWritable(nativeDb, 'schema_meta');
  // T12535: an id the older build reserved in the bare counter is taken too.
  const lowest = Math.max(floor, bareCounterOf(nativeDb, 'task_id_sequence'));
  nativeDb
    .prepare(`
      UPDATE tasks_schema_meta
      SET value = json_set(value,
        '$.counter', MAX(json_extract(value, '$.counter'), ?) + 1,
        '$.lastId', 'T' || printf('%03d', MAX(json_extract(value, '$.counter'), ?) + 1),
        '$.checksum', 'alloc-' || strftime('%s','now')
      )
      WHERE key = 'task_id_sequence'
    `)
    .run(lowest, lowest);
  // T12535: the older build allocates from the bare counter; raise it too, in
  // this savepoint, so it never re-issues the id reserved here.
  mirrorCounterToBare(nativeDb, 'task_id_sequence');
  const row = nativeDb
    .prepare(`
      SELECT json_extract(value, '$.counter') AS counter
      FROM tasks_schema_meta WHERE key = 'task_id_sequence'
    `)
    .get() as { counter: number } | undefined;
  return row?.counter;
}

// ---- Row identity writes (T12341) -------------------------------------------
//
// The literal-table writes of the row-identity layer (display-id re-mints,
// alias and uid-alias rows, the identity quarantine, the AC uid graveyard, the
// recipe marker) live here, in the tasks chokepoint, so they are enumerable
// (gate 28) and a display-id re-mint moves the task VERSION like every other
// task write (T12503 --if-match) and keeps its claim columns (T12502).

/** A local column that holds a task's display id (from store/display-id-alias.ts). */
export interface TaskReferenceColumn {
  readonly table: string;
  readonly column: string;
  readonly jsonArray: boolean;
}

/**
 * SQL for the status a task reads with (T14268): `pending` / `active` from the
 * claim lease, every other status as stored. The drizzle form of
 * `DERIVED_STATUS_SQL`, for a `GROUP BY` or a select, built from the same
 * builder in `task-claim.ts` with `now` bound (T14343).
 *
 * @param now - ISO-8601 UTC instant for the lease comparison.
 * @returns The expression.
 */
export function derivedStatusSql(now: string): SQL<string> {
  const [before, after] = derivedStatusSqlParts(getTableName(schema.tasks));
  return sql<string>`${sql.raw(before)}${now}${sql.raw(after)}`;
}

/**
 * SQL for "the task reads with one of `statuses`" (T14268, owner decision
 * D11230): `active` and `pending` are derived from the claim lease, the mirror
 * of `rowToTask`; every other status is the stored one.
 *
 * @param statuses - Statuses as a task reads them.
 * @param now - ISO-8601 UTC instant for the lease comparison.
 * @returns The condition.
 */
export function derivedStatusIn(statuses: readonly TaskStatus[], now: string): SQL {
  const open = inArray(schema.tasks.status, ['pending', 'active']);
  // T14346: the live-lease predicate from the task-claim builder, now bound.
  const [before, after] = liveClaimSqlParts(getTableName(schema.tasks));
  const live = sql`${sql.raw(before)}${now}${sql.raw(after)}`;
  const parts: SQL[] = [];
  const stored = statuses.filter((s) => s !== 'pending' && s !== 'active');
  if (stored.length > 0) parts.push(inArray(schema.tasks.status, stored));
  if (statuses.includes('active')) parts.push(and(open, live) as SQL);
  if (statuses.includes('pending')) parts.push(and(open, not(live)) as SQL);
  return parts.length === 0 ? sql`0` : (or(...parts) as SQL);
}

/**
 * Give the task with `uid` the display id `toId`: a compare-and-set on the
 * stored version AND claim lease that advances the version (so a stale
 * `--if-match` writer fails, #1698), with the claim columns carried unchanged
 * (#1701), then every local reference rewritten. Runs in the caller's
 * transaction with foreign keys deferred to its commit.
 *
 * A collision re-mint is a system write: it passes no claim guard and never
 * takes or drops a lease, but the version bump makes the lease holder's next
 * guarded write re-read. A caller acting for a session (a manual rename)
 * passes `guard`: `expectedUpdatedAt` fails with `E_CONFLICT` when the task
 * moved on, `claim` fails with `E_TASK_CLAIMED` when another session holds it.
 *
 * @param nativeDb - The project `cleo.db` handle holding the transaction.
 * @param uid - Uid of the task to rename.
 * @param toId - Its new display id.
 * @param refs - Columns that hold task display ids.
 * @param guard - Optional version / claim guard.
 * @returns The id it had and the rows rewritten per `table.column`.
 * @task T12341
 * @task T12748
 */
export function renameTaskDisplayIdNative(
  nativeDb: DatabaseSync,
  uid: string,
  toId: string,
  refs: readonly TaskReferenceColumn[],
  guard: { readonly expectedUpdatedAt?: string; readonly claim?: TaskClaimGuard } = {},
): { fromId: string; rewritten: Record<string, number> } {
  const current = nativeDb
    .prepare(
      `SELECT id, updated_at AS updatedAt, created_at AS createdAt,
              claimed_by_session AS claimedBySession, claimed_by_agent AS claimedByAgent,
              claimed_at AS claimedAt, lease_expires_at AS leaseExpiresAt
         FROM tasks_tasks WHERE uid = ?`,
    )
    .get(uid) as
    | ({ id: string; updatedAt: string | null; createdAt: string | null } & TaskClaimColumns)
    | undefined;
  if (!current) throw new Error(`No task with uid ${uid}`);
  if (guard.expectedUpdatedAt !== undefined && guard.expectedUpdatedAt !== taskVersion(current)) {
    throw taskConflictError(current.id, guard.expectedUpdatedAt, current);
  }
  if (guard.claim) assertClaimAllowed(current.id, current, guard.claim, []);
  nativeDb.exec('PRAGMA defer_foreign_keys = ON');
  const changed = nativeDb
    .prepare(
      `UPDATE tasks_tasks SET id = ?, updated_at = ?
        WHERE uid = ? AND id = ? AND updated_at IS ? AND claimed_by_session IS ?
          AND lease_expires_at IS ?`,
    )
    .run(
      toId,
      nextTaskVersion(current),
      uid,
      current.id,
      current.updatedAt,
      current.claimedBySession,
      current.leaseExpiresAt,
    ).changes;
  if (Number(changed) !== 1) {
    throw taskConflictError(current.id, taskVersion(current), null);
  }
  recordLocalRename(nativeDb, uid, current.id, toId, taskVersion(current));
  const rewritten = rewriteTaskIdReferencesNative(nativeDb, refs, current.id, toId);
  for (const [key, n] of Object.entries(rederiveAcIdsNative(nativeDb, current.id, toId))) {
    if (n > 0) rewritten[key] = n;
  }
  return { fromId: current.id, rewritten };
}

/**
 * Rewrite every reference to the task id `fromId` as `toId`: plain columns,
 * and JSON arrays of ids (`jsonArray` refs, e.g. a session's
 * `tasks_completed_json`), element by element.
 *
 * @param nativeDb - The database holding the columns.
 * @param refs - Columns that hold task ids (see `taskReferenceColumns`).
 * @param fromId - The id being replaced.
 * @param toId - Its replacement.
 * @returns Rows rewritten per `table.column` (only columns that changed).
 * @task T12341
 * @task T13172 - shared with the reconcile's legacy-task renumbering
 */
export function rewriteTaskIdReferencesNative(
  nativeDb: DatabaseSync,
  refs: readonly TaskReferenceColumn[],
  fromId: string,
  toId: string,
): Record<string, number> {
  const rewritten: Record<string, number> = {};
  const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const ref of refs) {
    const table = `main.${q(ref.table)}`;
    const col = q(ref.column);
    const n = ref.jsonArray
      ? nativeDb
          .prepare(
            `UPDATE ${table} SET ${col} = (
               SELECT json_group_array(CASE WHEN j.value = ? THEN ? ELSE j.value END)
                 FROM json_each(${table}.${col}) j)
             WHERE json_valid(${col}) AND EXISTS (
               SELECT 1 FROM json_each(${table}.${col}) j WHERE j.value = ?)`,
          )
          .run(fromId, toId, fromId).changes
      : nativeDb.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`).run(toId, fromId)
          .changes;
    if (Number(n) > 0) rewritten[`${ref.table}.${ref.column}`] = Number(n);
  }
  return rewritten;
}

/** Table names {@link rederiveAcIdsNative} works on: the consolidated store's by default. */
export interface AcTableNames {
  /** The acceptance-criteria table. */
  readonly criteria: string;
  /** Tables whose `ac_id` follows a criterion's id. */
  readonly followers: readonly string[];
}

/** The consolidated `cleo.db` acceptance-criteria tables. */
const CONSOLIDATED_AC_TABLES: AcTableNames = {
  criteria: 'tasks_task_acceptance_criteria',
  followers: ['tasks_evidence_ac_bindings', 'tasks_task_acceptance_criteria_history'],
};

/**
 * After a task's display id changed from `fromId` to `toId`, re-derive the
 * ids of the acceptance criteria derived from it (`buildAcRowId(taskId,
 * identity)`): the task's own criteria, and a parent's child-projection
 * criteria (`child:<id>`, whose source key is rewritten too). The binding and
 * history rows that point at a re-derived id follow. A criterion whose id was
 * not derived from the old id (an explicit id) keeps it. Without this, two
 * tasks that once shared a display id keep identical ids for same-text
 * criteria ("tests pass") and collide on every merge (T12799).
 *
 * @param nativeDb - The project `cleo.db` handle, inside the rename's transaction.
 * @param fromId - The task's old display id.
 * @param toId - Its new display id (the task row already carries it).
 * @param tables - The criteria and follower tables; a legacy `tasks.db` copy
 *   passes its unprefixed names (T13172).
 * @returns Rows rewritten per `table.column`.
 * @task T12799
 */
export function rederiveAcIdsNative(
  nativeDb: DatabaseSync,
  fromId: string,
  toId: string,
  tables: AcTableNames = CONSOLIDATED_AC_TABLES,
): Record<string, number> {
  const count: Record<string, number> = {};
  const bump = (key: string, n: number | bigint) => {
    count[key] = (count[key] ?? 0) + Number(n);
  };
  const has = (table: string) =>
    nativeDb
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined;
  const criteria = `"${tables.criteria.replaceAll('"', '""')}"`;
  if (!has(tables.criteria)) return count;
  // A legacy store's criteria may predate `source_key` (child projections).
  const hasSourceKey = (
    nativeDb.prepare(`PRAGMA table_info(${criteria})`).all() as Array<{ name: string }>
  ).some((c) => c.name === 'source_key');
  const sourceKey = hasSourceKey ? 'source_key' : 'NULL';
  const oldChild = `child:${fromId}`;
  const rows = nativeDb
    .prepare(
      `SELECT id, task_id AS taskId, kind, text, ${sourceKey} AS sourceKey
         FROM ${criteria} WHERE task_id = ? OR ${sourceKey} = ?`,
    )
    .all(toId, oldChild) as Array<{
    id: string;
    taskId: string;
    kind: string;
    text: string;
    sourceKey: string | null;
  }>;
  const followers = tables.followers.filter(has);
  for (const row of rows) {
    const ownerBefore = row.taskId === toId ? fromId : row.taskId;
    const sourceAfter = row.sourceKey === oldChild ? `child:${toId}` : row.sourceKey;
    const identity = (source: string | null) => (row.kind === 'text' ? row.text : (source ?? ''));
    const derived = row.id === buildAcRowId(ownerBefore, identity(row.sourceKey));
    const newId = derived ? buildAcRowId(row.taskId, identity(sourceAfter)) : row.id;
    if (newId === row.id && sourceAfter === row.sourceKey) continue;
    bump(
      `${tables.criteria}.id`,
      hasSourceKey
        ? nativeDb
            .prepare(`UPDATE ${criteria} SET id = ?, source_key = ? WHERE id = ?`)
            .run(newId, sourceAfter, row.id).changes
        : nativeDb.prepare(`UPDATE ${criteria} SET id = ? WHERE id = ?`).run(newId, row.id).changes,
    );
    if (newId === row.id) continue;
    for (const table of followers) {
      bump(
        `${table}.ac_id`,
        nativeDb
          .prepare(`UPDATE "${table.replaceAll('"', '""')}" SET ac_id = ? WHERE ac_id = ?`)
          .run(newId, row.id).changes,
      );
    }
  }
  return count;
}

/**
 * Move a criterion to the next free place on its task (T16060), above every
 * place taken there.
 *
 * @param nativeDb - The project `cleo.db` handle, inside the caller's transaction.
 * @param uid - The criterion; must exist.
 * @returns The ordinal it had and its new one.
 * @task T16060
 * @sync-side-effect identity.local-minting a criterion that lost its place to another device's takes the next one (T16060)
 */
export function moveAcOrdinalNative(
  nativeDb: DatabaseSync,
  uid: string,
): { readonly from: number; readonly to: number } {
  const { own, top } = nativeDb
    .prepare(
      `SELECT c.ordinal AS own, (SELECT max(o.ordinal) FROM main.tasks_task_acceptance_criteria o
          WHERE o.task_id = c.task_id) AS top
         FROM main.tasks_task_acceptance_criteria c WHERE c.uid = ?`,
    )
    .get(uid) as { own: number; top: number };
  const to = Math.max(0, top) + 1;
  nativeDb
    .prepare('UPDATE main.tasks_task_acceptance_criteria SET ordinal = ? WHERE uid = ?')
    .run(to, uid);
  return { from: own, to };
}

/** One row of `tasks_display_id_aliases`. */
export interface DisplayIdAliasRow {
  readonly uid: string;
  readonly entityTable: string;
  readonly displayId: string;
  readonly entityUid: string;
  readonly reason: string;
  readonly origin: string | null;
  readonly displacedHlc: string | null;
  readonly createdAt: string;
  /** Birth fingerprint of the entity, so a uid collision cannot confuse two rows. */
  readonly entityBirthFp: string | null;
}

/**
 * Insert a display-id alias row. Idempotent on its uid, and order-independent
 * (T12800): when two displacements write one alias uid, the stored row is
 * replaced only when `precedes(incoming, stored)` says the incoming one ranks
 * first, so every replica keeps the same row whatever order the ops arrived
 * in. The caller ranks by HLC order (`compareHlc`), never by text: stored
 * values may be in either HLC format (T12802).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param row - The alias.
 * @param precedes - Whether `incoming` ranks before the `stored` row of the same uid.
 * @task T12341
 */
export function insertDisplayIdAliasNative(
  nativeDb: DatabaseSync,
  row: DisplayIdAliasRow,
  precedes: (incoming: DisplayIdAliasRow, stored: DisplayIdAliasRow) => boolean,
): void {
  const stored = nativeDb
    .prepare(
      `SELECT uid, entity_table AS entityTable, display_id AS displayId, entity_uid AS entityUid,
              reason, origin, displaced_hlc AS displacedHlc, created_at AS createdAt,
              entity_birth_fp AS entityBirthFp
         FROM tasks_display_id_aliases WHERE uid = ?`,
    )
    .get(row.uid) as DisplayIdAliasRow | undefined;
  if (!stored) {
    nativeDb
      .prepare(
        `INSERT INTO tasks_display_id_aliases
           (uid, entity_table, display_id, entity_uid, reason, origin, displaced_hlc, created_at,
            entity_birth_fp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.uid,
        row.entityTable,
        row.displayId,
        row.entityUid,
        row.reason,
        row.origin,
        row.displacedHlc,
        row.createdAt,
        row.entityBirthFp,
      );
    return;
  }
  if (!precedes(row, stored)) return;
  nativeDb
    .prepare(
      `UPDATE tasks_display_id_aliases
          SET origin = ?, displaced_hlc = ?, created_at = ?,
              entity_birth_fp = coalesce(entity_birth_fp, ?)
        WHERE uid = ?`,
    )
    .run(row.origin, row.displacedHlc, row.createdAt, row.entityBirthFp, row.uid);
}

/**
 * Delete one display-id alias row (a local alias whose entity was re-keyed is
 * re-inserted under its new entity uid by the caller).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param uid - The alias row's uid.
 * @task T12341
 */
export function deleteDisplayIdAliasNative(nativeDb: DatabaseSync, uid: string): void {
  nativeDb.prepare('DELETE FROM tasks_display_id_aliases WHERE uid = ?').run(uid);
}

/** One row of `tasks_uid_aliases`. */
export interface UidAliasRow {
  readonly uid: string;
  readonly entityTable: string;
  readonly oldUid: string;
  readonly oldBirthFp: string;
  readonly newUid: string;
  readonly origin: string | null;
  readonly displacedHlc: string | null;
  readonly createdAt: string;
}

/**
 * Insert a uid re-key alias row (idempotent on its uid).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param row - The alias.
 * @task T12341
 */
export function insertUidAliasNative(nativeDb: DatabaseSync, row: UidAliasRow): void {
  nativeDb
    .prepare(
      `INSERT OR IGNORE INTO tasks_uid_aliases
         (uid, entity_table, old_uid, old_birth_fp, new_uid, origin, displaced_hlc, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.uid,
      row.entityTable,
      row.oldUid,
      row.oldBirthFp,
      row.newUid,
      row.origin,
      row.displacedHlc,
      row.createdAt,
    );
}

/** One row of `tasks_identity_quarantine`. */
export interface QuarantineRow {
  readonly entityTable: string;
  readonly uid: string;
  readonly birthFp: string;
  readonly reason:
    | 'uid-collision'
    | 'display-id-collision'
    | 'key-collision'
    | 'ref-pending'
    | 'invalid'
    | 'unsupported-wire';
  readonly contestedId: string | null;
  readonly rowJson: string;
  readonly receivedHlc: string | null;
  readonly createdAt: string;
}

/**
 * Hold an incoming row the merge cannot place yet (replacing an older hold of
 * the same row).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param row - The held row.
 * @task T12341
 */
export function insertQuarantineNative(nativeDb: DatabaseSync, row: QuarantineRow): void {
  nativeDb
    .prepare(
      `INSERT INTO tasks_identity_quarantine
         (entity_table, uid, birth_fp, reason, contested_id, row_json, received_hlc, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_table, uid, birth_fp) DO UPDATE SET
         reason = excluded.reason, contested_id = excluded.contested_id,
         row_json = excluded.row_json, received_hlc = excluded.received_hlc,
         created_at = excluded.created_at`,
    )
    .run(
      row.entityTable,
      row.uid,
      row.birthFp,
      row.reason,
      row.contestedId,
      row.rowJson,
      row.receivedHlc,
      row.createdAt,
    );
}

/**
 * Drop a held row (released or superseded).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param key - The held row's table, uid and birth fingerprint.
 * @task T12341
 */
export function deleteQuarantineNative(
  nativeDb: DatabaseSync,
  key: { readonly entityTable: string; readonly uid: string; readonly birthFp: string },
): void {
  nativeDb
    .prepare(
      'DELETE FROM tasks_identity_quarantine WHERE entity_table = ? AND uid = ? AND birth_fp = ?',
    )
    .run(key.entityTable, key.uid, key.birthFp);
}

/**
 * Write a row-identity meta value (the recipe marker, a re-mint record).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param key - Meta key.
 * @param value - Meta value.
 * @task T12341
 */
export function writeRowIdentityMetaNative(
  nativeDb: DatabaseSync,
  key: string,
  value: string,
): void {
  nativeDb
    .prepare(
      `INSERT INTO tasks_row_identity_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

/**
 * Hand a criterion back the uid its deleted predecessor carried (AC uid
 * graveyard re-link, spec §6.5), with that predecessor's birth fingerprint.
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param acId - The criterion to re-link (its uid is NULL).
 * @param uid - The uid to hand back.
 * @param birthFp - The fingerprint that goes with it, when recorded.
 * @returns Rows changed (0 or 1).
 * @task T12341
 */
export function relinkAcUidNative(
  nativeDb: DatabaseSync,
  acId: string,
  uid: string,
  birthFp: string | null,
): number {
  return Number(
    nativeDb
      .prepare(
        'UPDATE tasks_task_acceptance_criteria SET uid = ?, birth_fp = COALESCE(?, birth_fp) WHERE id = ? AND uid IS NULL',
      )
      .run(uid, birthFp, acId).changes,
  );
}

/**
 * Empty the AC uid graveyard (after the open pass consumed it).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @task T12341
 */
export function clearAcUidGraveyardNative(nativeDb: DatabaseSync): void {
  nativeDb.exec('DELETE FROM tasks_ac_uid_graveyard');
}

/** The birth of a stored task, read before an overwrite replaces the row (T12806). */
export interface ReplacedTaskBirth {
  /** Its `created_at` before the overwrite. */
  readonly createdAt: string | null;
  /** Its uid before the overwrite. */
  readonly uid: string | null;
}

/**
 * Read the birth of task `taskId` before an overwrite replaces it.
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param taskId - The task about to be overwritten.
 * @returns Its birth, or `undefined` when there is no such row.
 * @task T12806
 */
export function readReplacedTaskBirthNative(
  nativeDb: DatabaseSync,
  taskId: string,
): ReplacedTaskBirth | undefined {
  return nativeDb
    .prepare('SELECT created_at AS createdAt, uid FROM tasks_tasks WHERE id = ?')
    .get(taskId) as ReplacedTaskBirth | undefined;
}

/**
 * After an overwrite import replaced task `taskId`, keep or re-key its
 * identity (T12806 review):
 *
 * - the SAME task (same id, same birth instant as before the overwrite) keeps
 *   its identity. Sameness is decided on the immutable birth facts, never on
 *   the title or type: a task retitled here and re-imported unchanged stays
 *   the same row;
 * - refused once identity is shared: the overwrite would re-point a uid other
 *   devices hold at different work;
 * - otherwise the task, the natural rows keyed by it (dependencies,
 *   relations, labels) and its criteria are re-derived from the new row, now,
 *   and every AC history row and binding that pointed at one of those
 *   criteria is RE-KEYED to the criterion's new uid, found by the criterion's
 *   old uid as well as by its current id. A binding whose `ac_id` is stale
 *   (#1731) keeps resolving: its evidence is kept, never dropped.
 *
 * @param nativeDb - The project `cleo.db` handle holding the transaction.
 * @param taskId - The overwritten task.
 * @param before - Its birth before the overwrite ({@link readReplacedTaskBirthNative}).
 * @task T12806
 */
export function clearReplacedTaskIdentityNative(
  nativeDb: DatabaseSync,
  taskId: string,
  before?: ReplacedTaskBirth,
): void {
  const row = nativeDb
    .prepare('SELECT uid, birth_fp AS fp, created_at AS createdAt FROM tasks_tasks WHERE id = ?')
    .get(taskId) as { uid: string | null; fp: string | null; createdAt: string | null } | undefined;
  if (!row || (row.uid === null && row.fp === null)) return;
  if (before) {
    const was = parseStoreTimestamp(before.createdAt);
    if (was !== null && was === parseStoreTimestamp(row.createdAt)) {
      return; // the same task, re-imported: its identity stands
    }
  }
  if (rowIdentityShared(nativeDb)) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Task ${taskId} cannot be overwritten by an import: its identity is shared with other devices`,
      {
        fix: 'Import it under a new id (the default duplicate strategy), or edit the task instead of overwriting it.',
        details: { field: 'taskId', actual: taskId },
      },
    );
  }
  const has = (table: string) =>
    nativeDb
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined;
  nativeDb.prepare('UPDATE tasks_tasks SET uid = NULL, birth_fp = NULL WHERE id = ?').run(taskId);
  for (const spec of ROW_IDENTITY.project) {
    if (spec.kind !== 'natural' || !has(spec.table)) continue;
    const cols = (spec.keyRefs ?? []).filter((r) => r.table === 'tasks_tasks').map((r) => r.column);
    if (cols.length === 0) continue;
    nativeDb
      .prepare(
        `UPDATE main.${quoteIdent(spec.table)} SET uid = NULL WHERE ${cols.map((c) => `${quoteIdent(c)} = ?`).join(' OR ')}`,
      )
      .run(...cols.map(() => taskId));
  }
  const children = ['tasks_task_acceptance_criteria_history', 'tasks_evidence_ac_bindings'].filter(
    has,
  );
  const criteria = has('tasks_task_acceptance_criteria')
    ? (nativeDb
        .prepare('SELECT id, uid FROM tasks_task_acceptance_criteria WHERE task_id = ?')
        .all(taskId) as { id: string; uid: string | null }[])
    : [];
  if (criteria.length > 0) {
    nativeDb
      .prepare(
        'UPDATE tasks_task_acceptance_criteria SET uid = NULL, birth_fp = NULL WHERE task_id = ?',
      )
      .run(taskId);
  }
  // Re-derive the task, its natural rows and its criteria now, inside the
  // import transaction, so the children can be re-keyed to the new uids.
  fillRowUids(nativeDb, 'project');
  const newUid = nativeDb.prepare('SELECT uid FROM tasks_task_acceptance_criteria WHERE id = ?');
  let rekeyed = 0;
  for (const ac of criteria) {
    const now = (newUid.get(ac.id) as { uid: string | null } | undefined)?.uid ?? null;
    for (const table of children) {
      // By the criterion's old uid (a stale ac_id keeps it) or its current id.
      rekeyed += Number(
        nativeDb
          .prepare(
            `UPDATE main.${quoteIdent(table)} SET ac_uid = ?, birth_fp = NULL
              WHERE ac_id = ? OR (? IS NOT NULL AND ac_uid = ?)`,
          )
          .run(now, ac.id, ac.uid, ac.uid).changes,
      );
    }
  }
  // Their fingerprints hash the criterion's: re-derive them against the new one.
  if (rekeyed > 0) fillRowUids(nativeDb, 'project');
}

/** Quote an identifier for the dynamic row-identity writes below. */
function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Fill a NULL identity column (`uid`, `birth_fp`, a stored reference uid) of a
 * declared table from its recipe SQL (the row-uid open pass, spec §6.1).
 *
 * @param nativeDb - The `cleo.db` handle holding the cold-open lease.
 * @param table - Declared table.
 * @param column - Identity column.
 * @param valueSql - Recipe expression over `main."<table>"` columns.
 * @param rowid - One row only (the clash fallback); all NULL rows otherwise.
 * @returns Rows written.
 * @task T12341
 */
export function fillIdentityColumnNative(
  nativeDb: DatabaseSync,
  table: string,
  column: string,
  valueSql: string,
  rowid?: number,
): number {
  const col = quoteIdent(column);
  const sql = `UPDATE main.${quoteIdent(table)} SET ${col} = ${valueSql} WHERE ${col} IS NULL`;
  const changes =
    rowid === undefined
      ? nativeDb.prepare(sql).run().changes
      : nativeDb.prepare(`${sql} AND rowid = ?`).run(rowid).changes;
  return Number(changes);
}

/**
 * Clear one pre-release birth fingerprint so the fill re-derives it (spec §12.1).
 *
 * @param nativeDb - The `cleo.db` handle holding the cold-open lease.
 * @param table - Declared minted table.
 * @param rowid - The row.
 * @task T12341
 */
export function clearBirthFpNative(nativeDb: DatabaseSync, table: string, rowid: number): void {
  nativeDb
    .prepare(`UPDATE main.${quoteIdent(table)} SET birth_fp = NULL WHERE rowid = ?`)
    .run(rowid);
}

/**
 * Set the given identity columns of every row of a declared identity table to
 * NULL: the clearing step of a full from-scratch refill on a provably unshared
 * store (T13231). The fill re-derives every value right after.
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param table - Declared identity table.
 * @param columns - Its identity columns present in the store.
 * @task T13231
 */
export function clearIdentityColumnsNative(
  nativeDb: DatabaseSync,
  table: string,
  columns: readonly string[],
): void {
  if (columns.length === 0) return;
  nativeDb
    .prepare(
      `UPDATE main.${quoteIdent(table)} SET ${columns.map((c) => `${quoteIdent(c)} = NULL`).join(', ')}`,
    )
    .run();
}

/**
 * Insert one row into a declared identity table, with the columns the row
 * carries that the table has (a row released from the identity quarantine).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param table - Declared table.
 * @param row - Column → value.
 * @task T12341
 */
export function insertIdentityRowNative(
  nativeDb: DatabaseSync,
  table: string,
  row: Readonly<Record<string, SQLInputValue>>,
): void {
  const have = new Set(
    (
      nativeDb.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]
    ).map((c) => c.name),
  );
  const cols = Object.keys(row).filter((c) => have.has(c));
  nativeDb
    .prepare(
      `INSERT INTO main.${quoteIdent(table)} (${cols.map(quoteIdent).join(', ')}) VALUES (${cols
        .map(() => '?')
        .join(', ')})`,
    )
    .run(...cols.map((c) => row[c] ?? null));
}

/**
 * Give the row of `table` identified by (`oldUid`, `birthFp`) the uid
 * `newUid` (a uid re-key). The birth fingerprint changes only when the row
 * becomes another device's row of the same entity (T16251).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param table - Declared minted table.
 * @param oldUid - The colliding uid.
 * @param birthFp - The row's birth fingerprint.
 * @param newUid - Its new uid.
 * @param newBirthFp - Its new birth fingerprint, when that changes too.
 * @returns Rows changed (0 or 1).
 * @task T12341
 */
export function setRowUidNative(
  nativeDb: DatabaseSync,
  table: string,
  oldUid: string,
  birthFp: string,
  newUid: string,
  newBirthFp: string = birthFp,
): number {
  return Number(
    nativeDb
      .prepare(
        `UPDATE main.${quoteIdent(table)} SET uid = ?, birth_fp = ? WHERE uid = ? AND birth_fp = ?`,
      )
      .run(newUid, newBirthFp, oldUid, birthFp).changes,
  );
}

/** Whether `table` (and, when given, its `column`) exists in `main`. */
function hasMainColumn(nativeDb: DatabaseSync, table: string, column?: string): boolean {
  const cols = nativeDb.prepare(`PRAGMA main.table_info(${quoteIdent(table)})`).all() as Array<{
    name: string;
  }>;
  return cols.length > 0 && (column === undefined || cols.some((c) => c.name === column));
}

/**
 * Rename the counter display key (`D####`, `SN-###`) of one brain row and
 * point the rows that reference it by key at the new key (T13405): a
 * decision's `supersedes` / `superseded_by`, a sticky note's tags. The
 * caller defers foreign keys for the transaction.
 *
 * @param nativeDb - The store handle (project or global).
 * @param table - `brain_decisions` or `brain_sticky_notes`.
 * @param uid - The row's uid.
 * @param fromId - Its current key.
 * @param toId - The new key.
 * @returns Rows changed per `table.column`.
 * @sync-side-effect identity.local-minting the re-mint of a colliding counter key renames its local references (T13405)
 * @task T13405
 */
export function renameBrainDisplayKeyNative(
  nativeDb: DatabaseSync,
  table: 'brain_decisions' | 'brain_sticky_notes',
  uid: string,
  fromId: string,
  toId: string,
): Record<string, number> {
  const out: Record<string, number> = {};
  const run = (tbl: string, col: string, sql: string, ...args: SQLInputValue[]): void => {
    if (!hasMainColumn(nativeDb, tbl, col)) return;
    const n = Number(nativeDb.prepare(sql).run(...args).changes);
    if (n > 0) out[`${tbl}.${col}`] = (out[`${tbl}.${col}`] ?? 0) + n;
  };
  run(
    table,
    'id',
    `UPDATE main.${quoteIdent(table)} SET id = ? WHERE uid = ? AND id = ?`,
    toId,
    uid,
    fromId,
  );
  if (table === 'brain_decisions') {
    for (const col of ['supersedes', 'superseded_by']) {
      run(
        table,
        col,
        `UPDATE main.brain_decisions SET ${quoteIdent(col)} = ? WHERE ${quoteIdent(col)} = ?`,
        toId,
        fromId,
      );
    }
  } else {
    run(
      'brain_sticky_tags',
      'sticky_id',
      'UPDATE main.brain_sticky_tags SET sticky_id = ? WHERE sticky_id = ?',
      toId,
      fromId,
    );
  }
  return out;
}

/**
 * Point every `decision:<fromId>` reference at `decision:<toId>` (T13405):
 * the decision's page node (minted, so its uid stays), the page edges that
 * name it (natural on the raw ids, so each is re-inserted under its new key
 * and the old row deleted), its memory links likewise (T16478), and the `decision:<id>` evidence atoms in task
 * verification payloads. An atom only matches as a whole token, so `D5`
 * never rewrites `D50`.
 *
 * With `onlyOrigin`, only the edges, links and atoms that replica wrote are touched
 * (T13433, T13456): every replica, the re-minting origin included, re-points
 * only its own text, since an atom another replica wrote names whatever that
 * writer had placed under the old key. The writer is the referencing column's
 * field HLC replica in the sync row meta; a row with no meta is local text.
 *
 * @param nativeDb - The store handle (project or global).
 * @param fromId - The decision's old key.
 * @param toId - Its new key.
 * @param onlyOrigin - Limit edges and atoms to those this replica wrote.
 * @param renameNode - Rename the decision's page node (default: when unlimited).
 * @param before - Limit edges and atoms to those written before this time (epoch ms).
 * @returns Rows changed per `table.column`.
 * @sync-side-effect identity.local-minting the re-mint of a colliding counter key renames its local references (T13405)
 * @task T13405
 */
export function repointDecisionReferencesNative(
  nativeDb: DatabaseSync,
  fromId: string,
  toId: string,
  onlyOrigin?: string,
  renameNode: boolean = onlyOrigin === undefined,
  before?: number,
): Record<string, number> {
  const oldNode = `decision:${fromId}`;
  const newNode = `decision:${toId}`;
  const out = repointPageNodeNative(nativeDb, oldNode, newNode, onlyOrigin, renameNode, before);
  if (hasMainColumn(nativeDb, 'brain_memory_links', 'memory_id')) {
    const n = moveNaturalRows(
      nativeDb,
      'brain_memory_links',
      'memory_id',
      fromId,
      toId,
      onlyOrigin,
      before,
    );
    if (n > 0) out['brain_memory_links.memory_id'] = n;
  }
  if (hasMainColumn(nativeDb, 'tasks_tasks', 'verification_json')) {
    const atom = new RegExp(
      `decision:${fromId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`,
      'g',
    );
    const mine = writtenBy(onlyOrigin, 'tasks_tasks', 'verification_json', before);
    const rows = nativeDb
      .prepare(
        `SELECT rowid AS rid, verification_json AS v FROM main.tasks_tasks WHERE instr(verification_json, ?) > 0${mine.sql}`,
      )
      .all(oldNode, ...mine.args) as Array<{ rid: number; v: string }>;
    const write = nativeDb.prepare(
      'UPDATE main.tasks_tasks SET verification_json = ? WHERE rowid = ?',
    );
    let changed = 0;
    for (const r of rows) {
      const next = r.v.replace(atom, newNode);
      if (next !== r.v) changed += Number(write.run(next, r.rid).changes);
    }
    if (changed > 0) out['tasks_tasks.verification_json'] = changed;
  }
  return out;
}

/**
 * SQL limiting an UPDATE to rows whose `col` the replica `origin` wrote, or
 * nothing when unlimited (T13456): the replica of the column's field HLC
 * (`fhlc` entry, else the row HLC), never the row's newest origin, which a
 * later edit of another column moves. A row with no sync meta was never
 * replicated, so it is local text. The HLC wire form is
 * `PPPPPPPPPPPPP-CCCCCC-<replica>`: the replica starts at 22. With `before`
 * (epoch ms), only writes known to be older (T16060).
 */
function writtenBy(
  origin: string | undefined,
  tbl: string,
  col: string,
  before?: number,
): { sql: string; args: string[] } {
  if (origin === undefined) return { sql: '', args: [] };
  const hlc = `(SELECT coalesce(json_extract(m.fhlc, '$.${col}'), m.hlc) FROM main._sync_row_meta m WHERE m.tbl = '${tbl}' AND m.uid = main.${tbl}.uid)`;
  const own = { sql: ` AND coalesce(substr(${hlc}, 22), ?) = ?`, args: [origin, origin] };
  return before === undefined
    ? own
    : {
        sql: `${own.sql} AND substr(${hlc}, 1, 13) < ?`,
        args: [...own.args, String(before).padStart(13, '0')],
      };
}

/**
 * Write the rows of a table with a natural key that name `from` in `col` again
 * under `to`: the uid is a function of the raw key, so a new key is a new row.
 *
 * With `onlyOrigin`, only what that replica wrote moves. Two replicas can write
 * one and the same row, and the store keeps the newest writer. When that is the
 * other one, the row stays as its, and `onlyOrigin` gets its own under `to`
 * (T16478).
 *
 * @returns Rows written under `to`.
 */
function moveNaturalRows(
  nativeDb: DatabaseSync,
  table: 'brain_page_edges' | 'brain_memory_links',
  col: string,
  from: string,
  to: string,
  onlyOrigin?: string,
  before?: number,
): number {
  const cols = (
    nativeDb.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{ name: string }>
  )
    .map((c) => c.name)
    .filter((c) => c !== 'uid');
  const list = cols.map(quoteIdent).join(', ');
  const values = cols.map((c) => (c === col ? '?' : quoteIdent(c))).join(', ');
  const named = `${quoteIdent(col)} = ?${table === 'brain_memory_links' ? " AND memory_type = 'decision'" : ''}`;
  // The key columns are identity (no field HLC); created_at is written once,
  // at the row's birth, so its field HLC names the row's writer.
  const mine = writtenBy(onlyOrigin, table, 'created_at', before);
  const also =
    onlyOrigin !== undefined && hasMainColumn(nativeDb, '_sync_op', 'uid')
      ? {
          sql: ` OR (SELECT o.o FROM main._sync_op o JOIN main._sync_txn t ON t.txn = o.txn
                WHERE o.tbl = '${table}' AND o.uid = main.${table}.uid AND t.replica = ?
                  AND o.o IN ('I', 'D')${before === undefined ? '' : ' AND substr(o.hlc, 1, 13) < ?'}
                ORDER BY t.local_seq DESC, o.idx DESC LIMIT 1) = 'I'`,
          args: [onlyOrigin, ...(before === undefined ? [] : [String(before).padStart(13, '0')])],
        }
      : { sql: '', args: [] };
  const moved = Number(
    nativeDb
      .prepare(
        `INSERT OR IGNORE INTO main.${table} (${list}) SELECT ${values} FROM main.${table} WHERE ${named} AND ((1${mine.sql})${also.sql})`,
      )
      .run(to, from, ...mine.args, ...also.args).changes,
  );
  nativeDb.prepare(`DELETE FROM main.${table} WHERE ${named}${mine.sql}`).run(from, ...mine.args);
  return moved;
}

/**
 * Point the memory links that the writer of `hlc` wrote before it to the decision
 * `fromId` at `toId` (T16478). For stores of a release that gave the decision its
 * new number and left its links behind: at `hlc` that writer gave the number up,
 * so all it wrote before meant the decision that has `toId` now.
 *
 * @param nativeDb - The project store.
 * @param fromId - The number the decision lost.
 * @param toId - Its number now.
 * @param hlc - When its device gave it the new number.
 * @returns Links moved.
 * @sync-side-effect identity.local-minting links that an earlier re-mint left behind follow the decision (T16478)
 * @task T16478
 */
export function repointEarlierLinksNative(
  nativeDb: DatabaseSync,
  fromId: string,
  toId: string,
  hlc: string,
): number {
  const rows = nativeDb
    .prepare(
      `SELECT l.uid FROM main.brain_memory_links l JOIN main._sync_row_meta m ON m.tbl = 'brain_memory_links' AND m.uid = l.uid
        WHERE l.memory_type = 'decision' AND l.memory_id = ?
          AND substr(coalesce(json_extract(m.fhlc, '$.created_at'), m.hlc), 22) = substr(?, 22)
          AND coalesce(json_extract(m.fhlc, '$.created_at'), m.hlc) < ?`,
    )
    .all(fromId, hlc, hlc) as Array<{ uid: string }>;
  for (const { uid } of rows) {
    nativeDb
      .prepare(
        `INSERT OR IGNORE INTO main.brain_memory_links (memory_type, memory_id, task_id, link_type, created_at)
         SELECT memory_type, ?, task_id, link_type, created_at FROM main.brain_memory_links WHERE uid = ?`,
      )
      .run(toId, uid);
    nativeDb.prepare('DELETE FROM main.brain_memory_links WHERE uid = ?').run(uid);
  }
  return rows.length;
}

/**
 * Rename a page node (minted, so its uid stays) and re-insert the page edges
 * that name it under their new natural key: the graph half of a counter-key
 * re-mint, for `decision:<id>` (T13405) and `task:<id>` (T16060) nodes.
 *
 * @param nativeDb - The store handle (project or global).
 * @param oldNode - The node's id.
 * @param newNode - Its new id.
 * @param onlyOrigin - Limit edges to those this replica wrote.
 * @param renameNode - Rename the node itself (default: when unlimited).
 * @param before - Limit edges to those written before this time (epoch ms).
 * @returns Rows changed per `table.column`.
 * @sync-side-effect identity.local-minting the re-mint of a colliding counter key renames its graph node (T16060)
 * @task T16060
 */
export function repointPageNodeNative(
  nativeDb: DatabaseSync,
  oldNode: string,
  newNode: string,
  onlyOrigin?: string,
  renameNode: boolean = onlyOrigin === undefined,
  before?: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (key: string, n: number): void => {
    if (n > 0) out[key] = (out[key] ?? 0) + n;
  };
  if (renameNode && hasMainColumn(nativeDb, 'brain_page_nodes', 'id')) {
    add(
      'brain_page_nodes.id',
      Number(
        nativeDb
          .prepare('UPDATE main.brain_page_nodes SET id = ? WHERE id = ?')
          .run(newNode, oldNode).changes,
      ),
    );
  }
  if (hasMainColumn(nativeDb, 'brain_page_edges', 'from_id')) {
    for (const col of ['from_id', 'to_id']) {
      add(
        `brain_page_edges.${col}`,
        moveNaturalRows(nativeDb, 'brain_page_edges', col, oldNode, newNode, onlyOrigin, before),
      );
    }
  }
  return out;
}

/**
 * Point a stored reference uid column (`ac_uid`) of the rows that reference
 * the re-keyed row by key at its new uid. Scoped by the key column, so a row
 * referencing the OTHER holder of a colliding uid is never touched.
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param table - Table holding the column.
 * @param column - The stored reference uid column.
 * @param fromColumn - The column that references the row by key (`ac_id`).
 * @param key - The re-keyed row's local key.
 * @param oldUid - Old referenced uid.
 * @param newUid - New referenced uid.
 * @returns Rows changed.
 * @task T12341
 */
export function rewriteStoredRefUidNative(
  nativeDb: DatabaseSync,
  table: string,
  column: string,
  fromColumn: string,
  key: string,
  oldUid: string,
  newUid: string,
): number {
  const col = quoteIdent(column);
  return Number(
    nativeDb
      .prepare(
        `UPDATE main.${quoteIdent(table)} SET ${col} = ? WHERE ${col} = ? AND ${quoteIdent(fromColumn)} = ?`,
      )
      .run(newUid, oldUid, key).changes,
  );
}

/**
 * Clear one row's uid so the natural recipe re-derives it (a uid re-key
 * changed an endpoint's uid).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param table - Declared natural table.
 * @param rowid - The row.
 * @task T12341
 */
export function clearRowUidNative(nativeDb: DatabaseSync, table: string, rowid: number): void {
  nativeDb.prepare(`UPDATE main.${quoteIdent(table)} SET uid = NULL WHERE rowid = ?`).run(rowid);
}

/**
 * Delete a row-identity meta value (a re-mint record that moved with a re-key).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param key - Meta key.
 * @task T12341
 */
export function deleteRowIdentityMetaNative(nativeDb: DatabaseSync, key: string): void {
  nativeDb.prepare('DELETE FROM tasks_row_identity_meta WHERE key = ?').run(key);
}

/**
 * Set a natural row's uid by its current uid (a re-key re-derives the natural
 * uids keyed by the re-keyed row; a receiver applies the published values).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param table - Declared natural table.
 * @param oldUid - Current uid.
 * @param newUid - New uid.
 * @returns Rows changed.
 * @task T12341
 */
export function setNaturalUidNative(
  nativeDb: DatabaseSync,
  table: string,
  oldUid: string,
  newUid: string,
): number {
  return Number(
    nativeDb
      .prepare(`UPDATE main.${quoteIdent(table)} SET uid = ? WHERE uid = ?`)
      .run(newUid, oldUid).changes,
  );
}

/**
 * Rewrite a held row (identity quarantine) under a new uid: a uid re-key of a
 * row this replica holds but has not placed.
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param key - The held row's table, uid and birth fingerprint.
 * @param newUid - Its new uid.
 * @param rowJson - Its wire form with the new uid.
 * @task T12341
 */
export function rekeyQuarantineNative(
  nativeDb: DatabaseSync,
  key: { readonly entityTable: string; readonly uid: string; readonly birthFp: string },
  newUid: string,
  rowJson: string,
): void {
  nativeDb
    .prepare(
      `UPDATE tasks_identity_quarantine SET uid = ?, row_json = ?
        WHERE entity_table = ? AND uid = ? AND birth_fp = ?`,
    )
    .run(newUid, rowJson, key.entityTable, key.uid, key.birthFp);
}

/**
 * Add labels to a task's label junction (idempotent), for writers that
 * insert a task with raw SQL (the sentient proposal ticks).
 *
 * @param nativeDb - The project `cleo.db` handle.
 * @param taskId - The task.
 * @param labels - Labels to add.
 * @task T12341
 */
export function addTaskLabelsNative(
  nativeDb: DatabaseSync,
  taskId: string,
  labels: readonly string[],
): void {
  const stmt = nativeDb.prepare(
    'INSERT OR IGNORE INTO tasks_task_labels (task_id, label) VALUES (?, ?)',
  );
  for (const label of labels) stmt.run(taskId, label);
}

// One queue per shared native handle, independent of accessor identity. These
// hold coordination state only; the ProjectStore remains the owner of handles.
const taskTransactionQueue = new WeakMap<DatabaseSync, Promise<void>>();
/** One lexical transaction lifetime; its queue serializes sibling savepoints. */
class TaskTransactionScope {
  active = true;
  pending = Promise.resolve();
  constructor(
    readonly native: DatabaseSync,
    readonly parent?: TaskTransactionScope,
  ) {}
  assertActive(): void {
    if (!this.active) throw new Error('Transaction scope has ended');
  }
}
const taskTransactionContext = new AsyncLocalStorage<TaskTransactionScope>();

function activeTransactionScope(native: DatabaseSync): TaskTransactionScope | undefined {
  let scope = taskTransactionContext.getStore();
  while (scope) {
    if (!scope.active) return undefined;
    if (scope.native === native) return scope;
    scope = scope.parent;
  }
  return undefined;
}

/**
 * Serialize work with the foreground writers and committed effects of one
 * native handle, without opening a SQL transaction: `work` starts once every
 * earlier queued transaction or effect on `native` has finished, and later
 * ones wait for it. The change journal's apply frame (T12344, spec §3.2 step
 * 2) runs through this so a remote apply never interleaves with a local
 * accessor transaction on the same handle.
 *
 * @param native - The shared native handle.
 * @param work - The work; it opens its own transaction if it needs one.
 * @returns What `work` returned.
 * @example
 * ```ts
 * await scheduleTaskBackground(native, async () => applyFrame());
 * ```
 */
export async function scheduleTaskBackground<T>(
  native: DatabaseSync,
  work: () => Promise<T>,
): Promise<T> {
  const previous = taskTransactionQueue.get(native) ?? Promise.resolve();
  const released = Promise.withResolvers<void>();
  const tail = previous.then(() => released.promise);
  taskTransactionQueue.set(native, tail);
  await previous;
  const scope = new TaskTransactionScope(native);
  try {
    return await taskTransactionContext.run(scope, work);
  } finally {
    await scope.pending;
    scope.active = false;
    released.resolve();
    if (taskTransactionQueue.get(native) === tail) taskTransactionQueue.delete(native);
  }
}

/**
 * Run `work` in its turn among the writers of one native handle: at once inside the
 * caller's own transaction, else after every other caller's. A bare write that runs
 * while another caller's transaction is open joins it, and is lost if it rolls back.
 *
 * @param native - The shared native handle.
 * @param work - The write, with the reads it decides on.
 * @returns What `work` returned.
 * @task T15876
 */
export async function inWriteTurn<T>(native: DatabaseSync, work: () => Promise<T>): Promise<T> {
  if (activeTransactionScope(native)) return work();
  return scheduleTaskBackground(native, work);
}

/**
 * Compatible task-accessor name for the shared project ownership capture policy.
 * @remarks This is the same function as `captureProjectScope`; identity validation
 * and routing policy live in the dependency-leaf project scope module.
 * @example
 * ```ts
 * const scope = captureTaskAccessorScope(getProjectRoot(), worktreeScope.getStore());
 * ```
 */
export { captureProjectScope as captureTaskAccessorScope } from '../project-scope.js';

/** The claim lease columns, selected alongside a row's version (T12502). */
const CLAIM_COLUMNS = {
  claimedBySession: schema.tasks.claimedBySession,
  claimedByAgent: schema.tasks.claimedByAgent,
  claimedAt: schema.tasks.claimedAt,
  leaseExpiresAt: schema.tasks.leaseExpiresAt,
  claimEpoch: schema.tasks.claimEpoch,
} as const;

/**
 * The claim compare-and-set predicate for an UPDATE's WHERE clause (T12502).
 * The SQL mirror of `claimAllows`; `force` adds no predicate.
 *
 * @param guard - The claim guard.
 * @param allowedHolders - Holders `acquire` / `take-over` may replace even
 *   while live (spawn family, or a closed session for explicit takeover).
 */
function claimPredicate(
  guard: TaskClaimGuard,
  allowedHolders: readonly string[],
  taskId: string,
): SQL | undefined {
  const holder = schema.tasks.claimedBySession;
  if (guard.mode === 'force') {
    return guard.expectedEpoch === undefined
      ? undefined
      : eq(schema.tasks.claimEpoch, guard.expectedEpoch);
  }
  const mine = guard.sessionId === null ? undefined : eq(holder, guard.sessionId);
  if (guard.mode === 'renew' || guard.mode === 'release') {
    const base = mine ?? sql`0`;
    return guard.expectedEpoch === undefined
      ? base
      : and(base, eq(schema.tasks.claimEpoch, guard.expectedEpoch));
  }
  const related = allowedHolders.length > 0 ? inArray(holder, [...allowedHolders]) : undefined;
  const expired =
    guard.mode === 'take-over'
      ? or(isNull(schema.tasks.leaseExpiresAt), lte(schema.tasks.leaseExpiresAt, guard.now))
      : undefined;
  const base = or(isNull(holder), mine, related, expired);
  const reservation =
    guard.mode === 'acquire' || guard.mode === 'take-over'
      ? sql`NOT EXISTS (
          SELECT 1 FROM tasks_task_claim_reservations
          WHERE task_id = ${taskId} AND until > ${guard.now} AND reserved_for <> ${guard.agentId ?? ''}
        )`
      : undefined;
  // @sync-invariant task.claim.stale-epoch the compare-and-set refuses a stale generation
  return and(
    base,
    guard.expectedEpoch === undefined
      ? undefined
      : eq(schema.tasks.claimEpoch, guard.expectedEpoch),
    reservation,
  );
}

/** How long after a local rename a write to the old id is still read as meant for the renamed task. */
export const RENAMED_RECENT_MS = 24 * 60 * 60 * 1000;

/** Local record of one rename of a task's display id (key `renamed_from:tasks_tasks:<old id>`). */
interface LocalRenameRecord {
  readonly uid: string;
  /** The task version a caller holding the old id read last. */
  readonly fromVersion: string;
  readonly toId: string;
  readonly at: string;
}

/**
 * A session row's `scope.type` in SQL, read the way {@link rowToSession} reads
 * `scope_json` (T14453): JSON that does not parse, an empty value or JSON
 * `null` is the global scope, a non-object has no type. A bare `json_extract`
 * throws on malformed JSON, so one bad row would fail every filtered read.
 */
/**
 * Stored bytes an unfiltered session read would materialise: every debrief,
 * handoff, notes and stats blob. `octet_length` reads the record header,
 * not the overflow pages, so this costs milliseconds even on a 3 GB store.
 *
 * @task T14856
 */
async function wholeSessionReadBytes(db: Awaited<ReturnType<typeof getDb>>): Promise<number> {
  const t = schema.sessions;
  const row = await db
    .select({
      bytes: sql<number>`coalesce(sum(octet_length(${t.debriefJson})), 0)
        + coalesce(sum(octet_length(${t.handoffJson})), 0)
        + coalesce(sum(octet_length(${t.notesJson})), 0)
        + coalesce(sum(octet_length(${t.statsJson})), 0)`,
    })
    .from(t)
    .get();
  return Number(row?.bytes ?? 0);
}

function sessionScopeTypeSql(scopeJson: typeof schema.sessions.scopeJson): SQL {
  return sql`(CASE WHEN ${scopeJson} IS NULL OR ${scopeJson} = '' OR NOT json_valid(${scopeJson}) THEN 'global' WHEN json_type(${scopeJson}) = 'null' THEN 'global' WHEN json_type(${scopeJson}) = 'object' THEN json_extract(${scopeJson}, '$.type') END)`;
}

/**
 * The WHERE conditions a {@link SessionLoadFilter} or {@link SessionCountFilter}
 * narrows by (T14453, T14860). One builder serves the load and the count, so a
 * count always matches the rows a load of the same filter returns.
 */
function sessionFilterConditions(filter: SessionLoadFilter): SQL[] {
  const t = schema.sessions;
  const conditions: SQL[] = [];
  if (filter.id !== undefined) conditions.push(eq(t.id, filter.id));
  if (filter.status !== undefined) conditions.push(eq(t.status, filter.status));
  if (filter.excludeStatus !== undefined) conditions.push(ne(t.status, filter.excludeStatus));
  if (filter.scopeType !== undefined)
    conditions.push(sql`${sessionScopeTypeSql(t.scopeJson)} = ${filter.scopeType}`);
  if (filter.withHandoff) conditions.push(or(isNotNull(t.handoffJson), isNotNull(t.debriefJson))!);
  if (filter.newestEnded) conditions.push(isNotNull(t.endedAt));
  const before = filter.newestEnded?.before;
  if (before) conditions.push(sql`(${t.endedAt}, ${t.id}) < (${before.endedAt}, ${before.id})`);
  return conditions;
}

/**
 * `queryTasks({ summary: true })` columns (T14682): every task column but the
 * free text a ranking or a briefing never reads.
 */
const {
  description: _description,
  notesJson: _notesJson,
  acceptanceJson: _acceptanceJson,
  filesJson: _filesJson,
  verificationJson: _verificationJson,
  ...SUMMARY_TASK_COLUMNS
} = getTableColumns(schema.tasks);

/** Ids bound per query by `loadTaskText` (T15079), under SQLite's variable cap. */
const TASK_TEXT_CHUNK = 500;

/**
 * Session columns without the debrief and handoff blobs (T14888): a list of
 * every session read with them reached 779 MB on one store and died building
 * the JSON string. Read back, the two blobs are null.
 */
const {
  handoffJson: _handoffJson,
  debriefJson: _debriefJson,
  ...LEAN_SESSION_COLUMNS
} = getTableColumns(schema.sessions);

/** The left-out blobs of a lean session row, read back as absent. */
const LEAN_SESSION_TEXT = { handoffJson: null, debriefJson: null } as const;

/** Ids bound per query when reading a page of sessions by id. */
const SESSION_ID_CHUNK = 500;

function renameRecordKey(fromId: string): string {
  return `renamed_from:tasks_tasks:${fromId}`;
}

function hasIdentityMeta(nativeDb: DatabaseSync): boolean {
  return (
    nativeDb
      .prepare(
        "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'tasks_row_identity_meta'",
      )
      .get() !== undefined
  );
}

/**
 * Remember, locally, that `fromId` named the task `uid` at version
 * `fromVersion` until now (T12800). Local-only (`tasks_row_identity_meta`):
 * it answers "what did a caller of THIS store mean by `fromId`", which only
 * this store's history can.
 */
function recordLocalRename(
  nativeDb: DatabaseSync,
  uid: string,
  fromId: string,
  toId: string,
  fromVersion: string,
): void {
  if (!hasIdentityMeta(nativeDb)) return;
  const record: LocalRenameRecord = { uid, fromVersion, toId, at: new Date().toISOString() };
  writeRowIdentityMetaNative(nativeDb, renameRecordKey(fromId), JSON.stringify(record));
}

/**
 * Refuse a guarded write that names a display id its task no longer carries
 * (T12800), when the caller can only mean the renamed task:
 *
 * - it expects EXACTLY the version the renamed task had when it left the id
 *   (the version the caller read under the old id), and that is not the
 *   current holder's version: a stale write on the current holder stays a
 *   plain `E_CONFLICT`;
 * - or it renews or releases a claim the caller's session holds on the
 *   renamed task (acquiring or taking over the new holder is legitimate: a
 *   pivot claims its target before it releases its source);
 * - or no row holds the old id any more.
 *
 * Only a RECENT rename counts ({@link RENAMED_RECENT_MS}), and only one this
 * store performed (the local rename record). `E_TASK_RENAMED` carries the new
 * id in its details.
 */
function assertNotRenamed(
  nativeDb: DatabaseSync | null,
  taskId: string,
  guard: TaskWriteGuard,
  current: (TaskVersionSource & Partial<TaskClaimColumns>) | undefined,
): void {
  if (!nativeDb || !hasIdentityMeta(nativeDb)) return;
  const raw = nativeDb
    .prepare('SELECT value FROM tasks_row_identity_meta WHERE key = ?')
    .get(renameRecordKey(taskId)) as { value: string } | undefined;
  if (!raw) return;
  let record: LocalRenameRecord;
  try {
    record = JSON.parse(raw.value) as LocalRenameRecord;
  } catch {
    return;
  }
  if (Date.now() - Date.parse(record.at) > RENAMED_RECENT_MS) return;
  const renamed = nativeDb
    .prepare('SELECT id, claimed_by_session AS claimedBySession FROM tasks_tasks WHERE uid = ?')
    .get(record.uid) as { id: string; claimedBySession: string | null } | undefined;
  if (!renamed || renamed.id === taskId) return;
  const expected = guard.expectedUpdatedAt;
  const session = guard.claim?.sessionId ?? null;
  const holdsRenamedClaim =
    session !== null &&
    (guard.claim?.mode === 'renew' || guard.claim?.mode === 'release') &&
    renamed.claimedBySession === session &&
    current?.claimedBySession !== session;
  const readRenamed =
    expected !== undefined &&
    expected === record.fromVersion &&
    (current === undefined || taskVersion(current) !== expected);
  if (!(current === undefined || holdsRenamedClaim || readRenamed)) return;
  throw new CleoError(
    ExitCode.TASK_RENAMED,
    `Task ${taskId} is now ${renamed.id}: sync re-numbered it after a display-id collision, and ${taskId} ${current ? 'names another task' : 'names no task'}; nothing was written`,
    {
      fix: `Re-read it with 'cleo show ${renamed.id}' and retry against ${renamed.id}.`,
      details: { field: 'taskId', actual: taskId, expected: renamed.id },
    },
  );
}

/** Reject a write whose retained claim generation differs from the caller's. */
function assertClaimEpoch(
  taskId: string,
  row: Pick<TaskClaimColumns, 'claimEpoch'>,
  expectedEpoch: number,
  operation: string,
): void {
  if ((row.claimEpoch ?? 0) === expectedEpoch) return;
  // @sync-invariant task.claim.stale-epoch a retained generation rejects stale writers
  throw new CleoError(
    ExitCode.TASK_CLAIMED,
    `Cannot ${operation} ${taskId}: retained claim epoch ${row.claimEpoch ?? 0} does not match expected epoch ${expectedEpoch}`,
    {
      fix: `Read the current claim before retrying: cleo claim show ${taskId}`,
      details: {
        field: 'claimEpoch',
        taskId,
        actual: row.claimEpoch ?? 0,
        expected: expectedEpoch,
      },
    },
  );
}

/** Throw `E_TASK_CLAIMED` when the stored holder refuses this claim write. */
function assertClaimAllowed(
  taskId: string,
  row: TaskClaimColumns,
  guard: TaskClaimGuard,
  allowedHolders: readonly string[],
  holderSession?: Pick<Session, 'name' | 'status'>,
): void {
  const stored = claimFromColumns(row);
  if (guard.expectedEpoch !== undefined) {
    assertClaimEpoch(taskId, row, guard.expectedEpoch, guard.mode);
  }
  if (
    claimAllows(
      stored,
      guard.mode,
      guard.sessionId,
      guard.now,
      allowedHolders,
      guard.agentId ?? null,
      guard.expectedEpoch,
    )
  ) {
    return;
  }
  if (
    !stored &&
    guard.expectedEpoch !== undefined &&
    (guard.mode === 'acquire' || guard.mode === 'take-over' || guard.mode === 'force')
  ) {
    return;
  }
  if (!stored) {
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `Task ${taskId} has no claim held by session ${guard.sessionId ?? '(unbound)'} to ${guard.mode}`,
      { fix: `Take the claim first: cleo claim ${taskId}` },
    );
  }
  throw taskClaimedError(
    taskId,
    stored,
    { sessionId: guard.sessionId, agentId: guard.agentId ?? null },
    guard.now,
    'claim',
    guard.mode === 'renew',
    holderSession,
    guard.holderLiveness,
  );
}

/**
 * The holders an `acquire` / `take-over` claim write may replace even while
 * their lease is live (T12502): the explicit hand-off source, plus the
 * caller's claim family — the session that spawned it and the sessions it
 * spawned (`tasks_sessions.spawned_by_session_id`, written only by the spawn
 * itself). The self-declared `parent_session_id` (from
 * `CLEO_PARENT_SESSION_ID` at `session start`) is NOT trusted here: any
 * process can name any parent, so honouring it would let a forged child take
 * a live lease silently. A spawned worker whose calls
 * resolve to its orchestrator's session, or an orchestrator taking a task
 * back from its own worker, is a hand-off, not a conflict.
 *
 * @param db - The project DB handle (inside the write transaction).
 * @param guard - The claim guard.
 * @returns Distinct session ids other than the caller's.
 */
async function claimAllowedHolders(
  db: Awaited<ReturnType<typeof getDb>>,
  guard: TaskClaimGuard,
): Promise<string[]> {
  if (guard.mode !== 'acquire' && guard.mode !== 'take-over') return [];
  const holders = new Set<string>();
  if (guard.handoffFrom) holders.add(guard.handoffFrom);
  const sessionId = guard.sessionId;
  if (sessionId) {
    const [self] = await db
      .select({ parent: schema.sessions.spawnedBySessionId })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .limit(1)
      .all();
    if (self?.parent) holders.add(self.parent);
    const children = await db
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(eq(schema.sessions.spawnedBySessionId, sessionId))
      .all();
    for (const child of children) holders.add(child.id);
    holders.delete(sessionId);
  }
  return [...holders];
}

/**
 * Bind all asynchronous accessor methods, including transaction ports, to one project.
 * @typeParam T - Concrete accessor contract retained by the scoped wrapper.
 * @param accessor - Canonical, safety-wrapped, or transaction accessor to bind.
 * @param scope - Immutable project scope captured at construction.
 * @returns An accessor preserving method arguments, results and receiver semantics.
 * @remarks The wrapper changes only worktree path scope. The existing transaction
 * AsyncLocalStorage, savepoint queues and postcommit result semantics remain authoritative.
 * A newly inherited execution cannot bypass a captured operation's cancellation or ownership.
 * @example
 * ```ts
 * const bound = bindTaskAccessorScope(accessor, scope);
 * await bound.upsertSingleTask(task);
 * ```
 */
export function bindTaskAccessorScope<T extends DataAccessor | TransactionAccessor>(
  accessor: T,
  scope: WorktreeScope,
): T {
  return new Proxy(accessor, {
    get(target, property) {
      const value = target[property as keyof T];
      if (typeof value !== 'function') return value;
      return new Proxy(value, {
        async apply(method, _receiver, args) {
          const activeExecution = worktreeScope.getStore()?.execution;
          if (scope.execution && activeExecution && scope.execution !== activeExecution)
            throw new Error('Task accessor cannot replace another captured execution authority.');
          const invocationScope = captureTaskAccessorScope(scope.worktreeRoot, {
            ...scope,
            execution: scope.execution ?? activeExecution,
          });
          return worktreeScope.run(invocationScope, () => Reflect.apply(method, target, args));
        },
      });
    },
  });
}

// ---- Accessor factory ----

/**
 * Create a SQLite-backed DataAccessor.
 *
 * Opens (or creates) the consolidated SQLite database at `.cleo/cleo.db` and returns
 * a DataAccessor that materializes/dematerializes whole-file structures
 * from the relational tables.
 *
 * @param cwd - Explicit project root, or canonical root captured before initialization.
 * @returns An accessor whose methods and transaction ports retain captured ownership.
 * @remarks Later ambient scope changes cannot redirect this accessor's I/O. Active
 * execution ownership is checked against persisted identity before method entry.
 * @example
 * ```ts
 * const accessor = await createSqliteDataAccessor('/projects/example');
 * const task = await accessor.loadSingleTask('T001');
 * ```
 */
export async function createSqliteDataAccessor(cwd?: string): Promise<DataAccessor> {
  const scope = captureTaskAccessorScope(
    resolve(cwd ?? getProjectRoot()),
    worktreeScope.getStore(),
  );
  return worktreeScope.run(scope, async () =>
    bindTaskAccessorScope(await createOwnedSqliteDataAccessor(scope.worktreeRoot, scope), scope),
  );
}

/** Construct the raw implementation inside its already captured project scope. */
async function createOwnedSqliteDataAccessor(
  cwd: string,
  accessorScope: WorktreeScope,
): Promise<DataAccessor> {
  // Eagerly initialize the database to ensure tables exist
  await getDb(cwd);

  /** Load all task IDs for cross-task dependency validation. */
  async function getAllTaskIds(): Promise<Set<string>> {
    const db = await getDb(cwd);
    const rows = await db.select({ id: schema.tasks.id }).from(schema.tasks).all();
    return new Set(rows.map((r) => r.id));
  }

  async function requireNativeDb() {
    await getDb(cwd);
    const nativeDb = getNativeTasksDb(cwd);
    if (!nativeDb) throw new Error('Native database not initialized');
    return nativeDb;
  }

  const accessor: DataAccessor = {
    engine: 'sqlite' as const,

    // ---- loadArchive ----

    async loadArchive(): Promise<ArchiveFile | null> {
      const db = await getDb(cwd);

      // Query tasks where status = 'archived'
      const archivedRows = await db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.status, 'archived'))
        .all();

      if (archivedRows.length === 0) return null;

      const archivedTasks: Task[] = archivedRows.map((row) => {
        const task = rowToTask(row);
        // Restore the original terminal status for the archive representation
        // but keep the archived metadata accessible
        return {
          ...task,
          // In archive files, tasks retain their pre-archive status if available,
          // but since we store as 'archived' in DB, use the archived info
          archivedAt: row.archivedAt ?? undefined,
          archiveReason: row.archiveReason ?? undefined,
          cycleTimeDays: row.cycleTimeDays ?? undefined,
        } as Task & { archivedAt?: string; archiveReason?: string; cycleTimeDays?: number };
      });

      // Load dependencies and relations for archived tasks, filtering orphaned refs
      if (archivedTasks.length > 0) {
        // Also load all active task IDs so we can validate cross-references
        const activeRows = await db
          .select({ id: schema.tasks.id })
          .from(schema.tasks)
          .where(ne(schema.tasks.status, 'archived'))
          .all();
        const allKnownIds = new Set([
          ...archivedTasks.map((t) => t.id),
          ...activeRows.map((r) => r.id),
        ]);
        await loadDependenciesForTasks(db, archivedTasks, allKnownIds);
        await loadRelationsForTasks(db, archivedTasks);
      }

      return {
        archivedTasks,
        version: '1.0.0',
      };
    },

    // ---- saveArchive ----

    async saveArchive(data: ArchiveFile): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);

        // Pre-compute archive IDs + active task IDs for dependency validation
        const archiveIds = new Set(data.archivedTasks.map((t) => t.id));
        const activeRows = await db
          .select({ id: schema.tasks.id })
          .from(schema.tasks)
          .where(ne(schema.tasks.status, 'archived'))
          .all();
        const validDepIds = new Set([...archiveIds, ...activeRows.map((r) => r.id)]);

        // Collect dependency data for batch update
        const depBatch: Array<{ taskId: string; deps: string[] }> = [];

        for (const task of data.archivedTasks) {
          const row = archivedTaskToRow(task);

          // Extract archive-specific fields if they exist on the task object
          const taskAny = task as Task & {
            archivedAt?: string;
            archiveReason?: ArchiveReasonValue;
            cycleTimeDays?: number;
          };

          const archiveFields = {
            archivedAt: taskAny.archivedAt ?? row.completedAt ?? new Date().toISOString(),
            // T11578 · AC1: default to the canonical tombstone enum value
            // (`'completed-unverified'`) — the legacy `'completed'` literal is
            // not a member of the T1408 enum and would violate the consolidated
            // `tasks_tasks.archive_reason` CHECK constraint.
            archiveReason: taskAny.archiveReason ?? ARCHIVE_REASON_TOMBSTONE,
            cycleTimeDays: taskAny.cycleTimeDays ?? null,
          };

          // allowOrphanParent=true: bulk archive writes tolerate missing parents (T5034)
          await upsertTask(db, row, archiveFields, true);
          depBatch.push({ taskId: task.id, deps: task.depends ?? [] });
        }

        // Single batch operation for all dependency updates
        await batchUpdateDependencies(db, depBatch, validDepIds);
      });
    },

    // ---- loadSessions ----

    async loadSessions(filter?: SessionLoadFilter): Promise<Session[]> {
      const db = await getDb(cwd);
      if (!filter) {
        // T14856: a whole-table read on a bloated store used to grow the heap
        // until V8 aborted (exit 134). Refuse it with a typed error first.
        // Lazy: only the whole-table path pays for the guard module, which keeps
        // `cleo show` and friends inside their startup module budgets (gate 39).
        const { assertHeapHeadroom } = await import('../resources/heap-guard.js');
        assertHeapHeadroom({
          operation: 'Reading every session',
          storedBytes: await wholeSessionReadBytes(db),
          fix:
            'Run "cleo doctor" to see the store size, then "cleo session archive" to move old ' +
            'ended-session payloads out of the database (reversible with "cleo session archive-restore <file>").',
        });
        return (await db.select().from(schema.sessions).all()).map(rowToSession);
      }
      // T14453: narrow in SQL — a whole-table read materialises every debrief
      // and handoff blob, which exhausted the heap on a 2.2 GB store.
      const t = schema.sessions;
      const conditions = sessionFilterConditions(filter);
      const where = conditions.length > 0 ? and(...conditions) : undefined;
      if (filter.newestStarted) {
        // T14860: the newest-first window in SQL. Page on the id alone, then
        // read only the page's rows, like newestEnded below. A window without
        // a limit is an ordering of every matching row (SQLite: LIMIT -1).
        const { limit, offset } = filter.newestStarted;
        const startedPage = await db
          .select({ id: t.id })
          .from(t)
          .where(where)
          .orderBy(desc(t.startedAt), desc(t.id))
          .limit(limit ?? -1)
          .offset(offset ?? 0)
          .all();
        if (startedPage.length === 0) return [];
        const startedIds = startedPage.map((row) => row.id);
        const startedById = new Map<string, Session>();
        // Chunked: an id list past SQLITE_MAX_VARIABLE_NUMBER cannot be bound.
        for (let at = 0; at < startedIds.length; at += SESSION_ID_CHUNK) {
          const chunk = startedIds.slice(at, at + SESSION_ID_CHUNK);
          const rows = filter.lean
            ? (await db.select(LEAN_SESSION_COLUMNS).from(t).where(inArray(t.id, chunk)).all()).map(
                (row) => ({ ...row, ...LEAN_SESSION_TEXT }),
              )
            : await db.select().from(t).where(inArray(t.id, chunk)).all();
          for (const row of rows) startedById.set(row.id, rowToSession(row));
        }
        return startedIds.flatMap((id) => {
          const session = startedById.get(id);
          return session ? [session] : [];
        });
      }
      if (!filter.newestEnded)
        return (await db.select().from(t).where(where).all()).map(rowToSession);
      // Page on the id alone, then read only the page's rows: ordering a
      // `SELECT *` reads every row's debrief overflow pages (T14453).
      const page = await db
        .select({ id: t.id })
        .from(t)
        .where(where)
        .orderBy(desc(t.endedAt), desc(t.id))
        .limit(filter.newestEnded.limit)
        .all();
      if (page.length === 0) return [];
      const ids = page.map((row) => row.id);
      const byId = new Map<string, Session>();
      // T15479: honour `lean` and chunk the id list, like newestStarted above,
      // so a large page neither reads every blob nor overflows the bind limit.
      for (let at = 0; at < ids.length; at += SESSION_ID_CHUNK) {
        const chunk = ids.slice(at, at + SESSION_ID_CHUNK);
        const rows = filter.lean
          ? (await db.select(LEAN_SESSION_COLUMNS).from(t).where(inArray(t.id, chunk)).all()).map(
              (row) => ({ ...row, ...LEAN_SESSION_TEXT }),
            )
          : await db.select().from(t).where(inArray(t.id, chunk)).all();
        for (const row of rows) byId.set(row.id, rowToSession(row));
      }
      return ids.flatMap((id) => {
        const session = byId.get(id);
        return session ? [session] : [];
      });
    },

    // ---- countSessions ----

    async countSessions(filter?: SessionCountFilter): Promise<number> {
      const db = await getDb(cwd);
      const conditions = filter ? sessionFilterConditions(filter) : [];
      const [row] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.sessions)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .all();
      return Number(row?.n ?? 0);
    },

    // ---- saveSessions ----

    async saveSessions(sessions: Session[]): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);

        // Get existing session IDs
        const existingRows = await db
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .all();
        const existingIds = new Set(existingRows.map((r) => r.id));
        const incomingIds = new Set(sessions.map((s) => s.id));

        // Delete sessions that are no longer in the data
        for (const eid of existingIds) {
          if (!incomingIds.has(eid)) {
            await db.delete(schema.sessions).where(eq(schema.sessions.id, eid)).run();
          }
        }

        // Upsert all sessions
        const native = getNativeTasksDb(cwd);
        for (const session of sessions) {
          await upsertSession(db, session);
          // T14151: released after COMMIT, in one lease-dir scan for the batch.
          await noteSessionStatusWritten(native, session.id, session.status);
        }
      });
    },

    // ---- appendLog ----

    async appendLog(entry: Record<string, unknown>): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        // gh#391: every task mutation appends one audit row; retry on contention.
        await withWriteRetry(() =>
          db
            .insert(tasksAuditLog)
            .values({
              id: (entry.id as string) ?? generateAuditLogId(),
              timestamp: (entry.timestamp as string) ?? new Date().toISOString(),
              action: (entry.action as string) ?? (entry.operation as string) ?? 'unknown',
              taskId: (entry.taskId as string) ?? 'unknown',
              actor: (entry.actor as string) ?? 'system',
              detailsJson: entry.details ? JSON.stringify(entry.details) : '{}',
              beforeJson: entry.before ? JSON.stringify(entry.before) : null,
              afterJson: entry.after ? JSON.stringify(entry.after) : null,
              // T12693: the session a ranking change ran in.
              sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : null,
            })
            .run(),
        );
      });
    },

    async queryAuditLog(query: TaskAuditLogQuery): Promise<TaskAuditLogRow[]> {
      const db = await getDb(cwd);
      const conditions = [];
      if (query.ids && query.ids.length > 0) {
        conditions.push(inArray(tasksAuditLog.id, [...query.ids]));
      }
      if (query.taskIds && query.taskIds.length > 0) {
        conditions.push(inArray(tasksAuditLog.taskId, [...query.taskIds]));
      }
      if (query.actions && query.actions.length > 0) {
        conditions.push(inArray(tasksAuditLog.action, [...query.actions]));
      }
      if (query.since) {
        conditions.push(sql`${tasksAuditLog.timestamp} >= ${query.since}`);
      }
      const limit = Math.max(1, Math.floor(query.limit ?? 100));
      const rows = await db
        .select({
          id: tasksAuditLog.id,
          timestamp: tasksAuditLog.timestamp,
          action: tasksAuditLog.action,
          taskId: tasksAuditLog.taskId,
          actor: tasksAuditLog.actor,
          detailsJson: tasksAuditLog.detailsJson,
          beforeJson: tasksAuditLog.beforeJson,
          afterJson: tasksAuditLog.afterJson,
          sessionId: tasksAuditLog.sessionId,
        })
        .from(tasksAuditLog)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(sql`${tasksAuditLog.timestamp} DESC`)
        .limit(limit)
        .all();
      return rows.map((row) => ({
        id: row.id,
        timestamp: row.timestamp,
        action: row.action,
        taskId: row.taskId,
        actor: row.actor,
        detailsJson: row.detailsJson ?? null,
        beforeJson: row.beforeJson ?? null,
        afterJson: row.afterJson ?? null,
        sessionId: row.sessionId ?? null,
      }));
    },

    // ---- Fine-grained task operations (T5034) ----

    async upsertSingleTask(task: Task): Promise<void> {
      await accessor.transaction((tx) => tx.upsertSingleTask(task));
    },

    async insertNewTask(task: Task, identity?: TaskInsertIdentity): Promise<void> {
      await accessor.transaction((tx) => tx.insertNewTask(task, identity));
    },

    async getTaskIdentities(taskIds: readonly string[]): Promise<TaskRowIdentity[]> {
      if (taskIds.length === 0) return [];
      const db = await getDb(cwd);
      return db
        .select({ id: schema.tasks.id, uid: schema.tasks.uid, birthFp: schema.tasks.birthFp })
        .from(schema.tasks)
        .where(inArray(schema.tasks.id, taskIds as string[]))
        .all();
    },

    async addRelation(
      taskId: string,
      relatedTo: string,
      relationType: string,
      reason?: string,
    ): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        // Validate relation type - throw on invalid (T5168)
        const validTypes = [
          'related',
          'blocks',
          'duplicates',
          'absorbs',
          'fixes',
          'extends',
          'supersedes',
          'groups', // ADR-073: Saga member linkage
        ] as const;
        if (!validTypes.includes(relationType as (typeof validTypes)[number])) {
          throw new Error(
            `Invalid relation type: ${relationType}. Valid types: ${validTypes.join(', ')}`,
          );
        }
        // gh#391: retry on SQLITE_BUSY contention.
        await withWriteRetry(() =>
          db
            .insert(schema.taskRelations)
            .values({
              taskId,
              relatedTo,
              relationType: relationType as (typeof validTypes)[number],
              reason: reason ?? null,
            })
            .onConflictDoNothing()
            .run(),
        );
      });
    },

    async removeRelation(taskId: string, relatedTo: string, relationType?: string): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        const conditions = [
          eq(schema.taskRelations.taskId, taskId),
          eq(schema.taskRelations.relatedTo, relatedTo),
        ];
        if (relationType !== undefined) {
          const validTypes = [
            'related',
            'blocks',
            'duplicates',
            'absorbs',
            'fixes',
            'extends',
            'supersedes',
            'groups', // ADR-073: Saga member linkage
          ] as const;
          if (!validTypes.includes(relationType as (typeof validTypes)[number])) {
            throw new Error(
              `Invalid relation type: ${relationType}. Valid types: ${validTypes.join(', ')}`,
            );
          }
          conditions.push(
            eq(schema.taskRelations.relationType, relationType as (typeof validTypes)[number]),
          );
        }
        // gh#391: retry on SQLITE_BUSY contention.
        await withWriteRetry(() =>
          db
            .delete(schema.taskRelations)
            .where(and(...conditions))
            .run(),
        );
      });
    },

    // ---- AC rows (T10508) ----

    async getAcRows(taskId: string) {
      return selectAcRows(await getDb(cwd), [taskId]);
    },

    async getAcRowsForTasks(taskIds: readonly string[]) {
      const db = await getDb(cwd);
      const out: AcRow[] = [];
      for (let i = 0; i < taskIds.length; i += 500) {
        out.push(...(await selectAcRows(db, taskIds.slice(i, i + 500))));
      }
      return out;
    },

    // ---- AC bindings (T10509 — AC-coverage gate) ----

    async getAcBindings(acIds: readonly string[]) {
      if (acIds.length === 0) return [];
      return selectAcBindings(await getDb(cwd), acIds);
    },

    // ---- AC bindings — orphan scan (T12790) ----
    async findOrphanAcBindings() {
      const db = await getDb(cwd);
      return selectOrphanAcBindings(db);
    },

    async archiveSingleTask(taskId: string, fields: ArchiveFields): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        // Verify the task exists before archiving
        const rows = await db
          .select({ id: schema.tasks.id })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, taskId))
          .all();
        if (rows.length === 0) return;
        // gh#391: retry on SQLITE_BUSY contention.
        await withWriteRetry(() =>
          db
            .update(schema.tasks)
            .set({
              status: 'archived',
              archivedAt: fields.archivedAt ?? new Date().toISOString(),
              archiveReason: fields.archiveReason ?? ARCHIVE_REASON_TOMBSTONE,
              cycleTimeDays: fields.cycleTimeDays ?? null,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(schema.tasks.id, taskId))
            .run(),
        );
      });
    },

    async removeSingleTask(taskId: string): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        // gh#391: wrap the three-statement delete sequence in one retry
        // boundary. SQLITE_BUSY mid-sequence would leak dangling task_dependencies
        // rows; retrying the whole sequence keeps the cleanup atomic at the
        // application level (foreign-key cascade catches edge cases regardless).
        await withWriteRetry(async () => {
          // Delete dependencies first (both directions)
          await db
            .delete(schema.taskDependencies)
            .where(eq(schema.taskDependencies.taskId, taskId))
            .run();
          await db
            .delete(schema.taskDependencies)
            .where(eq(schema.taskDependencies.dependsOn, taskId))
            .run();
          // T12790: the bindings table has no FK to the AC rows that cascade
          // from tasks_tasks — remove (and audit) them explicitly.
          await pruneAcBindingsForTask(db, taskId);
          // Delete the task itself
          await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId)).run();
        });
      });
    },

    async loadSingleTask(taskId: string): Promise<Task | null> {
      const db = await getDb(cwd);
      const rows = await db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .limit(1)
        .all();
      if (rows.length === 0 || !rows[0]) return null;
      const task = rowToTask(rows[0]);
      // Load all task IDs so dependency validation doesn't filter out cross-task refs
      const allIdRows = await db.select({ id: schema.tasks.id }).from(schema.tasks).all();
      const allIds = new Set(allIdRows.map((r) => r.id));
      await loadDependenciesForTasks(db, [task], allIds);
      await loadRelationsForTasks(db, [task]);
      return task;
    },

    async findTaskByIdempotencyKey(key: string): Promise<Task | null> {
      // T14871: indexed by the UNIQUE uq_tasks_tasks_idempotency_key.
      const db = await getDb(cwd);
      const rows = await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.idempotencyKey, key))
        .limit(1)
        .all();
      const id = rows[0]?.id;
      return id ? accessor.loadSingleTask(id) : null;
    },

    async getActiveSession(): Promise<Session | null> {
      const db = await getDb(cwd);
      const rows = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.status, 'active'))
        .orderBy(sql`${schema.sessions.startedAt} DESC`)
        .limit(1)
        .all();
      if (rows.length === 0 || !rows[0]) return null;
      return rowToSession(rows[0]);
    },

    async resolveCurrentSession(): Promise<Session | null> {
      // T11640 — identity-meaning resolution (connection-handle → env → active).
      // Delegates to the canonical resolver so accessor-based callers share the
      // same precedence as bare `resolveCurrentSession()` consumers.
      return resolveCurrentSession(cwd);
    },

    async upsertSingleSession(session: Session): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        await upsertSession(db, session);
        // T14133/T14151: an ended session's leases are given back after COMMIT.
        await noteSessionStatusWritten(getNativeTasksDb(cwd), session.id, session.status);
      });
    },

    async removeSingleSession(sessionId: string): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        await db.delete(schema.sessions).where(eq(schema.sessions.id, sessionId)).run();
        // Best-effort cross-db cleanup: nullify brain.db references to this session
        void cleanupBrainRefsOnSessionDelete(sessionId, cwd);
      });
    },

    // ---- Targeted query methods (Phase 2 modernization) ----

    async queryTasks(filters: TaskQueryFilters): Promise<QueryTasksResult> {
      const db = await getDb(cwd);
      const conditions = [];

      // Exclude archived by default unless explicitly requested
      if (filters.status) {
        const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];
        if (!statuses.includes('archived')) {
          conditions.push(ne(schema.tasks.status, 'archived'));
        }
        conditions.push(derivedStatusIn(statuses, claimClockNow()));
      } else if (filters.excludeStatus) {
        const excluded = Array.isArray(filters.excludeStatus)
          ? filters.excludeStatus
          : [filters.excludeStatus];
        conditions.push(not(derivedStatusIn(excluded, claimClockNow())));
      } else {
        conditions.push(ne(schema.tasks.status, 'archived'));
      }

      // T14453: targeted reads, so a caller never loads every task to pick a few.
      if (filters.ids !== undefined)
        conditions.push(
          filters.ids.length > 0 ? inArray(schema.tasks.id, [...filters.ids]) : sql`0`,
        );
      if (filters.descendantOf !== undefined) {
        const t = schema.tasks;
        // UNION (not UNION ALL) ends a cyclic parent chain (T12307).
        conditions.push(
          sql`${t.id} IN (WITH RECURSIVE subtree(id) AS (
            SELECT ${t.id} FROM ${t} WHERE ${t.parentId} = ${filters.descendantOf} AND ${t.status} != 'archived'
            UNION
            SELECT ${t.id} FROM ${t} JOIN subtree ON ${t.parentId} = subtree.id WHERE ${t.status} != 'archived'
          ) SELECT id FROM subtree)`,
        );
      }

      if (filters.priority) conditions.push(eq(schema.tasks.priority, filters.priority));
      if (filters.type) conditions.push(eq(schema.tasks.type, filters.type));
      if (filters.phase) conditions.push(eq(schema.tasks.phase, filters.phase));

      // T12120 (GH #1245) — severity/kind are ADR-066 first-class axes that
      // `cleo add` persists but no read path ever filtered on, so
      // `list --severity P0` silently returned every task. Both accept a
      // single value or an array; values are validated upstream by
      // `assertTaskAxisFilters` so an unknown value can never reach SQL and
      // widen the result set.
      if (filters.severity) {
        const severities = Array.isArray(filters.severity) ? filters.severity : [filters.severity];
        conditions.push(inArray(schema.tasks.severity, severities));
      }
      if (filters.kind) {
        const kinds = Array.isArray(filters.kind) ? filters.kind : [filters.kind];
        conditions.push(inArray(schema.tasks.kind, kinds));
      }

      if (filters.parentId !== undefined) {
        if (filters.parentId === null) {
          conditions.push(isNull(schema.tasks.parentId));
        } else {
          conditions.push(eq(schema.tasks.parentId, filters.parentId));
        }
      }

      if (filters.search) {
        const pattern = `%${filters.search}%`;
        conditions.push(
          or(
            like(schema.tasks.title, pattern),
            like(schema.tasks.description, pattern),
            like(schema.tasks.id, pattern),
          )!,
        );
      }

      if (filters.label) {
        // T11356: exact, index-backed label membership via the task_labels
        // junction. The former `labels_json LIKE '%"label"%'` matched across
        // JSON array boundaries (substring on serialized JSON) and could not
        // use an index.
        const labelMatchIds = db
          .select({ taskId: schema.taskLabels.taskId })
          .from(schema.taskLabels)
          .where(eq(schema.taskLabels.label, filters.label));
        conditions.push(inArray(schema.tasks.id, labelMatchIds));
      }

      // T15805: push safe candidate filters into SQL so unneeded summary rows
      // are filtered before Drizzle materializes and maps them.
      if (filters.urgent) {
        conditions.push(
          or(
            inArray(schema.tasks.priority, ['critical', 'high']),
            inArray(schema.tasks.severity, ['P0', 'P1']),
          )!,
        );
      }

      if (filters.exactTitle !== undefined) {
        conditions.push(eq(schema.tasks.title, filters.exactTitle));
      }

      if (filters.idContains !== undefined) {
        const needle = filters.idContains.toLowerCase();
        conditions.push(sql`INSTR(LOWER(${schema.tasks.id}), ${needle}) > 0`);
      }

      if (
        filters.anyTerms &&
        filters.anyTerms.terms.length > 0 &&
        filters.anyTerms.fields.length > 0
      ) {
        const termChecks: ReturnType<typeof sql>[] = [];
        for (const field of filters.anyTerms.fields) {
          const col =
            field === 'id'
              ? schema.tasks.id
              : field === 'title'
                ? schema.tasks.title
                : field === 'description'
                  ? schema.tasks.description
                  : schema.tasks.notesJson;
          for (const term of filters.anyTerms.terms) {
            termChecks.push(sql`INSTR(LOWER(COALESCE(${col}, '')), ${term}) > 0`);
          }
        }
        if (termChecks.length > 0) {
          conditions.push(or(...termChecks)!);
        }
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      // Build ordered query
      let orderClause: ReturnType<typeof sql>;
      switch (filters.orderBy) {
        case 'createdAt':
          orderClause = sql`${schema.tasks.createdAt} ASC`;
          break;
        case 'updatedAt':
          orderClause = sql`${schema.tasks.updatedAt} DESC NULLS LAST`;
          break;
        case 'priority': {
          // Map priority to numeric sort: critical=0, high=1, medium=2, low=3
          orderClause = sql`CASE ${schema.tasks.priority}
            WHEN 'critical' THEN 0 WHEN 'high' THEN 1
            WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END ASC`;
          break;
        }
        default:
          // position ASC, createdAt ASC, id ASC (default; T14682: the id makes a
          // capped read's cut deterministic)
          orderClause = sql`${schema.tasks.position} ASC, ${schema.tasks.createdAt} ASC, ${schema.tasks.id} ASC`;
      }

      // SQLite reads LIMIT -1 as "no limit", so both projections page alike.
      const limit = filters.limit ?? -1;
      const offset = filters.offset ?? 0;
      const keep = filters.summaryKeep ?? [];
      // T15805: avoid running a separate COUNT(*) scan when the query already
      // returns every matching row (no pagination window), and map summary rows
      // directly through rowToTask without an intermediate per-row spread copy.
      const needsCountQuery = filters.limit !== undefined || offset > 0;
      const countTotal = needsCountQuery
        ? ((await db.select({ count: sql<number>`count(*)` }).from(schema.tasks).where(where).get())
            ?.count ?? 0)
        : undefined;
      const tasks = filters.summary
        ? (
            await db
              .select({
                ...SUMMARY_TASK_COLUMNS,
                ...(keep.includes('description') && { description: schema.tasks.description }),
                ...(keep.includes('notes') && { notesJson: schema.tasks.notesJson }),
              })
              .from(schema.tasks)
              .where(where)
              .orderBy(orderClause)
              .limit(limit)
              .offset(offset)
              .all()
          ).map(rowToTask)
        : (
            await db
              .select()
              .from(schema.tasks)
              .where(where)
              .orderBy(orderClause)
              .limit(limit)
              .offset(offset)
              .all()
          ).map(rowToTask);
      const total = countTotal ?? tasks.length;

      // Load dependencies and relations with full ID set for cross-task refs
      if (tasks.length > 0) {
        const allIds = await getAllTaskIds();
        await loadDependenciesForTasks(db, tasks, allIds);
        if (!filters.skipRelations) {
          await loadRelationsForTasks(db, tasks);
        }
      }

      return { tasks, total };
    },

    async countTasks(filters?: {
      status?: TaskStatus | TaskStatus[];
      parentId?: string;
    }): Promise<number> {
      const db = await getDb(cwd);
      const conditions = [];

      if (filters?.status) {
        const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];
        conditions.push(derivedStatusIn(statuses, claimClockNow()));
      } else {
        conditions.push(ne(schema.tasks.status, 'archived'));
      }

      if (filters?.parentId) {
        conditions.push(eq(schema.tasks.parentId, filters.parentId));
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const result = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.tasks)
        .where(where)
        .get();
      return result?.count ?? 0;
    },

    async getChildren(parentId: string): Promise<Task[]> {
      const db = await getDb(cwd);
      const rows = await db
        .select()
        .from(schema.tasks)
        .where(and(eq(schema.tasks.parentId, parentId), ne(schema.tasks.status, 'archived')))
        .orderBy(sql`${schema.tasks.position} ASC, ${schema.tasks.createdAt} ASC`)
        .all();
      const tasks = rows.map(rowToTask);
      if (tasks.length > 0) {
        const allIds = await getAllTaskIds();
        await loadDependenciesForTasks(db, tasks, allIds);
        await loadRelationsForTasks(db, tasks);
      }
      return tasks;
    },

    async countChildren(parentId: string): Promise<number> {
      const db = await getDb(cwd);
      const result = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.tasks)
        .where(and(eq(schema.tasks.parentId, parentId), ne(schema.tasks.status, 'archived')))
        .get();
      return result?.count ?? 0;
    },

    async countActiveChildren(parentId: string): Promise<number> {
      const db = await getDb(cwd);
      const result = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.tasks)
        .where(
          and(
            eq(schema.tasks.parentId, parentId),
            notInArray(schema.tasks.status, [...TERMINAL_TASK_STATUSES]),
          ),
        )
        .get();
      return result?.count ?? 0;
    },

    async getAncestorChain(taskId: string): Promise<Task[]> {
      const nativeDb = await requireNativeDb();

      const idRows = nativeDb
        .prepare(
          // T12307: the `path` column is a cycle guard, not decoration. `depth`
          // increments on every iteration, so with UNION ALL — and even with a
          // plain UNION — (id, depth) is distinct on every revisit and a
          // self-parented or cyclic row recurses forever. SQLite materialises
          // that in NATIVE memory, which `--max-old-space-size` does not bound,
          // so the symptom is a silent VM death rather than a heap error: one
          // seeded `parentId === id` fixture row killed five CI runs and OOM-froze
          // a workstation three times before the mechanism was found. A depth cap
          // would also terminate, but it silently truncates a legitimately deep
          // chain — unacceptable in the subsystem whose whole job is depth.
          `WITH RECURSIVE ancestor_ids(id, depth, path) AS (
            SELECT parent_id, 0, '/' || id || '/' || parent_id || '/'
              FROM tasks_tasks WHERE id = ? AND parent_id IS NOT NULL
            UNION ALL
            SELECT t.parent_id, a.depth + 1, a.path || t.parent_id || '/'
              FROM tasks_tasks t
              JOIN ancestor_ids a ON t.id = a.id
             WHERE t.parent_id IS NOT NULL
               AND a.path NOT LIKE '%/' || t.parent_id || '/%'
          )
          SELECT id FROM ancestor_ids ORDER BY depth DESC`,
        )
        .all(taskId) as Array<{ id: string }>;

      if (idRows.length === 0) return [];

      const db = await getDb(cwd);
      const ids = idRows.map((r: { id: string }) => r.id);
      const taskRows = await db
        .select()
        .from(schema.tasks)
        .where(inArray(schema.tasks.id, ids))
        .all();

      const tasks = taskRows.map(rowToTask);
      if (tasks.length > 0) {
        const allIds = await getAllTaskIds();
        await loadDependenciesForTasks(db, tasks, allIds);
        await loadRelationsForTasks(db, tasks);
      }
      // Preserve depth order (ancestors from root down)
      const orderMap = new Map(ids.map((id: string, i: number) => [id, i]));
      tasks.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
      return tasks;
    },

    async getSubtree(rootId: string): Promise<Task[]> {
      const nativeDb = await requireNativeDb();

      // Get IDs from the CTE, then load via Drizzle for proper conversion
      const idRows = nativeDb
        .prepare(
          // T12307: UNION, not UNION ALL. Every column here repeats verbatim on
          // a revisit, so the dedupe terminates a self-parented or cyclic row;
          // UNION ALL recurses forever in native memory. A parent edge is
          // single-valued, so no legitimate row is ever deduped away.
          `WITH RECURSIVE subtree AS (
            SELECT id FROM tasks_tasks WHERE id = ?
            UNION
            SELECT t.id FROM tasks_tasks t
            JOIN subtree s ON t.parent_id = s.id
          )
          SELECT id FROM subtree`,
        )
        .all(rootId) as Array<{ id: string }>;

      if (idRows.length === 0) return [];

      const db = await getDb(cwd);
      const ids = idRows.map((r) => r.id);
      const rows = await db.select().from(schema.tasks).where(inArray(schema.tasks.id, ids)).all();

      const tasks = rows.map(rowToTask);
      if (tasks.length > 0) {
        const allIds = await getAllTaskIds();
        await loadDependenciesForTasks(db, tasks, allIds);
        await loadRelationsForTasks(db, tasks);
      }
      return tasks;
    },

    async countSubtreeCompletion(
      rootIds: readonly string[],
    ): Promise<Map<string, { total: number; finished: number }>> {
      const counts = new Map<string, { total: number; finished: number }>(
        rootIds.map((id) => [id, { total: 0, finished: 0 }]),
      );
      if (rootIds.length === 0) return counts;
      const nativeDb = await requireNativeDb();
      const placeholders = rootIds.map(() => '?').join(', ');
      // UNION (not UNION ALL) dedupes on (root, id), ending a cyclic chain (T12307).
      const rows = nativeDb
        .prepare(
          `WITH RECURSIVE subtree(root, id) AS (
            SELECT parent_id, id FROM tasks_tasks
            WHERE parent_id IN (${placeholders}) AND status != 'archived'
            UNION
            SELECT subtree.root, t.id FROM tasks_tasks t
            JOIN subtree ON t.parent_id = subtree.id
            WHERE t.status != 'archived'
          )
          SELECT subtree.root AS root, COUNT(*) AS total,
                 SUM(CASE WHEN t.status IN ('done', 'cancelled') THEN 1 ELSE 0 END) AS finished
          FROM subtree JOIN tasks_tasks t ON t.id = subtree.id
          GROUP BY subtree.root`,
        )
        .all(...rootIds) as Array<{ root: string; total: number; finished: number }>;
      for (const row of rows) counts.set(row.root, { total: row.total, finished: row.finished });
      return counts;
    },

    async getDependents(taskId: string): Promise<Task[]> {
      const db = await getDb(cwd);
      // Find tasks whose depends list includes taskId (reverse lookup)
      const depRows = await db
        .select()
        .from(schema.taskDependencies)
        .where(eq(schema.taskDependencies.dependsOn, taskId))
        .all();

      if (depRows.length === 0) return [];

      const dependentIds = depRows.map((r) => r.taskId);
      const rows = await db
        .select()
        .from(schema.tasks)
        .where(inArray(schema.tasks.id, dependentIds))
        .all();

      const tasks = rows.map(rowToTask);
      if (tasks.length > 0) {
        const allIds = await getAllTaskIds();
        await loadDependenciesForTasks(db, tasks, allIds);
        await loadRelationsForTasks(db, tasks);
      }
      return tasks;
    },

    async getDependencyChain(taskId: string): Promise<string[]> {
      const nativeDb = await requireNativeDb();

      const rows = nativeDb
        .prepare(
          `WITH RECURSIVE dep_chain(id) AS (
            SELECT depends_on FROM tasks_task_dependencies WHERE task_id = ?
            UNION
            SELECT td.depends_on FROM tasks_task_dependencies td
            JOIN dep_chain dc ON td.task_id = dc.id
          )
          SELECT id FROM dep_chain`,
        )
        .all(taskId) as Array<{ id: string }>;

      return rows.map((r) => r.id);
    },

    async taskExists(taskId: string): Promise<boolean> {
      const db = await getDb(cwd);
      const result = await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .limit(1)
        .get();
      return !!result;
    },

    async loadTaskStatus(taskId: string): Promise<TaskStatus | null> {
      const db = await getDb(cwd);
      const row = await db
        .select({ status: derivedStatusSql(claimClockNow()) })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .limit(1)
        .get();
      return row ? (row.status as TaskStatus) : null;
    },

    async loadTaskText(taskIds: readonly string[]): Promise<Map<string, TaskText>> {
      const db = await getDb(cwd);
      const t = schema.tasks;
      const text = new Map<string, TaskText>();
      for (let i = 0; i < taskIds.length; i += TASK_TEXT_CHUNK) {
        const rows = await db
          .select({
            id: t.id,
            description: t.description,
            notesJson: t.notesJson,
            acceptanceJson: t.acceptanceJson,
            filesJson: t.filesJson,
            verificationJson: t.verificationJson,
          })
          .from(t)
          .where(inArray(t.id, taskIds.slice(i, i + TASK_TEXT_CHUNK)))
          .all();
        for (const row of rows) text.set(row.id, taskTextFromRow(row));
      }
      return text;
    },

    async loadTaskRelations(
      taskIds: readonly string[],
    ): Promise<Map<string, NonNullable<Task['relates']>>> {
      if (taskIds.length === 0) return new Map();
      const db = await getDb(cwd);
      return loadRelationsMapForTaskIds(db, taskIds);
    },

    async loadTasks(taskIds: string[], options?: { summary?: boolean }): Promise<Task[]> {
      if (taskIds.length === 0) return [];
      const db = await getDb(cwd);
      if (options?.summary) {
        const tasks: Task[] = [];
        for (let i = 0; i < taskIds.length; i += TASK_TEXT_CHUNK) {
          const chunk = taskIds.slice(i, i + TASK_TEXT_CHUNK);
          const rows = await db
            .select(SUMMARY_TASK_COLUMNS)
            .from(schema.tasks)
            .where(inArray(schema.tasks.id, chunk))
            .all();
          for (const row of rows) tasks.push(rowToTask(row));
        }
        return tasks;
      }
      const rows = await db
        .select()
        .from(schema.tasks)
        .where(inArray(schema.tasks.id, taskIds))
        .all();

      const tasks = rows.map(rowToTask);
      if (tasks.length > 0) {
        const allIds = await getAllTaskIds();
        await loadDependenciesForTasks(db, tasks, allIds);
        await loadRelationsForTasks(db, tasks);
      }
      return tasks;
    },

    // ---- Position helpers (T024/T025) ----

    async getNextPosition(parentId: string | null): Promise<number> {
      const nativeDb = await requireNativeDb();
      if (!nativeDb) {
        throw new Error('Native database not initialized');
      }
      const row =
        parentId === null
          ? (nativeDb
              .prepare(
                `SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM tasks_tasks WHERE parent_id IS NULL AND status != 'archived'`,
              )
              .get() as { next_pos: number } | undefined)
          : (nativeDb
              .prepare(
                `SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM tasks_tasks WHERE parent_id = ? AND status != 'archived'`,
              )
              .get(parentId) as { next_pos: number } | undefined);
      return row?.next_pos ?? 1;
    },

    async shiftPositions(
      parentId: string | null,
      fromPosition: number,
      delta: number,
    ): Promise<void> {
      return accessor.transaction(async () => {
        const nativeDb = await requireNativeDb();
        if (!nativeDb) {
          throw new Error('Native database not initialized');
        }
        if (parentId === null) {
          nativeDb
            .prepare(
              `UPDATE tasks_tasks SET position = position + ?, position_version = position_version + 1, updated_at = ? WHERE parent_id IS NULL AND position >= ? AND status != 'archived'`,
            )
            .run(delta, new Date().toISOString(), fromPosition);
        } else {
          nativeDb
            .prepare(
              `UPDATE tasks_tasks SET position = position + ?, position_version = position_version + 1, updated_at = ? WHERE parent_id = ? AND position >= ? AND status != 'archived'`,
            )
            .run(delta, new Date().toISOString(), parentId, fromPosition);
        }
      });
    },

    // ---- Targeted write methods ----

    async updateTaskFields(
      taskId: string,
      fields: TaskFieldUpdates,
      guard?: TaskWriteGuard,
    ): Promise<void> {
      return accessor.transaction(async () => {
        const db = await getDb(cwd);
        // TaskFieldUpdates uses the schema's field names. Reject unsupported runtime
        // input before Drizzle can silently omit it; no second field map can drift.
        const columns = getTableColumns(schema.tasks);
        for (const key of Object.keys(fields)) {
          if (!Object.hasOwn(columns, key) || key === 'id' || key === 'createdAt') {
            throw new Error(`Unsupported task update field: ${key}`);
          }
        }
        // T12503: read the stored version INSIDE the write transaction (BEGIN
        // IMMEDIATE holds the lock), reject a stale expected version with
        // E_CONFLICT, and advance the version strictly so a same-millisecond
        // write can never reproduce a version a stale reader already holds.
        const [current] = await db
          .select({
            updatedAt: schema.tasks.updatedAt,
            createdAt: schema.tasks.createdAt,
            ...CLAIM_COLUMNS,
          })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, taskId))
          .limit(1)
          .all();
        // T12800: a guarded write aimed at a task that sync re-numbered must not
        // land on whatever row holds the old id now.
        if (
          guard?.claim ||
          guard?.expectedUpdatedAt !== undefined ||
          guard?.expectedEpoch !== undefined
        ) {
          assertNotRenamed(getNativeTasksDb(cwd), taskId, guard, current);
        }
        if (!current) throw new Error(`Task not found: ${taskId}`);
        if (guard?.expectedEpoch !== undefined) {
          assertClaimEpoch(taskId, current, guard.expectedEpoch, 'write');
        }
        // T12502: refuse a claim write the stored holder does not allow before
        // touching anything, with the holder named. The WHERE clause below
        // repeats the predicate, so the write itself is the compare-and-set.
        const claimGuard = guard?.claim;
        const allowedHolders = claimGuard ? await claimAllowedHolders(db, claimGuard) : [];
        const holder =
          current.claimedBySession &&
          (claimGuard?.mode === 'acquire' ||
            claimGuard?.mode === 'take-over' ||
            (claimGuard?.mode === 'renew' &&
              !sameClaimAgent(current.claimedByAgent, claimGuard.agentId ?? null)))
            ? await db
                .select({
                  id: schema.sessions.id,
                  name: schema.sessions.name,
                  status: schema.sessions.status,
                })
                .from(schema.sessions)
                .where(eq(schema.sessions.id, current.claimedBySession))
                .get()
            : undefined;
        // BEGIN IMMEDIATE keeps this proof stable through both the guard and the SQL compare-and-set.
        if (claimGuard?.mode === 'take-over' && claimGuard.holderLiveness?.state === 'gone') {
          if (current.claimedBySession) allowedHolders.push(current.claimedBySession);
        } else if (
          claimGuard?.mode === 'acquire' &&
          holder?.status === 'ended' &&
          claimGuard.sessionId &&
          claimGuard.sessionId !== holder.id &&
          fields.claimedBySession === claimGuard.sessionId &&
          Date.parse(current.leaseExpiresAt ?? '') <= Date.parse(claimGuard.now)
        ) {
          // A restored lease can outlive the end trigger. Only a new bound acquisition may replace it.
          allowedHolders.push(holder.id);
        }
        if (claimGuard) assertClaimAllowed(taskId, current, claimGuard, allowedHolders, holder);
        const expected = guard?.expectedUpdatedAt;
        if (expected !== undefined && taskVersion(current) !== expected) {
          throw taskConflictError(
            taskId,
            expected,
            (await accessor.loadSingleTask(taskId)) ?? current,
            guard?.baseline,
          );
        }
        const updateRow = {
          ...fields,
          // T14268: `active` is derived from the lease on read and never stored.
          ...(fields.status === 'active' ? { status: 'pending' as const } : {}),
          updatedAt:
            fields.updatedAt ?? (guard?.keepVersion ? current.updatedAt : nextTaskVersion(current)),
        };

        // T12503: a guarded write is a compare-and-set in SQL — the UPDATE
        // matches only while the stored version is still the expected one, so
        // the check and the write are one statement, not a read-then-write.
        const versionMatch =
          expected === undefined
            ? undefined
            : current.updatedAt === null
              ? isNull(schema.tasks.updatedAt)
              : eq(schema.tasks.updatedAt, current.updatedAt);
        const where = and(
          eq(schema.tasks.id, taskId),
          versionMatch,
          guard?.expectedEpoch === undefined
            ? undefined
            : eq(schema.tasks.claimEpoch, guard.expectedEpoch),
          claimGuard ? claimPredicate(claimGuard, allowedHolders, taskId) : undefined,
        );

        // gh#391: this is the chokepoint for `cleo update <id> --add-labels`.
        // Parallel invocations from a single shell used to lose ~50% of writes
        // to SQLITE_BUSY; withWriteRetry recovers them.
        // T14218: a refused write reports its SQLite cause, not a bare E_INTERNAL.
        const runUpdate = () => db.update(schema.tasks).set(updateRow).where(where).run();
        let result: Awaited<ReturnType<typeof runUpdate>>;
        try {
          result = await withWriteRetry(runUpdate);
        } catch (err) {
          // @sync-invariant task.parent.type-matrix the guard triggers' refusal (matrix, parent cycle, T877 status/pipeline) reported with its SQLite cause
          throw taskWriteError(err, taskId);
        }
        if (Number(result.changes) !== 1) {
          const stored = await accessor.loadSingleTask(taskId);
          if (!stored) throw new Error(`Task not found: ${taskId}`);
          if (claimGuard || guard?.expectedEpoch !== undefined) {
            const [currentClaim] = await db
              .select(CLAIM_COLUMNS)
              .from(schema.tasks)
              .where(eq(schema.tasks.id, taskId))
              .limit(1)
              .all();
            if (currentClaim && guard?.expectedEpoch !== undefined) {
              assertClaimEpoch(taskId, currentClaim, guard.expectedEpoch, 'write');
            }
            if (currentClaim && claimGuard) {
              assertClaimAllowed(taskId, currentClaim, claimGuard, allowedHolders, holder);
            }
          }
          throw taskConflictError(
            taskId,
            expected ?? taskVersion(current),
            stored,
            guard?.baseline,
          );
        }
        // @sync-side-effect task.operation.idempotency-conflict the operation's applied marker commits with its guarded write
        const nativeDb = getNativeTasksDb(cwd);
        if (nativeDb) {
          const { markTaskV1LedgerApplied } = await import('./task-operation-results.js');
          markTaskV1LedgerApplied(nativeDb);
        }
        if (fields.labelsJson !== undefined) {
          await updateTaskLabels(db, taskId, parseLabels(fields.labelsJson));
        }
      });
    },

    async transaction<T>(fn: (tx: TransactionAccessor) => Promise<T>): Promise<T> {
      // Await getDb first so _nativeDb is guaranteed to be the correct instance
      // before we capture it. Capturing before the await is a race condition:
      // another async cleanup could close the DB during the await, leaving us
      // with a stale (closed) nativeDb reference. (T1718 flake fix)
      const db = await getDb(cwd);
      const nativeDb = getNativeTasksDb(cwd);
      if (!nativeDb) {
        throw new Error('Native database not initialized');
      }
      // T13158 / T13167: an open whose exodus migration was deferred or aborted
      // left this store empty while legacy rows wait; refuse with the typed
      // error and remedy.
      await assertExodusWriteSafe(nativeDb);

      const context = activeTransactionScope(nativeDb);
      const previous = context?.pending ?? taskTransactionQueue.get(nativeDb) ?? Promise.resolve();
      const released = Promise.withResolvers<void>();
      const tail = previous.then(() => released.promise);
      if (context) context.pending = tail;
      else taskTransactionQueue.set(nativeDb, tail);
      await previous;
      try {
        if (context && !context.active) return accessor.transaction(fn);
        const execute = async (): Promise<T> => {
          if (!context && nativeDb.isTransaction) {
            throw new Error('Cannot join a transaction without an active task-accessor owner');
          }
          const inherited = taskTransactionContext.getStore();
          const scope = new TaskTransactionScope(
            nativeDb,
            inherited?.active ? inherited : undefined,
          );
          return taskTransactionContext.run(scope, async () => {
            const isOuter = !nativeDb.isTransaction;
            const spName = isOuter ? null : `_cleo_tx_${(_txSavepointCounter++).toString(36)}`;
            if (isOuter) {
              nativeDb.prepare('BEGIN IMMEDIATE').run();
            } else {
              nativeDb.prepare(`SAVEPOINT ${spName}`).run();
            }
            // T12343: the outer transaction is one capture frame (null when
            // capture is off on this connection: nothing is written). Opened
            // inside the try, so a failed frame INSERT (the table dropped by
            // another process, SQLITE_FULL) rolls back instead of leaving the
            // connection in its transaction holding RESERVED (T13024).
            let frame: string | null = null;
            try {
              // T13229: the frame records the dispatching command as actor.op,
              // which the typed merge rules read on every receiving replica.
              frame = isOuter ? openCaptureFrame(nativeDb, 'write', currentWriteActorJson()) : null;
              // The birth of each task an upsert replaced, for clearTaskIdentity
              // (T12806): sameness is decided on the birth before the overwrite.
              const replacedBirths = new Map<string, ReplacedTaskBirth>();
              const tx: TransactionAccessor = {
                async upsertSingleTask(task: Task): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    if (rowUidFillEnabled() && !replacedBirths.has(task.id)) {
                      const before = readReplacedTaskBirthNative(nativeDb, task.id);
                      if (before) replacedBirths.set(task.id, before);
                    }
                    const row = taskToRow(task);
                    await upsertTask(db, row);
                    await updateDependencies(db, task.id, task.depends ?? []);
                  });
                },
                async insertNewTask(task: Task, identity?: TaskInsertIdentity): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await insertNewTask(db, taskToRow(task), identity);
                    await updateDependencies(db, task.id, task.depends ?? []);
                  });
                },
                async clearTaskIdentity(taskId: string): Promise<void> {
                  scope.assertActive();
                  // Row uids off: an overwrite changes no identity value (T12806 review).
                  if (!rowUidFillEnabled()) return;
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    clearReplacedTaskIdentityNative(nativeDb, taskId, replacedBirths.get(taskId));
                  });
                },
                async archiveSingleTask(taskId: string, fields: ArchiveFields): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await db
                      .update(schema.tasks)
                      .set({
                        status: 'archived',
                        archivedAt: fields.archivedAt ?? new Date().toISOString(),
                        archiveReason: fields.archiveReason ?? ARCHIVE_REASON_TOMBSTONE,
                        cycleTimeDays: fields.cycleTimeDays ?? null,
                        updatedAt: new Date().toISOString(),
                      })
                      .where(eq(schema.tasks.id, taskId))
                      .run();
                  });
                },
                async removeSingleTask(taskId: string): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await db
                      .delete(schema.taskDependencies)
                      .where(eq(schema.taskDependencies.taskId, taskId))
                      .run();
                    await db
                      .delete(schema.taskDependencies)
                      .where(eq(schema.taskDependencies.dependsOn, taskId))
                      .run();
                    // T12790: bindings of the cascading AC rows (no FK).
                    await pruneAcBindingsForTask(db, taskId);
                    await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId)).run();
                  });
                },
                async setMetaValue(key: string, value: unknown): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await writeMetaValue(cwd, key, value);
                  });
                },
                async updateTaskFields(
                  taskId: string,
                  flds: TaskFieldUpdates,
                  guard?: TaskWriteGuard,
                ): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    // Delegate to the outer accessor's implementation
                    await accessor.updateTaskFields(taskId, flds, guard);
                  });
                },
                async getChildren(parentId: string): Promise<Task[]> {
                  scope.assertActive();
                  const rows = await db
                    .select()
                    .from(schema.tasks)
                    .where(
                      and(eq(schema.tasks.parentId, parentId), ne(schema.tasks.status, 'archived')),
                    )
                    .orderBy(sql`${schema.tasks.position} ASC, ${schema.tasks.createdAt} ASC`)
                    .all();
                  return rows.map(rowToTask);
                },
                async appendLog(entry: Record<string, unknown>): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await accessor.appendLog(entry);
                  });
                },
                // T9514: persist relates mutations inside the transaction
                async addRelation(
                  taskId: string,
                  relatedTo: string,
                  relationType: string,
                  reason?: string,
                ): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await accessor.addRelation(taskId, relatedTo, relationType, reason);
                  });
                },
                async removeRelation(
                  taskId: string,
                  relatedTo: string,
                  relationType?: string,
                ): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await accessor.removeRelation(taskId, relatedTo, relationType);
                  });
                },
                async clearRelations(taskId: string): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    await db
                      .delete(schema.taskRelations)
                      .where(eq(schema.taskRelations.taskId, taskId))
                      .run();
                  });
                },
                // ---- AC rows (T10508) ----
                async insertAcRows(
                  rows: Array<{
                    id: string;
                    taskId: string;
                    ordinal: number;
                    text: string;
                    kind?: 'text' | 'child_task' | 'evidence_bound';
                    sourceKey?: string;
                    targetTaskId?: string | null;
                    projection?: string;
                    contentHash?: string | null;
                    uid?: string | null;
                    birthFp?: string | null;
                  }>,
                ): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    if (rows.length === 0) return;
                    await db
                      .insert(schema.taskAcceptanceCriteria)
                      .values(
                        rows.map((r) => ({
                          id: r.id,
                          taskId: r.taskId,
                          ordinal: r.ordinal,
                          kind: r.kind ?? 'text',
                          sourceKey: r.sourceKey ?? `text:${r.ordinal}`,
                          targetTaskId: r.targetTaskId ?? null,
                          projection: r.projection ?? 'legacy',
                          text: r.text,
                          contentHash: r.contentHash ?? null,
                          // A kept criterion keeps its uid (T12341); else one is minted.
                          ...(r.uid ? { uid: r.uid } : {}),
                          ...(r.uid && r.birthFp ? { birthFp: r.birthFp } : {}),
                        })),
                      )
                      .run();
                  });
                },
                async getAcRows(taskId: string) {
                  scope.assertActive();
                  const out = await db
                    .select({
                      id: schema.taskAcceptanceCriteria.id,
                      taskId: schema.taskAcceptanceCriteria.taskId,
                      ordinal: schema.taskAcceptanceCriteria.ordinal,
                      kind: schema.taskAcceptanceCriteria.kind,
                      sourceKey: schema.taskAcceptanceCriteria.sourceKey,
                      targetTaskId: schema.taskAcceptanceCriteria.targetTaskId,
                      projection: schema.taskAcceptanceCriteria.projection,
                      text: schema.taskAcceptanceCriteria.text,
                      createdAt: schema.taskAcceptanceCriteria.createdAt,
                      updatedAt: schema.taskAcceptanceCriteria.updatedAt,
                      contentHash: schema.taskAcceptanceCriteria.contentHash,
                      uid: schema.taskAcceptanceCriteria.uid,
                      birthFp: schema.taskAcceptanceCriteria.birthFp,
                    })
                    .from(schema.taskAcceptanceCriteria)
                    .where(eq(schema.taskAcceptanceCriteria.taskId, taskId))
                    .orderBy(schema.taskAcceptanceCriteria.ordinal)
                    .all();
                  return out.map((r) => ({
                    id: r.id,
                    taskId: r.taskId,
                    ordinal: r.ordinal,
                    kind: r.kind,
                    sourceKey: r.sourceKey ?? `text:${r.ordinal}`,
                    targetTaskId: r.targetTaskId ?? null,
                    projection: r.projection,
                    text: r.text,
                    createdAt: r.createdAt,
                    updatedAt: r.updatedAt ?? null,
                    contentHash: r.contentHash ?? null,
                    uid: r.uid ?? null,
                    birthFp: r.birthFp ?? null,
                  }));
                },
                async deleteAcRowsForTask(taskId: string): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    // T12790: remove (and audit) the departing rows' bindings.
                    await pruneAcBindingsForTask(db, taskId, 'ac-removed');
                    await db
                      .delete(schema.taskAcceptanceCriteria)
                      .where(eq(schema.taskAcceptanceCriteria.taskId, taskId))
                      .run();
                  });
                },
                async deleteAcRowsByIds(
                  taskId: string,
                  ids: readonly string[],
                  keepBindingsForUids: readonly string[] = [],
                ): Promise<void> {
                  scope.assertActive();
                  if (ids.length === 0) return;
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    // T12790: only ids this task actually owns leave the set —
                    // prune (and audit) exactly their bindings.
                    const owned = await db
                      .select({ id: schema.taskAcceptanceCriteria.id })
                      .from(schema.taskAcceptanceCriteria)
                      .where(
                        and(
                          eq(schema.taskAcceptanceCriteria.taskId, taskId),
                          inArray(schema.taskAcceptanceCriteria.id, ids as string[]),
                        ),
                      )
                      .all();
                    await pruneAcBindingsForAcIds(
                      db,
                      taskId,
                      owned.map((r) => r.id),
                      'ac-removed',
                      keepBindingsForUids,
                    );
                    await db
                      .delete(schema.taskAcceptanceCriteria)
                      .where(
                        and(
                          eq(schema.taskAcceptanceCriteria.taskId, taskId),
                          inArray(schema.taskAcceptanceCriteria.id, ids as string[]),
                        ),
                      )
                      .run();
                  });
                },
                async updateAcRows(
                  rows: Array<{
                    id: string;
                    taskId: string;
                    ordinal: number;
                    text: string;
                    kind?: 'text' | 'child_task' | 'evidence_bound';
                    sourceKey?: string;
                    targetTaskId?: string | null;
                    projection?: string;
                    contentHash?: string | null;
                  }>,
                ): Promise<void> {
                  scope.assertActive();
                  if (rows.length === 0) return;
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    const updatedAt = new Date().toISOString();
                    for (const r of rows) {
                      const result = await db
                        .update(schema.taskAcceptanceCriteria)
                        .set({
                          ordinal: r.ordinal,
                          kind: r.kind ?? 'text',
                          sourceKey: r.sourceKey ?? `text:${r.ordinal}`,
                          targetTaskId: r.targetTaskId ?? null,
                          projection: r.projection ?? 'legacy',
                          text: r.text,
                          contentHash: r.contentHash ?? null,
                          updatedAt,
                        })
                        .where(
                          and(
                            eq(schema.taskAcceptanceCriteria.id, r.id),
                            eq(schema.taskAcceptanceCriteria.taskId, r.taskId),
                          ),
                        )
                        .run();
                      if (Number(result.changes) === 0) {
                        throw new CleoError(
                          ExitCode.VALIDATION_ERROR,
                          `Acceptance criterion ${r.id} does not exist on task ${r.taskId}; refusing to update it`,
                        );
                      }
                    }
                  });
                },
                async appendAcHistory(
                  rows: Array<{
                    acId: string;
                    previousText: string;
                    reason: string;
                    acUid?: string | null;
                  }>,
                ): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    if (rows.length === 0) return;
                    await db
                      .insert(schema.taskAcceptanceCriteriaHistory)
                      .values(
                        rows.map((r) => ({
                          acId: r.acId,
                          previousText: r.previousText,
                          reason: r.reason,
                          ...(r.acUid ? { acUid: r.acUid } : {}),
                        })),
                      )
                      .run();
                  });
                },
                // ---- AC bindings (T10509 — AC-coverage gate) ----
                async getAcBindings(acIds: readonly string[]) {
                  scope.assertActive();
                  return selectAcBindings(db, acIds);
                },
                // ---- AC bindings — writer (T10511, Validator SDK tools) ----
                async insertAcBindings(
                  rows: Array<{
                    id: string;
                    evidenceAtomId: string;
                    acId: string;
                    bindingType: 'direct' | 'satisfies' | 'coverage';
                  }>,
                ): Promise<void> {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    if (rows.length === 0) return;
                    // Idempotent insert — UNIQUE (evidence_atom_id, ac_id, binding_type)
                    // index collapses re-inserts of the same triple via DO NOTHING.
                    await db
                      .insert(schema.evidenceAcBindings)
                      .values(
                        rows.map((r) => ({
                          id: r.id,
                          evidenceAtomId: r.evidenceAtomId,
                          acId: r.acId,
                          bindingType: r.bindingType,
                        })),
                      )
                      .onConflictDoNothing({
                        target: [
                          schema.evidenceAcBindings.evidenceAtomId,
                          schema.evidenceAcBindings.acId,
                          schema.evidenceAcBindings.bindingType,
                        ],
                      })
                      .run();
                  });
                },
                // ---- AC bindings — orphan repair (T12790) ----
                async pruneOrphanAcBindings() {
                  scope.assertActive();
                  return accessor.transaction(async () => {
                    scope.assertActive();
                    return pruneOrphanAcBindings(db);
                  });
                },
              };

              const result = await fn(bindTaskAccessorScope(tx, accessorScope));
              await scope.pending;
              if (isOuter) {
                finishCaptureFrame(nativeDb, frame);
                nativeDb.prepare('COMMIT').run();
                // T14151: committed, so the sessions it ended give back their
                // agent-session leases now, awaited by the caller.
                await flushEndedSessionLeases(nativeDb);
              } else {
                nativeDb.prepare(`RELEASE SAVEPOINT ${spName}`).run();
              }
              return result;
            } catch (err) {
              await scope.pending;
              try {
                if (isOuter) {
                  nativeDb.prepare('ROLLBACK').run();
                  // T14151: the sessions it ended did not end; they keep their leases.
                  dropEndedSessionLeases(nativeDb);
                } else {
                  nativeDb.prepare(`ROLLBACK TO SAVEPOINT ${spName}`).run();
                  nativeDb.prepare(`RELEASE SAVEPOINT ${spName}`).run();
                }
              } catch {
                /* ignore secondary rollback errors */
              }
              throw err;
            } finally {
              scope.active = false;
              clearCaptureFrame(nativeDb, frame);
            }
          });
        };
        const commit = () =>
          withBackgroundOpCommitBoundary(
            nativeDb,
            execute,
            worktreeScope.getStore()?.execution,
            (work) => scheduleTaskBackground(nativeDb, work),
          );
        return await (context ? commit() : withWriteRetry(commit));
      } finally {
        released.resolve();
        if (!context && taskTransactionQueue.get(nativeDb) === tail)
          taskTransactionQueue.delete(nativeDb);
      }
    },

    // ---- close ----

    async close(): Promise<void> {
      closeDb();
    },

    // ---- Metadata ----

    async getMetaValue<T>(key: string): Promise<T | null> {
      return getMetaValue<T>(cwd, key);
    },

    async setMetaValue(key: string, value: unknown): Promise<void> {
      return accessor.transaction((tx) => tx.setMetaValue(key, value));
    },

    async getSchemaVersion(): Promise<string | null> {
      const meta = await getMetaValue<{ schemaVersion?: string }>(cwd, 'file_meta');
      return meta?.schemaVersion ?? null;
    },

    // ---- Agent instances ----

    async listAgentInstances(filters) {
      const { listAgentInstances: listAgents } = await import('../agents/registry.js');
      // Cast generic string filters to the specific union types expected by the agents module
      return listAgents(filters as Parameters<typeof listAgents>[0], cwd);
    },

    async getAgentInstance(agentId) {
      const { getAgentInstance: getAgent } = await import('../agents/registry.js');
      return getAgent(agentId, cwd);
    },

    // ---- Agent task claiming (leased, T12502) ----

    async claimTask(taskId: string, request: TaskClaimRequest): Promise<TaskClaim | null> {
      // Loaded for such a text only, before the transaction: every startup reads this module.
      if (request.note?.includes('"leadHandoff"'))
        (await import('../tasks/handoff-guard.js')).refuseHandoffText(request.note);
      const now = request.now ?? new Date().toISOString();
      const guard: TaskClaimGuard = {
        sessionId: request.sessionId,
        mode: request.mode,
        now,
        handoffFrom: request.handoffFrom ?? null,
        agentId: request.agentId,
        ...(request.expectedEpoch !== undefined ? { expectedEpoch: request.expectedEpoch } : {}),
      };
      return accessor.transaction(
        // @sync-side-effect task.claim.reservation claim acquisition and reservation cleanup commit atomically
        async () => {
          const task = await accessor.loadSingleTask(taskId);
          if (!task) throw new Error(`Task not found: ${taskId}`);
          const before = task.claim;
          if (request.mode === 'acquire' || request.mode === 'take-over') {
            const reservation = getNativeTasksDb(cwd)
              ?.prepare(
                'SELECT reserved_for FROM tasks_task_claim_reservations WHERE task_id = ? AND until > ?',
              )
              .get(taskId, now) as { reserved_for: string } | undefined;
            if (reservation && reservation.reserved_for !== request.agentId) {
              // @sync-invariant task.claim.reservation only the named target may acquire during the handoff window
              throw new CleoError(
                ExitCode.TASK_CLAIMED,
                `Task ${taskId} is reserved for another agent until it expires`,
                {
                  codeName: 'E_TASK_RESERVED',
                  fix: `Read the current claim before retrying: cleo claim show ${taskId}`,
                },
              );
            }
          }
          if (request.sessionId === null) {
            // An override names who takes the task; an unbound caller has no
            // session to record, so it is refused rather than silently ignored.
            if (request.mode === 'take-over' || request.mode === 'force') {
              const flag = request.mode === 'force' ? '--force-claim' : '--take-over';
              throw new CleoError(
                ExitCode.SESSION_UNBOUND,
                `Cannot ${flag} task ${taskId}: this caller is not bound to a session, so there is no session to hand the claim to.`,
                {
                  fix: `Bind a session first (cleo session start --scope global --name "<work>", cleo session resume <id>, or export CLEO_SESSION_ID=<id>), then retry with ${flag}.`,
                },
              );
            }
            // An unbound caller holds no lease; the guarded no-op write still
            // proves, under the write lock, that no other session holds it.
            await accessor.updateTaskFields(taskId, {}, { claim: guard, keepVersion: true });
            return null;
          }
          const renewing = before?.sessionId === request.sessionId;
          if (
            before &&
            !renewing &&
            (request.mode === 'acquire' || request.mode === 'take-over') &&
            !isClaimExpired(before, now) &&
            !(await claimAllowedHolders(await getDb(cwd), guard)).includes(before.sessionId)
          ) {
            // T15922: judged under this write lock, so a holder that comes back is seen or waits.
            const { judgeClaimHolder } = await import('../sessions/orphan-recovery.js');
            guard.holderLiveness = await judgeClaimHolder(cwd ?? getProjectRoot(), before);
          }
          const agentId = request.agentId ?? (renewing ? (before?.agentId ?? null) : null);
          const epoch = before?.epoch ?? task.claimEpoch ?? 0;
          const nextEpoch = request.mode === 'renew' ? epoch : epoch + 1;
          const lease: TaskClaim = {
            sessionId: request.sessionId,
            agentId,
            claimedAt: renewing && before ? before.claimedAt : now,
            leaseExpiresAt: leaseExpiresAtFrom(now, request.leaseMs ?? taskClaimLeaseMs()),
            epoch: nextEpoch,
          };
          await accessor.updateTaskFields(
            taskId,
            {
              claimedBySession: lease.sessionId,
              claimedByAgent: lease.agentId,
              claimedAt: lease.claimedAt,
              leaseExpiresAt: lease.leaseExpiresAt,
              claimEpoch: lease.epoch,
            },
            // Renewing one's own lease is bookkeeping, not an edit: it must not
            // move the version another writer holds for --if-match.
            { claim: guard, keepVersion: renewing },
          );
          // Fence stale writers on every acquire, but keep this live dispatch able to report.
          if (
            request.mode === 'acquire' &&
            renewing &&
            before?.agentId === agentId &&
            agentId !== null &&
            epoch > 0 &&
            !isClaimExpired(before, now)
          ) {
            const { advanceWorkerClaimEpoch } = await import('../orchestrate/worker-records.js');
            advanceWorkerClaimEpoch(await getDb(cwd), taskId, before, nextEpoch);
          }
          if (request.mode !== 'renew') {
            getNativeTasksDb(cwd)
              ?.prepare(
                `DELETE FROM tasks_task_claim_reservations
               WHERE task_id = ? AND (until <= ? OR reserved_for = ? OR ? = 1)`,
              )
              .run(taskId, now, request.agentId ?? '', request.mode === 'force' ? 1 : 0);
          }
          if (request.note?.trim()) {
            // @sync-side-effect task.claim.stale-epoch a progress note commits atomically with its lease renewal
            await accessor.updateTaskFields(
              taskId,
              { notesJson: JSON.stringify([...(task.notes ?? []), request.note]) },
              { keepVersion: true },
            );
          }
          const replaced = before && before.sessionId !== request.sessionId ? before : undefined;
          if (replaced) {
            // An explicit takeover can also recover a running lease whose holder is proven gone.
            const handoff = request.mode === 'acquire' && !isClaimExpired(replaced, now);
            await accessor.appendLog({
              action: handoff
                ? 'task_claim_handoff'
                : request.mode === 'force'
                  ? 'task_claim_force'
                  : 'task_claim_takeover',
              taskId,
              actor: request.agentId ?? request.sessionId,
              sessionId: request.sessionId,
              timestamp: now,
              details: {
                mode: request.mode,
                leaseExpired: replaced.leaseExpiresAt <= now,
                ...(request.mode === 'take-over' &&
                  guard.holderLiveness && { proof: guard.holderLiveness }),
              },
              before: replaced,
              after: lease,
            });
          } else {
            // T14213: a fresh claim names the task's author in the audit log, so
            // review independence survives the claim's later release or refocus.
            await accessor.appendLog({
              action: before ? 'task_claim_renew' : 'task_claimed',
              taskId,
              actor: request.agentId ?? request.sessionId,
              sessionId: request.sessionId,
              timestamp: now,
              details: { mode: request.mode },
              after: lease,
            });
          }
          return lease;
        },
      );
    },

    async unclaimTask(
      taskId: string,
      release: {
        sessionId: string | null;
        force?: boolean;
        expect?: TaskClaimGeneration;
        reserveFor?: string;
        reserveUntil?: string;
        note?: string;
      },
    ): Promise<boolean> {
      if (release.note?.includes('"leadHandoff"'))
        (await import('../tasks/handoff-guard.js')).refuseHandoffText(release.note);
      const now = new Date().toISOString();
      return accessor.transaction(
        // @sync-side-effect task.claim.reservation a release and its reservation commit atomically
        async () => {
          const task = await accessor.loadSingleTask(taskId);
          if (!task) throw new Error(`Task not found: ${taskId}`);
          const held = task.claim;
          if (!held) {
            if (release.expect?.epoch !== undefined) {
              assertClaimEpoch(
                taskId,
                { claimEpoch: task.claimEpoch ?? 0 },
                release.expect.epoch,
                'release',
              );
            }
            return false;
          }
          // T14996: a lease renewed or replaced since the caller read it is not
          // the one it judged; leave it alone.
          const expected = release.expect;
          if (expected?.epoch !== undefined) {
            assertClaimEpoch(taskId, claimColumnsOf(held), expected.epoch, 'release');
          }
          if (
            expected &&
            (held.sessionId !== expected.sessionId ||
              held.leaseExpiresAt !== expected.leaseExpiresAt ||
              (expected.epoch !== undefined && (held.epoch ?? 0) !== expected.epoch))
          ) {
            if (expected.epoch === undefined) return false;
            // @sync-invariant task.claim.stale-epoch a replaced lease rejects the stale release
            throw taskClaimedError(
              taskId,
              held,
              { sessionId: release.sessionId, agentId: null },
              now,
            );
          }
          await accessor.updateTaskFields(
            taskId,
            { claimedBySession: null, claimedByAgent: null, claimedAt: null, leaseExpiresAt: null },
            {
              claim: {
                sessionId: release.sessionId,
                mode: release.force ? 'force' : 'release',
                now,
                ...(expected?.epoch !== undefined ? { expectedEpoch: expected.epoch } : {}),
              },
              keepVersion: true,
            },
          );
          // @sync-side-effect task.claim.reservation a release and its reservation commit atomically
          if (release.reserveFor) {
            const reserveUntil = release.reserveUntil;
            const untilMs = Date.parse(reserveUntil ?? '');
            const nowMs = Date.parse(now);
            if (
              !release.reserveFor.trim() ||
              typeof reserveUntil !== 'string' ||
              !Number.isFinite(untilMs) ||
              untilMs <= nowMs ||
              untilMs > nowMs + 15 * 60 * 1000
            ) {
              // @sync-invariant none:input-shape an invalid reservation target or expiry is refused before writing
              throw new CleoError(
                ExitCode.VALIDATION_ERROR,
                'A handoff reservation needs a target address and an expiry within 15 minutes',
                { fix: 'Pass reserveFor as name@host and reserveUntil within the intent horizon' },
              );
            }
            const native = getNativeTasksDb(cwd);
            // @sync-invariant none:local-only the local store must be open before reserving a handoff
            if (!native) throw new Error('Task database not initialized');
            const reserved = native
              .prepare(
                `INSERT INTO tasks_task_claim_reservations (task_id, reserved_for, until, created_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(task_id) DO UPDATE SET
                 reserved_for = excluded.reserved_for,
                 until = excluded.until,
                 created_at = excluded.created_at
               WHERE tasks_task_claim_reservations.until <= ?`,
              )
              .run(taskId, release.reserveFor, reserveUntil, now, now);
            if (Number(reserved.changes) !== 1) {
              // @sync-invariant task.claim.reservation another live reservation blocks this handoff
              throw new CleoError(
                ExitCode.TASK_CLAIMED,
                `Task ${taskId} is already reserved for another agent`,
                {
                  codeName: 'E_TASK_RESERVED',
                  fix: `Read the current claim before retrying: cleo claim show ${taskId}`,
                },
              );
            }
          }
          if (release.note?.trim()) {
            await accessor.updateTaskFields(
              taskId,
              { notesJson: JSON.stringify([...(task.notes ?? []), release.note]) },
              { keepVersion: true },
            );
          }
          if (held.sessionId !== release.sessionId) {
            await accessor.appendLog({
              action: release.reserveFor ? 'task_claim_handoff' : 'task_claim_force_release',
              taskId,
              actor: release.sessionId ?? 'unbound',
              sessionId: release.sessionId,
              timestamp: now,
              details: { mode: 'force', leaseExpired: held.leaseExpiresAt <= now },
              before: held,
            });
          } else {
            // T14213: the holder's own release (cleo stop, a refocus onto another
            // task) keeps a record of who held it.
            await accessor.appendLog({
              action: release.reserveFor ? 'task_claim_handoff' : 'task_claim_released',
              taskId,
              actor: held.agentId ?? held.sessionId,
              sessionId: held.sessionId,
              timestamp: now,
              details: { mode: 'release' },
              before: held,
            });
          }
          return true;
        },
      );
    },

    async renewSessionClaims(sessionId: string, leaseExpiresAt: string): Promise<number> {
      // The heartbeat follows EVERY mutation of a bound session, and almost no
      // session holds a lease. Probe the claimed_by_session index first and
      // write only when there is a lease to extend, so the common case costs
      // one indexed read and no lock.
      const db = await getDb(cwd);
      const [held] = await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.claimedBySession, sessionId))
        .limit(1)
        .all();
      if (!held) return 0;
      // Bounded lock wait, skipped on SQLITE_BUSY or inside another caller's
      // transaction — see runHeartbeatWrite. The next mutation renews.
      return (
        runHeartbeatWrite(db, getNativeTasksDb(cwd), () =>
          Number(
            db
              .update(schema.tasks)
              .set({ leaseExpiresAt })
              .where(eq(schema.tasks.claimedBySession, sessionId))
              .run().changes,
          ),
        ) ?? 0
      );
    },
  };

  // T15095: inside the warm daemon, queryTasks results are kept until the
  // store changes (data_version) or a lease they were read against lapses.
  // The key is TASK_ROW_CACHE_KEY, set by enableTaskRowCache(); checked here
  // without importing task-row-cache.ts, so a direct run never loads it
  // (gate 39 module budgets).
  if (Reflect.has(globalThis, Symbol.for('cleocode.core.taskRowCache'))) {
    const { readThroughTaskRowCache } = await import('./task-row-cache.js');
    const queryTasksNow = accessor.queryTasks.bind(accessor);
    accessor.queryTasks = (filters) => {
      const now = claimClockNow();
      return readThroughTaskRowCache(getDbPath(cwd), JSON.stringify(filters), now, async () => {
        const result = await queryTasksNow(filters);
        const t = schema.tasks;
        const next = await (await getDb(cwd))
          .select({ at: sql<string | null>`min(${t.leaseExpiresAt})` })
          .from(t)
          .where(and(isNotNull(t.claimedBySession), gt(t.leaseExpiresAt, now)))
          .get();
        return { result, validUntil: next?.at ?? null };
      });
    };
  }

  return accessor;
}

// T12341: the row-identity open pass writes through these chokepoint helpers.
registerRowIdentityWriters({
  relinkAcUidNative,
  clearAcUidGraveyardNative,
  writeRowIdentityMetaNative,
  fillIdentityColumnNative,
  clearBirthFpNative,
  clearIdentityColumnsNative,
});
