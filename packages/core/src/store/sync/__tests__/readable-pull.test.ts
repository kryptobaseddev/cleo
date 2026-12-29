/**
 * The pull of a readable stream (T16536): pages wait until the run is complete,
 * then one transaction settles, rewinds, writes and replays. Synthetic stores
 * and a small server in memory that decides with the shared merge rules; no
 * network.
 *
 * @task T16536
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { type LedgerOp, LedgerTxn, type LedgerWireValue } from '@cleocode/contracts/ledger';
import type {
  PulledConflict,
  PulledRow,
  PullPage,
  SyncFieldMergeState,
  TxnOutcome,
} from '@cleocode/contracts/readable-sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEd25519 } from '../../../cloud/crypto.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import {
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
  setCaptureEnabled,
} from '../capture.js';
import { listConflicts } from '../conflicts.js';
import { setSyncFlag } from '../flags.js';
import { listHeldOps } from '../held.js';
import { encodeHlc } from '../hlc.js';
import { applyOp } from '../merge/engine.js';
import { mergeSpecFor } from '../merge/rules.js';
import { type RowState, UNSEEN_ROW } from '../merge/types.js';
import {
  type ApplyPulledOptions,
  applyPulledPages,
  type PullApplied,
  pullPosition,
  recordOutcome,
  stagePulledPage,
} from '../readable-pull.js';
import { type SendAgainOptions, sendRefusedAgain, signAgain } from '../readable-resend.js';
import {
  checkReadableStore,
  joinReadableStreams,
  ReadableStepError,
  readReadableStreams,
  takeServerState,
} from '../readable-stream.js';
import { activeReplica } from '../replica.js';
import { sealPending } from '../sealer.js';
import { undoBudget } from '../sequencing.js';
import { sharedOp, stripRulesOf } from '../strip-values.js';
import { signTxn, verifyTxnSignature } from '../txn-signing.js';

const STREAM = 'project:p1';
const EPOCH = 'e1';
let dir: string;
let clock = 1_790_000_000_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-readable-pull-'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const seal = (db: DatabaseSync): void => {
  sealPending(db, {
    scope: 'project',
    replica: replicaOf(db),
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
};
const replicaOf = (db: DatabaseSync): string => activeReplica(db, 'project')?.replicaId ?? '';
const pathOf = (name: string): string => join(dir, name, 'p', '.cleo', 'cleo.db');

/** The store of one device. */
async function store(name: string): Promise<DatabaseSync> {
  vi.stubEnv('CLEO_HOME', join(dir, name, 'cleo'));
  mkdirSync(join(dir, name, 'cleo'), { recursive: true });
  mkdirSync(join(dir, name, 'p', '.cleo'), { recursive: true });
  const db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', pathOf(name)));
  setCaptureEnabled(db, 'project', true);
  // As the genesis sets it: without undo no change can be rewound.
  db.prepare(
    "INSERT OR IGNORE INTO _sync_meta (key, value, updated_at) VALUES ('undo_enabled', '1', 'now')",
  ).run();
  for (const flag of ['sync.seal', 'sync.push'] as const) {
    setSyncFlag(db, flag, true, { allowUnreleased: true });
  }
  return db;
}

/** A device whose stream is open, as after a join. */
async function device(name: string): Promise<DatabaseSync> {
  const db = await store(name);
  checkReadableStore(db, { dbPath: pathOf(name), scope: 'project', mode: 'live' });
  joinReadableStreams(db, [STREAM], { epoch: EPOCH, state: 'open', cursor: null });
  return db;
}

function write(db: DatabaseSync, ...sql: string[]): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', 'test');
  for (const one of sql) db.exec(one);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
  seal(db);
}

const addTask = (id: string, more: Readonly<Record<string, string>> = {}): string => {
  const row: Record<string, string> = {
    id,
    title: `title ${id}`,
    type: 'task',
    status: 'pending',
    priority: 'medium',
    uid: `uid-${id}`,
    birth_fp: `fp-${id}`,
    ...more,
  };
  const values = Object.values(row).map((v) => `'${v}'`);
  return `INSERT INTO tasks_tasks (${Object.keys(row).join(', ')}) VALUES (${values.join(', ')})`;
};
const setTask = (id: string, set: string): string =>
  `UPDATE tasks_tasks SET ${set} WHERE id = '${id}'`;

/** A server that decides transactions with the shared rules and serves the newest rows. */
class Server {
  seq = 0;
  readonly rows = new Map<string, { row: PulledRow; state: RowState }>();
  readonly outcomes = new Map<
    string,
    Array<{ replicaSeq: number; seq: number; bodyHash: string; outcome: TxnOutcome }>
  >();
  conflicts: Array<PulledConflict & { at: number }> = [];

  private put(tbl: string, uid: string, state: RowState, birthFp: string | null): void {
    const fields = Object.entries(state.fields);
    const hlc = fields.reduce((m, [, f]) => (f.hlc > m ? f.hlc : m), state.tombstone ?? '');
    const merge: Record<string, SyncFieldMergeState> = {};
    for (const [c, { leave, frontier, derived }] of fields) {
      if (leave === undefined && frontier === undefined && derived === undefined) continue;
      merge[c] = {
        ...(leave !== undefined ? { leave } : {}),
        ...(frontier !== undefined ? { frontier } : {}),
        ...(derived !== undefined ? { derived } : {}),
      };
    }
    const row: PulledRow = {
      seq: this.seq,
      tbl,
      uid,
      deleted: !state.live,
      data: Object.fromEntries(fields.map(([c, f]) => [c, f.value])),
      fhlc: Object.fromEntries(fields.map(([c, f]) => [c, f.hlc])),
      merge,
      hlc,
      birthFp,
      movedTo: null,
      digest: '0'.repeat(64),
    };
    this.rows.set(`${tbl}/${uid}`, { row, state });
  }

