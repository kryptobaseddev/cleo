/**
 * The pull of a readable stream on the device (T16536; cleo-nexus contract
 * cloud-source-of-truth §6.5 point 4 and §6.6 Pull).
 *
 * 1. {@link stagePulledPage} stores each page, with the cursor it continues.
 *    Pages are never applied one by one: the server keeps only the newest state
 *    of a row, so half a run can name a row that comes later.
 * 2. {@link applyPulledPages} applies the complete run in one transaction:
 *    settle the outcomes of this store's own transactions, rewind the unsent
 *    ones, take over the server's rows, replay the unsent ones, move the cursor.
 *    A stop before the end leaves the store as it was, with the run staged.
 *
 * What this version or this store cannot hold is kept whole in
 * `_sync_readable_aside` with its reason, and tried again with each later run.
 *
 * It claims no complete join: a pull from the beginning is right only for a
 * stream without a base. A run that names removed content is not applied
 * ({@link PullApplied}): this version cannot clean that text from the device.
 * A run is held in memory and applied under the store's write lock; one that
 * is too large for that needs a second store file.
 *
 * No network call is made here, and nothing calls it yet.
 *
 * @module store/sync/readable-pull
 * @task T16536
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp, LedgerWireValue } from '@cleocode/contracts/ledger';
import type { PulledRow, PullPage, TxnOutcome } from '@cleocode/contracts/readable-sync';
import { CRITERIA } from '../row-identity-registry.js';
import { type DecidedTxn, rewindUnsent, rowKey } from './apply/applier.js';
import { type ApplyApi, withApplyFrame } from './apply/frame.js';
import { type AsideReason, ownColumns, takeServerRows } from './apply/server-rows.js';
import { withImmediateTransaction } from './clock-store.js';
import {
  parkedCriteria,
  rebuildAcceptanceText,
  seatCriteria,
  tasksOfCriteria,
} from './collision-settle.js';
import { savePulledConflict } from './conflicts.js';
import {
  finishPull,
  pullingStream,
  ReadableCopyError,
  ReadableStepError,
  type ReadableStream,
  readReadableStore,
} from './readable-stream.js';
import { waitingFields } from './reconcile.js';
import { activeReplica } from './replica.js';
import { recordUndoBudget, type UndoBudget } from './sequencing.js';

/** Where the next page of a run begins. */
export interface PullPosition {
  /** The cursor to ask with; null from the beginning. */
  readonly after: string | null;
  /** The outcomes to ask for go on after this number; null for those not confirmed yet. */
  readonly outcomesAfter: number | null;
  /** The last page and the last outcome are here: apply the run before asking again. */
  readonly complete: boolean;
}

interface StagedPage {
  readonly after: string | null;
  readonly page: PullPage;
}

const positionAfter = (s: ReadableStream, last: StagedPage | undefined): PullPosition => {
  if (!last) return { after: s.pullCursor, outcomesAfter: null, complete: false };
  const { more, next, replica } = last.page;
  const moreOutcomes = replica?.moreOutcomes === true;
  return {
    after: next,
    outcomesAfter: moreOutcomes ? (replica?.outcomes.at(-1)?.replicaSeq ?? null) : null,
    complete: !more && !moreOutcomes,
  };
};

const lastPage = (db: DatabaseSync, stream: string): { n: number; body?: StagedPage } => {
  const row = db
    .prepare(
      'SELECT page, body FROM _sync_readable_page WHERE stream = ? ORDER BY page DESC LIMIT 1',
    )
    .get(stream) as { page: number; body: string } | undefined;
  return row ? { n: Number(row.page), body: JSON.parse(row.body) as StagedPage } : { n: 0 };
};

/**
 * Where a pull goes on, also after a restart. Read-only.
 *
 * @param db - The store.
 * @param stream - The stream.
 * @returns What to ask for next.
 * @throws {ReadableStepError} When the stream is not pulled now.
 */
export function pullPosition(db: DatabaseSync, stream: string): PullPosition {
  return positionAfter(pullingStream(db, stream), lastPage(db, stream).body);
}

/**
 * Store a page of the run.
 *
 * @param db - The store, outside a transaction.
 * @param stream - The stream.
 * @param after - The cursor the page was asked with.
 * @param page - The server's answer.
 * @returns What to ask for next.
 * @throws {ReadableStepError} When it does not continue the run, or has another epoch. Nothing is stored.
 */
