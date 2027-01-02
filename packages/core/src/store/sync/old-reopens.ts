/**
 * Tasks whose waiting sync changes hold a reopen that sync will refuse.
 *
 * Before v2026.12.25 a reopen could be written as `tasks.update`. The merge
 * rule `task.status.absorbing` lets a task leave a finished status only under
 * a reopen's own name, so in the stream such a task stays finished, and
 * `task.verification.frozen-on-done` then refuses the evidence written after
 * it. This finds them before a drain does. Read-only.
 *
 * Only a waiting reopen starts a count. When the reopen was sent or refused in
 * an earlier run and only later evidence still waits (a drain done in parts),
 * that evidence is refused without being announced here.
 *
 * @module store/sync/old-reopens
 * @task T16487
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CloudOldReopen, CloudWarning } from '@cleocode/contracts';
import { type LedgerOp, LedgerTxn } from '@cleocode/contracts/ledger';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { UNRESOLVED_INBOX_STATUSES } from './inbox.js';
import { resentBelow } from './inherit.js';
import { TASK_STATUS_LEAVE_OPS } from './merge/rules.js';
import { reconcileDue } from './replica.js';
import { hasTable } from './schema.js';

/** One waiting change of a task's status or evidence. */
interface TaskChange {
  readonly source: CloudOldReopen['source'];
  readonly uid: string;
  /** The command that wrote it. */
  readonly op: string;
  readonly from?: string;
  readonly to?: string;
  readonly evidence: boolean;
}

const finished = (status: string | undefined): boolean =>
  status !== undefined && [...TERMINAL_TASK_STATUSES].some((s) => s === status);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** The command an actor column names; one that is not JSON names none. */
const opOf = (column: string): string =>
  `coalesce(CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.op') END, '')`;

const ofOp = (source: TaskChange['source'], op: string, o: LedgerOp): TaskChange => ({
  source,
  uid: o.u,
  op,
  from: text(o.b?.status),
  to: text(o.a?.status),
  evidence: o.a !== undefined && 'verification_json' in o.a,
});

/**
 * Received and not applied yet, in the order the apply takes them. A row this
 * build cannot read is left out: the apply refuses it too.
 */
function* received(db: DatabaseSync): Generator<TaskChange> {
  if (!hasTable(db, '_sync_inbox')) return;
  const rows = db
    .prepare(
      `SELECT CASE WHEN json_valid(txn_json) THEN txn_json END AS txn FROM _sync_inbox
        WHERE status IN (${UNRESOLVED_INBOX_STATUSES.map(() => '?').join(', ')})
          AND instr(txn_json, '"tasks_tasks"')
          AND (instr(txn_json, '"status":') OR instr(txn_json, '"verification_json":'))
        ORDER BY stream, seq, txn_idx`,
    )
    .iterate(...UNRESOLVED_INBOX_STATUSES) as Iterable<{ txn: string | null }>;
  for (const row of rows) {
    if (row.txn === null) continue;
    const txn = LedgerTxn.safeParse(JSON.parse(row.txn));
    if (!txn.success) continue;
    for (const o of txn.data.ops) {
      if (o.t === 'tasks_tasks' && o.o === 'U') yield ofOp('received', txn.data.actor?.op ?? '', o);
    }
  }
}