  /** Change a row as no device did. */
  edit(tbl: string, uid: string, change: (row: PulledRow) => PulledRow): void {
    this.seq += 1;
    const key = `${tbl}/${uid}`;
    const known = this.rows.get(key);
    const row = change(known?.row ?? blank(tbl, uid));
    this.rows.set(key, { row: { ...row, seq: this.seq }, state: known?.state ?? UNSEEN_ROW });
  }

  /** Decide what the device sealed and did not send yet, as its push would. */
  push(db: DatabaseSync, o: { refuse?: string; answerLost?: boolean } = {}): void {
    const replicaId = replicaOf(db);
    const own = this.outcomes.get(replicaId) ?? [];
    this.outcomes.set(replicaId, own);
    const txns = db
      .prepare(
        `SELECT txn, actor FROM _sync_txn t WHERE state = 'sealed'
           AND NOT EXISTS (SELECT 1 FROM _sync_readable_outbox b WHERE b.txn_id = t.txn)
          ORDER BY local_seq`,
      )
      .all() as Array<{ txn: string }>;
    for (const { txn } of txns) {
      const ops = (
        db.prepare('SELECT body FROM _sync_op WHERE txn = ? ORDER BY idx').all(txn) as Array<{
          body: string;
        }>
      ).map((r) => {
        const op = JSON.parse(r.body) as LedgerOp;
        return sharedOp(op, stripRulesOf('project', op.t));
      });
      const body = JSON.stringify({ txn, ops });
      const bodyHash = sha256(body);
      const replicaSeq = own.length;
      db.prepare(
        `INSERT INTO _sync_readable_outbox
           (stream, replica_id, replica_seq, txn_id, body, body_hashes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(STREAM, replicaId, replicaSeq, txn, body, JSON.stringify([bodyHash]), 'now');
      this.seq += 1;
      const refused = o.refuse !== undefined;
      if (!refused) for (const op of ops) this.decide(db, op);
      const outcome: TxnOutcome = refused
        ? { status: 'refused', ops: ops.map(() => ({ result: 'refused', reason: o.refuse })) }
        : { status: 'applied', ops: ops.map(() => ({ result: 'applied' })) };
      const answer = { replicaSeq, seq: this.seq, bodyHash, outcome };
      own.push(answer);
      if (o.answerLost !== true) {
        expect(recordOutcome(db, { stream: STREAM, replicaId }, answer)).toBe('stored');
      }
    }
  }

  /** Decide the signed texts that wait in the outbox, as a push would bring them. */
  take(db: DatabaseSync): void {
    const replicaId = replicaOf(db);
    const own = this.outcomes.get(replicaId) ?? [];
    const waiting = db
      .prepare(
        `SELECT replica_seq AS replicaSeq, body FROM _sync_readable_outbox
          WHERE replica_id = ? AND outcome IS NULL ORDER BY replica_seq`,
      )
      .all(replicaId) as Array<{ replicaSeq: number; body: string }>;
    for (const { replicaSeq, body } of waiting) {
      expect(replicaSeq).toBe(own.length);
      const { ops } = LedgerTxn.parse(JSON.parse(body));
      this.seq += 1;
      for (const op of ops) this.decide(db, op);
      const outcome: TxnOutcome = {
        status: 'applied',
        ops: ops.map(() => ({ result: 'applied' })),
      };
      const answer = { replicaSeq, seq: this.seq, bodyHash: sha256(body), outcome };
      own.push(answer);
      expect(recordOutcome(db, { stream: STREAM, replicaId }, answer)).toBe('stored');
    }
  }

  private decide(db: DatabaseSync, op: LedgerOp): void {
    const def = captureTableDef(db, 'project', op.t);
    if (!def) throw new Error(op.t);
    const own = (c: string): boolean =>
      c === 'uid' || c === 'birth_fp' || def.secret.has(c) || def.strip?.get(c) === null;
    const columns = def.columns.filter((c) => !own(c));
    const known = this.rows.get(`${op.t}/${op.u}`);
    const a = op.a && Object.fromEntries(Object.entries(op.a).filter(([c]) => !own(c)));
    const out = applyOp(
      known?.state ?? UNSEEN_ROW,
      { ...op, ...(a ? { a } : {}) },
      { table: mergeSpecFor(op.t, columns), actorOp: null },
    );
    const fields = { ...out.next.fields };
    if (out.effect === 'insert') for (const c of columns) fields[c] ??= { value: null, hlc: op.h };
    this.put(op.t, op.u, { ...out.next, fields }, op.bfp ?? known?.row.birthFp ?? null);
  }

  page(replicaId: string, after: string | null, limit = 1000): PullPage {
    const from = after === null ? 0 : Number(after);
    const rows = [...this.rows.values()]
      .map((r) => r.row)
      .filter((r) => r.seq > from)
      .sort((x, y) => x.seq - y.seq);
    const own = this.outcomes.get(replicaId) ?? [];
    // Every row of a sequence goes on one page: the cursor of this server has no more to it.
    let n = Math.min(limit, rows.length);
    while (n > 0 && n < rows.length && rows[n]?.seq === rows[n - 1]?.seq) n += 1;
    const more = n < rows.length;
    return {
      epoch: EPOCH,
      headSeq: this.seq,
      more,
      next: String(more ? (rows[n - 1]?.seq ?? from) : this.seq),
      replica: { lastSeq: own.length ? own.length - 1 : null, outcomes: own, moreOutcomes: false },
      cutoffs: [],
      rows: rows.slice(0, n),
      conflicts: this.conflicts.filter((c) => c.at > from).map(({ at: _at, ...c }) => c),
      removed: [],
    };
  }
}

const HLC = encodeHlc({
  phys: 1_790_000_000_500,
  ctr: 0,
  replica: '00000000-0000-4000-8000-00000000000a',
});
const blank = (tbl: string, uid: string): PulledRow => ({
  seq: 0,
  tbl,
  uid,
  deleted: false,
  data: {},
  fhlc: {},
  merge: {},
  hlc: HLC,
  birthFp: null,
  movedTo: null,
  digest: '0'.repeat(64),
});
const withData = (r: PulledRow, data: Record<string, LedgerWireValue>, hlc = HLC): PulledRow => ({
  ...r,
  data: { ...r.data, ...data },
  fhlc: { ...r.fhlc, ...Object.fromEntries(Object.keys(data).map((c) => [c, hlc])) },
  hlc: hlc > r.hlc ? hlc : r.hlc,
});

function stage(db: DatabaseSync, server: Server, limit?: number): void {
  for (let at = pullPosition(db, STREAM); !at.complete; ) {
    at = stagePulledPage(db, STREAM, at.after, server.page(replicaOf(db), at.after, limit));
  }
}
const apply = (db: DatabaseSync, o: Partial<ApplyPulledOptions> = {}): PullApplied =>
  applyPulledPages(db, {
    scope: 'project',
    stream: STREAM,
    seal: () => seal(db),
    now: () => ++clock,
    ...o,
  });
type Applied = Extract<PullApplied, { status: 'applied' }>;
function pull(db: DatabaseSync, server: Server, limit?: number): Applied {
  stage(db, server, limit);
  const out = apply(db);
  if (out.status !== 'applied') throw new Error(out.status);
  return out;
}

const task = (db: DatabaseSync, id: string) =>
  db.prepare('SELECT * FROM tasks_tasks WHERE id = ?').get(id);
const cursor = (db: DatabaseSync) =>
  readReadableStreams(db).find((s) => s.stream === STREAM)?.pullCursor;
const count = (db: DatabaseSync, sql: string): number => Number(db.prepare(sql).get()?.n);
const pagesOf = (db: DatabaseSync): number =>
  count(db, 'SELECT count(*) AS n FROM _sync_readable_page');
const unsettled = (db: DatabaseSync): number =>
  count(
    db,
    "SELECT count(*) AS n FROM _sync_txn t WHERE state = 'sealed' AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = t.txn)",
  );

/** Rows, clocks and merge state, without what each device counts or names for itself. */
function synced(db: DatabaseSync) {
  return {
    tasks: db
      .prepare(
        'SELECT uid, id, title, status, priority, parent_id, description FROM tasks_tasks ORDER BY uid',
      )
      .all(),
    criteria: db
      .prepare(
        'SELECT uid, task_id, ordinal, text FROM tasks_task_acceptance_criteria ORDER BY uid',
      )
      .all(),
    clocks: db
      .prepare('SELECT tbl, uid, hlc, fhlc, deleted FROM _sync_row_meta ORDER BY tbl, uid')
      .all(),
    merge: db
      .prepare(
        'SELECT tbl, uid, col, leave, frontier FROM _sync_field_leave WHERE leave IS NOT NULL OR frontier IS NOT NULL ORDER BY tbl, uid, col',
      )
      .all(),
  };
}

/** Every row of every table. */
function everything(db: DatabaseSync, but: readonly string[] = []): string {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return JSON.stringify(
    names
      .filter((t) => !but.includes(t.name))
      .map((t) => {
        const rows = db.prepare(`SELECT * FROM "${t.name}"`);
        rows.setReadBigInts(true);
        return [t.name, rows.all()];
      }),
    (_k, v) => (typeof v === 'bigint' ? String(v) : v),
  );
}

/** The store file as a kill at this moment leaves it. */
function killed<T>(name: string, read: (db: DatabaseSync) => T): T {
  const image = join(dir, 'image.db');
  for (const ext of ['', '-wal', '-shm']) rmSync(image + ext, { force: true });
  copyFileSync(pathOf(name), image);
  if (existsSync(`${pathOf(name)}-wal`)) copyFileSync(`${pathOf(name)}-wal`, `${image}-wal`);
  const db = new DatabaseSync(image);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe('the pages of a run', () => {
  it('reach no row and move no cursor before the last one is here', async () => {
    const server = new Server();
    const a = await device('a');
    for (const id of ['T1', 'T2', 'T3']) write(a, addTask(id));
    server.push(a);
    const b = await device('b');
    let at = pullPosition(b, STREAM);
    expect(at).toEqual({ after: null, outcomesAfter: null, complete: false });
    for (let page = 1; page <= 2; page++) {
      at = stagePulledPage(b, STREAM, at.after, server.page(replicaOf(b), at.after, 1));
      expect(at.complete).toBe(false);
      expect(apply(b).status).toBe('incomplete');
      expect([pagesOf(b), cursor(b), task(b, 'T1')]).toEqual([page, null, undefined]);
    }
    // The next process goes on where this one stopped.
    _resetDualScopeDbCache();
    const again = await store('b');
    expect(pullPosition(again, STREAM)).toEqual(at);
    expect(pull(again, server, 1).rows).toBe(3);
    expect([pagesOf(again), cursor(again), task(again, 'T3')?.title]).toEqual([0, '3', 'title T3']);
  });

  it('are refused when they do not continue the run, and store nothing', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    write(a, addTask('T2'));
    server.push(a);
    const b = await device('b');
    const first = server.page('', null, 1);
    const refused = (after: string | null, page: PullPage): void => {
      const before = everything(b);
      expect(() => stagePulledPage(b, STREAM, after, page)).toThrow(ReadableStepError);
      expect(everything(b)).toBe(before);
    };
    refused(null, { ...first, epoch: 'e2' });
    refused('1', server.page('', '1'));
    stagePulledPage(b, STREAM, null, first);
    refused(null, first);
    stagePulledPage(b, STREAM, '1', server.page('', '1'));
    // Complete: it is applied before anything else is asked.
    refused('2', server.page('', '2'));
    takeServerState(b, [STREAM], {
      epoch: EPOCH,
      state: 'stopped',
      closedAt: null,
      running: null,
      replica: { status: null },
    });
    refused('2', server.page('', '2'));
    expect(() => apply(b)).toThrow(ReadableStepError);
  });

  it('go on until the last outcome is here too', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    server.push(a, { answerLost: true });
    const page = server.page(replicaOf(a), null);
    const [outcome] = page.replica?.outcomes ?? [];
    if (!outcome) throw new Error('no outcome');
    const at = stagePulledPage(a, STREAM, null, {
      ...page,
      replica: { lastSeq: 0, outcomes: [outcome], moreOutcomes: true },
    });
    expect(at).toEqual({ after: '1', outcomesAfter: 0, complete: false });
    expect(apply(a).status).toBe('incomplete');
  });

  it('are not applied when they name removed content', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    server.push(a);
    const b = await device('b');
    const removed = [{ seq: 1, tbl: 'tasks_tasks', uid: 'uid-T1', opSeq: 1, columns: ['title'] }];
    stagePulledPage(b, STREAM, null, { ...server.page('', null), removed });
    seal(b); // the sealer notes what it covered, whether or not a run is applied
    const before = everything(b);
    expect(apply(b, { seal: () => {} })).toEqual({ status: 'removals', count: 1 });
    expect(everything(b) === before).toBe(true);
  });
});

describe('one local step', () => {
  /** Device A with a settled, a refused and an unsent change, and a complete run staged. */
  async function ready(): Promise<{ a: DatabaseSync; server: Server }> {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1', { type: 'epic' }), addTask('T2'));
    server.push(a);
    pull(a, server);
    const b = await device('b');
    pull(b, server);
    write(b, setTask('T1', "title = 'by B', description = 'from B'"), addTask('T3'));
    server.push(b);
    write(a, setTask('T2', "title = 'sent by A'"));
    server.push(a, { answerLost: true });
    write(a, setTask('T2', "priority = 'high'"));
    server.push(a, { refuse: 'malformed' });
    write(a, setTask('T1', "title = 'unsent by A'"));
    write(a, addTask('T4', { parent_id: 'T1' }));
    server.edit('tasks_tasks', 'uid-T9', (r) =>
      withData({ ...r, birthFp: 'fp-T9' }, { id: 'T9', title: 'title T9', brand_new: 'x' }),
    );
    stage(a, server);
    return { a, server };
  }

  it('takes all of a run or nothing, wherever it stops', async () => {
    const { a } = await ready();
    const before = everything(a);
    const run = StatementSync.prototype.run;
    let writes = 0;
    for (let at = 1; ; at++) {
      let n = 0;
      const spy = vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync['run']>
      ) {
        n += 1;
        if (n === at) {
          expect(killed('a', everything) === before).toBe(true);
          throw new Error('stopped here');
        }
        return run.apply(this, args);
      });
      let out: PullApplied | null = null;
      try {
        out = apply(a, { seal: () => {} });
      } catch (err) {
        expect(String(err)).toContain('stopped here');
      } finally {
        spy.mockRestore();
      }
      if (out) {
        expect(out.status).toBe('applied');
        writes = at - 1;
        break;
      }
      expect(a.isTransaction).toBe(false);
      expect(everything(a) === before).toBe(true);
    }
    expect(writes).toBeGreaterThan(20);
    // The process after a stop applies the same run.
    expect(task(a, 'T1')).toMatchObject({ title: 'unsent by A', description: 'from B' });
    expect(task(a, 'T2')).toMatchObject({ title: 'sent by A', priority: 'medium' });
    expect(task(a, 'T3')?.title).toBe('title T3');
    expect(task(a, 'T4')?.parent_id).toBe('T1');
    expect(killed('a', everything)).toBe(everything(a));
  }, 120_000);

  it('settles, holds and replays, and seals nothing of it as an own change', async () => {
    const { a, server } = await ready();
    const out = apply(a) as Applied;
    expect(out).toMatchObject({ status: 'applied', settled: 2, stuck: [], held: [] });
    expect(out.refused).toHaveLength(1);
    expect(listHeldOps(a).map((h) => [h.uid, h.reason])).toEqual([
      ['uid-T2', 'refused by the server: malformed'],
    ]);
    expect(unsettled(a)).toBe(2);
    const sealed = count(a, 'SELECT count(*) AS n FROM _sync_txn');
    seal(a);
    expect(count(a, 'SELECT count(*) AS n FROM _sync_txn')).toBe(sealed);
    // Sent and pulled again, both ends agree.
    server.push(a);
    expect(pull(a, server).settled).toBe(2);
    const c = await device('c');
    pull(c, server);
    expect(unsettled(a)).toBe(0);
    expect(synced(a).tasks).toEqual(synced(c).tasks);
    expect(readReadableStreams(a)[0]?.confirmedSeq).toBe(4);
  });

  it('leaves alone a row written after the seal', async () => {
    const { a, server } = await ready();
    const out = apply(a, {
      seal: () => {
        seal(a);
        a.exec('BEGIN IMMEDIATE');
        const frame = openCaptureFrame(a, 'write', 'test');
        a.exec(setTask('T1', "title = 'newest'"));
        finishCaptureFrame(a, frame);
        a.exec('COMMIT');
      },
    });
    // The row keeps what it has, and the server's waits beside it.
    expect(out).toMatchObject({
      status: 'applied',
      aside: [
        { uid: 'uid-T1', reason: 'local-change' },
        { uid: 'uid-T9', reason: 'unknown-column' },
      ],
    });
    expect(task(a, 'T1')?.title).toBe('newest');
    seal(a);
    server.push(a);
    expect(pull(a, server).aside.map((r) => r.uid)).toEqual(['uid-T9']);
    expect(task(a, 'T1')).toMatchObject({ title: 'newest', description: 'from B' });
  });
});

describe('an unsent change', () => {
  it('stays beyond the undo budget, over a stop and a restart, under the same replica id', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    server.push(a);
    pull(a, server);
    const b = await device('b');
    pull(b, server);
    write(b, setTask('T1', "title = 'by B', description = 'by B'"));
    server.push(b);
    const replica = replicaOf(a);
    const text = 'x'.repeat(20_000);
    for (let i = 0; i < 8; i++) write(a, setTask('T1', `description = '${i} ${text}'`));
    write(a, addTask('T2'));
    const undoBudgetBytes = 50_000;
    expect(undoBudget(a, undoBudgetBytes).state).toBe('exceeded');
    _resetDualScopeDbCache();
    const again = await store('a');
    stage(again, server);
    const out = apply(again, { undoBudgetBytes }) as Applied;
    expect(out).toMatchObject({ status: 'applied', held: [], undoBudget: { state: 'exceeded' } });
    expect(task(again, 'T1')).toMatchObject({ title: 'by B', description: `7 ${text}` });
    expect(unsettled(again)).toBe(9);
    server.push(again);
    expect(pull(again, server)).toMatchObject({ settled: 9, undoBudget: { state: 'ok' } });
    const other = await store('b');
    pull(other, server);
    expect(synced(again).tasks).toEqual(synced(other).tasks);
    expect(replicaOf(again)).toBe(replica);
  });

  it('is held and still waits to be sent when the row it needs was deleted', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1', { type: 'epic' }));
    server.push(a);
    pull(a, server);
    const b = await device('b');
    pull(b, server);
    write(b, "DELETE FROM tasks_tasks WHERE id = 'T1'");
    server.push(b);
    write(a, setTask('T1', "title = 'late'"));
    write(a, addTask('T2', { parent_id: 'T1' }));
    const out = pull(a, server);
    expect(out.held).toHaveLength(2);
    expect(task(a, 'T1')).toBeUndefined();
    expect(listHeldOps(a).map((h) => h.uid)).toEqual(['uid-T1', 'uid-T2']);
    expect(unsettled(a)).toBe(2);
  });

  it('gives its number to the server row that has it, and gets the one the server chose', async () => {
    const server = new Server();
    const b = await device('b');
    write(b, addTask('T1'));
    server.push(b);
    const a = await device('a');
    write(a, addTask('T1', { uid: 'uid-mine', birth_fp: 'fp-mine', title: 'mine' }));
    expect(pull(a, server).aside).toEqual([]);
    expect(task(a, 'T1')?.uid).toBe('uid-T1');
    const mine = (): unknown =>
      a.prepare("SELECT id, title FROM tasks_tasks WHERE uid = 'uid-mine'").get();
    expect(mine()).toMatchObject({ title: 'mine' });
    expect(unsettled(a)).toBe(1);
    server.push(a);
    server.edit('tasks_tasks', 'uid-mine', (r) => withData(r, { id: 'T2' }, r.hlc));
    pull(a, server);
    expect(mine()).toEqual({ id: 'T2', title: 'mine' });
    expect(unsettled(a)).toBe(0);
  });
});

describe('a refused change', () => {
  const keys = generateEd25519();
  const sign = (stream: string, txn: LedgerTxn): LedgerTxn => signTxn(keys, stream, txn);
  const titled =
    (title: string) =>
    (op: LedgerOp): LedgerOp => ({ ...op, a: { ...op.a, title } });
  const again = (db: DatabaseSync, txn: string, o: Partial<SendAgainOptions> = {}) =>
    sendRefusedAgain(db, {
      ...{ scope: 'project', stream: STREAM, txn, project: 'p1', sign, nowMs: ++clock },
      correct: titled('corrected'),
      ...o,
    });
  const frameOf = (db: DatabaseSync, txn: string): unknown =>
    db.prepare('SELECT frame FROM _sync_txn WHERE txn = ?').get(txn)?.frame;
  const waitingText = (db: DatabaseSync) =>
    db
      .prepare(
        'SELECT body, body_hashes AS hashes FROM _sync_readable_outbox WHERE outcome IS NULL',
      )
      .get() as { body: string; hashes: string } | undefined;

  /** Device A whose last change was refused, and a pull has settled that. */
  async function refused(sql: string) {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    server.push(a);
    pull(a, server);
    write(a, sql);
    server.push(a, { refuse: 'malformed' });
    const [txn = ''] = pull(a, server).refused;
    expect(task(a, 'T1')?.title).toBe('title T1');
    return { a, server, txn };
  }

  it('goes out again under a new id and number, and takes the undo and the frame along', async () => {
    const { a, server, txn } = await refused(setTask('T1', "title = 'refused'"));
    const frame = frameOf(a, txn);
    const correct = vi.fn(titled('corrected'));
    const sent = again(a, txn, { correct });
    expect(correct.mock.calls.map(([op, ...why]) => [op.u, ...why])).toEqual([
      ['uid-T1', 'refused by the server: malformed'],
    ]);
    expect(sent.replicaSeq).toBe(2);
    expect(sent.txn).not.toBe(txn);
    expect(frame).not.toBeNull();
    expect([frameOf(a, txn), frameOf(a, sent.txn)]).toEqual([null, frame]);
    expect(listHeldOps(a).map((h) => [h.txn, h.idx, h.uid])).toEqual([[sent.txn, 0, 'uid-T1']]);
    const text = LedgerTxn.parse(JSON.parse(waitingText(a)?.body ?? ''));
    expect(text.txn).toBe(sent.txn);
    expect(verifyTxnSignature(keys.publicKey, STREAM, text)).toBe(true);
    const before = everything(a);
    expect(() => again(a, txn)).toThrow(ReadableStepError);
    expect(everything(a)).toBe(before);

    // A pull replays the new one, and says nothing of the old one.
    const b = await device('b');
    pull(b, server);
    write(b, setTask('T1', "description = 'from B'"));
    server.push(b);
    expect(pull(a, server)).toMatchObject({ settled: 0, refused: [], stuck: [], held: [] });
    expect(task(a, 'T1')).toMatchObject({ title: 'corrected', description: 'from B' });
    expect(unsettled(a)).toBe(1);

    server.take(a);
    expect(pull(a, server)).toMatchObject({ settled: 1, refused: [], stuck: [], held: [] });
    expect([unsettled(a), listHeldOps(a)]).toEqual([0, []]);
    const c = await device('c');
    pull(c, server);
    expect(task(c, 'T1')?.title).toBe('corrected');
    expect(synced(a).tasks).toEqual(synced(c).tasks);
  });

  it('that was an insert comes back with the correction', async () => {
    const { a, server, txn } = await refused(addTask('T2'));
    expect(task(a, 'T2')).toBeUndefined();
    again(a, txn);
    server.take(a);
    expect(pull(a, server)).toMatchObject({ settled: 1, refused: [], stuck: [] });
    expect(task(a, 'T2')?.title).toBe('corrected');
    expect([unsettled(a), listHeldOps(a)]).toEqual([0, []]);
  });

  it('does not bring back what the row had before a newer change of another device', async () => {
    const { a, server, txn } = await refused(setTask('T1', "title = 'refused'"));
    const b = await device('b');
    pull(b, server);
    write(b, setTask('T1', "title = 'by B'"));
    server.push(b);
    pull(a, server);
    expect(task(a, 'T1')?.title).toBe('by B');
    again(a, txn);
    // This run has another row only, so the undo alone says what T1 was.
    write(b, addTask('T3'));
    server.push(b);
    pull(a, server);
    expect(task(a, 'T1')?.title).toBe('by B');
  });

  it('is not sent again before a pull settled it, nor as another change', async () => {
    const { a, server, txn } = await refused(setTask('T1', "title = 'refused'"));
    write(a, setTask('T1', "priority = 'high'"));
    server.push(a, { refuse: 'malformed' });
    const early = a.prepare('SELECT txn FROM _sync_txn ORDER BY local_seq DESC LIMIT 1').get();
    const before = everything(a);
    expect(() => again(a, String(early?.txn))).toThrow(/no pull has settled/);
    expect(() => again(a, txn, { correct: (op) => ({ ...op, u: 'uid-T9' }) })).toThrow(
      /another one/,
    );
    expect(everything(a)).toBe(before);
  });

  it('is sent again whole or not at all, wherever it stops', async () => {
    const { a, txn } = await refused(setTask('T1', "title = 'refused'"));
    const before = everything(a);
    const run = StatementSync.prototype.run;
    let stops = 0;
    for (let at = 1; ; at++) {
      let n = 0;
      const spy = vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync['run']>
      ) {
        n += 1;
        if (n === at) throw new Error('stopped here');
        return run.apply(this, args);
      });
      let error = '';
      try {
        again(a, txn);
      } catch (err) {
        error = String(err);
      } finally {
        spy.mockRestore();
      }
      if (error === '') break;
      stops += 1;
      expect(error).toContain('stopped here');
      expect(a.isTransaction).toBe(false);
      expect(everything(a)).toBe(before);
    }
    expect(stops).toBeGreaterThan(5);
    expect(waitingText(a)).toBeDefined();
  });

  it('is signed again under its number, and a late answer to the old text settles it', async () => {
    const { a, txn } = await refused(setTask('T1', "title = 'refused'"));
    const { txn: id, replicaSeq } = again(a, txn);
    const at = { stream: STREAM, replicaId: replicaOf(a), replicaSeq };
    const first = waitingText(a);
    const edited = (change: (op: LedgerOp) => LedgerOp) => (t: LedgerTxn) => ({
      ...t,
      ops: t.ops.map(change),
    });
    const before = everything(a);
    const other = edited((op) => ({ ...op, u: 'uid-T9' }));
    expect(() => signAgain(a, at, other, sign)).toThrow(/another change/);
    expect(() => signAgain(a, at, (t) => ({ ...t, txn: 'x:1' }), sign)).toThrow(/another change/);
    expect(everything(a)).toBe(before);

    signAgain(a, at, edited(titled('signed again')), sign);
    const second = waitingText(a);
    const text = LedgerTxn.parse(JSON.parse(second?.body ?? ''));
    expect([text.txn, text.ops[0]?.a?.title]).toEqual([id, 'signed again']);
    expect(verifyTxnSignature(keys.publicKey, STREAM, text)).toBe(true);
    const hashes = [first, second].map((t) => sha256(t?.body ?? ''));
    expect(JSON.parse(second?.hashes ?? '[]')).toEqual(hashes);

    const outcome: TxnOutcome = { status: 'applied', ops: [{ result: 'applied' }] };
    const late = { replicaSeq, seq: 9, bodyHash: hashes[0] ?? '', outcome };
    expect(recordOutcome(a, at, late)).toBe('stored');
    expect(() => signAgain(a, at, (t) => t, sign)).toThrow(/no text waits/);
  });
});

describe('an outcome', () => {
  it('with another hash, or for a number never sent, settles nothing', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    server.push(a, { answerLost: true });
    const page = server.page(replicaOf(a), null);
    const own = page.replica?.outcomes ?? [];
    const lies: Array<PullPage['replica']> = [
      {
        lastSeq: 0,
        outcomes: own.map((o) => ({ ...o, bodyHash: sha256('another') })),
        moreOutcomes: false,
      },
      { lastSeq: 1, outcomes: own, moreOutcomes: false },
      { lastSeq: 1, outcomes: own.map((o) => ({ ...o, replicaSeq: 1 })), moreOutcomes: false },
    ];
    for (const [i, replica] of lies.entries()) {
      a.exec('DELETE FROM _sync_readable_page');
      stagePulledPage(a, STREAM, null, { ...page, replica });
      const before = everything(a);
      expect(apply(a)).toEqual({ status: 'copied', replicaSeq: i === 0 ? 0 : 1 });
      expect(everything(a)).toBe(before);
    }
  });

  it('waits for the run that has reached it', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    stage(a, server);
    // A second process pushes after the last page.
    server.push(a);
    expect(apply(a)).toMatchObject({ status: 'applied', settled: 0 });
    expect(task(a, 'T1')?.title).toBe('title T1');
    expect(unsettled(a)).toBe(1);
    expect(pull(a, server).settled).toBe(1);
  });
});

describe('a row this version cannot write whole', () => {
  it('is kept with its reason, and the others are written', async () => {
    const server = new Server();
    const b = await device('b');
    write(b, addTask('T1'), addTask('T2'), addTask('T3'), addTask('T4'));
    server.push(b);
    server.edit('tasks_from_later', 'u1', (r) => withData(r, { a: 'b' }));
    server.edit('tasks_tasks', 'uid-T2', (r) => withData(r, { from_later: 'kept' }));
    server.edit('tasks_tasks', 'uid-T3', (r) => withData(r, { parent_id: 'uid-T7' }));
    server.edit('tasks_tasks', 'uid-T4', (r) => withData(r, { status: 'no such status' }));
    const a = await device('a');
    const out = pull(a, server);
    expect(out.aside).toEqual([
      { table: 'tasks_from_later', uid: 'u1', reason: 'unknown-table' },
      { table: 'tasks_tasks', uid: 'uid-T2', reason: 'unknown-column' },
      { table: 'tasks_tasks', uid: 'uid-T3', reason: 'reference-missing' },
      {
        table: 'tasks_tasks',
        uid: 'uid-T4',
        reason: expect.stringMatching(/^refused: .*constraint/i),
      },
    ]);
    expect(['T1', 'T2', 'T3', 'T4'].map((id) => task(a, id)?.title)).toEqual([
      'title T1',
      'title T2',
      'title T3',
      undefined,
    ]);
    expect(task(a, 'T3')?.parent_id).toBeNull();
    const kept = a
      .prepare("SELECT row_json AS j FROM _sync_readable_aside WHERE uid = 'uid-T2'")
      .get();
    expect(JSON.parse(String(kept?.j)).data.from_later).toBe('kept');

    // The target arrives, and a newer state of the others can be written.
    write(b, addTask('T7', { type: 'epic' }));
    server.push(b);
    server.edit('tasks_tasks', 'uid-T4', (r) => withData(r, { status: 'active' }));
    expect(pull(a, server).aside.map((r) => r.uid)).toEqual(['u1', 'uid-T2']);
    expect(task(a, 'T3')?.parent_id).toBe('T7');
    expect(task(a, 'T4')?.status).toBe('active');
  });

  it('is tried again without a pull when asked, as after an update', async () => {
    const server = new Server();
    const b = await device('b');
    write(b, addTask('T1'));
    server.push(b);
    const a = await device('a');
    pull(a, server);
    const [entry] = [...server.rows.values()];
    if (!entry) throw new Error('no row');
    // As if an older version had kept it.
    const row = withData(entry.row, { title: 'was aside' }, `${entry.row.hlc}`);
    a.prepare('INSERT INTO _sync_readable_aside VALUES (?, ?, ?, ?, ?, ?)').run(
      STREAM,
      row.tbl,
      row.uid,
      JSON.stringify(row),
      'unknown-column',
      'then',
    );
    expect(apply(a).status).toBe('nothing');
    expect(apply(a, { retryAside: true })).toMatchObject({ status: 'applied', aside: [] });
    expect(task(a, 'T1')?.title).toBe('was aside');
  });

  it('settles nothing of its own when it is tried again without a pull', async () => {
    const server = new Server();
    const a = await device('a');
    write(a, addTask('T1'));
    pull(a, server);
    server.push(a);
    expect(apply(a, { retryAside: true })).toMatchObject({ status: 'applied', settled: 0 });
    expect(unsettled(a)).toBe(1);
    expect(pull(a, server).settled).toBe(1);
    expect(unsettled(a)).toBe(0);
  });
});

describe('server rows', () => {
  it('may name each other, move unique keys on and come in any order', async () => {
    const server = new Server();
    const b = await device('b');
    write(
      b,
      addTask('T1', { type: 'epic' }),
      addTask('T2', { type: 'epic' }),
      addTask('T3', { parent_id: 'T2' }),
    );
    const criterion = (n: number, text: string): string =>
      `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp, created_at)
       VALUES ('ac-${n}', 'T1', ${n}, '${text}', 'text', 'uac-${n}', 'fac-${n}', '2026-12-29T00:00:00.000Z')`;
    write(b, criterion(1, 'first'), criterion(2, 'second'), criterion(3, 'third'));
    server.push(b);
    const a = await device('a');
    pull(a, server);
    expect(synced(a).criteria).toEqual(synced(b).criteria);
    const later = (): string => encodeHlc({ phys: ++clock, ctr: 0, replica: replicaOf(b) });
    // One task moves on to a free number and another gets its old one; two criteria trade places.
    const set = (table: string, uid: string, data: Record<string, LedgerWireValue>): void => {
      const hlc = later();
      server.edit(table, uid, (r) => withData(r, data, hlc));
    };
    set('tasks_tasks', 'uid-T1', { id: 'T2' });
    set('tasks_tasks', 'uid-T2', { id: 'T9' });
    set('tasks_task_acceptance_criteria', 'uac-1', { ordinal: 3 });
    set('tasks_task_acceptance_criteria', 'uac-3', { ordinal: 1 });
    expect(pull(a, server).aside).toEqual([]);
    expect([task(a, 'T1'), task(a, 'T2')?.uid, task(a, 'T9')?.uid]).toEqual([
      undefined,
      'uid-T1',
      'uid-T2',
    ]);
    expect(task(a, 'T3')?.parent_id).toBe('T9');
    expect(
      a
        .prepare(
          "SELECT ordinal FROM tasks_task_acceptance_criteria WHERE task_id = 'T2' ORDER BY uid",
        )
        .all()
        .map((r) => r.ordinal),
    ).toEqual([3, 2, 1]);
    const c = await device('c');
    pull(c, server);
    expect(synced(c)).toEqual(synced(a));
  });

  it('take nothing from what only this device has', async () => {
    const server = new Server();
    const a = await device('a');
    const evidence = (at: string): string =>
      JSON.stringify({
        evidence: { implemented: { atoms: [{ kind: 'files', resolvedPath: at }] } },
      });
    const session = `INSERT INTO tasks_sessions (id, name, status, owner_auth_token, uid, birth_fp)
      VALUES ('S1', 's', 'active', 'only here', 'uid-S1', 'fp-S1')`;
    write(a, addTask('T1', { verification_json: evidence('/here/a.ts') }), session);
    server.push(a);
    expect(JSON.stringify([...server.rows.values()])).not.toMatch(/only here|here\/a\.ts/);
    const own = (): unknown => [
      task(a, 'T1')?.verification_json,
      a.prepare('SELECT name, owner_auth_token AS t FROM tasks_sessions').get(),
    ];
    // Its own rows come back as the server has them, without those values.
    expect(pull(a, server).settled).toBe(1);
    expect(own()).toEqual([evidence('/here/a.ts'), { name: 's', t: 'only here' }]);
    // And a newer state of them, over a change not sent yet.
    const later = encodeHlc({ phys: ++clock, ctr: 0, replica: replicaOf(a) });
    server.edit('tasks_sessions', 'uid-S1', (r) => withData(r, { name: 'renamed' }, later));
    write(a, setTask('T1', "title = 'unsent'"));
    pull(a, server);
    expect(own()).toEqual([evidence('/here/a.ts'), { name: 'renamed', t: 'only here' }]);
    expect(unsettled(a)).toBe(1);
  });

  it('bring their conflicts, and the same one again changes its row', async () => {
    const server = new Server();
    const b = await device('b');
    write(b, addTask('T1'));
    server.push(b);
    const conflict = {
      conflictId: '11111111-1111-4111-8111-111111111111',
      type: 'field',
      tbl: 'tasks_tasks',
      uid: 'uid-T1',
      values: {
        columns: ['title'],
        incoming: { title: 'lost' },
        present: { title: 'title T1' },
        resolution: 'incoming-dropped',
        incomingHlc: HLC,
      },
      openedSeq: 1,
      resolvedSeq: null,
    };
    server.conflicts = [{ ...conflict, at: 1 }];
    const a = await device('a');
    pull(a, server);
    expect(listConflicts(a)).toMatchObject([
      {
        kind: 'field',
        incoming: { title: 'lost' },
        local: { title: 'title T1' },
        resolvedAt: null,
      },
    ]);
    server.seq += 1;
    server.conflicts = [{ ...conflict, resolvedSeq: server.seq, at: server.seq }];
    pull(a, server);
    expect(listConflicts(a)).toHaveLength(1);
    expect(listConflicts(a, { open: true })).toEqual([]);
  });

  it('move a re-keyed row with all that names it', async () => {
    const server = new Server();
    const b = await device('b');
    write(b, addTask('T1', { type: 'epic' }), addTask('T2', { parent_id: 'T1' }));
    server.push(b);
    const a = await device('a');
    pull(a, server);
    const moved = server.rows.get('tasks_tasks/uid-T1')?.row;
    if (!moved) throw new Error('no row');
    server.edit('tasks_tasks', 'uid-T1', (r) => ({
      ...r,
      deleted: true,
      data: {},
      fhlc: {},
      merge: {},
      movedTo: 'uid-new',
    }));
    server.edit('tasks_tasks', 'uid-new', () => ({ ...moved, uid: 'uid-new' }));
    server.edit('tasks_tasks', 'uid-T2', (r) =>
      withData(r, { parent_id: 'uid-new' }, r.fhlc.parent_id),
    );
    expect(pull(a, server).aside).toEqual([]);
    expect(task(a, 'T1')?.uid).toBe('uid-new');
    expect(task(a, 'T2')?.parent_id).toBe('T1');
  });
});

describe('devices', () => {
  const steps: ReadonlyArray<readonly [string, string]> = [
    ['a', "title = 'a'"],
    ['b', "title = 'b', status = 'active'"],
    ['c', "priority = 'high', description = 'c'"],
  ];
  it.each([
    ['a, b, c', ['a', 'b', 'c']],
    ['c, b, a', ['c', 'b', 'a']],
    ['b, a, c', ['b', 'a', 'c']],
  ])('end alike when their changes arrive as %s, however they pull', async (_name, order) => {
    const server = new Server();
    const dbs = new Map<string, DatabaseSync>();
    for (const name of ['a', 'b', 'c']) dbs.set(name, await device(name));
    const of = (name: string): DatabaseSync => dbs.get(name) as DatabaseSync;
    write(of('a'), addTask('T1'), addTask('T2'));
    server.push(of('a'));
    for (const db of dbs.values()) pull(db, server);
    for (const [name, set] of steps) write(of(name), setTask('T1', set), addTask(`T1${name}`));
    write(of('c'), "DELETE FROM tasks_tasks WHERE id = 'T2'");
    // One pulls page by page between the pushes, one only at the end.
    for (const name of order) {
      server.push(of(name), { answerLost: name === 'b' });
      pull(of('a'), server, 1);
    }
    for (const name of [...order].reverse()) pull(of(name), server, name === 'b' ? 2 : undefined);
    const late = await device('late');
    pull(late, server);
    const end = synced(late);
    expect(end.tasks).toHaveLength(4);
    for (const db of dbs.values()) {
      expect(unsettled(db)).toBe(0);
      expect(synced(db)).toEqual(end);
    }
  });
});