export function stagePulledPage(
  db: DatabaseSync,
  stream: string,
  after: string | null,
  page: PullPage,
): PullPosition {
  return withImmediateTransaction(db, () => {
    const s = pullingStream(db, stream);
    const last = lastPage(db, stream);
    const at = positionAfter(s, last.body);
    const refuse = (why: string): never => {
      // @sync-invariant none:local-only a page that does not fit the run; nothing was stored
      throw new ReadableStepError(stream, 'store a page', why);
    };
    if (page.epoch !== s.epoch) refuse('the page is from another epoch');
    if (at.complete) refuse('the run is complete and waits to be applied');
    if (at.after !== after) refuse('the page does not continue the run');
    const staged: StagedPage = { after, page };
    db.prepare('INSERT INTO _sync_readable_page (stream, page, body) VALUES (?, ?, ?)').run(
      stream,
      last.n + 1,
      JSON.stringify(staged),
    );
    return positionAfter(s, staged);
  });
}

/** The server's decision on one own number, as a push or a pull says it. */
export interface ReceivedOutcome {
  readonly replicaSeq: number;
  readonly seq?: number | undefined;
  readonly bodyHash: string;
  readonly outcome: TxnOutcome;
}

/** `_sync_readable_outbox.outcome`. */
interface StoredOutcome {
  readonly seq: number;
  readonly outcome: TxnOutcome;
}

/**
 * Store what the server decided on an own transaction, for this part and those
 * before it. A refused early part leaves the later ones open: the server still
 * waits for their numbers. It settles nothing yet: the pull that has reached its `seq` does.
 *
 * @param db - The store.
 * @param at - The stream and the replica id the transaction was sent under.
 * @param o - The answer.
 * @returns `waiting` when nothing is decided yet (a part, or a group that is
 *   gone); `other-text` or `unknown-number` when this store never sent that:
 *   it was copied or restored, nothing was stored, and its replica id has to change.
 */
export function recordOutcome(
  db: DatabaseSync,
  at: { readonly stream: string; readonly replicaId: string },
  o: ReceivedOutcome,
): 'stored' | 'waiting' | 'other-text' | 'unknown-number' {
  const sent = db
    .prepare(
      `SELECT txn_id AS txn, body_hashes AS hashes FROM _sync_readable_outbox
        WHERE stream = ? AND replica_id = ? AND replica_seq = ?`,
    )
    .get(at.stream, at.replicaId, o.replicaSeq) as { txn: string; hashes: string } | undefined;
  if (!sent) return 'unknown-number';
  if (!(JSON.parse(sent.hashes) as string[]).includes(o.bodyHash)) return 'other-text';
  const { status } = o.outcome;
  if (o.seq === undefined || status === 'waiting' || status === 'abandoned') return 'waiting';
  const stored: StoredOutcome = { seq: o.seq, outcome: o.outcome };
  db.prepare(
    `UPDATE _sync_readable_outbox SET outcome = ?
      WHERE stream = ? AND replica_id = ? AND txn_id = ? AND replica_seq <= ?
        AND outcome IS NULL`,
  ).run(JSON.stringify(stored), at.stream, at.replicaId, sent.txn, o.replicaSeq);
  return 'stored';
}

/** Options for {@link applyPulledPages}. */
export interface ApplyPulledOptions {
  readonly scope: TableScope;
  readonly stream: string;
  /** Seal this store's waiting captures: a write that is not sealed cannot be rewound. */
  readonly seal: () => void;
  /** Wall clock (ms). @defaultValue Date.now */
  readonly now?: () => number;
  /** Try the rows kept aside also when nothing was pulled, as after an update of CLEO. */
  readonly retryAside?: boolean;
  /** The undo budget in bytes that is warned about. */
  readonly undoBudgetBytes?: number;
}

/** What {@link applyPulledPages} did. Only `applied` changed the store. */
export type PullApplied =
  | { readonly status: 'nothing' | 'incomplete' }
  /** The run names content that was removed for good. It stays staged. */
  | { readonly status: 'removals'; readonly count: number }
  /** The server has something under this store's numbers that this store never sent. */
  | { readonly status: 'copied'; readonly replicaSeq: number }
  | {
      readonly status: 'applied';
      /** Rows that changed here. */
      readonly rows: number;
      /** Own transactions the server decided. */
      readonly settled: number;
      /** Of those, the ones with a refused op: it is held, with the server's reason. */
      readonly refused: readonly string[];
      /** Refused ones that kept no undo: their value still stands here. */
      readonly stuck: readonly string[];
      /** Unsent transactions with an op the server's state refuses: held, and still sent. */
      readonly held: readonly string[];
      /** Every row of the stream that is kept aside. */
      readonly aside: ReadonlyArray<{
        readonly table: string;
        readonly uid: string;
        readonly reason: string;
      }>;
      /** The server's clock is too far ahead for this device's: the next edit here may look older. */
      readonly clockBehind: boolean;
      readonly undoBudget: UndoBudget;
    };