/** This store's own changes that no pushed segment carries: packed ones, then captures. */
function* unsent(db: DatabaseSync): Generator<TaskChange> {
  if (!hasTable(db, '_sync_txn') || !hasTable(db, '_sync_capture')) return;
  // The segment tables came later: without them nothing was pushed yet.
  const inUnsentSegment =
    hasTable(db, '_sync_segment') && hasTable(db, '_sync_segment_txn')
      ? `OR t.txn IN (
                SELECT st.txn FROM _sync_segment s JOIN _sync_segment_txn st
                    ON st.stream = s.stream AND st.replica_id = s.replica_id AND st.replica_seq = s.replica_seq
                 WHERE s.state = 'sealed')`
      : '';
  // After a replica change they belong to the old id until the reconcile takes
  // them over (`adoptUnsentTxns`), and are sent then.
  const owed = reconcileDue(db) !== null;
  const below = owed ? resentBelow(db) : 0;
  const inherited = owed
    ? `OR (t.state = 'inherited' AND t.kind <> 'retire'
             AND (t.local_seq >= ${below} OR t.replica = (SELECT r.replica FROM _sync_txn r WHERE r.local_seq = ${below}))${
               inUnsentSegment === ''
                 ? ''
                 : ` AND NOT EXISTS (
                SELECT 1 FROM _sync_segment_txn st JOIN _sync_segment s
                    ON st.stream = s.stream AND st.replica_id = s.replica_id AND st.replica_seq = s.replica_seq
                 WHERE st.txn = t.txn AND s.state = 'pushed')`
             })`
    : '';
  const packed = db
    .prepare(
      `SELECT o.body, ${opOf('t.actor')} AS op
         FROM _sync_txn t JOIN _sync_op o ON o.txn = t.txn
        WHERE o.tbl = 'tasks_tasks' AND o.o = 'U'
          AND (t.state = 'sealed' ${inUnsentSegment} ${inherited})
        ORDER BY t.local_seq, o.idx`,
    )
    .iterate() as Iterable<{ body: string; op: string }>;
  for (const row of packed) yield ofOp('unsent', row.op, JSON.parse(row.body));
  // A capture holds [before, after] per changed column, as SQL literals.
  const captured = db
    .prepare(
      `SELECT c.uid, ${opOf('f.actor')} AS op,
              trim(json_extract(c.img, '$.status[0]'), '''') AS "from",
              trim(json_extract(c.img, '$.status[1]'), '''') AS "to",
              json_type(c.img, '$.verification_json') IS NOT NULL AS evidence
         FROM _sync_capture c LEFT JOIN _sync_frame f ON f.frame = c.frame
        WHERE c.state IN ('live'${owed ? ", 'inherited'" : ''}) AND c.tbl = 'tasks_tasks' AND c.op = 'U' AND c.uid IS NOT NULL
        ORDER BY c.seq`,
    )
    .iterate() as Iterable<{
    uid: string;
    op: string;
    from: string | null;
    to: string | null;
    evidence: number;
  }>;
  for (const c of captured) {
    yield {
      source: 'unsent',
      uid: c.uid,
      op: c.op,
      from: c.from ?? undefined,
      to: c.to ?? undefined,
      evidence: c.evidence === 1,
    };
  }
}

/**
 * The tasks with a waiting reopen that sync refuses, and how many later
 * evidence changes are refused with it.
 *
 * @param db - The store.
 * @returns One entry per task and side, in the order found; empty when none waits.
 */
export function waitingOldReopens(db: DatabaseSync): CloudOldReopen[] {
  if (!hasTable(db, 'tasks_tasks')) return [];
  const idOf = db.prepare('SELECT id FROM tasks_tasks WHERE uid = ?');
  const out: CloudOldReopen[] = [];
  for (const changes of [received(db), unsent(db)]) {
    // The status the stream keeps for a task after its reopen was refused.
    const kept = new Map<string, { status: string; entry: CloudOldReopen }>();
    for (const c of changes) {
      if (TASK_STATUS_LEAVE_OPS.includes(c.op)) {
        if (c.to !== undefined && !finished(c.to)) kept.delete(c.uid);
        continue;
      }
      let task = kept.get(c.uid);
      if (c.from !== undefined && finished(c.from) && c.to !== undefined && !finished(c.to)) {
        if (task === undefined) {
          const row = idOf.get(c.uid) as { id: string } | undefined;
          const entry: CloudOldReopen = {
            taskId: row?.id ?? null,
            uid: c.uid,
            source: c.source,
            reopens: 0,
            evidence: 0,
          };
          out.push(entry);
          task = { status: c.from, entry };
          kept.set(c.uid, task);
        }
        task.entry.reopens++;
      }
      if (task === undefined) continue;
      if (c.evidence && task.status === 'done') task.entry.evidence++;
      if (c.to !== undefined && finished(c.to)) task.status = c.to;
    }
  }
  return out;
}

/** Warning: the waiting changes could not be checked for old-style reopens (T16487). */
export const W_SYNC_OLD_REOPENS_UNREADABLE = 'W_SYNC_OLD_REOPENS_UNREADABLE';

/**
 * {@link waitingOldReopens} for a report that must not fail with it.
 *
 * @param db - The store.
 * @returns What was found, and a warning when the check failed.
 */
export function readOldReopens(db: DatabaseSync): {
  oldReopens: CloudOldReopen[];
  warning: CloudWarning | null;
} {
  try {
    return { oldReopens: waitingOldReopens(db), warning: null };
  } catch (err) {
    return {
      oldReopens: [],
      warning: {
        code: W_SYNC_OLD_REOPENS_UNREADABLE,
        message: `could not check the waiting changes for reopens that sync refuses: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

/**
 * What to tell about waiting old-style reopens.
 *
 * @param found - From {@link waitingOldReopens}.
 * @returns One sentence per fact, or null when there is none.
 */
export function oldReopensMessage(found: readonly CloudOldReopen[]): string | null {
  if (found.length === 0) return null;
  const tasks = new Set(found.map((f) => f.uid)).size;
  const evidence = found.reduce((n, f) => n + f.evidence, 0);
  return (
    `${tasks} task(s) with waiting changes were reopened in a way sync refuses (written before v2026.12.25). ` +
    `They keep their finished status, and ${evidence} later evidence change(s) will be refused. ` +
    'Nothing is lost: every refused value stays in its conflict record. List them with `cleo cloud conflicts`.'
  );
}