/**
 * Apply the staged run (module docs).
 *
 * @param db - The canonical store, outside a transaction.
 * @param o - {@link ApplyPulledOptions}.
 * @returns {@link PullApplied}.
 * @throws {ReadableStepError} When the stream is not pulled now.
 * @throws {ReadableCopyError} When this file has another replica id than its streams.
 */
export function applyPulledPages(db: DatabaseSync, o: ApplyPulledOptions): PullApplied {
  const now = o.now ?? Date.now;
  pullingStream(db, o.stream);
  o.seal();
  // A write after the seal keeps its row as it is (`stays`); the server's row waits aside.
  const out = withApplyFrame(db, o.scope, null, (api) => applyRun(db, api, o, now()));
  if (out.status !== 'applied') return out;
  return {
    ...out,
    undoBudget: recordUndoBudget(db, new Date(now()).toISOString(), o.undoBudgetBytes),
  };
}

type Applied = Extract<PullApplied, { status: 'applied' }>;
type RunResult = Exclude<PullApplied, Applied> | Omit<Applied, 'undoBudget'>;

function applyRun(
  db: DatabaseSync,
  api: ApplyApi,
  o: ApplyPulledOptions,
  nowMs: number,
): RunResult {
  const { stream, scope } = o;
  const nowIso = new Date(nowMs).toISOString();
  const s = pullingStream(db, stream);
  const pages = (
    db
      .prepare('SELECT body FROM _sync_readable_page WHERE stream = ? ORDER BY page')
      .all(stream) as Array<{ body: string }>
  ).map((r) => (JSON.parse(r.body) as StagedPage).page);
  const last = pages.at(-1);
  if (last && !positionAfter(s, { after: null, page: last }).complete) {
    return { status: 'incomplete' };
  }
  if (!last && o.retryAside !== true) return { status: 'nothing' };
  const removals = pages.reduce((n, p) => n + (p.removed?.length ?? 0), 0);
  if (removals > 0) return { status: 'removals', count: removals };

  const replica = readReadableStore(db)?.replicaId ?? '';
  const active = activeReplica(db, scope)?.replicaId ?? '';
  // @sync-invariant none:local-only this device's own file identity; nothing was written
  if (replica !== active) throw new ReadableCopyError(replica, active);
  const own = { stream, replicaId: replica };
  const copied = foreignNumber(db, own, s, pages);
  if (copied !== null) return { status: 'copied', replicaSeq: copied };
  for (const p of pages) for (const x of p.replica?.outcomes ?? []) recordOutcome(db, own, x);

  const rows = new Map<string, PulledRow>();
  const keep = (r: PulledRow): void => {
    rows.set(rowKey(r.tbl, r.uid), r);
  };
  const asideRows = db
    .prepare('SELECT row_json AS body FROM _sync_readable_aside WHERE stream = ?')
    .all(stream) as Array<{ body: string }>;
  for (const { body } of asideRows) keep(JSON.parse(body) as PulledRow);
  // A row that changed while the device paged comes again: the last one counts.
  for (const p of pages) for (const r of p.rows) keep(r);

  // Only a page says how far the server's outcomes are covered by what was pulled.
  const decided = last ? decidedTxns(db, own, last.headSeq) : new Map<string, DecidedTxn>();
  const cursor = last?.next ?? s.pullCursor;
  const finish = (): void => {
    if (cursor === null) return;
    finishPull(db, stream, { cursor, confirmedSeq: confirmedNow(db, own, s) }, new Date(nowMs));
  };
  const conflicts = pages.flatMap((p) => p.conflicts);
  const fresh = pages.some((p) => p.rows.length > 0);
  if (!fresh && decided.size === 0 && o.retryAside !== true) {
    for (const c of conflicts) savePulledConflict(db, stream, c, nowIso);
    finish();
    return { ...NOTHING_CHANGED, aside: asideList(db, stream) };
  }

  const clock = [...rows.values()].reduce((m, r) => (r.hlc > m ? r.hlc : m), '');
  const clockBehind = clock !== '' && api.clockReceive(replica, clock, nowMs).held;
  const waiting = waitingFields(db, scope);
  const taskOps = [...rows.values()].map(
    (r): LedgerOp => ({ o: 'U', t: r.tbl, u: r.uid, h: r.hlc, a: r.data }),
  );
  const tasks = new Set(tasksOfCriteria(db, taskOps));

  // What never travels goes with the row, also through a rewound insert.
  const before = new Map<string, Record<string, LedgerWireValue>>();
  const remember = (table: string, uid: string): void => {
    const row = api.readRow(table, uid);
    if (row) before.set(rowKey(table, uid), row);
  };
  const decidedRows = new Map<string, { table: string; uid: string }>();
  const opRows = db.prepare(
    'SELECT DISTINCT tbl AS "table", uid FROM _sync_row_undo WHERE txn = ?',
  );
  for (const [txn, d] of decided) {
    if (d.refused.size > 0) continue;
    for (const r of opRows.all(txn) as Array<{ table: string; uid: string }>) {
      decidedRows.set(rowKey(r.table, r.uid), r);
      remember(r.table, r.uid);
    }
  }
  const unsent = rewindUnsent(db, readingFirst(api, remember), {
    scope,
    stream,
    replica,
    nowIso,
    stays: (table, uid) => waiting.has(rowKey(table, uid)),
    decided,
  });
  const context = { ...unsent.context, api };
  const taken = takeServerRows(context, [...rows.values()], {
    blocked: (table, uid) =>
      waiting.has(rowKey(table, uid)) || unsent.keptFields(table, uid) !== undefined,
    undecided: unsent.touches,
    localUid: unsent.localUid,
    before: (table, uid) => before.get(rowKey(table, uid)),
  });
  // An own change of such a column was sent with a row that may not come back.
  for (const { table, uid } of decidedRows.values()) {
    const def = context.defs(table);
    const was = before.get(rowKey(table, uid));
    const is = def && was ? api.readRow(table, uid) : null;
    if (!def || !was || !is) continue;
    const lost = ownColumns(def).filter(
      (c) => JSON.stringify(was[c] ?? null) !== JSON.stringify(is[c] ?? null),
    );
    if (lost.length > 0) {
      api.writeFields(table, uid, Object.fromEntries(lost.map((c) => [c, was[c] ?? null])));
    }
  }
  const stuck = unsent.settle();
  const held = unsent.replay(taken.wrote);

  if (parkedCriteria(db).length > 0) {
    seatCriteria(db, (uid, ordinal) => api.writeFields(CRITERIA, uid, { ordinal }));
  }
  for (const uid of tasksOfCriteria(db, [...taskOps, ...unsent.ops])) tasks.add(uid);
  if (tasks.size > 0) {
    rebuildAcceptanceText(db, tasks, (uid, text) =>
      api.writeFields('tasks_tasks', uid, { acceptance_json: text }),
    );
  }

  for (const c of conflicts) savePulledConflict(db, stream, c, nowIso);
  setAside(db, stream, rows, taken.aside, nowIso);
  finish();
  return {
    status: 'applied',
    rows: new Set(taken.wrote.map((r) => rowKey(r.table, r.uid))).size,
    settled: decided.size,
    refused: [...decided].filter(([, d]) => d.refused.size > 0).map(([txn]) => txn),
    stuck,
    held,
    aside: asideList(db, stream),
    clockBehind,
  };
}

const NOTHING_CHANGED = {
  status: 'applied',
  rows: 0,
  settled: 0,
  refused: [],
  stuck: [],
  held: [],
  clockBehind: false,
} as const;

/** The first number the server has from this store that this store does not know, or null. */
function foreignNumber(
  db: DatabaseSync,
  own: { readonly stream: string; readonly replicaId: string },
  s: ReadableStream,
  pages: readonly PullPage[],
): number | null {
  const confirmed = s.confirmedSeq ?? -1;
  const hashes = new Map(
    (
      db
        .prepare(
          `SELECT replica_seq AS n, body_hashes AS hashes FROM _sync_readable_outbox
            WHERE stream = ? AND replica_id = ?`,
        )
        .all(own.stream, own.replicaId) as Array<{ n: number; hashes: string }>
    ).map((r) => [Number(r.n), JSON.parse(r.hashes) as string[]] as const),
  );
  const highest = Math.max(confirmed, ...hashes.keys());
  for (const { replica } of pages) {
    if (!replica) continue;
    for (const { replicaSeq, bodyHash } of replica.outcomes) {
      const sent = hashes.get(replicaSeq);
      if (sent ? !sent.includes(bodyHash) : replicaSeq > confirmed) return replicaSeq;
    }
    if (replica.lastSeq !== null && replica.lastSeq > highest) return replica.lastSeq;
  }
  return null;
}

/** The own transactions the server decided and this run has reached, that are not settled yet. */
function decidedTxns(
  db: DatabaseSync,
  own: { readonly stream: string; readonly replicaId: string },
  headSeq: number,
): Map<string, DecidedTxn> {
  const out = new Map<string, DecidedTxn>();
  const rows = db
    .prepare(
      `SELECT DISTINCT b.txn_id AS txn, b.outcome,
              (SELECT count(*) FROM _sync_op p WHERE p.txn = b.txn_id) AS ops
         FROM _sync_readable_outbox b JOIN _sync_txn t ON t.txn = b.txn_id
        WHERE b.stream = ? AND b.replica_id = ? AND b.outcome IS NOT NULL
          AND t.state IN ('sealed', 'segmented')
          AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = b.txn_id)`,
    )
    .all(own.stream, own.replicaId) as Array<{ txn: string; outcome: string; ops: number }>;
  for (const r of rows) {
    const { seq, outcome } = JSON.parse(r.outcome) as StoredOutcome;
    // The rows of a later one are not in this run.
    if (seq > headSeq) continue;
    const refused = new Map<number, string>();
    for (let i = 0; i < r.ops; i++) {
      const op = outcome.ops[i];
      if (outcome.status !== 'refused' && op?.result !== 'refused') continue;
      const reason = op?.reason ?? outcome.reason ?? 'no reason given';
      refused.set(i, `refused by the server: ${reason}${op?.column ? ` (${op.column})` : ''}`);
    }
    out.set(r.txn, { seq, refused });
  }
  return out;
}

/** The highest own number up to which every outcome is stored. */
function confirmedNow(
  db: DatabaseSync,
  own: { readonly stream: string; readonly replicaId: string },
  s: ReadableStream,
): number | null {
  const rows = db
    .prepare(
      `SELECT replica_seq AS n, outcome IS NOT NULL AS done FROM _sync_readable_outbox
        WHERE stream = ? AND replica_id = ? AND replica_seq > ? ORDER BY replica_seq`,
    )
    .all(own.stream, own.replicaId, s.confirmedSeq ?? -1) as Array<{ n: number; done: number }>;
  let at = s.confirmedSeq;
  for (const r of rows) {
    if (!r.done || Number(r.n) !== (at ?? -1) + 1) break;
    at = Number(r.n);
  }
  return at;
}

/** The write API, telling `remember` of a row before its first rewind changes it. */
function readingFirst(api: ApplyApi, remember: (table: string, uid: string) => void): ApplyApi {
  const seen = new Set<string>();
  const first = (table: string, uid: string): void => {
    const key = rowKey(table, uid);
    if (seen.has(key)) return;
    seen.add(key);
    remember(table, uid);
  };
  return {
    ...api,
    writeFields: (table, uid, values) => {
      first(table, uid);
      return api.writeFields(table, uid, values);
    },
    deleteRow: (table, uid) => {
      first(table, uid);
      return api.deleteRow(table, uid);
    },
  };
}

/** Keep the rows that could not be taken whole, and let go of those that were. */
function setAside(
  db: DatabaseSync,
  stream: string,
  rows: ReadonlyMap<string, PulledRow>,
  aside: ReadonlyMap<string, AsideReason>,
  nowIso: string,
): void {
  const put = db.prepare(
    `INSERT INTO _sync_readable_aside (stream, tbl, uid, row_json, reason, set_aside_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (stream, tbl, uid) DO UPDATE SET row_json = excluded.row_json,
       reason = excluded.reason`,
  );
  const drop = db.prepare(
    'DELETE FROM _sync_readable_aside WHERE stream = ? AND tbl = ? AND uid = ?',
  );
  for (const [key, row] of rows) {
    const reason = aside.get(key);
    if (reason === undefined) drop.run(stream, row.tbl, row.uid);
    else put.run(stream, row.tbl, row.uid, JSON.stringify(row), reason, nowIso);
  }
}

const asideList = (db: DatabaseSync, stream: string): Applied['aside'] =>
  db
    .prepare(
      'SELECT tbl AS "table", uid, reason FROM _sync_readable_aside WHERE stream = ? ORDER BY tbl, uid',
    )
    .all(stream) as Array<{ table: string; uid: string; reason: string }>;
